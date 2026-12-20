import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HttpLink } from '@miauwatch/service-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import EncryptedChunkStore from '../../src/chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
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
      if (options.stall?.() && request.headers.get('range') !== 'bytes=0-0')
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(16));
            },
          }),
          { status: 206, headers: { 'content-range': `bytes 0-15/${FILE.length}` } }
        );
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
    openStore: (pieceLength, length) =>
      (store.value = new EncryptedChunkStore(pieceLength, {
        path: dir,
        files: [{ path: 'Episode 01.mp4', length, offset: 0 }],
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
      layout: async () => ({ length: FILE.length, segments: [] }),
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
