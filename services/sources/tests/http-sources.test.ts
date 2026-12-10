import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient, isContractError, localTransport, management } from '@miauwatch/contract';
import {
  type SourceCandidate,
  sources,
  type SourceSearchRequest,
} from '@miauwatch/service-contracts';
import { afterEach, expect, it } from 'bun:test';

import { mergeCandidate, toCandidate } from '../src/normalize/candidate';
import { httpLink, httpSourceHash } from '../src/normalize/http-link';
import { streamToResult } from '../src/providers/stremio/stremio';
import type { Provider } from '../src/providers/types';
import { createSourcesService } from '../src/service';
import { createSeal } from '../src/util/seal';
import { fixtureFetch, fixtureResolver } from './http-fixture';

// Synthetic addon answers; no real addon data.
const ADDON = {
  id: 'org.example.files',
  version: '1.0.0',
  name: 'Example Files',
  types: ['movie', 'series'],
  catalogs: [],
  resources: [{ name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] }],
};
const URL_STREAM = {
  name: 'Example [HTTP]',
  title: 'Example.Movie.2020.1080p.WEB-DL\n💾 1.5 GB',
  url: 'https://files.example/v/Example.Movie.2020.1080p.WEB-DL.mkv?token=abc',
  behaviorHints: {
    filename: 'Example.Movie.2020.1080p.WEB-DL.mkv',
    videoSize: 1_500_000_000,
    proxyHeaders: { request: { Referer: 'https://site.example/', Range: 'bytes=0-' } },
  },
};
const movie: SourceSearchRequest = {
  media: { kind: 'movie', tmdbId: 1, imdbId: 'tt0000001', title: 'Example Movie' },
  purpose: 'interactive',
};
const provider = { id: 'stremio-files', name: 'Files', kind: 'stremio' } as unknown as Provider;
const seal = (value: string) => `sealed:${value}`;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('keeps a provider link to http(s) and to headers the engine may send', () => {
  expect(httpLink('ftp://files.example/a')).toBeNull();
  expect(httpLink('https://user:pass@files.example/a')).toBeNull();
  expect(httpLink('not a url')).toBeNull();
  expect(httpLink(42)).toBeNull();
  expect(
    httpLink('https://files.example/a b', {
      Referer: 'https://site.example/',
      Cookie: 'c=1',
      Range: 'bytes=0-',
      Host: 'other.example',
      'X-Bad': 'a\r\nInjected: 1',
      'Bad Name': 'x',
      'X-Number': 5,
    })
  ).toEqual({
    url: 'https://files.example/a%20b',
    headers: { referer: 'https://site.example/', cookie: 'c=1' },
  });
});

it('turns an addon http stream into a result with its link and file', () => {
  expect(streamToResult(URL_STREAM, 'tt0000001', 'movie')).toEqual({
    title: 'Example.Movie.2020.1080p.WEB-DL',
    link: {
      url: URL_STREAM.url,
      headers: { referer: 'https://site.example/' },
    },
    size: 1_500_000_000,
    imdbid: 'tt0000001',
    category: 'Movies',
    files: ['Example.Movie.2020.1080p.WEB-DL.mkv'],
  });
  // Without a file name the URL's last segment names the file; an http file is the episode asked.
  expect(
    streamToResult(
      { name: 'Example', title: 'Example Show 1080p', url: 'https://files.example/ep%201.mp4' },
      'tt0000002',
      'tv',
      { season: 2, ep: 5 }
    )
  ).toMatchObject({ files: ['ep 1.mp4'], season: 2, episode: 5 });
  expect(streamToResult({ title: 'X', url: 'javascript:alert(1)' }, 'tt1', 'movie')).toBeNull();
});

