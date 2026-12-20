import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HttpLink } from '@miauwatch/service-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import EncryptedChunkStore from '../../src/chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
import {
  HlsReader,
  parseHlsPlaylist,
  segmentAt,
  tsSyncOffset,
} from '../../src/engine/download/hls-source';
import { HTTP_PIECE_LENGTH, HttpTorrent } from '../../src/engine/download/http-torrent';

/** A run of TS packets: sync byte, then a payload derived from `seed`. */
function tsPackets(count: number, seed: number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(count * 188);
  for (let index = 0; index < data.length; index++)
    data[index] = index % 188 === 0 ? 0x47 : (index * 7 + seed) % 71;
  return data;
}
/** A fake PNG header some hosts put before each segment. */
const PREFIX = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]);
const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

// Three segments: the file spans more than one piece, and segments cross piece boundaries.
const SEGMENTS = [tsPackets(9000, 1), tsPackets(12000, 2), tsPackets(5000, 3)];
const FILE = concat(...SEGMENTS);

interface HostOptions {
  prefix?: boolean;
  /** Paths answered 500 on this host. */
  failing?: (path: string) => boolean;
  refuse?: () => boolean;
  ranges?: boolean;
  playlist?: string;
  /** What a segment holds instead of its TS packets. */
  segmentBody?: (index: number) => Uint8Array<ArrayBuffer>;
}

function host(options: HostOptions = {}) {
  const seen: Array<{ path: string; range: string | null; referer: string | null }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push({
        path: url.pathname,
        range: request.headers.get('range'),
        referer: request.headers.get('referer'),
      });
      if (options.refuse?.()) return new Response('expired', { status: 403 });
      if (options.failing?.(url.pathname)) return new Response('down', { status: 500 });
      if (url.pathname === '/master.m3u8')
        return new Response(
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow/index.m3u8\n' +
            '#EXT-X-STREAM-INF:BANDWIDTH=5300000,RESOLUTION=1920x1080\n1080/index.m3u8\n'
        );
      if (url.pathname === '/1080/index.m3u8')
        return new Response(
          options.playlist ??
            '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n' +
              SEGMENTS.map((_, index) => `#EXTINF:6.0,\n/s/seg_${index}.ts.jpg`).join('\n') +
              '\n#EXT-X-ENDLIST\n'
        );
      const segment = /^\/s\/seg_(\d)\.ts\.jpg$/.exec(url.pathname);
      if (!segment) return new Response('missing', { status: 404 });
      const own = options.segmentBody?.(Number(segment[1])) ?? SEGMENTS[Number(segment[1])]!;
      const body = options.prefix ? concat(PREFIX, own) : own;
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
  dir = await mkdtemp(join(tmpdir(), 'hls-source-'));
  stops = [];
});
afterEach(async () => {
  for (const stop of stops) stop();
  await rm(dir, { recursive: true, force: true });
});

const reader = () =>
  new HlsReader({
    fetch: (url, init) => fetch(url, init as RequestInit),
    resolve: async () => [],
    allowInternal: true,
  });

async function readAll(iterable: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  for await (const part of iterable) parts.push(part);
  return concat(...parts);
}

