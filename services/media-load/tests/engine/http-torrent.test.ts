import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HttpLink } from '@miauwatch/service-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import EncryptedChunkStore from '../../src/chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
import type { HlsLayout, HlsReader } from '../../src/engine/download/hls-source';
import {
  HTTP_PIECE_LENGTH,
  HttpTorrent,
  type HttpTorrentOptions,
  PieceBitfield,
} from '../../src/engine/download/http-torrent';
import { ErrorWithStatus } from '../../src/lib/errors';

/** 2.5 pieces: the last piece is short. */
const FILE = new Uint8Array(HTTP_PIECE_LENGTH * 2.5).map((_, i) => (i * 31 + 7) % 251);

interface Seen {
  range: string | null;
  referer: string | null;
}

/** A host serving FILE, with switches for the ways real hosts misbehave. */
function host(
  options: {
    ranges?: boolean;
    refuse?: () => boolean;
    /** Range requests whose body stops after a few bytes, keeping the connection open. */
    stall?: () => boolean;
    /** The probe waits this long before answering. */
    slowProbe?: number;
    size?: number;
    redirectTo?: string;
  } = {}
) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/moved' && options.redirectTo)
        return new Response(null, { status: 302, headers: { location: options.redirectTo } });
      seen.push({ range: request.headers.get('range'), referer: request.headers.get('referer') });
      if (options.refuse?.()) return new Response('expired', { status: 403 });
      if (options.slowProbe && request.headers.get('range') === 'bytes=0-0')
        await new Promise(resolve => setTimeout(resolve, options.slowProbe));
      if (options.stall?.() && request.headers.get('range') !== 'bytes=0-0')
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(16));
            },
          }),
          { status: 206, headers: { 'content-range': `bytes 0-15/${FILE.length}` } }
        );
      const body = options.size ? FILE.slice(0, options.size) : FILE;
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
      if (!range || options.ranges === false)
        return new Response(body, { headers: { 'content-length': String(body.length) } });
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]), body.length - 1);
      return new Response(body.slice(start, end + 1), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${body.length}` },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

let dir: string;
let stops: Array<() => void>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'http-torrent-'));
  stops = [];
});
afterEach(async () => {
  for (const stop of stops) stop();
  await rm(dir, { recursive: true, force: true });
});

function torrent(link: HttpLink | undefined, extra: Partial<HttpTorrentOptions> = {}) {
  let current = link;
  const refused: number[] = [];
  const store = { value: null as EncryptedChunkStore | null };
  const download = new HttpTorrent({
    hash: 'A'.repeat(40),
    filename: 'Episode 01.mp4',
    size: FILE.length,
    path: dir,
    allowInternal: true,
    link: () => current,
    onLinkRefused: () => {
      refused.push(1);
      current = undefined;
    },
    openStore: (pieceLength, length, files) =>
      (store.value = new EncryptedChunkStore(pieceLength, {
        path: dir,
        files,
        length,
        encryptionKey: 'test-key',
        encryptionVersion: 2,
        filenameSalt: 'a'.repeat(64),
        contentSalt: 'b'.repeat(64),
      })),
    ...extra,
  });
  return { download, refused, store, setLink: (next: HttpLink) => (current = next) };
}

const readPiece = (store: EncryptedChunkStore, index: number) =>
  new Promise<Buffer>((resolve, reject) =>
    store.get(index, {}, (error, data) => (error ? reject(error) : resolve(data!)))
  );

const until = (download: HttpTorrent, event: string) =>
  new Promise<unknown>((resolve, reject) => {
    download.once(event, resolve);
    if (event !== 'error') download.once('error', reject);
  });

describe('HttpTorrent', () => {
  it('fetches selected pieces with range requests into the encrypted store', async () => {
    const server = host();
    stops.push(server.stop);
    const { download, store } = torrent({
      url: `${server.url}/file`,
      headers: { referer: 'https://site.invalid/' },
    });
    await download.attach();
    expect(download.ready).toBe(true);
    expect(download.pieces).toHaveLength(3);
    expect(download.files[0]).toMatchObject({
      path: 'Episode 01.mp4',
      length: FILE.length,
      offset: 0,
    });

    const verified: number[] = [];
    download.on('verified', index => verified.push(index as number));
    const done = until(download, 'done');
    download.files[0]!.select(1);
    await done;

    expect(verified.sort()).toEqual([0, 1, 2]);
    expect(download.bitfield.get(2)).toBe(true);
    expect(download.progress).toBe(1);
    for (const index of [0, 1, 2]) {
      const start = index * HTTP_PIECE_LENGTH;
      expect(new Uint8Array(await readPiece(store.value!, index))).toEqual(
        FILE.slice(start, start + HTTP_PIECE_LENGTH)
      );
    }
    // The probe and every range carried the provider's headers.
    expect(server.seen.every(request => request.referer === 'https://site.invalid/')).toBe(true);
    expect(server.seen[0]!.range).toBe('bytes=0-0');
  });

  it('fetches critical pieces first and only what is selected', async () => {
    const server = host();
    stops.push(server.stop);
    const { download } = torrent({ url: `${server.url}/file`, headers: {} });
    await download.attach();
    const verified = until(download, 'verified');
    download.critical(2, 2);
    expect(await verified).toBe(2);
    expect(download.bitfield.get(0)).toBe(false);
    expect(server.seen.at(-1)!.range).toBe(`bytes=${2 * HTTP_PIECE_LENGTH}-${FILE.length - 1}`);
  });

  it('skips pieces the store already holds', async () => {
    const server = host();
    stops.push(server.stop);
    const held = new PieceBitfield(3);
    held.set(0);
    held.set(1);
    const { download } = torrent(
      { url: `${server.url}/file`, headers: {} },
      { bitfield: held.buffer }
    );
    await download.attach();
    expect(download.pieces.filter(piece => piece === null)).toHaveLength(2);
    const done = until(download, 'done');
    download.files[0]!.select();
    await done;
    expect(server.seen.slice(1).map(request => request.range)).toEqual([
      `bytes=${2 * HTTP_PIECE_LENGTH}-${FILE.length - 1}`,
    ]);
  });

  it('reads in order from the start when the host ignores ranges', async () => {
    const server = host({ ranges: false });
    stops.push(server.stop);
    const { download } = torrent({ url: `${server.url}/file`, headers: {} });
    await download.attach();
    expect(download.rangeSupport).toBe(false);
    const done = until(download, 'done');
    download.select(2, 2);
    await done.catch(() => undefined);
    expect(download.bitfield.get(2)).toBe(true);
  });

  it('removes a deselected range, splitting selections it cuts', async () => {
    const server = host();
    stops.push(server.stop);
    const { download } = torrent({ url: `${server.url}/file`, headers: {} });
    await download.attach();
    download.pause();
    download.select(0, 2, 1);
    download.deselect(1, 1);
    download.deselect(0, 2);
    download.resume();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(server.seen).toHaveLength(1);
  });

  it('asks for a fresh link when there is none, or the host refuses it', async () => {
    const missing = torrent(undefined);
    const error = await missing.download.attach().catch(error => error);
    expect(error).toBeInstanceOf(ErrorWithStatus);
    expect(error.status).toBe('source_link_expired');

    let refuse = false;
    const server = host({ refuse: () => refuse });
    stops.push(server.stop);
    const { download, refused } = torrent({ url: `${server.url}/file`, headers: {} });
    await download.attach();
    refuse = true;
    const failed = until(download, 'error');
    download.files[0]!.select();
    expect(((await failed) as ErrorWithStatus).status).toBe('source_link_expired');
    expect(refused).toHaveLength(1);
    expect(download.destroyed).toBe(true);
  });

  it('refuses a file of another size than the provider reported', async () => {
    const server = host({ size: FILE.length - 1 });
    stops.push(server.stop);
    const { download } = torrent({ url: `${server.url}/file`, headers: {} });
    const error = await download.attach().catch(error => error);
    expect(error.status).toBe('source_changed');
  });

  it('refuses links to private addresses unless allowed', async () => {
    const server = host();
    stops.push(server.stop);
    const { download } = torrent(
      { url: `${server.url}/file`, headers: {} },
      { allowInternal: false }
    );
    const error = await download.attach().catch(error => error);
    expect(error.message).toContain('internal');
  });

  it('drops the provider headers on a redirect to another origin', async () => {
    const target = host();
    stops.push(target.stop);
    const origin = host({ redirectTo: `${target.url.replace('127.0.0.1', 'localhost')}/file` });
    stops.push(origin.stop);
    const { download } = torrent({
      url: `${origin.url}/moved`,
      headers: { referer: 'https://site.invalid/', cookie: 'c=1' },
    });
    await download.attach();
    expect(target.seen[0]).toEqual({ range: 'bytes=0-0', referer: null });
  });

  it('stops without throwing when nobody listens for its errors', async () => {
    let refuse = false;
    const server = host({ refuse: () => refuse });
    stops.push(server.stop);
    const { download, refused } = torrent({ url: `${server.url}/file`, headers: {} });
    await download.attach();
    refuse = true;
    const closed = new Promise(resolve => download.once('close', resolve));
    download.files[0]!.select();
    await closed;
    expect(refused).toHaveLength(1);
    expect(download.destroyed).toBe(true);
  });

  it('stops attaching when it is fenced', async () => {
    const server = host({ slowProbe: 200 });
    stops.push(server.stop);
    const { download } = torrent({ url: `${server.url}/file`, headers: {} });
    const attaching = download.attach().catch(error => error);
    await new Promise(resolve => setTimeout(resolve, 20));
    download.pause();
    expect(((await attaching) as ErrorWithStatus).status).toBe('vpn_required');
  });

  it('asks again for a run whose host stops sending', async () => {
    let stall = true;
    const server = host({ stall: () => stall });
    stops.push(server.stop);
    const { download } = torrent({ url: `${server.url}/file`, headers: {} }, { stallMs: 50 });
    await download.attach();
    const done = until(download, 'done');
    download.files[0]!.select();
    await new Promise(resolve => setTimeout(resolve, 20));
    stall = false;
    await done;
    expect(download.progress).toBe(1);
  });
});

/** CP2.1: HLS multi-file layout in the one piece space (fake reader — no fetch in start). */
describe('HttpTorrent HLS multi-file layout', () => {
  const seg = (length: number) => ({
    url: new URL('https://cdn.example/seg.ts'),
    skip: 0,
    length,
    offset: 0,
  });
  const fakeHls = (layout: HlsLayout): HlsReader =>
    ({
      layout: async () => layout,
      read: async function* () {
        throw new Error('segment reads are CP2.2');
      },
    }) as unknown as HlsReader;

  function hlsDownload(options: {
    videoLength: number;
    subtitles?: Array<{ name: string; length: number }>;
    size?: number;
    bitfield?: Uint8Array;
  }) {
    const layout: HlsLayout = {
      segments: [seg(options.videoLength)],
      length: options.videoLength,
      subtitles: (options.subtitles ?? []).map(subtitle => ({
        name: subtitle.name,
        segments: [seg(subtitle.length)],
        length: subtitle.length,
      })),
    };
    const opened: Array<{
      pieceLength: number;
      length: number;
      files: Array<{ path: string; length: number; offset: number }>;
    }> = [];
    const download = new HttpTorrent({
      hash: 'C'.repeat(40),
      filename: 'Episode 01.ts',
      size: options.size ?? options.videoLength,
      path: dir,
      allowInternal: true,
      link: () => ({ url: 'https://cdn.example/master.m3u8', headers: {}, format: 'hls' }),
      onLinkRefused: () => undefined,
      hls: fakeHls(layout),
      ...(options.bitfield ? { bitfield: options.bitfield } : {}),
      openStore: (pieceLength, length, files) => {
        opened.push({ pieceLength, length, files });
        return new EncryptedChunkStore(pieceLength, {
          path: dir,
          files,
          length,
          encryptionKey: 'test-key',
          encryptionVersion: 2,
          filenameSalt: 'a'.repeat(64),
          contentSalt: 'b'.repeat(64),
        });
      },
    });
    return { download, opened };
  }

  /** Selections recorded while paused (private in TS, plain at runtime). */
  const selectionsOf = (download: HttpTorrent) =>
    (
      download as unknown as {
        selections: Array<{ from: number; to: number; priority: number }>;
      }
    ).selections;

  it('appends learned sidecars after the video at cumulative offsets', async () => {
    const P = HTTP_PIECE_LENGTH;
    const video = 2 * P + 100;
    const { download, opened } = hlsDownload({
      videoLength: video,
      subtitles: [
        { name: 'Episode 01.en.vtt', length: P },
        { name: 'Episode 01.es.vtt', length: 50 },
      ],
    });
    await download.attach();
    const total = video + P + 50;
    expect(download.length).toBe(total);
    expect(download.pieces).toHaveLength(4);
    expect(
      download.files.map(({ path, name, length, offset }) => ({ path, name, length, offset }))
    ).toEqual([
      { path: 'Episode 01.ts', name: 'Episode 01.ts', length: video, offset: 0 },
      { path: 'Episode 01.en.vtt', name: 'Episode 01.en.vtt', length: P, offset: video },
      { path: 'Episode 01.es.vtt', name: 'Episode 01.es.vtt', length: 50, offset: video + P },
    ]);
    expect(opened).toEqual([
      {
        pieceLength: P,
        length: total,
        files: [
          { path: 'Episode 01.ts', length: video, offset: 0 },
          { path: 'Episode 01.en.vtt', length: P, offset: video },
          { path: 'Episode 01.es.vtt', length: 50, offset: video + P },
        ],
      },
    ]);
    download.destroy();
  });

  it('selects only each file overlapping piece range', async () => {
    const P = HTTP_PIECE_LENGTH;
    const video = 2 * P + 100;
    const { download } = hlsDownload({
      videoLength: video,
      subtitles: [
        { name: 'Episode 01.en.vtt', length: P },
        { name: 'Episode 01.es.vtt', length: 50 },
      ],
    });
    await download.attach();
    download.pause();
    download.files[2]!.select();
    expect(selectionsOf(download).map(({ from, to }) => ({ from, to }))).toEqual([
      { from: 3, to: 3 },
    ]);
    download.files[2]!.deselect();
    expect(selectionsOf(download)).toEqual([]);
    download.files[0]!.select(1);
    download.files[1]!.select(2);
    expect(
      selectionsOf(download)
        .map(({ from, to, priority }) => ({ from, to, priority }))
        .sort((a, b) => b.priority - a.priority)
    ).toEqual([
      { from: 2, to: 3, priority: 2 },
      { from: 0, to: 2, priority: 1 },
    ]);
    download.destroy();
  });

  it('compares the provider size to the video length only', async () => {
    const P = HTTP_PIECE_LENGTH;
    const video = 2 * P + 100;
    const subtitles = [
      { name: 'Episode 01.en.vtt', length: P },
      { name: 'Episode 01.es.vtt', length: 50 },
    ];
    // Provider size covering the summed length (video + sidecars) is not the video's size.
    const wrong = hlsDownload({ videoLength: video, subtitles, size: video + P + 50 });
    const error = await wrong.download.attach().catch(error => error);
    expect(error.status).toBe('source_changed');
    // Provider size == video length attaches despite the summed length differing (test above
    // also pins this via the default size).
    const right = hlsDownload({ videoLength: video, subtitles });
    await right.download.attach();
    expect(right.download.length).toBe(video + P + 50);
    right.download.destroy();
  });

  it('preserves the bitfield prefix when sidecars grow the piece count across a byte', async () => {
    const P = HTTP_PIECE_LENGTH;
    const held = new PieceBitfield(8);
    held.set(0);
    held.set(7);
    const { download } = hlsDownload({
      videoLength: 8 * P,
      subtitles: [{ name: 'Episode 01.en.vtt', length: 100 }],
      bitfield: held.buffer,
    });
    await download.attach();
    expect(download.pieces).toHaveLength(9);
    expect([0, 7, 8].map(index => download.bitfield.get(index))).toEqual([true, true, false]);
    expect(download.pieces[0]).toBeNull();
    expect(download.pieces[7]).toBeNull();
    expect(download.pieces[8]).not.toBeNull();
    download.destroy();
  });

  it('copies the overlapping prefix of a bitfield whose length differs', () => {
    const held = new PieceBitfield(3);
    held.set(0);
    held.set(2);
    const grown = new PieceBitfield(11, held.buffer);
    expect([0, 1, 2, 10].map(index => grown.get(index))).toEqual([true, false, true, false]);
    const wide = new PieceBitfield(11);
    wide.set(0);
    wide.set(2);
    wide.set(10);
    const shrunk = new PieceBitfield(3, wide.buffer);
    expect([0, 1, 2].map(index => shrunk.get(index))).toEqual([true, false, true]);
  });

  it('lays out ten sidecars at cumulative offsets', async () => {
    const P = HTTP_PIECE_LENGTH;
    const video = 2 * P + 100;
    const languages = ['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'sv', 'no', 'da'];
    const { download, opened } = hlsDownload({
      videoLength: video,
      subtitles: languages.map(language => ({
        name: `Episode 01.${language}.vtt`,
        length: 100,
      })),
    });
    await download.attach();
    expect(download.files).toHaveLength(11);
    expect(download.files.map(file => file.offset)).toEqual([
      0,
      ...languages.map((_, index) => video + index * 100),
    ]);
    expect(download.length).toBe(video + 10 * 100);
    expect(download.pieces).toHaveLength(3);
    expect(opened[0]!.files).toHaveLength(11);
    expect(opened[0]!.length).toBe(download.length);
    download.destroy();
  });
});