it('offers http candidates keyed by their file, only to callers that accept them', () => {
  const raw = streamToResult(URL_STREAM, 'tt0000001', 'movie')!;
  expect(toCandidate(raw, provider, 'imdb', { kind: 'movie' }, movie, seal)).toBeNull();
  const candidate = toCandidate(
    raw,
    provider,
    'imdb',
    { kind: 'movie' },
    { ...movie, acceptHttp: true },
    seal
  )!;
  expect(candidate).toMatchObject({
    hash: httpSourceHash(
      'stremio-files',
      'Example.Movie.2020.1080p.WEB-DL.mkv',
      1_500_000_000,
      raw.link!,
      { tmdbId: 1 }
    ),
    magnetLink: '',
    transport: 'http',
    filename: 'Example.Movie.2020.1080p.WEB-DL.mkv',
    size: 1_500_000_000,
    broadcasters: 0,
    quality: 'FHD',
  });
  expect(candidate.hash).toMatch(/^[0-9a-f]{40}$/);
  expect(JSON.parse(candidate.httpRef!.slice('sealed:'.length))).toEqual({
    kind: 'http',
    provider: 'stremio-files',
    ...raw.link,
  });
  // A refreshed link (another token) is the same source.
  const again = toCandidate(
    { ...raw, link: { url: `${URL_STREAM.url}x`, headers: {} } },
    provider,
    'imdb',
    { kind: 'movie' },
    { ...movie, acceptHttp: true },
    seal
  )!;
  expect(again.hash).toBe(candidate.hash);
  const merged: SourceCandidate = mergeCandidate(candidate, { ...again, accuracy: 'high' });
  expect(merged).toMatchObject({ magnetLink: '', httpRef: candidate.httpRef, accuracy: 'high' });
});

it('keeps two titles apart when their links share a generic path', () => {
  const stream = (title: string) =>
    streamToResult({ title, url: `https://debrid.example/x?token=${title}` }, 'tt1', 'movie')!;
  const keyFor = (title: string, tmdbId: number) =>
    toCandidate(
      stream(title),
      provider,
      'imdb',
      { kind: 'movie' },
      {
        ...movie,
        media: { ...movie.media, tmdbId, imdbId: 'tt1', title },
        acceptHttp: true,
      },
      seal
    )!.hash;
  expect(stream('First Film 2020').files).toEqual(['First Film 2020']);
  expect(keyFor('First Film 2020', 1)).not.toBe(keyFor('Second Film 2021', 2));
  // The same release asked for under two titles is two sources too.
  expect(keyFor('Same Name', 1)).not.toBe(keyFor('Same Name', 2));
});

it('resolves an http source to its link while its provider is configured', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sources-http-'));
  dirs.push(dataDir);
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir,
    resolveHost: fixtureResolver,
    keyFile: join(dataDir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(url =>
      url.pathname.endsWith('/manifest.json') ? json(ADDON) : json({ streams: [URL_STREAM] })
    ),
  });
  stops.push(created.stop);
  const transport = localTransport(created.service);
  const client = createClient(sources, transport);
  await createClient(management, transport).applyConfig({
    values: { SOURCES_DISABLE_VPN_CHECK: 'true', SOURCES_HEDGE_MS: '10' },
  });
  const view = await client.addStremioProvider({ url: 'https://files.example/manifest.json' });
  await client.updateProvider({ id: view.id, enabled: true });

  const search = async (request: SourceSearchRequest) => {
    const found: SourceCandidate[] = [];
    for await (const item of client.search(request))
      if (item.type === 'candidate' && item.candidate.transport === 'http')
        found.push(item.candidate);
    return found;
  };
  expect(await search(movie)).toEqual([]);
  const [candidate] = await search({ ...movie, acceptHttp: true });
  expect(candidate).toMatchObject({ provider: view.id, transport: 'http', magnetLink: '' });
  // The reference is sealed: the link's URL and headers are not readable from it.
  expect(candidate!.httpRef).not.toContain('files.example');

  expect(await client.resolveHttp({ ref: candidate!.httpRef! })).toEqual({
    url: URL_STREAM.url,
    headers: { referer: 'https://site.example/' },
  });
  const notFound = async (ref: string) =>
    isContractError(
      await client.resolveHttp({ ref }).catch((error: unknown) => error),
      'not_found'
    );
  expect(await notFound('garbage')).toBe(true);
  // A torrent's sealed file reference (a URL with the provider's passkey) is never opened.
  const { seal: serviceSeal } = createSeal(join(dataDir, '.key'), 'test');
  const fileRef = serviceSeal(
    JSON.stringify({ provider: view.id, url: 'https://tracker.example/dl/1?passkey=secret' })
  );
  expect(await notFound(fileRef)).toBe(true);
  await client.removeProvider({ id: view.id });
  expect(await notFound(candidate!.httpRef!)).toBe(true);
});