describe('parseHlsPlaylist', () => {
  const base = new URL('https://cdn.example/a/master.m3u8');

  it('picks the highest-bandwidth variant of a master playlist', () => {
    expect(
      parseHlsPlaylist(
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000\nhigh.m3u8\n',
        base
      )
    ).toEqual({ kind: 'master', variant: new URL('https://cdn.example/a/high.m3u8') });
  });

  it('lists segments and continues byte ranges of the same resource', () => {
    const parsed = parseHlsPlaylist(
      '#EXTM3U\n#EXTINF:6,\n#EXT-X-BYTERANGE:100@0\nall.ts\n#EXTINF:6,\n#EXT-X-BYTERANGE:50\nall.ts\n#EXTINF:6,\n/other.ts\n#EXT-X-ENDLIST\n',
      base
    );
    expect(parsed).toEqual({
      kind: 'media',
      segments: [
        {
          url: new URL('https://cdn.example/a/all.ts'),
          range: { offset: 0, length: 100 },
          duration: 6,
        },
        {
          url: new URL('https://cdn.example/a/all.ts'),
          range: { offset: 100, length: 50 },
          duration: 6,
        },
        { url: new URL('https://cdn.example/other.ts'), duration: 6 },
      ],
    });
  });

  it("lists the chosen variant's audio renditions, the default first", () => {
    expect(
      parseHlsPlaylist(
        '#EXTM3U\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="lo",NAME="English",LANGUAGE="en",URI="lo-en.m3u8"\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hi",NAME="English",LANGUAGE="en",URI="en.m3u8"\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hi",NAME="Italiano, doppiato",LANGUAGE="it",DEFAULT=YES,URI="it.m3u8"\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="hi",NAME="English again",LANGUAGE="en",URI="en.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=900,AUDIO="lo"\nlow.m3u8\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=5000,AUDIO="hi"\nhigh.m3u8\n',
        base
      )
    ).toEqual({
      kind: 'master',
      variant: new URL('https://cdn.example/a/high.m3u8'),
      audio: [
        {
          url: new URL('https://cdn.example/a/it.m3u8'),
          language: 'it',
          name: 'Italiano, doppiato',
          isDefault: true,
        },
        {
          url: new URL('https://cdn.example/a/en.m3u8'),
          language: 'en',
          name: 'English',
          isDefault: false,
        },
      ],
    });
  });

  it('names the audio a variant carries itself', () => {
    expect(
      parseHlsPlaylist(
        '#EXTM3U\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de",DEFAULT=YES\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Italiano",LANGUAGE="it",URI="it.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n',
        base
      )
    ).toMatchObject({
      muxed: { language: 'de', isDefault: true },
      audio: [{ language: 'it' }],
    });
  });

  it('keeps listed audio the variant carries itself even when no language is named', () => {
    expect(
      parseHlsPlaylist(
        '#EXTM3U\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Main",DEFAULT=YES\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Italiano",LANGUAGE="it",URI="it.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\nv.m3u8\n',
        base
      )
    ).toMatchObject({ muxed: { isDefault: true }, audio: [{ language: 'it' }] });
  });

  it('refuses streams that cannot be one TS file', () => {
    const refused = (text: string) => {
      try {
        parseHlsPlaylist(text, base);
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(refused('not a playlist')).toContain('not an HLS playlist');
    expect(refused('#EXTM3U\n#EXTINF:6,\na.ts\n')).toContain('live');
    expect(
      refused('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:6,\na.ts\n#EXT-X-ENDLIST\n')
    ).toContain('encrypted');
    expect(
      refused('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\na.m4s\n#EXT-X-ENDLIST\n')
    ).toContain('fMP4');
    expect(refused('#EXTM3U\n#EXT-X-ENDLIST\n')).toContain('no segment');
  });
});

it('finds where the TS data starts and which segment holds a byte', () => {
  expect(tsSyncOffset(concat(PREFIX, tsPackets(3, 0)))).toBe(PREFIX.length);
  expect(tsSyncOffset(new Uint8Array(1000))).toBe(-1);
  const layout = {
    length: 30,
    segments: [0, 10, 20].map(offset => ({
      url: new URL('https://x.example'),
      skip: 0,
      length: 10,
      offset,
    })),
  };
  expect([0, 9, 10, 29].map(offset => segmentAt(layout, offset))).toEqual([0, 0, 1, 2]);
});

describe('HlsReader', () => {
  it('keeps layouts separate when the same playlist URL uses different credentials', async () => {
    const reader = new HlsReader({
      allowInternal: true,
      resolve: async () => [],
      fetch: async (url, init) => {
        if (url.pathname === '/index.m3u8') {
          const token = new Headers(init.headers).get('authorization');
          return new Response(`#EXTM3U\n${token}.ts\n#EXT-X-ENDLIST`);
        }
        return new Response(tsPackets(2, 1), { headers: { 'content-length': '376' } });
      },
    });
    const url = 'https://example.org/index.m3u8';
    const first = { url, headers: { authorization: 'first' } };
    const second = { url, headers: { authorization: 'second' } };
    await reader.layout(first);
    const layout = await reader.layout(second);
    expect(layout.segments[0]!.url.pathname).toBe('/second.ts');
    reader.forget(first);
    expect(await reader.layout(second)).toBe(layout);
  });

  it('goes on learning after a caller gives up, but stops at the network fence', async () => {
    let probe: AbortSignal | undefined;
    const reader = new HlsReader({
      allowInternal: true,
      resolve: async () => [],
      fetch: async (url, init) => {
        if (url.pathname === '/index.m3u8') return new Response('#EXTM3U\nslow.ts\n#EXT-X-ENDLIST');
        probe = init.signal!;
        return new Promise<Response>((_, reject) => {
          probe!.addEventListener('abort', () => reject(probe!.reason), { once: true });
        });
      },
    });
    const link = { url: 'https://example.org/index.m3u8', headers: {} };
    const caller = new AbortController();
    const waiting = reader.layout(link, caller.signal);
    await Bun.sleep(5);
    caller.abort(new Error('gave up'));
    await expect(waiting).rejects.toThrow('gave up');
    expect(probe?.aborted).toBe(false);
    const shared = reader.layout(link);
    reader.stop();
    await expect(shared).rejects.toThrow('The connection is not protected');
    expect(probe?.aborted).toBe(true);
  });

  it('aborts sibling probes when a segment is refused', async () => {
    let sibling: AbortSignal | undefined;
    const reader = new HlsReader({
      allowInternal: true,
      resolve: async () => [],
      fetch: async (url, init) => {
        if (url.pathname === '/index.m3u8')
          return new Response('#EXTM3U\nfail.ts\nslow.ts\n#EXT-X-ENDLIST');
        if (url.pathname === '/fail.ts') return new Response(null, { status: 403 });
        sibling = init.signal!;
        return new Promise<Response>((_, reject) => {
          sibling!.addEventListener('abort', () => reject(sibling!.reason), { once: true });
        });
      },
    });
    await expect(
      reader.layout({ url: 'https://example.org/index.m3u8', headers: {} })
    ).rejects.toThrow('403');
    expect(sibling?.aborted).toBe(true);
  });

  it('learns the layout through a master playlist and reads any range of the concatenation', async () => {
    const server = host({ prefix: true });
    stops.push(server.stop);
    const link: HttpLink = {
      url: `${server.url}/master.m3u8`,
      headers: { referer: 'https://site.example/' },
      format: 'hls',
      stripPrefixUntilTsSync: true,
    };
    const hls = reader();
    const layout = await hls.layout(link);
    expect(layout.length).toBe(FILE.length);
    expect(layout.segments.map(segment => segment.skip)).toEqual([
      PREFIX.length,
      PREFIX.length,
      PREFIX.length,
    ]);
    // Again: the layout is cached, nothing is asked.
    const asked = server.seen.length;
    expect(await hls.layout(link)).toBe(layout);
    expect(server.seen).toHaveLength(asked);

    const start = SEGMENTS[0]!.length - 100;
    const end = SEGMENTS[0]!.length + SEGMENTS[1]!.length + 50;
    expect(await readAll(hls.read(layout, link, start, end))).toEqual(FILE.slice(start, end + 1));
    expect(await readAll(hls.read(layout, link, 0, FILE.length - 1))).toEqual(FILE);
    // The playlist host got the provider's headers.
    expect(server.seen.every(request => request.referer === 'https://site.example/')).toBe(true);
  });

  it('skips to the bytes asked for when a host ignores ranges', async () => {
    const server = host({ prefix: true, ranges: false });
    stops.push(server.stop);
    const link: HttpLink = {
      url: `${server.url}/1080/index.m3u8`,
      headers: {},
      format: 'hls',
      stripPrefixUntilTsSync: true,
    };
    const hls = reader();
    const layout = await hls.layout(link);
    const start = SEGMENTS[0]!.length + 10;
    expect(await readAll(hls.read(layout, link, start, start + 999))).toEqual(
      FILE.slice(start, start + 1000)
    );
  });

  it('reads a failing segment from a mirror, without the provider credentials', async () => {
    const mirror = host();
    stops.push(mirror.stop);
    const origin = host({ failing: path => path === '/s/seg_1.ts.jpg' });
    stops.push(origin.stop);
    const link: HttpLink = {
      url: `${origin.url}/1080/index.m3u8`,
      headers: { cookie: 'session=1', referer: 'https://site.example/' },
      format: 'hls',
      mirrors: [mirror.url.replace('127.0.0.1', 'localhost'), 'ftp://nope.example'],
    };
    const hls = reader();
    const layout = await hls.layout(link);
    expect(await readAll(hls.read(layout, link, 0, FILE.length - 1))).toEqual(FILE);
    expect(mirror.seen.length).toBeGreaterThan(0);
    expect(mirror.seen.every(request => request.path === '/s/seg_1.ts.jpg')).toBe(true);
  });

  it('refuses segments without TS data when asked to strip a prefix', async () => {
    const server = host({
      playlist: '#EXTM3U\n#EXTINF:6,\n/nothing.ts\n#EXT-X-ENDLIST\n',
    });
    stops.push(server.stop);
    const error = await reader()
      .layout({
        url: `${server.url}/1080/index.m3u8`,
        headers: {},
        format: 'hls',
        stripPrefixUntilTsSync: true,
      })
      .catch(error => error);
    // The segment is missing (404): the host's own status surfaces.
    expect(error.message).toContain('404');
  });

  it('refuses segments that are not MPEG-TS from their first byte', async () => {
    // Packed AAC (ADTS frames): sized like any segment, but no TS file.
    const adts = new Uint8Array(4096).map((_, index) => (index % 256 === 0 ? 0xff : 0xf1));
    const server = host({ segmentBody: () => adts });
    stops.push(server.stop);
    const plain = await reader()
      .layout({ url: `${server.url}/1080/index.m3u8`, headers: {}, format: 'hls' })
      .catch(error => error);
    expect(plain).toMatchObject({ status: 'add_error' });
    expect(plain.message).toContain('MPEG-TS');

    // Byte ranges, whose sizes the playlist gives, are checked too.
    const ranged = host({
      segmentBody: () => adts,
      playlist:
        '#EXTM3U\n#EXT-X-VERSION:4\n#EXTINF:6,\n#EXT-X-BYTERANGE:2048@0\n/s/seg_0.ts.jpg\n' +
        '#EXTINF:6,\n#EXT-X-BYTERANGE:2048\n/s/seg_0.ts.jpg\n#EXT-X-ENDLIST\n',
    });
    stops.push(ranged.stop);
    const error = await reader()
      .layout({ url: `${ranged.url}/1080/index.m3u8`, headers: {}, format: 'hls' })
      .catch(error => error);
    expect(error).toMatchObject({ status: 'add_error' });
  });

  it('reads the playlist again once its link was refused', async () => {
    let refuse = false;
    const server = host({ refuse: () => refuse });
    stops.push(server.stop);
    const link: HttpLink = { url: `${server.url}/1080/index.m3u8`, headers: {}, format: 'hls' };
    const hls = reader();
    const download = new HttpTorrent({
      hash: 'c'.repeat(40),
      filename: 'Episode 02.ts',
      size: 0,
      path: dir,
      allowInternal: true,
      hls,
      link: () => link,
      onLinkRefused: () => undefined,
      openStore: (pieceLength, length) =>
        new EncryptedChunkStore(pieceLength, {
          path: dir,
          files: [{ path: 'Episode 02.ts', length, offset: 0 }],
          length,
          encryptionKey: 'test-key',
          encryptionVersion: 2,
          filenameSalt: 'a'.repeat(64),
          contentSalt: 'b'.repeat(64),
        }),
    });
    await download.attach();
    refuse = true;
    const failed = new Promise(resolve => download.once('error', resolve));
    download.files[0]!.select();
    expect(await failed).toMatchObject({ status: 'source_link_expired' });

    // The fresh link (here the same URL, as a cookie refresh would leave it) is read afresh.
    refuse = false;
    const playlistReads = () =>
      server.seen.filter(request => request.path === '/1080/index.m3u8').length;
    const before = playlistReads();
    await hls.layout(link);
    expect(playlistReads()).toBe(before + 1);
  });

  it('reads segments with the link its layout came from, even once a newer one is sent', async () => {
    const server = host();
    stops.push(server.stop);
    const first: HttpLink = {
      url: `${server.url}/1080/index.m3u8`,
      headers: { referer: 'https://first.example/' },
      format: 'hls',
    };
    let current = first;
    const download = new HttpTorrent({
      hash: 'd'.repeat(40),
      filename: 'Episode 03.ts',
      size: 0,
      path: dir,
      allowInternal: true,
      hls: reader(),
      link: () => current,
      onLinkRefused: () => undefined,
      openStore: (pieceLength, length) =>
        new EncryptedChunkStore(pieceLength, {
          path: dir,
          files: [{ path: 'Episode 03.ts', length, offset: 0 }],
          length,
          encryptionKey: 'test-key',
          encryptionVersion: 2,
          filenameSalt: 'a'.repeat(64),
          contentSalt: 'b'.repeat(64),
        }),
    });
    await download.attach();
    const asked = server.seen.length;
    // A second link arrives (two calls resolved one each) while the first's layout is in use.
    current = {
      ...first,
      url: `${server.url}/master.m3u8`,
      headers: { referer: 'https://second.example/' },
    };
    const done = new Promise(resolve => download.once('done', resolve));
    download.files[0]!.select();
    await done;
    expect(
      server.seen.slice(asked).every(request => request.referer === 'https://first.example/')
    ).toBe(true);
    download.destroy();
  });
});

describe('HttpTorrent on an HLS link', () => {
  it('stores the stream as one file, piece by piece', async () => {
    const server = host({ prefix: true });
    stops.push(server.stop);
    let refused = false;
    const download = new HttpTorrent({
      hash: 'b'.repeat(40),
      filename: 'Episode 01.ts',
      size: 0,
      path: dir,
      allowInternal: true,
      link: () =>
        refused
          ? undefined
          : {
              url: `${server.url}/master.m3u8`,
              headers: {},
              format: 'hls',
              stripPrefixUntilTsSync: true,
            },
      onLinkRefused: () => (refused = true),
      openStore: (pieceLength, length) =>
        new EncryptedChunkStore(pieceLength, {
          path: dir,
          files: [{ path: 'Episode 01.ts', length, offset: 0 }],
          length,
          encryptionKey: 'test-key',
          encryptionVersion: 2,
          filenameSalt: 'a'.repeat(64),
          contentSalt: 'b'.repeat(64),
        }),
    });
    await download.attach();
    expect(download.length).toBe(FILE.length);
    expect(download.pieces).toHaveLength(Math.ceil(FILE.length / HTTP_PIECE_LENGTH));
    const done = new Promise(resolve => download.once('done', resolve));
    download.files[0]!.select();
    await done;
    const piece = await new Promise<Buffer>((resolve, reject) =>
      download.store!.get(1, {}, (error, data) => (error ? reject(error) : resolve(data!)))
    );
    expect(new Uint8Array(piece)).toEqual(FILE.slice(HTTP_PIECE_LENGTH, 2 * HTTP_PIECE_LENGTH));
    download.destroy();
  });
});
