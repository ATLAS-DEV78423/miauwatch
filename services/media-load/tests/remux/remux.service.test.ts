import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RemuxPlan, RemuxStatus } from '@miauwatch/service-contracts';
import { afterEach, describe, expect, it, jest } from 'bun:test';

import { RemuxService } from '../../src/remux/remux.service';
import type { Storage } from '../../src/storage/types';
import { createSource, testDatabase } from '../helpers/engine';

const plan: RemuxPlan = {
  videoCodec: 'hevc',
  durationSeconds: 12,
  audio: [
    { audioIndex: 0, copy: false, channels: 6, language: 'eng', title: null, isDefault: true },
  ],
  subtitles: [
    {
      subtitleIndex: 0,
      kind: 'text',
      codec: 'subrip',
      language: 'eng',
      title: 'English',
      isDefault: false,
      forced: false,
      hearingImpaired: true,
    },
  ],
};

// External tracks carry allocator subtitleIndices 1 and 2; their loopback tokens are their
// positions among the external tracks alone (sub0, sub1), never their subtitleIndex.
const externalPlan: RemuxPlan = {
  ...plan,
  subtitles: [
    ...plan.subtitles,
    {
      subtitleIndex: 1,
      kind: 'text',
      codec: 'webvtt',
      language: 'eng',
      title: 'English',
      isDefault: false,
      forced: false,
      hearingImpaired: false,
      source: { kind: 'file', path: 'Show/Subs/English forced.vtt' },
    },
    {
      subtitleIndex: 2,
      kind: 'text',
      codec: 'subrip',
      language: 'fra',
      title: 'Français',
      isDefault: false,
      forced: false,
      hearingImpaired: false,
      source: { kind: 'file', path: 'Show/Subs/Français.srt' },
    },
  ],
};

// Continuing-style: LOCAL rises per segment (0s, 6s) and cue times continue (1s, 7s).
// Segment-1 LOCAL=0 is normal here and must not read as reset-style.
const CONTINUING_VTT = [
  'WEBVTT',
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000',
  '',
  '00:01.000 --> 00:02.500',
  'First',
  '',
  // The same boundary-spanning cue appears in two adjacent segments.
  'WEBVTT',
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000',
  '',
  '00:01.000 --> 00:02.500',
  'First',
  '',
  'WEBVTT',
  'X-TIMESTAMP-MAP=LOCAL:00:00:06.000,MPEGTS:1440000',
  '',
  '00:07.000 --> 00:08.500',
  'Second',
  '',
].join('\n');

// Reset-style: LOCAL restarts at 0 in every segment and cues are segment-relative (1s again).
const RESET_VTT = [
  'WEBVTT',
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000',
  '',
  '00:01.000 --> 00:02.500',
  'First',
  '',
  '00:03.000 --> 00:04.000',
  'Opening',
  '',
  'WEBVTT',
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:1440000',
  '',
  '00:01.000 --> 00:02.500',
  'Second',
  '',
  'WEBVTT',
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:1980000',
  '',
  '00:01.000 --> 00:02.500',
  'Third',
  '',
].join('\n');

const italian: NonNullable<RemuxPlan['synced']>[number] = {
  source: { sourceId: 2, filePath: 'Show/E02.mkv', matchKind: 'movie' },
  audioIndex: 1,
  pieces: [{ aStart: 0, aEnd: 12, bStart: 1, rate: 1 }],
  channels: 2,
  language: 'ita',
  title: null,
};

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  delete process.env.FAKE_FFMPEG_EXIT;
  delete process.env.FAKE_FFMPEG_HANG;
  delete process.env.FAKE_FFMPEG_RELEASE;
});