it('marks HLS links and keeps their mirrors and prefix option', () => {
  expect(httpLink('https://cdn.example/v/index.m3u8?t=1')).toEqual({
    url: 'https://cdn.example/v/index.m3u8?t=1',
    headers: {},
    format: 'hls',
  });
  expect(
    httpLink(
      'https://cdn.example/play',
      {},
      {
        format: 'hls',
        mirrors: [
          'https://m1.example/x/y',
          'https://cdn.example',
          'ftp://m2.example',
          'https://m1.example',
          5,
        ],
        stripPrefixUntilTsSync: true,
      }
    )
  ).toEqual({
    url: 'https://cdn.example/play',
    headers: {},
    format: 'hls',
    mirrors: ['https://m1.example'],
    stripPrefixUntilTsSync: true,
  });
  // A file says so even at a .m3u8 URL; extras of a file are dropped.
  expect(
    httpLink('https://cdn.example/a.m3u8', {}, { format: 'file', mirrors: ['https://m.example'] })
  ).toEqual({ url: 'https://cdn.example/a.m3u8', headers: {} });
});

it('turns an addon HLS stream into a .ts file', () => {
  const result = streamToResult(
    {
      name: 'Example [HLS]',
      title: 'Example Show S01E02 1080p',
      url: 'https://cdn.example/s/1080/index.m3u8',
      behaviorHints: {
        proxyHeaders: { request: { Referer: 'https://site.example/' } },
        miauwatch: { mirrors: ['https://mirror.example'], stripPrefixUntilTsSync: true },
      },
    },
    'tt0000002',
    'tv',
    { season: 1, ep: 2 }
  );
  expect(result).toMatchObject({
    files: ['Example Show S01E02 1080p.ts'],
    link: {
      url: 'https://cdn.example/s/1080/index.m3u8',
      headers: { referer: 'https://site.example/' },
      format: 'hls',
      mirrors: ['https://mirror.example'],
      stripPrefixUntilTsSync: true,
    },
  });
  const candidate = toCandidate(
    result!,
    provider,
    'imdb',
    { kind: 'tv' },
    {
      media: { kind: 'show', tmdbId: 2, imdbId: 'tt0000002', title: 'Example Show' },
      season: 1,
      episode: 2,
      purpose: 'interactive',
      acceptHttp: true,
    },
    seal
  )!;
  expect(candidate).toMatchObject({ filename: 'Example Show S01E02 1080p.ts', transport: 'http' });
  // Another episode at the same playlist name is another source.
  const next = toCandidate(
    { ...result!, title: 'Example Show S01E03 1080p', files: ['Example Show S01E03 1080p.ts'] },
    provider,
    'imdb',
    { kind: 'tv' },
    {
      media: { kind: 'show', tmdbId: 2, imdbId: 'tt0000002', title: 'Example Show' },
      season: 1,
      episode: 3,
      purpose: 'interactive',
      acceptHttp: true,
    },
    seal
  )!;
  expect(next.hash).not.toBe(candidate.hash);
  expect(JSON.parse(candidate.httpRef!.slice('sealed:'.length))).toMatchObject({ format: 'hls' });
});
