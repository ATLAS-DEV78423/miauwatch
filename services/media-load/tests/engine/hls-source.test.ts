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
import { LinkRefusedError } from '../../src/engine/download/http-request';
import { HTTP_PIECE_LENGTH, HttpTorrent } from '../../src/engine/download/http-torrent';
import { ErrorWithStatus } from '../../src/lib/errors';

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

interface SubsRoutes {
  master: string | ((base: string) => string);
  playlists?: Record<string, string>;
  segments?: Record<string, Uint8Array<ArrayBuffer>>;
  failing?: (path: string) => boolean;
  refusing?: (path: string) => boolean;
  noLength?: (path: string) => boolean;
}

function subsHost(routes: SubsRoutes) {
  const seen: string[] = [];
  const video = tsPackets(20, 1);
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push(url.pathname);
      if (routes.refusing?.(url.pathname)) return new Response('expired', { status: 401 });
      if (routes.failing?.(url.pathname)) return new Response('down', { status: 500 });
      if (url.pathname === '/master.m3u8')
        return new Response(
          typeof routes.master === 'function' ? routes.master(url.origin) : routes.master
        );
      if (url.pathname === '/1080/index.m3u8')
        return new Response('#EXTM3U\n#EXTINF:6,\n/v/seg.ts\n#EXT-X-ENDLIST\n');
      if (url.pathname === '/v/seg.ts') {
        const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
        if (!range)
          return new Response(video, { headers: { 'content-length': String(video.length) } });
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), video.length - 1);
        return new Response(video.slice(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${video.length}` },
        });
      }
      const playlist = routes.playlists?.[url.pathname];
      if (playlist !== undefined) return new Response(playlist);
      const body = routes.segments?.[url.pathname];
      if (body !== undefined) {
        if (routes.noLength?.(url.pathname)) {
          // Unknown total (`*`): the sizings see no length to learn, as with a chunked reply.
          const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
          const start = range ? Number(range[1]) : 0;
          const end = range ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
          return new Response(body.slice(start, end + 1), {
            status: 206,
            headers: { 'content-range': `bytes ${start}-${end}/*` },
          });
        }
        const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
        if (!range)
          return new Response(body, { headers: { 'content-length': String(body.length) } });
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), body.length - 1);
        return new Response(body.slice(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${body.length}` },
        });
      }
      return new Response('missing', { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

const enc = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
const subLine = (attrs: string) => `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",${attrs}`;
const masterWith = (media: string[], subsAttr = ',SUBTITLES="subs"') =>
  '#EXTM3U\n' +
  media.join('\n') +
  `\n#EXT-X-STREAM-INF:BANDWIDTH=5000${subsAttr}\n1080/index.m3u8\n`;
const subPlaylist = (segments: string[], extra = '') =>
  '#EXTM3U\n#EXT-X-VERSION:3\n' +
  extra +
  segments.map(segment => `#EXTINF:2,\n${segment}\n`).join('') +
  '#EXT-X-ENDLIST\n';
const subsLink = (url: string): HttpLink => ({
  url: `${url}/master.m3u8`,
  headers: {},
  format: 'hls',
  stripPrefixUntilTsSync: true,
});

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

const readerWithFetch = (fetchImpl: (url: URL, init: RequestInit) => Promise<Response>) =>
  new HlsReader({
    fetch: (url, init) => fetchImpl(url, init as RequestInit),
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
    ).toEqual({
      kind: 'master',
      variant: new URL('https://cdn.example/a/high.m3u8'),
      subtitles: [],
    });
  });

  it('captures the chosen variant subtitle renditions with resolved URIs', () => {
    expect(
      parseHlsPlaylist(
        '#EXTM3U\n' +
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="subs/en.m3u8"\n' +
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="es",NAME="Spanish, European",FORCED=YES,URI="/subs/es.m3u8"\n' +
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",URI="subs/und.m3u8"\n' +
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="fr",NAME="No URI"\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="subs",URI="audio.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=5000,SUBTITLES="subs"\nhigh.m3u8\n',
        base
      )
    ).toEqual({
      kind: 'master',
      variant: new URL('https://cdn.example/a/high.m3u8'),
      subtitles: [
        {
          groupId: 'subs',
          language: 'en',
          name: 'English',
          uri: 'https://cdn.example/a/subs/en.m3u8',
          default: true,
          forced: false,
        },
        {
          groupId: 'subs',
          language: 'es',
          name: 'Spanish, European',
          uri: 'https://cdn.example/subs/es.m3u8',
          default: false,
          forced: true,
        },
        {
          groupId: 'subs',
          uri: 'https://cdn.example/a/subs/und.m3u8',
          default: false,
          forced: false,
        },
      ],
    });
  });

  it('returns no subtitles when the chosen variant names no SUBTITLES group', () => {
    expect(
      parseHlsPlaylist(
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",URI="subs/en.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=5000\nhigh.m3u8\n',
        base
      )
    ).toEqual({
      kind: 'master',
      variant: new URL('https://cdn.example/a/high.m3u8'),
      subtitles: [],
    });
  });

  it('captures only the highest-bandwidth variant subtitle group', () => {
    expect(
      parseHlsPlaylist(
        '#EXTM3U\n' +
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="other",LANGUAGE="de",URI="subs/de.m3u8"\n' +
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",URI="subs/en.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=900,SUBTITLES="other"\nlow.m3u8\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=5000,SUBTITLES="subs"\nhigh.m3u8\n',
        base
      )
    ).toEqual({
      kind: 'master',
      variant: new URL('https://cdn.example/a/high.m3u8'),
      subtitles: [
        {
          groupId: 'subs',
          language: 'en',
          uri: 'https://cdn.example/a/subs/en.m3u8',
          default: false,
          forced: false,
        },
      ],
    });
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

  it('tells whether every segment decodes on its own', () => {
    const tag = '#EXT-X-INDEPENDENT-SEGMENTS\n';
    const media = '#EXTINF:6,\na.ts\n#EXT-X-ENDLIST\n';
    const master = '#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8\n';
    for (const playlist of [media, master]) {
      expect(parseHlsPlaylist(`#EXTM3U\n${playlist}`, base).independent).toBeUndefined();
      expect(parseHlsPlaylist(`#EXTM3U\n${tag}${playlist}`, base).independent).toBe(true);
    }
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
      subtitles: [],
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
    subtitles: [],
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
    await reader.layout(first, 'video');
    const layout = await reader.layout(second, 'video');
    expect(layout.segments[0]!.url.pathname).toBe('/second.ts');
    reader.forget(first);
    expect(await reader.layout(second, 'video')).toBe(layout);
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
    const waiting = reader.layout(link, 'video', caller.signal);
    await Bun.sleep(5);
    caller.abort(new Error('gave up'));
    await expect(waiting).rejects.toThrow('gave up');
    expect(probe?.aborted).toBe(false);
    const shared = reader.layout(link, 'video');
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
      reader.layout({ url: 'https://example.org/index.m3u8', headers: {} }, 'video')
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
    const layout = await hls.layout(link, 'Episode 01');
    expect(layout.length).toBe(FILE.length);
    expect(layout.segments.map(segment => segment.skip)).toEqual([
      PREFIX.length,
      PREFIX.length,
      PREFIX.length,
    ]);
    // Again: the layout is cached, nothing is asked.
    const asked = server.seen.length;
    expect(await hls.layout(link, 'Episode 01')).toBe(layout);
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
    const layout = await hls.layout(link, 'Episode 01');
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
    const layout = await hls.layout(link, 'Episode 01');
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
      .layout(
        {
          url: `${server.url}/1080/index.m3u8`,
          headers: {},
          format: 'hls',
          stripPrefixUntilTsSync: true,
        },
        'Episode 01'
      )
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
      .layout({ url: `${server.url}/1080/index.m3u8`, headers: {}, format: 'hls' }, 'video')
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
      .layout({ url: `${ranged.url}/1080/index.m3u8`, headers: {}, format: 'hls' }, 'video')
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
    await hls.layout(link, 'video');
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

describe('HlsReader subtitle rendition learning', () => {
  it('learns two renditions, named from language/tags with segment offsets', async () => {
    const en0 = enc('WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n');
    const en1 = enc('WEBVTT\n\n00:01.000 --> 00:02.000\nWorld\n');
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="EN",NAME="English",DEFAULT=YES,URI="subs/en.m3u8"'),
        subLine('LANGUAGE="es",NAME="Spanish SDH",FORCED=YES,URI="subs/es.m3u8"'),
      ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt', '/subs/en1.vtt']),
        '/subs/es.m3u8':
          '#EXTM3U\n#EXTINF:2,\n#EXT-X-BYTERANGE:100@0\n/subs/all.vtt\n' +
          '#EXTINF:2,\n#EXT-X-BYTERANGE:50\n/subs/all.vtt\n#EXT-X-ENDLIST\n',
      },
      segments: { '/subs/en0.vtt': en0, '/subs/en1.vtt': en1 },
    });
    stops.push(server.stop);
    const link = subsLink(server.url);
    const layout = await reader().layout(link, 'Episode 01');
    // Video layout untouched by the renditions.
    expect(layout.length).toBe(20 * 188);
    expect(layout.segments).toHaveLength(1);
    expect(layout.subtitles).toEqual([
      {
        name: 'Episode 01.en.vtt',
        language: 'en',
        length: en0.length + en1.length,
        segments: [
          {
            url: new URL(`${server.url}/subs/en0.vtt`),
            duration: 2,
            skip: 0,
            length: en0.length,
            offset: 0,
          },
          {
            url: new URL(`${server.url}/subs/en1.vtt`),
            duration: 2,
            skip: 0,
            length: en1.length,
            offset: en0.length,
          },
        ],
      },
      {
        name: 'Episode 01.es.sdh.forced.vtt',
        language: 'es',
        length: 150,
        segments: [
          {
            url: new URL(`${server.url}/subs/all.vtt`),
            range: { offset: 0, length: 100 },
            duration: 2,
            skip: 0,
            length: 100,
            offset: 0,
          },
          {
            url: new URL(`${server.url}/subs/all.vtt`),
            range: { offset: 100, length: 50 },
            duration: 2,
            skip: 0,
            length: 50,
            offset: 100,
          },
        ],
      },
    ]);
  });

  it('drops encrypted, live and MAP renditions individually and caches the result', async () => {
    const en0 = enc('WEBVTT\n\nhi\n');
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
        subLine('LANGUAGE="fr",NAME="French",URI="subs/fr.m3u8"'),
        subLine('LANGUAGE="de",NAME="German",URI="subs/de.m3u8"'),
        subLine('LANGUAGE="it",NAME="Italian",URI="subs/it.m3u8"'),
      ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']),
        '/subs/fr.m3u8': subPlaylist(['/subs/fr0.vtt'], '#EXT-X-KEY:METHOD=AES-128,URI="k"\n'),
        '/subs/de.m3u8': '#EXTM3U\n#EXTINF:2,\n/subs/de0.vtt\n',
        '/subs/it.m3u8': subPlaylist(['/subs/it0.vtt'], '#EXT-X-MAP:URI="init.mp4"\n'),
      },
      segments: { '/subs/en0.vtt': en0 },
    });
    stops.push(server.stop);
    const hls = reader();
    const layout = await hls.layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles.map(subtitle => subtitle.name)).toEqual(['Episode 01.en.vtt']);
    // All drops were policy refusals: the layout is cached, nothing is asked again.
    const asked = server.seen.length;
    expect(await hls.layout(subsLink(server.url), 'Episode 01')).toBe(layout);
    expect(server.seen).toHaveLength(asked);
  });

  it('keeps other renditions when one rendition host is dead, and retries it next attach', async () => {
    let esDown = true;
    const en0 = enc('WEBVTT\n\nhi\n');
    const es0 = enc('WEBVTT\n\nhola\n');
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
        subLine('LANGUAGE="es",NAME="Spanish",URI="subs/es.m3u8"'),
      ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']),
        '/subs/es.m3u8': subPlaylist(['/subs/es0.vtt']),
      },
      segments: { '/subs/en0.vtt': en0, '/subs/es0.vtt': es0 },
      failing: path => esDown && path.startsWith('/subs/es'),
    });
    stops.push(server.stop);
    const hls = reader();
    const link = subsLink(server.url);
    const first = await hls.layout(link, 'Episode 01');
    expect(first.subtitles.map(subtitle => subtitle.name)).toEqual(['Episode 01.en.vtt']);
    // A transient failure must not poison the cache: the next layout retries the rendition.
    esDown = false;
    const second = await hls.layout(link, 'Episode 01');
    expect(second).not.toBe(first);
    expect(second.subtitles.map(subtitle => subtitle.name)).toEqual([
      'Episode 01.en.vtt',
      'Episode 01.es.vtt',
    ]);
  });

  it('propagates a refused rendition playlist as LinkRefusedError', async () => {
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
        subLine('LANGUAGE="es",NAME="Spanish",URI="subs/es.m3u8"'),
      ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']),
        '/subs/es.m3u8': subPlaylist(['/subs/es0.vtt']),
      },
      segments: { '/subs/en0.vtt': enc('WEBVTT\n\nhi\n') },
      refusing: path => path === '/subs/es.m3u8',
    });
    stops.push(server.stop);
    const error = await reader()
      .layout(subsLink(server.url), 'Episode 01')
      .catch(error => error);
    expect(error).toBeInstanceOf(LinkRefusedError);
  });

  it('drops oversize and zero-length renditions', async () => {
    const en0 = enc('WEBVTT\n\nhi\n');
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
        subLine('LANGUAGE="fr",NAME="French",URI="subs/fr.m3u8"'),
        subLine('LANGUAGE="de",NAME="German",URI="subs/de.m3u8"'),
      ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']),
        '/subs/fr.m3u8': subPlaylist(['/subs/fr0.vtt']),
        '/subs/de.m3u8': subPlaylist(['/subs/de0.vtt']),
      },
      segments: {
        '/subs/en0.vtt': en0,
        '/subs/fr0.vtt': new Uint8Array(2 * 1024 * 1024 + 1),
        '/subs/de0.vtt': new Uint8Array(0),
      },
    });
    stops.push(server.stop);
    const layout = await reader().layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles.map(subtitle => subtitle.name)).toEqual(['Episode 01.en.vtt']);
  });

  it('drops a rendition whose segments report no length', async () => {
    const en0 = enc('WEBVTT\n\nhi\n');
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
        subLine('LANGUAGE="es",NAME="Spanish",URI="subs/es.m3u8"'),
      ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']),
        '/subs/es.m3u8': subPlaylist(['/subs/es0.vtt']),
      },
      segments: { '/subs/en0.vtt': en0, '/subs/es0.vtt': enc('WEBVTT\n\nhola\n') },
      noLength: path => path === '/subs/es0.vtt',
    });
    stops.push(server.stop);
    const hls = reader();
    const layout = await hls.layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles.map(subtitle => subtitle.name)).toEqual(['Episode 01.en.vtt']);
    // Unknown length is a policy refusal: cached, not retried.
    const asked = server.seen.length;
    expect(await hls.layout(subsLink(server.url), 'Episode 01')).toBe(layout);
    expect(server.seen).toHaveLength(asked);
  });

  it('keeps the DEFAULT rendition when names collide, and at most one undetermined', async () => {
    const first = enc('WEBVTT\n\nfirst\n');
    const second = enc('WEBVTT\n\nsecond-default\n');
    const und = enc('WEBVTT\n\nund\n');
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="en",NAME="English",URI="subs/en-a.m3u8"'),
        subLine('LANGUAGE="en",NAME="English",DEFAULT=YES,URI="subs/en-b.m3u8"'),
        subLine('URI="subs/und-a.m3u8"'),
        subLine('URI="subs/und-b.m3u8"'),
      ]),
      playlists: {
        '/subs/en-a.m3u8': subPlaylist(['/subs/en-a.vtt']),
        '/subs/en-b.m3u8': subPlaylist(['/subs/en-b.vtt']),
        '/subs/und-a.m3u8': subPlaylist(['/subs/und-a.vtt']),
        '/subs/und-b.m3u8': subPlaylist(['/subs/und-b.vtt']),
      },
      segments: {
        '/subs/en-a.vtt': first,
        '/subs/en-b.vtt': second,
        '/subs/und-a.vtt': und,
        '/subs/und-b.vtt': enc('WEBVTT\n\nund-second\n'),
      },
    });
    stops.push(server.stop);
    const layout = await reader().layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles.map(subtitle => subtitle.name)).toEqual([
      'Episode 01.en.vtt',
      'Episode 01.vtt',
    ]);
    // The DEFAULT en rendition (second) wins over the first en rendition.
    expect(layout.subtitles[0]!.length).toBe(second.length);
    expect(layout.subtitles[0]!.segments[0]!.url.pathname).toBe('/subs/en-b.vtt');
    // Neither und rendition is DEFAULT: the first wins.
    expect(layout.subtitles[1]!.segments[0]!.url.pathname).toBe('/subs/und-a.vtt');
    expect(layout.subtitles[1]!.language).toBeUndefined();
  });

  it('keeps at most ten renditions', async () => {
    const languages = ['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'sv', 'no', 'da', 'fi', 'pl'];
    const playlists: Record<string, string> = {};
    const segments: Record<string, Uint8Array<ArrayBuffer>> = {};
    for (const language of languages) {
      playlists[`/subs/${language}.m3u8`] = subPlaylist([`/subs/${language}.vtt`]);
      segments[`/subs/${language}.vtt`] = enc(`WEBVTT\n\n${language}\n`);
    }
    const server = subsHost({
      master: masterWith(
        languages.map(language =>
          subLine(`LANGUAGE="${language}",NAME="${language}",URI="subs/${language}.m3u8"`)
        )
      ),
      playlists,
      segments,
    });
    stops.push(server.stop);
    const layout = await reader().layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles).toHaveLength(10);
    expect(layout.subtitles.map(subtitle => subtitle.language)).toEqual(languages.slice(0, 10));
  });

  it('retries a rendition whose DNS error text merely sounds like a policy refusal', async () => {
    let liveDown = true;
    const server = subsHost({
      master: base =>
        masterWith([
          subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
          subLine(
            `LANGUAGE="es",NAME="Spanish",URI="${base.replace('127.0.0.1', 'live.example')}/subs/es.m3u8"`
          ),
        ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']),
        '/subs/es.m3u8': subPlaylist(['/subs/es0.vtt']),
      },
      segments: {
        '/subs/en0.vtt': enc('WEBVTT\n\nhi\n'),
        '/subs/es0.vtt': enc('WEBVTT\n\nhola\n'),
      },
    });
    stops.push(server.stop);
    // Simulates guardedRequest's DNS wrap: an ErrorWithStatus carrying resolver text that
    // happens to contain policy-sounding words. It is transient and must not be cached.
    const hls = readerWithFetch(async (url, init) => {
      if (url.hostname === 'live.example') {
        if (liveDown)
          throw new ErrorWithStatus(
            'getaddrinfo ENOTFOUND live.example (response too large)',
            'add_error'
          );
        const local = new URL(url);
        local.hostname = '127.0.0.1';
        return fetch(local, init);
      }
      return fetch(url, init);
    });
    const link = subsLink(server.url);
    const first = await hls.layout(link, 'Episode 01');
    expect(first.subtitles.map(subtitle => subtitle.name)).toEqual(['Episode 01.en.vtt']);
    liveDown = false;
    const second = await hls.layout(link, 'Episode 01');
    expect(second).not.toBe(first);
    expect(second.subtitles.map(subtitle => subtitle.name)).toEqual([
      'Episode 01.en.vtt',
      'Episode 01.es.vtt',
    ]);
  });

  it('examines at most 32 captured renditions from a pathological master', async () => {
    const languages = Array.from(
      { length: 40 },
      (_, index) =>
        `${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}`
    );
    const playlists: Record<string, string> = {};
    const segments: Record<string, Uint8Array<ArrayBuffer>> = {};
    for (const [index, language] of languages.entries()) {
      playlists[`/subs/r${index}.m3u8`] = subPlaylist([`/subs/r${index}.vtt`]);
      segments[`/subs/r${index}.vtt`] = enc(`WEBVTT\n\n${language}\n`);
    }
    const server = subsHost({
      master: masterWith(
        languages.map((language, index) =>
          subLine(`LANGUAGE="${language}",NAME="${language}",URI="subs/r${index}.m3u8"`)
        )
      ),
      playlists,
      segments,
    });
    stops.push(server.stop);
    const layout = await reader().layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles).toHaveLength(10);
    const examined = server.seen.filter(path => /^\/subs\/r\d+\.m3u8$/.test(path));
    expect(examined).toHaveLength(32);
  });

  it('propagates a refused rendition segment as LinkRefusedError', async () => {
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
        subLine('LANGUAGE="es",NAME="Spanish",URI="subs/es.m3u8"'),
      ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']),
        '/subs/es.m3u8': subPlaylist(['/subs/es0.vtt']),
      },
      segments: {
        '/subs/en0.vtt': enc('WEBVTT\n\nhi\n'),
        '/subs/es0.vtt': enc('WEBVTT\n\nhola\n'),
      },
      refusing: path => path === '/subs/es0.vtt',
    });
    stops.push(server.stop);
    const error = await reader()
      .layout(subsLink(server.url), 'Episode 01')
      .catch(error => error);
    expect(error).toBeInstanceOf(LinkRefusedError);
  });

  it('propagates an abort during rendition learning instead of dropping the rendition', async () => {
    const controller = new AbortController();
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
        subLine('LANGUAGE="es",NAME="Spanish",URI="subs/es.m3u8"'),
      ]),
      playlists: {
        '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']),
        '/subs/es.m3u8': subPlaylist(['/subs/es0.vtt']),
      },
      segments: {
        '/subs/en0.vtt': enc('WEBVTT\n\nhi\n'),
        '/subs/es0.vtt': enc('WEBVTT\n\nhola\n'),
      },
    });
    stops.push(server.stop);
    const hls = readerWithFetch(async (url, init) => {
      if (url.pathname === '/subs/es.m3u8') controller.abort();
      return fetch(url, init);
    });
    const error = await hls
      .layout(subsLink(server.url), 'Episode 01', controller.signal)
      .catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).toMatch(/abort/i);
  });

  it('keeps cached layouts separate per video stem', async () => {
    const server = subsHost({
      master: masterWith([subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"')]),
      playlists: { '/subs/en.m3u8': subPlaylist(['/subs/en0.vtt']) },
      segments: { '/subs/en0.vtt': enc('WEBVTT\n\nhi\n') },
    });
    stops.push(server.stop);
    const hls = reader();
    const link = subsLink(server.url);
    const first = await hls.layout(link, 'Episode 01');
    const asked = server.seen.length;
    const second = await hls.layout(link, 'Other Episode');
    expect(second).not.toBe(first);
    expect(second.subtitles.map(subtitle => subtitle.name)).toEqual(['Other Episode.en.vtt']);
    expect(server.seen.length).toBeGreaterThan(asked);
    expect(await hls.layout(link, 'Episode 01')).toBe(first);
  });

  it('treats LANGUAGE="und" as undetermined and detects SDH after an underscore', async () => {
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="und",NAME="Unknown",URI="subs/und.m3u8"'),
        subLine('LANGUAGE="en",NAME="English_SDH",URI="subs/en.m3u8"'),
      ]),
      playlists: {
        '/subs/und.m3u8': subPlaylist(['/subs/und.vtt']),
        '/subs/en.m3u8': subPlaylist(['/subs/en.vtt']),
      },
      segments: {
        '/subs/und.vtt': enc('WEBVTT\n\nund\n'),
        '/subs/en.vtt': enc('WEBVTT\n\nhi\n'),
      },
    });
    stops.push(server.stop);
    const layout = await reader().layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles.map(subtitle => subtitle.name)).toEqual([
      'Episode 01.vtt',
      'Episode 01.en.sdh.vtt',
    ]);
    expect(layout.subtitles[0]!.language).toBeUndefined();
  });
});

describe('HlsReader rendition language validation and sizing bounds', () => {
  it('omits language tokens the backend matcher rejects (und-US, unrecognized xx), keeps valid ones', async () => {
    const server = subsHost({
      master: masterWith([
        subLine('LANGUAGE="und-US",NAME="Unknown SDH",URI="subs/undus.m3u8"'),
        subLine('LANGUAGE="xx",NAME="Mystery",URI="subs/xx.m3u8"'),
        subLine('LANGUAGE="en-US",NAME="English US",URI="subs/enus.m3u8"'),
        subLine('LANGUAGE="eng",NAME="English",URI="subs/eng.m3u8"'),
        subLine('LANGUAGE="en",NAME="English",URI="subs/en.m3u8"'),
      ]),
      playlists: {
        '/subs/undus.m3u8': subPlaylist(['/subs/undus.vtt']),
        '/subs/xx.m3u8': subPlaylist(['/subs/xx.vtt']),
        '/subs/enus.m3u8': subPlaylist(['/subs/enus.vtt']),
        '/subs/eng.m3u8': subPlaylist(['/subs/eng.vtt']),
        '/subs/en.m3u8': subPlaylist(['/subs/en.vtt']),
      },
      segments: {
        '/subs/undus.vtt': enc('WEBVTT\n\nund-us\n'),
        '/subs/xx.vtt': enc('WEBVTT\n\nxx\n'),
        '/subs/enus.vtt': enc('WEBVTT\n\nen-us\n'),
        '/subs/eng.vtt': enc('WEBVTT\n\neng\n'),
        '/subs/en.vtt': enc('WEBVTT\n\nen\n'),
      },
    });
    stops.push(server.stop);
    const layout = await reader().layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles.map(subtitle => subtitle.name)).toEqual([
      'Episode 01.sdh.vtt',
      'Episode 01.vtt',
      'Episode 01.en-us.vtt',
      'Episode 01.eng.vtt',
      'Episode 01.en.vtt',
    ]);
    expect(layout.subtitles.map(subtitle => subtitle.language)).toEqual([
      undefined,
      undefined,
      'en-us',
      'eng',
      'en',
    ]);
  });

  it('stops sizing an oversize rendition early instead of probing every segment', async () => {
    const server = subsHost({
      master: masterWith([subLine('LANGUAGE="en",NAME="English",URI="subs/big.m3u8"')]),
      playlists: {
        '/subs/big.m3u8': subPlaylist(Array.from({ length: 100 }, () => '/subs/big.vtt')),
      },
      segments: { '/subs/big.vtt': new Uint8Array(1024 * 1024) },
    });
    stops.push(server.stop);
    const layout = await reader().layout(subsLink(server.url), 'Episode 01');
    expect(layout.subtitles).toEqual([]);
    const probes = server.seen.filter(path => path === '/subs/big.vtt').length;
    // 1 MiB segments: cumulative exceeds 2 MiB after the 3rd sizing, plus the workers
    // already in flight (16) and their immediate successors — far under all 100 segments.
    expect(probes).toBeLessThanOrEqual(20);
  });

  it('stops stalled subtitle discovery without losing video and retries on reattach', async () => {
    const server = subsHost({
      master: masterWith([subLine('LANGUAGE="en",URI="subs/en.m3u8"')]),
      playlists: { '/subs/en.m3u8': subPlaylist(['/subs/en.vtt']) },
      segments: { '/subs/en.vtt': enc('WEBVTT\n\nhello\n') },
    });
    stops.push(server.stop);
    let stall = true;
    const hls = readerWithFetch(async (url, init) => {
      if (stall && url.pathname === '/subs/en.m3u8') {
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        );
      }
      return fetch(url, init);
    });
    const link = subsLink(server.url);
    expect((await hls.layout(link, 'Episode 01')).subtitles).toHaveLength(0);
    stall = false;
    expect((await hls.layout(link, 'Episode 01')).subtitles).toHaveLength(1);
  });

  it.each(['und', 'und-US', 'xx'])(
    'uses undetermined naming for %s and skips malformed URIs',
    async language => {
      const server = subsHost({
        master: masterWith([
          subLine('LANGUAGE="fr",URI="http://["'),
          subLine(`LANGUAGE="${language}",NAME="Unknown",URI="subs/und.m3u8"`),
          subLine('LANGUAGE="en",NAME="English_SDH",URI="subs/en.m3u8"'),
        ]),
        playlists: {
          '/subs/und.m3u8': subPlaylist(['/subs/und.vtt']),
          '/subs/en.m3u8': subPlaylist(['/subs/en.vtt']),
        },
        segments: {
          '/subs/und.vtt': enc('WEBVTT\n\nund\n'),
          '/subs/en.vtt': enc('WEBVTT\n\nhi\n'),
        },
      });
      stops.push(server.stop);
      const layout = await reader().layout(subsLink(server.url), 'Episode 01');
      expect(layout.subtitles.map(subtitle => subtitle.name)).toEqual([
        'Episode 01.vtt',
        'Episode 01.en.sdh.vtt',
      ]);
      expect(layout.subtitles[0]!.language).toBeUndefined();
    }
  );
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
      openStore: (pieceLength, length, files) =>
        new EncryptedChunkStore(pieceLength, {
          path: dir,
          files,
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
