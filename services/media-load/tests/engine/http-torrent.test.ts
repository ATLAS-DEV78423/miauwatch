import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HttpLink } from '@miauwatch/service-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import EncryptedChunkStore from '../../src/chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
import type { HlsLayout, HlsReader, HlsSegment } from '../../src/engine/download/hls-source';
import { LinkRefusedError } from '../../src/engine/download/http-request';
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
    /** After the probe, range requests are answered with the whole file of this size (200). */
    wholeFileOf?: number;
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
      const asked = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
      // The probe never stalls, nor counts as asked
      if (asked && asked[0] !== 'bytes=0-0' && options.stall?.()) {
        const from = Number(asked[1]);
        const to = Math.min(Number(asked[2]), FILE.length - 1);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(FILE.slice(from, from + 16));
            },
          }),
          { status: 206, headers: { 'content-range': `bytes ${from}-${to}/${FILE.length}` } }
        );
      }
      if (options.wholeFileOf && request.headers.get('range') !== 'bytes=0-0') {
        const whole = FILE.slice(0, options.wholeFileOf);
        return new Response(whole, { headers: { 'content-length': String(whole.length) } });
      }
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

  it('gives its whole speed limit to the runs that receive something', async () => {
    let asked = 0;
    // The first run gets a few bytes, then nothing.
    const server = host({ stall: () => asked++ === 0 });
    stops.push(server.stop);
    const { download } = torrent({ url: `${server.url}/file`, headers: {} });
    await download.attach();
    download.throttleDownloadSpeed(8 * 1024 * 1024);
    const verified: number[] = [];
    const opening = new Promise<void>(resolve =>
      download.on('verified', index => verified.push(index as number) === 2 && resolve())
    );
    const startedAt = performance.now();
    download._select(2, 2, 2, undefined, true);
    await new Promise(resolve => setTimeout(resolve, 20));
    download.select(0, 1, 1);
    await opening;
    const took = performance.now() - startedAt;
    expect(verified.sort()).toEqual([0, 1]);
    expect(download.bitfield.get(2)).toBe(false);
    // 4 MB at 8 MB/s is 500 ms, less what it may catch up; half the limit would take a second.
    expect(took).toBeGreaterThan(200);
    expect(took).toBeLessThan(900);
    await new Promise<void>(resolve => download.destroy(() => resolve()));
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

  /** A host whose ranges from the start trickle, counting how many of those are open at once. */
  function trickling() {
    const state = { open: 0, most: 0, ranges: [] as string[], url: '' };
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const range = request.headers.get('range')!;
        state.ranges.push(range);
        const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!.map(Number) as number[];
        const last = Math.min(end!, FILE.length - 1);
        const headers = { 'content-range': `bytes ${start}-${last}/${FILE.length}` };
        if (start !== 0 || last === 0)
          return new Response(FILE.slice(start, last + 1), { status: 206, headers });
        state.most = Math.max(state.most, ++state.open);
        let offset = 0;
        let timer: ReturnType<typeof setInterval>;
        return new Response(
          new ReadableStream({
            start(controller) {
              timer = setInterval(() => {
                if (offset > last) {
                  clearInterval(timer);
                  state.open--;
                  return controller.close();
                }
                controller.enqueue(FILE.slice(offset, Math.min(last + 1, offset + 64 * 1024)));
                offset += 64 * 1024;
              }, 10);
            },
            cancel() {
              clearInterval(timer);
              state.open--;
            },
          }),
          { status: 206, headers }
        );
      },
    });
    stops.push(() => server.stop(true));
    state.url = `http://127.0.0.1:${server.port}/file`;
    return state;
  }

  it("gives a provider's only connection up to critical pieces, then resumes", async () => {
    const server = trickling();
    const { download } = torrent({ url: server.url, headers: {}, connections: 1 });
    await download.attach();
    download.select(0, 1);
    await new Promise(resolve => setTimeout(resolve, 30));
    const verified = until(download, 'verified');
    download.critical(2, 2);
    expect(await verified).toBe(2);
    expect(download.bitfield.get(1)).toBe(false);
    expect(server.ranges.at(-1)).toBe(`bytes=${2 * HTTP_PIECE_LENGTH}-${FILE.length - 1}`);
    // The background run is asked again, from its first missing piece, on the one connection.
    await until(download, 'done');
    expect(server.ranges.filter(range => range.startsWith('bytes=0-'))).toHaveLength(3);
    expect(server.most).toBe(1);
  });

  it('keeps the background run when the critical pieces are already stored', async () => {
    const server = trickling();
    const held = new PieceBitfield(3);
    held.set(2);
    const { download } = torrent(
      { url: server.url, headers: {}, connections: 1 },
      { bitfield: held.buffer }
    );
    await download.attach();
    const done = until(download, 'done');
    download.select(0, 1);
    await new Promise(resolve => setTimeout(resolve, 30));
    download.critical(2, 2);
    await done;
    // The probe and one uninterrupted run
    expect(server.ranges).toHaveLength(2);
  });

  it('fetches critical pieces on another connection by default, keeping the run', async () => {
    const server = trickling();
    const { download } = torrent({ url: server.url, headers: {} });
    await download.attach();
    download.select(0, 1);
    await new Promise(resolve => setTimeout(resolve, 30));
    const verified = until(download, 'verified');
    download.critical(2, 2);
    expect(await verified).toBe(2);
    await until(download, 'done');
    // The probe, the background run and the critical piece: nothing asked twice.
    expect(server.ranges).toHaveLength(3);
  });

  it('leaves the line to the pieces a reader waits for, without dropping them', async () => {
    const pieces = 24;
    const size = pieces * HTTP_PIECE_LENGTH;
    /** Bodies held back until let go, by their first piece. */
    const bodies = new Map<number, { ended: boolean; send: () => void }>();
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const [, start, end] = /^bytes=(\d+)-(\d+)$/
          .exec(request.headers.get('range')!)!
          .map(Number) as number[];
        const headers = { 'content-range': `bytes ${start}-${end}/${size}` };
        if (end === 0) return new Response(new Uint8Array(1), { status: 206, headers });
        const body = { ended: false, send: () => undefined as void };
        bodies.set(start! / HTTP_PIECE_LENGTH, body);
        return new Response(
          new ReadableStream({
            start(controller) {
              body.send = () => controller.enqueue(new Uint8Array(HTTP_PIECE_LENGTH));
            },
            cancel: () => void (body.ended = true),
          }),
          { status: 206, headers }
        );
      },
    });
    stops.push(() => server.stop(true));
    const { download } = torrent(
      { url: `http://127.0.0.1:${server.port}/file`, headers: {} },
      { size }
    );
    await download.attach();
    const settle = () => new Promise(resolve => setTimeout(resolve, 100));
    download.select(0, pieces - 2);
    await settle();
    expect([...bodies.keys()]).toEqual([0, 8, 16]);

    // Every connection is taken: the end replaces a background run, not the one read from
    download.critical(0, 1);
    download.critical(pieces - 1, pieces - 1);
    await settle();
    expect([...bodies.keys()]).toEqual([0, 8, 16, pieces - 1]);
    expect([bodies.get(0)!.ended, bodies.get(8)!.ended]).toEqual([false, true]);

    // One of the two arrives: its connection stays free for the other
    bodies.get(pieces - 1)!.send();
    await settle();
    expect(download.bitfield.get(pieces - 1)).toBe(true);
    expect(bodies.size).toBe(4);
    expect(bodies.get(8)!.ended).toBe(true);
    bodies.get(0)!.send();
    await settle();
    expect(download.bitfield.get(0)).toBe(true);
    // Nobody waits anymore: the background goes on
    expect(bodies.get(8)!.ended).toBe(false);
    await new Promise<void>(resolve => download.destroy(() => resolve()));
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

  it('takes a rounded size from the provider, but not another file', async () => {
    const link = (url: string) => ({ url: `${url}/file`, headers: {} });
    const rounded = host({ size: FILE.length - 1000 });
    stops.push(rounded.stop);
    const { download } = torrent(link(rounded.url));
    await download.attach();
    expect(download.length).toBe(FILE.length - 1000);

    const sample = host({ size: Math.floor(FILE.length / 3) });
    stops.push(sample.stop);
    const error = await torrent(link(sample.url))
      .download.attach()
      .catch(error => error);
    expect(error.status).toBe('source_changed');
  });

  it('refuses a file of another size than the one it has pieces of', async () => {
    const server = host({ size: FILE.length - 1 });
    stops.push(server.stop);
    const { download } = torrent(
      { url: `${server.url}/file`, headers: {} },
      { storedFiles: [{ path: 'Movie.mkv', length: FILE.length, offset: 0 }] }
    );
    const error = await download.attach().catch(error => error);
    expect(error.status).toBe('source_changed');
  });

  it('goes by the provider’s size when it has pieces of a file whose size is not known', async () => {
    const server = host({ size: FILE.length - 1 });
    stops.push(server.stop);
    const attach = (bitfield: Uint8Array) =>
      torrent({ url: `${server.url}/file`, headers: {} }, { bitfield }).download.attach();
    const error = await attach(Uint8Array.of(0x80)).catch(error => error);
    expect(error.status).toBe('source_changed');
    // No piece yet: the figure may be rounded
    await attach(new Uint8Array(1));
  });

  it('refuses a web page served in place of the video', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response('<!doctype html>', {
          headers: { 'content-type': 'text/html; charset=UTF-8' },
        }),
    });
    stops.push(() => server.stop(true));
    const { download } = torrent(
      { url: `http://127.0.0.1:${server.port}/file`, headers: {} },
      { size: 0 }
    );
    const error = await download.attach().catch(error => error);
    expect(error.message).toContain('web page');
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

  it('keeps a run alive while the store is slow to write, however long', async () => {
    const server = host();
    stops.push(server.stop);
    const { download } = torrent(
      { url: `${server.url}/file`, headers: {} },
      {
        stallMs: 50,
        openStore: (pieceLength, length) => {
          const store = new EncryptedChunkStore(pieceLength, {
            path: dir,
            files: [{ path: 'Episode 01.mp4', length, offset: 0 }],
            length,
            encryptionKey: 'test-key',
            encryptionVersion: 2,
            filenameSalt: 'a'.repeat(64),
            contentSalt: 'b'.repeat(64),
          });
          const put = store.put.bind(store);
          store.put = ((index, data, callback) =>
            setTimeout(() => put(index, data, callback), 100)) as typeof store.put;
          return store;
        },
      }
    );
    await download.attach();
    const done = until(download, 'done');
    download.files[0]!.select();
    await done;
    // One run for the whole file: the slow writes were not taken for a stalled host.
    expect(server.seen.map(request => request.range)).toEqual([
      'bytes=0-0',
      `bytes=0-${FILE.length - 1}`,
    ]);
  });

  it('stops scheduling once a run fails before its first wait', async () => {
    let link: HttpLink | undefined = {
      url: 'https://cdn.invalid/list.m3u8',
      headers: {},
      format: 'hls',
    };
    let reads = 0;
    const hls = {
      layout: async () => ({ length: FILE.length, segments: [], subtitles: [] }),
      read: () => {
        reads++;
        return (async function* () {})();
      },
    };
    const { download } = torrent(link, {
      link: () => link,
      hls: hls as unknown as HttpTorrentOptions['hls'],
    });
    await download.attach();
    link = undefined;
    const closed = new Promise(resolve => download.once('close', resolve));
    download.files[0]!.select();
    await closed;
    expect(download.destroyed).toBe(true);
    expect(reads).toBe(0);
  });

  it('refuses a whole-file answer of another size without storing it', async () => {
    const server = host({ wholeFileOf: FILE.length - 1 });
    stops.push(server.stop);
    const { download } = torrent({ url: `${server.url}/file`, headers: {} });
    await download.attach();
    const failed = until(download, 'error');
    download.files[0]!.select();
    expect(((await failed) as ErrorWithStatus).status).toBe('source_changed');
    expect(download.bitfield.get(0)).toBe(false);
  });

  it('fetches a reclaimed piece again', async () => {
    const server = host();
    stops.push(server.stop);
    const { download, store } = torrent({ url: `${server.url}/file`, headers: {} });
    await download.attach();
    const done = until(download, 'done');
    download.files[0]!.select();
    await done;
    const requests = server.seen.length;

    download._markUnverified(1);
    expect(download.done).toBe(false);
    expect(download.bitfield.get(1)).toBe(false);
    const refetched = until(download, 'done');
    download.select(1, 1);
    await refetched;

    expect(server.seen.length).toBe(requests + 1);
    expect(server.seen.at(-1)!.range).toBe(
      `bytes=${HTTP_PIECE_LENGTH}-${2 * HTTP_PIECE_LENGTH - 1}`
    );
    expect(
      Buffer.compare(
        await readPiece(store.value!, 1),
        Buffer.from(FILE.subarray(HTTP_PIECE_LENGTH, 2 * HTTP_PIECE_LENGTH))
      )
    ).toBe(0);
  });

  it('reports a deadline hit while resolving the host as a timeout', async () => {
    const { download } = torrent(
      { url: 'https://cdn.invalid/file', headers: {} },
      { allowInternal: false, resolve: () => new Promise(() => undefined) }
    );
    const error = await download.attach(AbortSignal.timeout(30)).catch(error => error);
    // The attacher turns this into `add_torrent_timeout`, as for a torrent.
    expect(error).toBeInstanceOf(DOMException);
    expect(error.name).toBe('TimeoutError');
  });

  it('reports the refused link, not a newer one sent while its run was out', async () => {
    let refuse = false;
    const server = host({ refuse: () => refuse });
    stops.push(server.stop);
    const old: HttpLink = { url: `${server.url}/old`, headers: {} };
    const fresh: HttpLink = { url: `${server.url}/fresh`, headers: {} };
    let current: HttpLink | undefined = old;
    const refusedLinks: HttpLink[] = [];
    const { download } = torrent(old, {
      link: () => current,
      // As the attacher does: forget the link only if it is still the one refused.
      onLinkRefused: refused => {
        refusedLinks.push(refused);
        if (current === refused) current = undefined;
      },
    });
    await download.attach();
    refuse = true;
    const failed = until(download, 'error');
    download.files[0]!.select();
    // The run has taken the old link; the host sends a new one before the refusal comes back.
    await Promise.resolve();
    await Promise.resolve();
    current = fresh;
    await failed;
    expect(refusedLinks).toEqual([old]);
    expect(current).toBe(fresh);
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
    storedFiles?: Array<{ path: string; length: number; offset: number }>;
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
      storedFiles: options.storedFiles,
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
    return { download, opened, layout };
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
    // Near enough to the summed length (video + sidecars), but not to the video's.
    const wrong = hlsDownload({ videoLength: video, subtitles, size: 5 * P });
    const error = await wrong.download.attach().catch(error => error);
    expect(error.status).toBe('source_changed');
    // Provider size == video length attaches despite the summed length differing (test above
    // also pins this via the default size).
    const right = hlsDownload({ videoLength: video, subtitles });
    await right.download.attach();
    expect(right.download.length).toBe(video + P + 50);
    right.download.destroy();
  });

  it('does not raise source_changed on a second start with renditions, but catches a genuine change', async () => {
    const P = HTTP_PIECE_LENGTH;
    const video = 2 * P + 100;
    const { download, layout } = hlsDownload({
      videoLength: video,
      subtitles: [{ name: 'Episode 01.en.vtt', length: P }],
    });
    await download.attach();
    // Second start: the provider size must still be compared to the video length alone,
    // not to the summed total (video + sidecars) stored by the first start.
    await download.attach();
    expect(download.length).toBe(video + P);
    layout.length = video + 1;
    const error = await download.attach().catch(error => error);
    expect(error.status).toBe('source_changed');
    download.destroy();
  });

  it('keeps saved offsets and invalidates only the extended partial piece', async () => {
    const videoLength = HTTP_PIECE_LENGTH + 100;
    const { download } = hlsDownload({
      videoLength,
      bitfield: new Uint8Array([0xc0]),
      storedFiles: [
        { path: 'Episode 01.ts', length: videoLength, offset: 0 },
        { path: 'Episode 01.es.vtt', length: 20, offset: videoLength },
      ],
      subtitles: [
        { name: 'Episode 01.en.vtt', length: 10 },
        { name: 'Episode 01.es.vtt', length: 20 },
      ],
    });
    await download.attach();
    expect(download.files.map(file => file.path)).toEqual([
      'Episode 01.ts',
      'Episode 01.es.vtt',
      'Episode 01.en.vtt',
    ]);
    expect(download.bitfield.get(0)).toBe(true);
    expect(download.bitfield.get(1)).toBe(false);
    expect(download.pieces[1]).not.toBeNull();
    download.destroy();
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

/** CP2.2: fetchRun range dispatch across file boundaries (fake reader serving segment bytes). */
describe('HttpTorrent HLS range dispatch', () => {
  const P = HTTP_PIECE_LENGTH;
  const bytes = (length: number, seed: number) =>
    new Uint8Array(length).map((_, index) => (index * 31 + seed) % 251);
  const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };

  // Video 2P+100 in two segments; en sidecar P in two segments; es sidecar 50.
  // Piece 2 spans the video tail and the en head; piece 3 the en tail and es.
  const videoA = bytes(P + 500, 7);
  const videoB = bytes(P - 400, 71);
  const enA = bytes(600, 13);
  const enB = bytes(P - 600, 97);
  const es = bytes(50, 171);
  const whole = concatBytes(videoA, videoB, enA, enB, es);
  const pieceBytes = (index: number) =>
    whole.slice(index * P, Math.min(whole.length, (index + 1) * P));

  interface Seen {
    paths: string[];
    start: number;
    end: number;
  }

  function dispatchDownload(
    options: { refuseSubtitles?: boolean; failSubtitlesOnce?: boolean } = {}
  ) {
    const bodies = new Map([
      ['/v/a.ts', videoA],
      ['/v/b.ts', videoB],
      ['/subs/en0.vtt', enA],
      ['/subs/en1.vtt', enB],
      ['/subs/es0.vtt', es],
    ]);
    const segmentList = (parts: Array<[string, Uint8Array]>): HlsSegment[] => {
      let offset = 0;
      return parts.map(([path, data]) => {
        const segment = {
          url: new URL(`https://cdn.example${path}`),
          skip: 0,
          length: data.length,
          offset,
        };
        offset += data.length;
        return segment;
      });
    };
    const videoSegments = segmentList([
      ['/v/a.ts', videoA],
      ['/v/b.ts', videoB],
    ]);
    const enSegments = segmentList([
      ['/subs/en0.vtt', enA],
      ['/subs/en1.vtt', enB],
    ]);
    const esSegments = segmentList([['/subs/es0.vtt', es]]);
    const layout: HlsLayout = {
      segments: videoSegments,
      length: videoA.length + videoB.length,
      subtitles: [
        { name: 'Episode 01.en.vtt', segments: enSegments, length: enA.length + enB.length },
        { name: 'Episode 01.es.vtt', segments: esSegments, length: es.length },
      ],
    };
    const calls: Seen[] = [];
    let failedOnce = false;
    const reader = {
      layout: async () => layout,
      forget: () => {},
      // The video span goes through `read` (which interleaves audio renditions when the layout
      // has them; this one has none, so it reads the video's segments) and each sidecar span
      // through `readSegments`. A video read past the video's end fails fast and visibly.
      read: (
        whole: HlsLayout,
        link: HttpLink,
        start: number,
        end: number
      ): AsyncGenerator<Uint8Array> => {
        if (end >= whole.length) throw new LinkRefusedError('video read past the video');
        return reader.readSegments(whole.segments, link, start, end);
      },
      readSegments: async function* (
        segments: HlsSegment[],
        _link: HttpLink,
        start: number,
        end: number
      ): AsyncGenerator<Uint8Array> {
        calls.push({ paths: segments.map(segment => segment.url.pathname), start, end });
        const overlapped = segments.filter(
          segment => segment.offset + segment.length - 1 >= start && segment.offset <= end
        );
        const touchesSubtitles = overlapped.some(segment =>
          segment.url.pathname.startsWith('/subs/')
        );
        if (touchesSubtitles && options.refuseSubtitles)
          throw new LinkRefusedError('The http source’s host refused the link (403)');
        if (touchesSubtitles && options.failSubtitlesOnce && !failedOnce) {
          failedOnce = true;
          throw new Error('subtitle segment down');
        }
        for (const segment of overlapped) {
          const data = bodies.get(segment.url.pathname)!;
          const from = Math.max(start, segment.offset) - segment.offset;
          const to = Math.min(end, segment.offset + segment.length - 1) - segment.offset;
          yield data.slice(from, to + 1);
        }
      },
    } as unknown as HlsReader;
    const refused: number[] = [];
    const store = { value: null as EncryptedChunkStore | null };
    const download = new HttpTorrent({
      hash: 'D'.repeat(40),
      filename: 'Episode 01.ts',
      size: layout.length,
      path: dir,
      allowInternal: true,
      link: () => ({ url: 'https://cdn.example/master.m3u8', headers: {}, format: 'hls' }),
      onLinkRefused: () => {
        refused.push(1);
      },
      hls: reader,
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
    });
    return { download, calls, refused, store };
  }

  /** Resolves with the index of the next verified piece equal to `wanted`. */
  const verifiedPiece = (download: HttpTorrent, wanted: number) =>
    new Promise<number>((resolve, reject) => {
      download.on('verified', (index: unknown) => {
        if (index === wanted) resolve(wanted);
      });
      download.once('error', reject);
    });

  it('assembles the boundary piece byte-exactly from the video tail and the first sidecar', async () => {
    const { download, calls, store } = dispatchDownload();
    await download.attach();
    download.files[0]!.select();
    await verifiedPiece(download, 2);

    expect(new Uint8Array(await readPiece(store.value!, 2))).toEqual(pieceBytes(2));
    expect(new Uint8Array(await readPiece(store.value!, 0))).toEqual(pieceBytes(0));
    // One run for pieces 0-2: the video span, then the en span rebased within its file.
    expect(calls).toEqual([
      { paths: ['/v/a.ts', '/v/b.ts'], start: 0, end: 2 * P + 99 },
      { paths: ['/subs/en0.vtt', '/subs/en1.vtt'], start: 0, end: P - 101 },
    ]);
    download.destroy();
  });

  it('fetches just the overlapping pieces for a sidecar-only claim', async () => {
    const { download, calls, store } = dispatchDownload();
    await download.attach();
    download.files[2]!.select();
    await verifiedPiece(download, 3);

    expect(new Uint8Array(await readPiece(store.value!, 3))).toEqual(pieceBytes(3));
    expect([0, 1, 2, 3].map(index => download.bitfield.get(index))).toEqual([
      false,
      false,
      false,
      true,
    ]);
    // Piece 3 overlaps the en tail and all of es: nothing of the video is read.
    expect(calls).toEqual([
      { paths: ['/subs/en0.vtt', '/subs/en1.vtt'], start: P - 100, end: P - 1 },
      { paths: ['/subs/es0.vtt'], start: 0, end: 49 },
    ]);
    download.destroy();
  });

  it('reports source_link_expired when a subtitle segment is refused', async () => {
    const { download, refused } = dispatchDownload({ refuseSubtitles: true });
    await download.attach();
    const failed = until(download, 'error');
    download.files[2]!.select();
    expect(((await failed) as ErrorWithStatus).status).toBe('source_link_expired');
    expect(refused).toHaveLength(1);
    expect(download.destroyed).toBe(true);
  });

  it('retries a transient subtitle segment failure through the existing machinery', async () => {
    const { download, calls, store } = dispatchDownload({ failSubtitlesOnce: true });
    await download.attach();
    download.files[2]!.select();
    await verifiedPiece(download, 3);

    expect(new Uint8Array(await readPiece(store.value!, 3))).toEqual(pieceBytes(3));
    // en span attempted (failed), then the run retried: en span again, then es.
    expect(calls.map(call => call.paths[0])).toEqual([
      '/subs/en0.vtt',
      '/subs/en0.vtt',
      '/subs/es0.vtt',
    ]);
    download.destroy();
  });
});