const setup = async (
  options: {
    complete?: boolean;
    retryMs?: number;
    /** Per-path bytes served by readSource instead of the synthesized external bytes. */
    externalBytes?: Record<string, string>;
    ffmpegPath?: string;
  } = {}
) => {
  const root = await mkdtemp(join(tmpdir(), 'remux-test-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const ffmpeg = join(root, 'ffmpeg');
  // Record each spawn's argv so a test can find the running job's loopback base (token included)
  // and probe it over HTTP while the fake FFmpeg hangs.
  await writeFile(
    ffmpeg,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(root, 'ffmpeg-argv')}"\nexec "${process.execPath}" "${join(import.meta.dir, 'fake-ffmpeg.ts')}" "$@"\n`
  );
  await chmod(ffmpeg, 0o755);
  const database = await testDatabase();
  const stored: Storage[] = [];
  for (const id of [1, 2]) {
    await createSource(database, { id, hash: String(id).repeat(40) });
    const storage = await database
      .getStorageRepository()
      .create({ sourceId: id, location: join(root, `source-${id}`) });
    stored.push({
      ...storage,
      encryptedLayout: {
        files: [
          { path: 'Show/E01.mkv', length: 10, offset: 0 },
          { path: 'Show/E02.mkv', length: 10, offset: 10 },
        ],
      } as Storage['encryptedLayout'],
    });
  }
  let deleteListener: ((storage: Storage) => void) | null = null;
  let completeListener: (() => void) | null = null;
  const complete = {
    value: options.complete ?? true,
    /** Sources whose file is still downloading, whatever `value` says. */
    downloading: new Set<number>(),
    /** Individual files (e.g. one external sidecar) still downloading. */
    files: new Set<string>(),
    error: null as Error | null,
    /** Holds every check until it resolves. */
    gate: null as Promise<void> | null,
  };
  const storage = {
    getStorageBySource: jest.fn(async (sourceId: number) => stored[sourceId - 1] ?? null),
    released: jest.fn(async () => undefined),
    reserveAdditional: jest.fn(
      async (_sourceId: number, _bytes: number, _retained: boolean): Promise<() => Promise<void>> =>
        storage.released
    ),
    markAsAccessed: jest.fn(async () => undefined),
    on: jest.fn((event: string, listener: (...args: never[]) => void) => {
      if (event === 'delete') deleteListener = listener as (storage: Storage) => void;
      else completeListener = listener as () => void;
    }),
  };
  // Stands in for the file-streamer: the main file's bytes, per-path bytes for anything else,
  // honouring a bounded Range the way the streamer does.
  const readSource = jest.fn(async (_sourceId: number, filePath: string, range?: string) => {
    if (_sourceId !== 1) return new Response(`${_sourceId}:${filePath}`);
    const bytes =
      options.externalBytes?.[filePath] ??
      (filePath.endsWith('.mkv') ? 'source bytes' : `external bytes for ${filePath}`);
    const match = range?.match(/^bytes=(\d+)-(\d*)$/);
    if (!match) return new Response(bytes);
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : bytes.length - 1;
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  const service = new RemuxService({
    repository: database.getRemuxRepository(),
    encryption: database.encryption,
    storage,
    isFileComplete: async (sourceId: number, filePath: string) => {
      await complete.gate;
      if (complete.error) throw complete.error;
      return complete.value && !complete.downloading.has(sourceId) && !complete.files.has(filePath);
    },
    readSource,
    ffmpegPath: options.ffmpegPath ?? ffmpeg,
    retryMs: options.retryMs ?? 20,
  });
  cleanups.push(() => service.close());
  const events: RemuxStatus[] = [];
  service.onChange(status => events.push(status));
  const settled = (sourceId: number, filePath = 'Show/E01.mkv') =>
    new Promise<RemuxStatus>(resolve => {
      const stop = service.onChange(status => {
        if (
          status.sourceId === sourceId &&
          status.filePath === filePath &&
          (status.state === 'complete' || status.state === 'failed')
        ) {
          stop();
          resolve(status);
        }
      });
    });
  return {
    root,
    service,
    database,
    storage,
    stored,
    events,
    settled,
    complete,
    readSource,
    removeStorage: (s: Storage) => deleteListener?.(s),
    filesComplete: () => completeListener?.(),
  };
};

const text = async (response: Response) => response.text();

/** The running job's loopback base (`http://127.0.0.1:<port>/<token>`), from the spawn's argv. */
const loopbackBase = async (root: string): Promise<string> => {
  const argvFile = join(root, 'ffmpeg-argv');
  for (let tries = 0; tries < 200; tries++) {
    try {
      const args = (await readFile(argvFile, 'utf8')).trim().split('\n');
      const input = args[args.indexOf('-i') + 1];
      if (input?.endsWith('/input')) return input.slice(0, -'/input'.length);
    } catch {
      // The spawn has not happened yet.
    }
    await Bun.sleep(10);
  }
  throw new Error('FFmpeg argv never appeared');
};

describe('RemuxService', () => {
  it('places segments while a sidecar upload is still open', async () => {
    const { root, service, settled } = await setup();
    const release = join(root, 'release');
    process.env.FAKE_FFMPEG_RELEASE = release;
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'watching');
    // The sidecar is still streaming: every segment is ready all the same.
    for (let tries = 0; service.find(1, 'Show/E01.mkv')?.readySeconds !== 12; tries++) {
      expect(tries).toBeLessThan(200);
      await Bun.sleep(10);
    }
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('running');
    await writeFile(release, '');
    expect((await done).state).toBe('complete');
  });

  it('builds a remux, stores its files encrypted and serves them', async () => {
    const { root, service, settled, storage } = await setup();
    const done = settled(1);
    const queued = await service.request(1, 'Show/E01.mkv', plan, 'next');
    expect(queued.state).toBe('queued');
    const status = await done;

    expect(status).toMatchObject({ state: 'complete', readySeconds: 12, durationSeconds: 12 });
    expect(status.subtitles).toEqual([
      expect.objectContaining({
        name: 's0.vtt',
        format: 'vtt',
        language: 'eng',
        hearingImpaired: true,
      }),
    ]);
    const playlist = await text(await service.read(1, 'Show/E01.mkv', 'index.m3u8'));
    expect(playlist).toContain('seg00000.ts');
    expect(playlist).toContain('seg00001.ts');
    expect(playlist).toContain('#EXT-X-ENDLIST');
    expect(await text(await service.read(1, 'Show/E01.mkv', 'seg00000.ts'))).toBe(
      'segment 0:source bytes'
    );
    expect(await text(await service.read(1, 'Show/E01.mkv', 's0.vtt'))).toStartWith('WEBVTT');
    const ranged = await service.read(1, 'Show/E01.mkv', 'seg00001.ts', 'bytes=2-4');
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe('bytes 2-4/9');
    expect(await ranged.text()).toBe('gme');
    // Room for the remux was reserved first, and the rest given back: its 10-byte file with
    // headroom, and its converted 5.1 track as 12 s of AC-3 at 640 kbit/s.
    expect(storage.reserveAdditional).toHaveBeenCalledWith(1, 11 + 960_000, false);
    expect(storage.released).toHaveBeenCalledTimes(1);

    // Nothing is stored in the clear, under names that say nothing.
    const dir = join(root, 'source-1', 'remux', '1');
    const names = await readdir(dir);
    expect(names).toHaveLength(3);
    for (const name of names) {
      expect(name).toMatch(/^[0-9a-f]{32}$/);
      expect((await readFile(join(dir, name))).toString()).not.toContain('segment');
    }
  });

  it('fails a remux there is no room for, before writing anything', async () => {
    const { root, service, settled, storage } = await setup();
    storage.reserveAdditional.mockImplementationOnce(async () => {
      throw new Error('Insufficient storage capacity');
    });
    const failed = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'watching');
    expect(await failed).toMatchObject({ state: 'failed', error: 'Insufficient storage capacity' });
    expect(storage.reserveAdditional).toHaveBeenCalledWith(1, 11 + 960_000, true);
    expect(await readdir(join(root, 'source-1', 'remux')).catch(() => [])).toEqual([]);
  });

  it('refuses a file that is not stored and a remux that does not exist', async () => {
    const { service } = await setup();
    await expect(service.request(3, 'Show/E01.mkv', plan, 'next')).rejects.toMatchObject({
      status: 'source_file_unavailable',
    });
    await expect(service.read(1, 'Show/E01.mkv', 'index.m3u8')).rejects.toMatchObject({
      status: 'remux_not_found',
    });
    expect(service.find(1, 'Show/E01.mkv')).toBeNull();
  });

  it('fails a remux whose FFmpeg fails, deleting what it wrote, and retries on request', async () => {
    const { root, service, settled } = await setup();
    process.env.FAKE_FFMPEG_EXIT = '1';
    const failed = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    expect(await failed).toMatchObject({ state: 'failed', readySeconds: 0, bytes: 0 });
    expect(await readdir(join(root, 'source-1', 'remux')).catch(() => [])).toEqual([]);

    delete process.env.FAKE_FFMPEG_EXIT;
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    expect((await done).state).toBe('complete');
  });

  it('fails a remux shorter than its source', async () => {
    const { service, settled } = await setup();
    const failed = settled(1);
    await service.request(1, 'Show/E01.mkv', { ...plan, durationSeconds: 60 }, 'next');
    expect((await failed).error).toContain('lasts 12.0s instead of 60.0s');
  });

  it('waits for the file to finish downloading', async () => {
    const { service, settled, complete } = await setup({ complete: false });
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    await Bun.sleep(60);
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('queued');
    complete.value = true;
    expect((await done).state).toBe('complete');
  });

  describe('synced tracks', () => {
    const synced: RemuxPlan = {
      ...plan,
      synced: [
        {
          source: { sourceId: 2, filePath: 'Show/E02.mkv', matchKind: 'movie' },
          audioIndex: 1,
          pieces: [{ aStart: 0, aEnd: 12, bStart: 1, rate: 1 }],
          channels: 2,
          language: 'ita',
          title: null,
        },
      ],
    };

    it('reads the other file as a second input and waits for it to download', async () => {
      const { service, settled, complete, storage } = await setup();
      complete.downloading.add(2);
      const done = settled(1);
      await service.request(1, 'Show/E01.mkv', synced, 'next');
      await Bun.sleep(60);
      expect(service.find(1, 'Show/E01.mkv')?.state).toBe('queued');
      complete.downloading.delete(2);
      expect((await done).state).toBe('complete');
      expect(await text(await service.read(1, 'Show/E01.mkv', 'seg00000.ts'))).toBe(
        'segment 0:source bytes|2:Show/E02.mkv'
      );
      // Its track is counted as 12 s of stereo AC-3 at 192 kbit/s on top
      expect(storage.reserveAdditional).toHaveBeenCalledWith(1, 11 + 960_000 + 288_000, false);
    });

    it('builds a finished remux again when its synced tracks change, not otherwise', async () => {
      const { service, settled } = await setup();
      let done = settled(1);
      await service.request(1, 'Show/E01.mkv', plan, 'next');
      expect((await done).state).toBe('complete');
      // The same plan again: kept
      await service.request(1, 'Show/E01.mkv', plan, 'next');
      expect(service.find(1, 'Show/E01.mkv')?.state).toBe('complete');

      done = settled(1);
      const replanned = await service.request(1, 'Show/E01.mkv', synced, 'next');
      expect(replanned.state).toBe('queued');
      expect((await done).state).toBe('complete');
      expect(await text(await service.read(1, 'Show/E01.mkv', 'seg00000.ts'))).toContain(
        '2:Show/E02.mkv'
      );
    });

    it('keeps a finished remux whose original is gone instead of building it again', async () => {
      const { service, settled, complete } = await setup();
      const done = settled(1);
      await service.request(1, 'Show/E01.mkv', plan, 'next');
      expect((await done).state).toBe('complete');
      complete.downloading.add(1);
      const kept = await service.request(1, 'Show/E01.mkv', synced, 'next');
      expect(kept.state).toBe('complete');
      expect(kept.synced).toBeUndefined();
      expect(await text(await service.read(1, 'Show/E01.mkv', 'seg00000.ts'))).toBe(
        'segment 0:source bytes'
      );
    });

    it('reports the synced tracks it is built with', async () => {
      const { service, settled } = await setup();
      const done = settled(1);
      await service.request(1, 'Show/E01.mkv', synced, 'next');
      expect((await done).synced).toEqual(synced.synced);
    });

    it('stops a running remux whose synced tracks change, and builds it with them', async () => {
      const { service, settled } = await setup();
      process.env.FAKE_FFMPEG_HANG = '1';
      await service.request(1, 'Show/E01.mkv', plan, 'next');
      for (let tries = 0; service.find(1, 'Show/E01.mkv')?.state !== 'running'; tries++) {
        expect(tries).toBeLessThan(200);
        await Bun.sleep(10);
      }
      delete process.env.FAKE_FFMPEG_HANG;
      const done = settled(1);
      await service.request(1, 'Show/E01.mkv', synced, 'next');
      expect((await done).state).toBe('complete');
      expect(await text(await service.read(1, 'Show/E01.mkv', 'seg00000.ts'))).toContain(
        '2:Show/E02.mkv'
      );
    });
  });

  it('never reports new synced tracks over media built without them', async () => {
    const { service, settled, events } = await setup();
    const synced: RemuxPlan = { ...plan, synced: [italian] };
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    for (let tries = 0; service.find(1, 'Show/E01.mkv')?.state !== 'running'; tries++) {
      expect(tries).toBeLessThan(200);
      await Bun.sleep(10);
    }
    delete process.env.FAKE_FFMPEG_HANG;
    events.length = 0;
    const done = settled(1);
    const answer = await service.request(1, 'Show/E01.mkv', synced, 'next');
    expect(answer).toMatchObject({ state: 'queued', readySeconds: 0, synced: [italian] });
    expect(events[0]).toMatchObject({ state: 'queued', readySeconds: 0 });
    await done;
  });

  it('builds the plan a queued remux was given while its file was checked', async () => {
    const { service, settled, complete } = await setup();
    let open!: () => void;
    complete.gate = new Promise(resolve => (open = resolve));
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    // The queue pass still checks the first plan's file when this one is stored
    complete.gate = null;
    await service.request(1, 'Show/E01.mkv', { ...plan, synced: [italian] }, 'next');
    open();
    expect((await done).synced).toEqual([italian]);
    expect(await text(await service.read(1, 'Show/E01.mkv', 'seg00000.ts'))).toContain(
      '2:Show/E02.mkv'
    );
  });

  it('keeps the old plan on the old media when a new plan cannot be stored whole', async () => {
    const { service, settled, database } = await setup();
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    await done;
    const reset = jest.spyOn(database.getRemuxRepository(), 'reset').mockImplementation(() => {
      throw new Error('stopped');
    });
    try {
      await expect(
        service.request(1, 'Show/E01.mkv', { ...plan, synced: [italian] }, 'next')
      ).rejects.toThrow('stopped');
    } finally {
      reset.mockRestore();
    }
    const kept = service.find(1, 'Show/E01.mkv');
    expect(kept).toMatchObject({ state: 'complete', readySeconds: 12 });
    expect(kept?.synced).toBeUndefined();
  });

  it.each([
    ['segment', 'segment 0:'],
    ['sidecar', 'WEBVTT'],
  ])('leaves out a %s still being written when its remux got a new plan', async (_kind, start) => {
    const { service, settled, database } = await setup();
    const repository = database.getRemuxRepository();
    const { encryption } = database;
    const encrypt = encryption.encryptBuffer.bind(encryption);
    let replanned: Promise<RemuxStatus> | null = null;
    // The upload passed its first check: the new plan is stored before its file is written
    const encrypting = jest
      .spyOn(encryption, 'encryptBuffer')
      .mockImplementation((data, deterministic) => {
        if (!replanned && Buffer.from(data).toString().startsWith(start))
          replanned = service.request(1, 'Show/E01.mkv', { ...plan, synced: [italian] }, 'next');
        return encrypt(data, deterministic);
      });
    const add = repository.addFile.bind(repository);
    const states: Array<string | undefined> = [];
    const adding = jest.spyOn(repository, 'addFile').mockImplementation((id, file) => {
      states.push(repository.findById(id)?.state);
      return add(id, file);
    });
    try {
      const done = settled(1);
      await service.request(1, 'Show/E01.mkv', plan, 'next');
      expect(await done).toMatchObject({ state: 'complete', synced: [italian] });
      expect(await replanned!).toMatchObject({ state: 'queued', readySeconds: 0, bytes: 0 });
    } finally {
      encrypting.mockRestore();
      adding.mockRestore();
    }
    expect(states).toContain('running');
    expect(states).not.toContain('queued');
  });

  it('starts a waiting remux as soon as its file is recorded complete', async () => {
    const { service, settled, complete, filesComplete } = await setup({
      complete: false,
      retryMs: 60_000,
    });
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    await Bun.sleep(20);
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('queued');
    complete.value = true;
    filesComplete();
    expect((await done).state).toBe('complete');
  });

  it('stops a background remux for one a viewer waits for, and runs it again after', async () => {
    const { service, settled, events } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'background');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    delete process.env.FAKE_FFMPEG_HANG;
    const watched = settled(2);
    const background = settled(1);
    await service.request(2, 'Show/E01.mkv', plan, 'watching');
    expect(await watched).toMatchObject({ state: 'complete', priority: 'watching' });
    expect((await background).state).toBe('complete');
    const order = events.filter(event => event.state === 'complete').map(event => event.sourceId);
    expect(order).toEqual([2, 1]);
  });

  it('stops a background remux for the next episode’s, and runs it again after', async () => {
    const { service, settled, events } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'background');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    delete process.env.FAKE_FFMPEG_HANG;
    const next = settled(2);
    const background = settled(1);
    await service.request(2, 'Show/E01.mkv', plan, 'next');
    expect(await next).toMatchObject({ state: 'complete', priority: 'next' });
    expect((await background).state).toBe('complete');
    const order = events.filter(event => event.state === 'complete').map(event => event.sourceId);
    expect(order).toEqual([2, 1]);
  });

  it('ranks a running remux promoted to next above a queued next one', async () => {
    const { service, events } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'background');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    delete process.env.FAKE_FFMPEG_HANG;
    expect((await service.request(1, 'Show/E01.mkv', plan, 'next')).priority).toBe('next');
    await service.request(2, 'Show/E01.mkv', plan, 'next');
    await Bun.sleep(50);
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('running');
    expect(service.find(2, 'Show/E01.mkv')?.state).toBe('queued');
    expect(events.some(event => event.sourceId === 1 && event.state === 'queued')).toBe(false);
  });

  it('releases the reservation before a remux on the same source starts or retries', async () => {
    const { service, settled, storage } = await setup();
    let held = false;
    storage.reserveAdditional.mockImplementation(async () => {
      expect(held).toBe(false);
      held = true;
      return async () => {
        await Bun.sleep(20);
        held = false;
      };
    });

    process.env.FAKE_FFMPEG_HANG = '1';
    const background = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'background');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    delete process.env.FAKE_FFMPEG_HANG;
    const watched = settled(1, 'Show/E02.mkv');
    await service.request(1, 'Show/E02.mkv', plan, 'watching');
    expect((await watched).state).toBe('complete');
    expect((await background).state).toBe('complete');
    expect(storage.reserveAdditional).toHaveBeenCalledTimes(3);
  });

  it('keeps a background remux running for one whose file is still downloading', async () => {
    const { service, complete } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'background');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    complete.downloading.add(2);
    await service.request(2, 'Show/E01.mkv', plan, 'watching');
    await Bun.sleep(60);
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('running');
    expect(service.find(2, 'Show/E01.mkv')?.state).toBe('queued');
    delete process.env.FAKE_FFMPEG_HANG;
  });

  it('stops a background remux once the file a viewer waits for finishes downloading', async () => {
    const { service, settled, complete, events } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'background');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    complete.downloading.add(2);
    await service.request(2, 'Show/E01.mkv', plan, 'watching');
    await Bun.sleep(60);
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('running');
    delete process.env.FAKE_FFMPEG_HANG;
    const watched = settled(2);
    const background = settled(1);
    complete.downloading.delete(2);
    expect((await watched).state).toBe('complete');
    expect((await background).state).toBe('complete');
    const order = events.filter(event => event.state === 'complete').map(event => event.sourceId);
    expect(order).toEqual([2, 1]);
  });

  it('keeps a remux promoted while a waiting file is checked', async () => {
    const { service, complete, events } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'background');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    let open!: () => void;
    complete.gate = new Promise(resolve => (open = resolve));
    const waiting = service.request(2, 'Show/E01.mkv', plan, 'watching');
    await Bun.sleep(10);
    await service.request(1, 'Show/E01.mkv', plan, 'watching');
    complete.gate = null;
    open();
    await waiting;
    await Bun.sleep(60);
    expect(service.find(1, 'Show/E01.mkv')).toMatchObject({
      state: 'running',
      priority: 'watching',
    });
    expect(service.find(2, 'Show/E01.mkv')?.state).toBe('queued');
    // Never stopped and queued again.
    expect(events.some(event => event.sourceId === 1 && event.state === 'queued')).toBe(false);
    delete process.env.FAKE_FFMPEG_HANG;
  });

  it('checks a file again later when checking it fails', async () => {
    const { service, settled, complete } = await setup();
    complete.error = new Error('status unavailable');
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    await Bun.sleep(60);
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('queued');
    complete.error = null;
    expect((await done).state).toBe('complete');
  });

  it('puts a running remux back in the queue before a shutdown returns', async () => {
    const { service } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    await service.close();
    // Nothing is left to touch the database once it is closed.
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('queued');
  });

  it('drops a running remux whose source is removed', async () => {
    const { service, stored, removeStorage, database } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', plan, 'next');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    database.db.run('DELETE FROM storage WHERE id = ?', [stored[0].id]);
    removeStorage(stored[0]);
    await Bun.sleep(100);
    expect(service.find(1, 'Show/E01.mkv')).toBeNull();
  });

  it('serves plan external sidecars over the loopback by index token, with Range forwarded', async () => {
    const { root, service, readSource } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    const base = await loopbackBase(root);

    // sub0 is the first external track in plan order (its subtitleIndex is 1, not 0).
    const first = await fetch(`${base}/sub0`);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('external bytes for Show/Subs/English forced.vtt');
    expect(readSource).toHaveBeenCalledWith(1, 'Show/Subs/English forced.vtt', undefined);

    const second = await fetch(`${base}/sub1`, { headers: { range: 'bytes=2-5' } });
    expect(second.status).toBe(206);
    expect(second.headers.get('content-range')).toBe(
      `bytes 2-5/${'external bytes for Show/Subs/Français.srt'.length}`
    );
    expect(await second.text()).toBe('tern');
    expect(readSource).toHaveBeenCalledWith(1, 'Show/Subs/Français.srt', 'bytes=2-5');

    const head = await fetch(`${base}/sub0`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    // The main input is unchanged: same path, same Range forwarding.
    const input = await fetch(`${base}/input`, { headers: { range: 'bytes=0-3' } });
    expect(input.status).toBe(206);
    expect(await input.text()).toBe('sour');
    expect(readSource).toHaveBeenCalledWith(1, 'Show/E01.mkv', 'bytes=0-3');
    delete process.env.FAKE_FFMPEG_HANG;
  });

  it('rejects loopback subtitle tokens outside the plan external set, without reading any source', async () => {
    const { root, service, readSource } = await setup();
    process.env.FAKE_FFMPEG_HANG = '1';
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);
    const base = await loopbackBase(root);
    // Let every read land so the call count below is stable: the webvtt external's reset-check
    // read, both normalization fetches and the main spawn's three input fetches.
    for (let tries = 0; readSource.mock.calls.length < 6; tries++) {
      expect(tries).toBeLessThan(200);
      await Bun.sleep(10);
    }
    const calls = readSource.mock.calls.length;
    // sub2/sub999 are well-formed but past this job's two externals; the rest never match the
    // token shape — including raw layout-path pieces and encoded traversal.
    for (const name of [
      'sub2',
      'sub999',
      'sub1234',
      'sub-1',
      'sub',
      'subx',
      '..%2finput',
      '%2e%2e%2finput',
      'sub0%2f..%2fsecret',
      'Show',
    ]) {
      const response = await fetch(`${base}/${name}`);
      expect(`${name}: ${response.status}`).toBe(`${name}: 404`);
    }
    expect(readSource.mock.calls.length).toBe(calls);
    delete process.env.FAKE_FFMPEG_HANG;
  });

  it('carries external sidecars into the remux as s<N>.vtt outputs in status', async () => {
    const { root, service, settled, readSource } = await setup();
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    const status = await done;

    expect(status.state).toBe('complete');
    // Embedded s0 plus the two externals under their allocated indices 1 and 2.
    expect(status.subtitles.map(sidecar => sidecar.name).sort()).toEqual([
      's0.vtt',
      's1.vtt',
      's2.vtt',
    ]);
    expect(status.subtitles).toContainEqual(
      expect.objectContaining({ name: 's2.vtt', format: 'vtt', language: 'fra' })
    );
    expect(await text(await service.read(1, 'Show/E01.mkv', 's2.vtt'))).toStartWith('WEBVTT');

    // The fake FFmpeg fetches every -i: the externals reached readSource through their tokens.
    expect(readSource).toHaveBeenCalledWith(1, 'Show/Subs/English forced.vtt', undefined);
    expect(readSource).toHaveBeenCalledWith(1, 'Show/Subs/Français.srt', undefined);

    // Token mapping: sub<N> is the position among file tracks, not the subtitleIndex (1, 2);
    // both extra inputs come after the main -i and before every output.
    const argv = (await readFile(join(root, 'ffmpeg-argv'), 'utf8')).trim().split('\n');
    const base = await loopbackBase(root);
    expect(argv).toContain(`${base}/sub0`);
    expect(argv).toContain(`${base}/sub1`);
    expect(argv.indexOf(`${base}/sub0`)).toBeGreaterThan(argv.indexOf(`${base}/input`));
    expect(argv.indexOf(`${base}/sub1`)).toBeLessThan(argv.indexOf('-map'));
    const line = argv.join(' ');
    expect(line).toContain(`-map 1:s:0 -c:s webvtt -f webvtt -method PUT ${base}/s1.vtt`);
    expect(line).toContain(`-map 2:s:0 -c:s webvtt -f webvtt -method PUT ${base}/s2.vtt`);
    expect(line).toContain(`-map 0:s:0 -c:s webvtt -f webvtt -method PUT ${base}/s0.vtt`);
  });

  it('drops externals whose normalization fails, yields garbage or no cues, keeping embedded and good externals', async () => {
    const { service, settled } = await setup({
      externalBytes: {
        'Show/Subs/Good.vtt': CONTINUING_VTT,
        // Markers the fake FFmpeg turns into a nonzero normalization exit / garbage output /
        // header-only output (real FFmpeg's answer for empty or garbage input).
        'Show/Subs/BadExit.vtt': 'FAKE_NORM_EXIT not a subtitle file',
        'Show/Subs/BadGarbage.vtt': 'FAKE_NORM_GARBAGE not a subtitle file',
        'Show/Subs/BadCueless.vtt': 'FAKE_NORM_CUELESS not a subtitle file',
      },
    });
    const mixedPlan: RemuxPlan = {
      ...plan,
      subtitles: [
        ...plan.subtitles,
        {
          subtitleIndex: 1,
          kind: 'text',
          codec: 'webvtt',
          language: 'eng',
          title: 'Good',
          isDefault: false,
          forced: false,
          hearingImpaired: false,
          source: { kind: 'file', path: 'Show/Subs/Good.vtt' },
        },
        {
          subtitleIndex: 2,
          kind: 'text',
          codec: 'webvtt',
          language: 'fra',
          title: 'Bad exit',
          isDefault: false,
          forced: false,
          hearingImpaired: false,
          source: { kind: 'file', path: 'Show/Subs/BadExit.vtt' },
        },
        {
          subtitleIndex: 3,
          kind: 'text',
          codec: 'webvtt',
          language: 'deu',
          title: 'Bad garbage',
          isDefault: false,
          forced: false,
          hearingImpaired: false,
          source: { kind: 'file', path: 'Show/Subs/BadGarbage.vtt' },
        },
        {
          subtitleIndex: 4,
          kind: 'text',
          codec: 'webvtt',
          language: 'ita',
          title: 'Bad cueless',
          isDefault: false,
          forced: false,
          hearingImpaired: false,
          source: { kind: 'file', path: 'Show/Subs/BadCueless.vtt' },
        },
      ],
    };
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', mixedPlan, 'next');
    const status = await done;

    expect(status.state).toBe('complete');
    // Only the embedded track and the one surviving external were written or expected.
    expect(status.subtitles.map(sidecar => sidecar.name).sort()).toEqual(['s0.vtt', 's1.vtt']);
  });

  it('drops a reset-style external before normalization, keeping a continuing-style one', async () => {
    const { root, service, settled, readSource } = await setup({
      externalBytes: {
        'Show/Subs/Reset.vtt': RESET_VTT,
        'Show/Subs/Continuing.vtt': CONTINUING_VTT,
      },
    });
    const resetPlan: RemuxPlan = {
      ...plan,
      subtitles: [
        ...plan.subtitles,
        {
          subtitleIndex: 1,
          kind: 'text',
          codec: 'webvtt',
          language: 'eng',
          title: 'Reset',
          isDefault: false,
          forced: false,
          hearingImpaired: false,
          source: { kind: 'file', path: 'Show/Subs/Reset.vtt' },
        },
        {
          subtitleIndex: 2,
          kind: 'text',
          codec: 'webvtt',
          language: 'fra',
          title: 'Continuing',
          isDefault: false,
          forced: false,
          hearingImpaired: false,
          source: { kind: 'file', path: 'Show/Subs/Continuing.vtt' },
        },
      ],
    };
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', resetPlan, 'next');
    const status = await done;

    expect(status.state).toBe('complete');
    expect(status.subtitles.map(sidecar => sidecar.name).sort()).toEqual(['s0.vtt', 's2.vtt']);
    // The reset file was read once (detection on the local bytes) and never fetched for a spawn:
    // dropped before normalization, so no normalization or main fetch of its token follows.
    expect(readSource.mock.calls.filter(call => call[1] === 'Show/Subs/Reset.vtt')).toHaveLength(1);
    // The continuing file (segment-1 LOCAL=0 included) was read for detection, normalization
    // and the main spawn.
    expect(
      readSource.mock.calls.filter(call => call[1] === 'Show/Subs/Continuing.vtt')
    ).toHaveLength(3);

    // The main spawn carries only the survivor, under its original token sub1 mapped as input 1.
    const argv = (await readFile(join(root, 'ffmpeg-argv'), 'utf8')).trim().split('\n');
    const base = await loopbackBase(root);
    expect(argv.join(' ')).not.toContain(`${base}/sub0`);
    expect(argv.join(' ')).toContain(`${base}/sub1`);
    expect(argv.join(' ')).toContain(`-map 1:s:0 -c:s webvtt -f webvtt -method PUT ${base}/s2.vtt`);
  });

  it('waits until every external sidecar is complete, then runs', async () => {
    const { service, settled, complete } = await setup();
    complete.files.add('Show/Subs/Français.srt');
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    await Bun.sleep(80);
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('queued');
    complete.files.delete('Show/Subs/Français.srt');
    const status = await done;
    expect(status.state).toBe('complete');
    expect(status.subtitles.map(sidecar => sidecar.name).sort()).toEqual([
      's0.vtt',
      's1.vtt',
      's2.vtt',
    ]);
  });

  it('fails the whole remux when FFmpeg cannot be spawned for normalization', async () => {
    const { service, settled } = await setup({ ffmpegPath: '/nonexistent/ffmpeg-missing' });
    const failed = settled(1);
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    const status = await failed;
    // A spawn failure is infrastructure (the main spawn's error precedent): the job fails
    // rather than silently dropping every external and completing embedded-only.
    expect(status.state).toBe('failed');
    expect(status.error).toContain('ENOENT');
  });

  it('carries a styled external through normalization into its mkv sidecar', async () => {
    const { service, settled } = await setup({
      externalBytes: { 'Show/Subs/Signs.ass': '[Script Info]\nTitle: Signs\n' },
    });
    const styledPlan: RemuxPlan = {
      ...plan,
      subtitles: [
        ...plan.subtitles,
        {
          subtitleIndex: 1,
          kind: 'styled',
          codec: 'ass',
          language: 'jpn',
          title: 'Signs',
          isDefault: false,
          forced: true,
          hearingImpaired: false,
          source: { kind: 'file', path: 'Show/Subs/Signs.ass' },
        },
      ],
    };
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', styledPlan, 'next');
    const status = await done;

    expect(status.state).toBe('complete');
    // The pre-pass validates the styled file with the same webvtt conversion spawn; the main
    // spawn still carries it via the existing styled path (s1.mkv, fonts from the main input).
    expect(status.subtitles.map(sidecar => sidecar.name).sort()).toEqual(['s0.vtt', 's1.mkv']);
  });

  it('persists only embedded stream indices in the field read by pre-1.7 workers', async () => {
    const { service, database } = await setup({ complete: false });
    const encrypt = jest.spyOn(database.encryption, 'encryptString');
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    const stored = encrypt.mock.calls.find(([value]) => value.includes('"subtitles"'));
    expect(JSON.parse(stored![0]).subtitles).toEqual(plan.subtitles);
    expect(database.getRemuxRepository().find(1, 'Show/E01.mkv')?.plan).toEqual(externalPlan);
  });

  it('rebuilds a legacy completion but remembers a processed plan with no usable files', async () => {
    const { service, complete, database, settled } = await setup({
      complete: false,
      externalBytes: {
        'Show/Subs/English forced.vtt': 'FAKE_NORM_EXIT',
        'Show/Subs/Français.srt': 'FAKE_NORM_EXIT',
      },
    });
    const repo = database.getRemuxRepository();
    const path = 'Show/E01.mkv';
    await service.request(1, path, externalPlan, 'next');
    const id = repo.find(1, path)!.id;
    repo.setState(id, 'complete');
    expect(repo.findById(id)?.plan.subtitles).toEqual(plan.subtitles);
    complete.value = true;
    const done = settled(1);
    expect((await service.request(1, path, externalPlan, 'next')).state).toBe('queued');
    expect((await done).subtitles.map(s => s.name)).toEqual(['s0.vtt']);
    expect((await service.request(1, path, externalPlan, 'next')).state).toBe('complete');
  });

  it('keeps the whole playlist through the longest viewer grant, then allows a rebuild', async () => {
    const { service, settled, database } = await setup();
    const path = 'Show/E01.mkv';
    const done = settled(1);
    await service.request(1, path, plan, 'next');
    await done;
    const until = Date.now() + 60_000;
    const playlist = await text(await service.read(1, path, 'index.m3u8', undefined, until));
    await service.read(1, path, 'seg00000.ts', undefined, until - 1000);
    expect(database.getRemuxRepository().find(1, path)?.protectedUntil).toBe(until);
    expect(await service.request(1, path, externalPlan, 'watching')).toMatchObject({
      state: 'complete',
      planAccepted: false,
    });
    expect(await text(await service.read(1, path, 'index.m3u8', undefined, until))).toBe(playlist);
    expect((await service.read(1, path, 'seg00001.ts', undefined, until)).ok).toBe(true);
    const now = jest.spyOn(Date, 'now').mockReturnValue(until + 1);
    try {
      expect((await service.request(1, path, externalPlan, 'watching')).state).toBe('queued');
    } finally {
      now.mockRestore();
    }
  });

  it('does not spawn normalization when stopped during the WebVTT read', async () => {
    const { service, root, readSource } = await setup();
    let release!: (response: Response) => void;
    readSource.mockImplementationOnce(
      () =>
        new Promise<Response>(resolve => {
          release = resolve;
        })
    );
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    while (!release) await Bun.sleep(5);
    const closing = service.close();
    release(new Response('WEBVTT'));
    await closing;
    expect(await readdir(root)).not.toContain('ffmpeg-argv');
  });

  it('preserves a completed remux when a subtitle update needs evicted synced audio', async () => {
    const { service, settled, complete } = await setup();
    const done = settled(1);
    await service.request(1, 'Show/E01.mkv', { ...plan, synced: [italian] }, 'next');
    await done;
    complete.downloading.add(italian.source.sourceId);
    const kept = await service.request(
      1,
      'Show/E01.mkv',
      { ...externalPlan, synced: [italian] },
      'next'
    );
    expect(kept).toMatchObject({ state: 'complete', readySeconds: 12, synced: [italian] });
    expect(await text(await service.read(1, 'Show/E01.mkv', 'seg00000.ts'))).toContain(
      '2:Show/E02.mkv'
    );
  });

  it('requeues a complete remux when the external set changes and rebuilds without the dropped sidecar', async () => {
    const { service, settled, database } = await setup();
    const first = settled(1);
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    expect((await first).subtitles.map(sidecar => sidecar.name).sort()).toEqual([
      's0.vtt',
      's1.vtt',
      's2.vtt',
    ]);

    // The same embedded track with only the first external: the external set changed.
    const withoutFrench: RemuxPlan = {
      ...externalPlan,
      subtitles: externalPlan.subtitles.slice(0, 2),
    };
    const rebuilt = settled(1);
    const requeued = await service.request(1, 'Show/E01.mkv', withoutFrench, 'next');
    // Reset to queued with the new plan: progress and every written file are gone.
    expect(requeued).toMatchObject({ state: 'queued', readySeconds: 0, bytes: 0 });
    expect(requeued.subtitles).toEqual([]);
    expect(database.getRemuxRepository().find(1, 'Show/E01.mkv')?.plan).toEqual(withoutFrench);

    const status = await rebuilt;
    expect(status.state).toBe('complete');
    expect(status.subtitles.map(sidecar => sidecar.name).sort()).toEqual(['s0.vtt', 's1.vtt']);
    await expect(service.read(1, 'Show/E01.mkv', 's2.vtt')).rejects.toMatchObject({
      status: 'remux_not_found',
    });
  });

  it('keeps a complete remux when the request repeats the same external set', async () => {
    const { service, settled, database } = await setup();
    const first = settled(1);
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    await first;

    const repeated = await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    expect(repeated).toMatchObject({ state: 'complete', readySeconds: 12 });
    expect(repeated.subtitles.map(sidecar => sidecar.name).sort()).toEqual([
      's0.vtt',
      's1.vtt',
      's2.vtt',
    ]);
    expect(database.getRemuxRepository().find(1, 'Show/E01.mkv')?.plan).toEqual(externalPlan);
    await Bun.sleep(80);
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('complete');
  });

  it('keeps a complete remux and its stored plan when only an embedded track changes', async () => {
    const { service, settled, database } = await setup();
    const first = settled(1);
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    await first;

    const retitled: RemuxPlan = {
      ...externalPlan,
      subtitles: externalPlan.subtitles.map((track, index) =>
        index === 0 ? { ...track, title: 'Anglais' } : track
      ),
    };
    const repeated = await service.request(1, 'Show/E01.mkv', retitled, 'next');
    expect(repeated.state).toBe('complete');
    expect(repeated.subtitles).toContainEqual(
      expect.objectContaining({ name: 's0.vtt', title: 'English' })
    );
    // Today's upsert semantics: a non-failed row keeps its stored plan untouched.
    expect(database.getRemuxRepository().find(1, 'Show/E01.mkv')?.plan).toEqual(externalPlan);
  });

  it('adopts a new external set on a queued remux and builds with the new indices', async () => {
    const { service, settled, complete, database } = await setup({ complete: false });
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    expect(service.find(1, 'Show/E01.mkv')?.state).toBe('queued');

    // Same paths, one allocated index changed (1 -> 5): the external set differs.
    const renumbered: RemuxPlan = {
      ...externalPlan,
      subtitles: externalPlan.subtitles.map(track =>
        track.subtitleIndex === 1 ? { ...track, subtitleIndex: 5 } : track
      ),
    };
    const adopted = await service.request(1, 'Show/E01.mkv', renumbered, 'next');
    expect(adopted.state).toBe('queued');
    expect(database.getRemuxRepository().find(1, 'Show/E01.mkv')?.plan).toEqual(renumbered);

    const done = settled(1);
    complete.value = true;
    const status = await done;
    expect(status.state).toBe('complete');
    expect(status.subtitles.map(sidecar => sidecar.name).sort()).toEqual([
      's0.vtt',
      's2.vtt',
      's5.vtt',
    ]);
  });

  it('keeps a running remux on its plan, then requeues on the next request once it completes', async () => {
    const { root, service, settled, database } = await setup();
    const release = join(root, 'release');
    process.env.FAKE_FFMPEG_RELEASE = release;
    const first = settled(1);
    await service.request(1, 'Show/E01.mkv', externalPlan, 'next');
    while (service.find(1, 'Show/E01.mkv')?.state !== 'running') await Bun.sleep(5);

    const withoutFrench: RemuxPlan = {
      ...externalPlan,
      subtitles: externalPlan.subtitles.slice(0, 2),
    };
    const during = await service.request(1, 'Show/E01.mkv', withoutFrench, 'watching');
    // A running job is never mutated mid-flight: it keeps the plan it started with.
    expect(during).toMatchObject({ state: 'running', priority: 'watching', planAccepted: false });
    expect(database.getRemuxRepository().find(1, 'Show/E01.mkv')?.plan).toEqual(externalPlan);

    await writeFile(release, '');
    const status = await first;
    expect(status.state).toBe('complete');
    expect(status.subtitles.map(sidecar => sidecar.name).sort()).toEqual([
      's0.vtt',
      's1.vtt',
      's2.vtt',
    ]);

    // The external set still differs, so the next request now requeues and rebuilds.
    const rebuilt = settled(1);
    const requeued = await service.request(1, 'Show/E01.mkv', withoutFrench, 'next');
    expect(requeued.state).toBe('queued');
    expect((await rebuilt).subtitles.map(sidecar => sidecar.name).sort()).toEqual([
      's0.vtt',
      's1.vtt',
    ]);
  });
});
