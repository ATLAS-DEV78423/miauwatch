import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient, isContractError, localTransport, management } from '@miauwatch/contract';
import {
  type HttpLink,
  type SourceCandidate,
  sources,
  type SourceSearchRequest,
} from '@miauwatch/service-contracts';
import { Quality, VideoCodec } from '@miauwatch/source-metadata-extractor';
import { afterEach, expect, it } from 'bun:test';

import { mergeCandidate, toCandidate } from '../src/normalize/candidate';
import { dataPlaylist, httpLink, httpSourceHash, inlineHlsLink } from '../src/normalize/http-link';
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
const SUBTITLED_STREAM = {
  name: 'Example [HTTP]',
  title: 'Example.Movie.2020.1080p.WEB-DL\n💾 1.5 GB',
  url: 'https://files.example/v/subtitled.mkv?token=abc',
  behaviorHints: {
    filename: 'subtitled.mkv',
    videoSize: 1_500_000_000,
    proxyHeaders: { request: { Referer: 'https://site.example/' } },
    miauwatch: {
      subtitles: [
        {
          id: 'en',
          language: 'en',
          label: 'English',
          format: 'vtt',
          url: 'https://subs.example/en.vtt?token=1',
          headers: { Referer: 'https://site.example/' },
        },
        { language: 'pt-BR', url: 'https://subs.example/pt.SRT' },
      ],
      skip: { intro: { start: 10, end: 100 }, credits: { start: 5000, end: 5400 } },
    },
  },
};
const SUBTITLED_LINK: HttpLink = {
  url: SUBTITLED_STREAM.url,
  headers: { referer: 'https://site.example/' },
  subtitles: [
    {
      id: 'en',
      language: 'en',
      label: 'English',
      format: 'vtt',
      url: 'https://subs.example/en.vtt?token=1',
      headers: { referer: 'https://site.example/' },
    },
    { language: 'pt-BR', format: 'srt', url: 'https://subs.example/pt.SRT' },
  ],
  skip: { intro: { start: 10, end: 100 }, credits: { start: 5000, end: 5400 } },
};
// Ten header-heavy tracks (per-track headers are outside the per-track URL cap) seal far past
// the 32000-char httpRef cap, so the seal site must trim tracks from the end.
const OVERSIZED_STREAM = {
  name: 'Example [HTTP]',
  title: 'Example.Movie.2020.2160p.WEB-DL\n💾 2.5 GB',
  url: 'https://files.example/v/oversized.mkv?token=def',
  behaviorHints: {
    filename: 'oversized.mkv',
    videoSize: 2_500_000_000,
    miauwatch: {
      subtitles: Array.from({ length: 10 }, (_, i) => ({
        language: 'en',
        label: `Track ${i}`,
        format: 'vtt',
        url: `https://subs.example/t${i}.vtt`,
        headers: { 'x-pad': 'a'.repeat(3000), 'x-pad-two': 'b'.repeat(3000) },
      })),
      skip: { intro: { start: 0, end: 90 } },
    },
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
      // Not a ByteString: fetch's Headers would throw on it.
      'X-Wide': 'Ā',
      'X-Bell': 'a\x07b',
      'X-Latin': 'caf\xe9',
    })
  ).toEqual({
    url: 'https://files.example/a%20b',
    headers: { referer: 'https://site.example/', cookie: 'c=1', 'x-latin': 'caf\xe9' },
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
    // What renewal asks the provider again, and the file it picks from the answer.
    renew: {
      query: { kind: 'movie' },
      file: 'Example.Movie.2020.1080p.WEB-DL.mkv',
      size: 1_500_000_000,
    },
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

it("takes a direct link's quality and codec from its file when its name gives none", () => {
  const candidateFor = (title: string, filename: string) =>
    toCandidate(
      streamToResult(
        { title, url: 'https://cdn.example/x/master.m3u8', behaviorHints: { filename } },
        'tt0000001',
        'movie'
      )!,
      provider,
      'imdb',
      { kind: 'movie' },
      { ...movie, acceptHttp: true },
      seal
    )!;
  expect(candidateFor('Example Movie 2020', 'Example.Movie.2020.720p.x264.ITA')).toMatchObject({
    quality: Quality.HD,
    videoCodec: VideoCodec.X264,
  });
  // The release name's own quality wins over its file's
  expect(candidateFor('Example Movie 2020 1080p', 'Example.Movie.2020.360p.ITA').quality).toBe(
    Quality.FHD
  );
  expect(candidateFor('Example Movie 2020', 'Example.Movie.2020.ITA').quality).toBeNull();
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
  expect(stream('First Film 2020').files).toEqual(['First Film 2020.mkv']);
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
  // The provider's connection limit is read when the link is resolved, so it applies to sources
  // found before it was set.
  await client.updateProvider({ id: view.id, settings: { connections: '1' } });
  expect(await client.resolveHttp({ ref: candidate!.httpRef! })).toMatchObject({
    connections: 1,
  });
  await expect(
    client.updateProvider({ id: view.id, settings: { connections: '9' } })
  ).rejects.toThrow();
  await client.updateProvider({ id: view.id, settings: { connections: '' } });
  expect(await client.resolveHttp({ ref: candidate!.httpRef! })).not.toHaveProperty('connections');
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

it('renews an expired http link by asking its provider again, past the cached answer', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sources-http-'));
  dirs.push(dataDir);
  let asked = 0;
  // Each ask re-signs the link; the third moves the file to another path, the fourth drops it.
  const streams = () => {
    asked += 1;
    if (asked >= 4) return [];
    const path = asked === 3 ? 'w/moved' : 'v';
    return [
      {
        ...URL_STREAM,
        url: `https://files.example/${path}/Example.Movie.2020.1080p.WEB-DL.mkv?token=t${asked}`,
      },
    ];
  };
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir,
    resolveHost: fixtureResolver,
    keyFile: join(dataDir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(url =>
      url.pathname.endsWith('/manifest.json') ? json(ADDON) : json({ streams: streams() })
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
  let candidate: SourceCandidate | undefined;
  for await (const item of client.search({ ...movie, acceptHttp: true }))
    if (item.type === 'candidate' && item.candidate.transport === 'http')
      candidate = item.candidate;
  const ref = candidate!.httpRef!;
  expect(asked).toBe(1);

  // The sealed link alone is the expired one; renewal asks the addon again (not its cache).
  expect((await client.resolveHttp({ ref })).url).toContain('token=t1');
  const renewed = await client.renewHttp({ ref });
  expect(asked).toBe(2);
  expect(renewed).toEqual({
    url: 'https://files.example/v/Example.Movie.2020.1080p.WEB-DL.mkv?token=t2',
    headers: { referer: 'https://site.example/' },
  });
  // A file moved to another path is still found by its name and size.
  expect((await client.renewHttp({ ref })).url).toBe(
    'https://files.example/w/moved/Example.Movie.2020.1080p.WEB-DL.mkv?token=t3'
  );
  const notFound = async (value: string) =>
    isContractError(
      await client.renewHttp({ ref: value }).catch((error: unknown) => error),
      'not_found'
    );
  // The addon no longer lists the file.
  expect(await notFound(ref)).toBe(true);
  // A ref sealed before renewal existed carries no query to ask again.
  const { seal: serviceSeal } = createSeal(join(dataDir, '.key'), 'test');
  const legacy = serviceSeal(
    JSON.stringify({ kind: 'http', provider: view.id, url: URL_STREAM.url, headers: {} })
  );
  expect(await notFound(legacy)).toBe(true);
  expect(await notFound('garbage')).toBe(true);
  // Each ask honors the addon's 2 s request spacing.
}, 20_000);

it('renews a link saved while its file was named by the line below its release', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sources-http-'));
  dirs.push(dataDir);
  let copies = 1;
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir,
    resolveHost: fixtureResolver,
    keyFile: join(dataDir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(url =>
      url.pathname.endsWith('/manifest.json')
        ? json(ADDON)
        : json({
            streams: Array.from({ length: copies }, (_, index) => ({
              name: 'Example',
              title: `[Host] [💾 6 GB] Example.Movie.2020.${index ? '720p' : '1080p'}\nHindi`,
              url: `https://files.example/hls/moved-${index}/master.m3u8`,
              behaviorHints: { videoSize: 6_000_000_000 },
            })),
          })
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
  let candidate: SourceCandidate | undefined;
  for await (const item of client.search({ ...movie, acceptHttp: true }))
    if (item.type === 'candidate') candidate = item.candidate;
  expect(candidate!.filename).toBe('Example.Movie.2020.1080p.ts');

  const { seal, open } = createSeal(join(dataDir, '.key'), 'test');
  const sealed = JSON.parse(open(candidate!.httpRef!));
  const saved = (renew: object) =>
    seal(
      JSON.stringify({
        ...sealed,
        url: 'https://files.example/hls/expired/master.m3u8',
        renew: { ...sealed.renew, ...renew },
      })
    );
  const renew = (ref: string) =>
    client.renewHttp({ ref }).then(
      link => link.url,
      error => (isContractError(error, 'not_found') ? null : Promise.reject(error))
    );
  const former = saved({ file: 'Hindi.ts' });
  expect(await renew(former)).toBe('https://files.example/hls/moved-0/master.m3u8');
  // Another size is another file, and two that were named alike can't be told apart
  expect(await renew(saved({ file: 'Hindi.ts', size: 1 }))).toBeNull();
  copies = 2;
  expect(await renew(former)).toBeNull();
}, 20_000);

it('renews a link saved before its file was given an extension', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sources-http-'));
  dirs.push(dataDir);
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir,
    resolveHost: fixtureResolver,
    keyFile: join(dataDir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(url =>
      url.pathname.endsWith('/manifest.json')
        ? json(ADDON)
        : json({
            streams: ['1080p', '720p'].map(quality => ({
              name: 'Example',
              title: `Example.Movie.2020.${quality}`,
              url: `https://files.example/${quality}/stream?token=new`,
              behaviorHints: { videoSize: 6_000_000_000 },
            })),
          })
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
  let candidate: SourceCandidate | undefined;
  for await (const item of client.search({ ...movie, acceptHttp: true }))
    if (item.type === 'candidate' && item.candidate.filename?.includes('1080p'))
      candidate = item.candidate;
  expect(candidate!.filename).toBe('Example.Movie.2020.1080p.mkv');

  const { seal, open } = createSeal(join(dataDir, '.key'), 'test');
  const sealed = JSON.parse(open(candidate!.httpRef!));
  const ref = seal(
    JSON.stringify({
      ...sealed,
      url: 'https://files.example/expired?token=old',
      renew: { ...sealed.renew, file: 'Example.Movie.2020.1080p' },
    })
  );
  expect((await client.renewHttp({ ref })).url).toBe(
    'https://files.example/1080p/stream?token=new'
  );
}, 20_000);

it('renews in step with the provider: health, an emptied answer, cooldown and shared paths', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sources-http-'));
  dirs.push(dataDir);
  let asked = 0;
  let answer: 'both' | 'onlyA' | 'fail' | 'empty' = 'both';
  // Two files behind one generic path, told apart only by the query string.
  const stream = (file: string) => ({
    name: 'Example [HTTP]',
    title: `Example.Movie.2020.1080p.WEB-DL ${file}`,
    url: `https://files.example/stream?file=${file}&token=t${asked}`,
    behaviorHints: { filename: `${file}.mkv`, videoSize: 1_000_000_000 },
  });
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir,
    resolveHost: fixtureResolver,
    keyFile: join(dataDir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(url => {
      if (url.pathname.endsWith('/manifest.json')) return json(ADDON);
      asked += 1;
      if (answer === 'fail') return new Response('down', { status: 500 });
      const streams = { both: [stream('A'), stream('B')], onlyA: [stream('A')], empty: [] };
      return json({ streams: streams[answer] });
    }),
  });
  stops.push(created.stop);
  const transport = localTransport(created.service);
  const client = createClient(sources, transport);
  await createClient(management, transport).applyConfig({
    values: { SOURCES_DISABLE_VPN_CHECK: 'true', SOURCES_HEDGE_MS: '10' },
  });
  const view = await client.addStremioProvider({ url: 'https://files.example/manifest.json' });
  await client.updateProvider({ id: view.id, enabled: true });
  const search = async () => {
    const found: SourceCandidate[] = [];
    for await (const item of client.search({ ...movie, acceptHttp: true }))
      if (item.type === 'candidate' && item.candidate.transport === 'http')
        found.push(item.candidate);
    return found;
  };
  const found = await search();
  const refB = found.find(c => c.filename === 'B.mkv')!.httpRef!;
  const health = async () => (await client.providers()).find(p => p.id === view.id)!.health;
  const renewFails = async () =>
    isContractError(
      await client.renewHttp({ ref: refB }).catch((error: unknown) => error),
      'not_found'
    );

  // A failed renewal is the provider failing; the next answer clears it.
  answer = 'fail';
  expect(await renewFails()).toBe(true);
  expect((await health()).lastError).not.toBeNull();
  answer = 'both';
  // B is picked by its name and size, not the first file at the shared path.
  expect((await client.renewHttp({ ref: refB })).url).toContain('file=B');
  // Alone at the shared path, another file is still not B.
  answer = 'onlyA';
  expect(await renewFails()).toBe(true);
  answer = 'both';
  expect((await health()).lastError).toBeNull();

  // An emptied answer is not served from the earlier cached page.
  answer = 'empty';
  expect(await renewFails()).toBe(true);
  const before = asked;
  expect(await search()).toEqual([]);
  expect(asked).toBe(before + 1);

  // Three failed renewals start the cooldown; a renewal in it doesn't ask the provider.
  answer = 'fail';
  for (let i = 0; i < 3; i++) expect(await renewFails()).toBe(true);
  expect((await health()).state).toBe('cooldown');
  const cooling = asked;
  answer = 'both';
  expect(await renewFails()).toBe(true);
  expect(asked).toBe(cooling);
}, 30_000);

it('takes an http stream for the episode its file is named for, not the one asked', () => {
  const asked = { season: 1, ep: 2 };
  const stream = (filename: string, title = 'Example Show 1080p') =>
    streamToResult(
      { title, url: 'https://files.example/stream?id=1', behaviorHints: { filename } },
      'tt0000002',
      'tv',
      asked
    );
  expect(stream('Example.Show.S01E03.mkv')).toMatchObject({ season: 1, episode: 3 });
  // Even when the release title names the episode asked for.
  expect(stream('Example.Show.S01E03.mkv', 'Example Show S01E02')).toMatchObject({
    season: 1,
    episode: 3,
  });
  // A file named for no episode is the one asked for.
  expect(stream('Example Show.mkv')).toMatchObject({ season: 1, episode: 2 });
});

it('keeps provider subtitle tracks with their own ids apart at one path', () => {
  const raw = streamToResult(
    {
      ...URL_STREAM,
      behaviorHints: {
        ...URL_STREAM.behaviorHints,
        miauwatch: {
          subtitles: [
            {
              id: 'one',
              language: 'en',
              label: 'English',
              format: 'vtt',
              url: 'https://subs.example/sub?id=1',
            },
            {
              id: 'two',
              language: 'en',
              label: 'English',
              format: 'vtt',
              url: 'https://subs.example/sub?id=2',
            },
            // The same track re-signed: one identity, as the backend's stable fileId sees it.
            {
              id: 'two',
              language: 'en',
              label: 'English',
              format: 'vtt',
              url: 'https://subs.example/sub?id=2&t=x',
            },
          ],
        },
      },
    },
    'tt0000001',
    'movie'
  )!;
  expect(raw.link!.subtitles!.map(s => s.id)).toEqual(['one', 'two']);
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
  ).toEqual({ url: 'https://cdn.example/a.m3u8', headers: {}, format: 'file' });
  // The override is sealed with the link, so resolving it again doesn't infer HLS.
  const sealedFile = httpLink('https://cdn.example/a.m3u8', {}, { format: 'file' })!;
  expect(httpLink(sealedFile.url, sealedFile.headers, sealedFile)!.format).toBe('file');
  // A file at another extension needs no format.
  expect(httpLink('https://cdn.example/a.mkv', {}, { format: 'file' })!.format).toBeUndefined();
});

it('keeps valid subtitle tracks and skip on file links (not lost to the format early return)', () => {
  expect(
    httpLink(
      'https://cdn.example/movie.mkv',
      {},
      {
        format: 'file',
        subtitles: [
          {
            id: 'en',
            language: 'en',
            label: 'English',
            format: 'vtt',
            url: 'https://subs.example/en.vtt?token=1',
            headers: { Referer: 'https://site.example/', Range: 'bytes=0-', 'X-Bad': 'a\r\nB: 1' },
          },
          { language: 'pt-BR', url: 'https://subs.example/pt.SRT' },
          { id: 5, language: 'not a lang!', label: '  Weird  ', url: 'https://subs.example/w.vtt' },
        ],
        skip: { intro: { start: 10, end: 100 }, credits: { start: 5000, end: 5400 } },
      }
    )
  ).toEqual({
    url: 'https://cdn.example/movie.mkv',
    headers: {},
    subtitles: [
      {
        id: 'en',
        language: 'en',
        label: 'English',
        format: 'vtt',
        url: 'https://subs.example/en.vtt?token=1',
        headers: { referer: 'https://site.example/' },
      },
      { language: 'pt-BR', format: 'srt', url: 'https://subs.example/pt.SRT' },
      { label: 'Weird', format: 'vtt', url: 'https://subs.example/w.vtt' },
    ],
    skip: { intro: { start: 10, end: 100 }, credits: { start: 5000, end: 5400 } },
  });
  // HLS links carry them too.
  expect(
    httpLink(
      'https://cdn.example/v/index.m3u8',
      {},
      {
        subtitles: [{ url: 'https://subs.example/en.vtt' }],
        skip: { credits: { start: 300, end: 360 } },
      }
    )
  ).toEqual({
    url: 'https://cdn.example/v/index.m3u8',
    headers: {},
    format: 'hls',
    subtitles: [{ format: 'vtt', url: 'https://subs.example/en.vtt' }],
    skip: { credits: { start: 300, end: 360 } },
  });
});

it('drops bad subtitle tracks individually and never the link', () => {
  expect(
    httpLink(
      'https://cdn.example/movie.mkv',
      {},
      {
        subtitles: [
          { format: 'ass', url: 'https://subs.example/en.ass' },
          { url: 'https://subs.example/en.txt' },
          { url: 'ftp://subs.example/en.vtt' },
          { url: 'https://user:pass@subs.example/en.vtt' },
          { url: 42 },
          'nonsense',
          null,
          { format: 'WEBVTT', url: 'https://subs.example/ok?dl=1' },
        ],
      }
    )
  ).toEqual({
    url: 'https://cdn.example/movie.mkv',
    headers: {},
    subtitles: [{ format: 'vtt', url: 'https://subs.example/ok?dl=1' }],
  });
  // Non-array subtitles / non-object skip: link intact, no fields.
  expect(httpLink('https://cdn.example/movie.mkv', {}, { subtitles: 'nope', skip: 5 })).toEqual({
    url: 'https://cdn.example/movie.mkv',
    headers: {},
  });
});

it('caps subtitle tracks at 10 and dedupes by id/language/label/pathname, with no cumulative URL budget', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    language: 'en',
    label: `Track ${i}`,
    url: `https://subs.example/t${i}.vtt`,
  }));
  const capped = httpLink('https://cdn.example/movie.mkv', {}, { subtitles: many })!;
  expect(capped.subtitles).toHaveLength(10);
  expect(capped.subtitles!.at(-1)!.label).toBe('Track 9');

  const dup = httpLink(
    'https://cdn.example/movie.mkv',
    {},
    {
      subtitles: [
        { language: 'en', label: 'English', url: 'https://subs.example/en.vtt?token=1' },
        { language: 'en', label: 'English', url: 'https://subs.example/en.vtt?token=2' },
        { language: 'en', label: 'Other', url: 'https://subs.example/en.vtt?token=3' },
      ],
    }
  )!;
  expect(dup.subtitles).toHaveLength(2);

  // Each URL is 2027 chars, so six tracks total >8192 chars; per-track cap (8192) is the only
  // URL budget at ingestion — the seal site trims to the sealed ref's actual fit.
  const big = Array.from({ length: 6 }, (_, i) => ({
    url: `https://subs.example/${'a'.repeat(2000)}-${i}.vtt`,
  }));
  const budgeted = httpLink('https://cdn.example/movie.mkv', {}, { subtitles: big })!;
  expect(budgeted.subtitles).toHaveLength(6);
  expect(budgeted.subtitles!.every(t => t.url.includes('subs.example'))).toBe(true);
});

it('validates skip windows per-window: finite, ordered, non-negative, intro at most 600s', () => {
  const link = (skip: unknown) => httpLink('https://cdn.example/movie.mkv', {}, { skip })!;
  expect(link({ intro: { start: 0, end: 90 }, credits: { start: 100, end: 200 } }).skip).toEqual({
    intro: { start: 0, end: 90 },
    credits: { start: 100, end: 200 },
  });
  // Bad intro never kills good credits, and vice versa.
  expect(link({ intro: { start: -1, end: 90 }, credits: { start: 100, end: 200 } }).skip).toEqual({
    credits: { start: 100, end: 200 },
  });
  expect(link({ intro: { start: 0, end: 90 }, credits: { start: 200, end: 100 } }).skip).toEqual({
    intro: { start: 0, end: 90 },
  });
  expect(link({ intro: { start: 0, end: Number.NaN } }).skip).toBeUndefined();
  expect(link({ credits: { start: 0, end: Infinity } }).skip).toBeUndefined();
  expect(link({ intro: { start: 10, end: 10 } }).skip).toBeUndefined();
  expect(link({ intro: { start: 0, end: 601 }, credits: { start: 10, end: 20 } }).skip).toEqual({
    credits: { start: 10, end: 20 },
  });
  expect(link({ intro: { start: 0, end: 600 } }).skip).toEqual({ intro: { start: 0, end: 600 } });
  expect(link({ intro: 'soon' }).skip).toBeUndefined();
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

it('keeps headers and mirrors within a cumulative byte budget so the sealed ref fits its cap', () => {
  const { seal: realSeal } = createSeal('unused', 'test');
  const originOf = (prefix: string, total: number) =>
    `https://${prefix}${'x'.repeat(total - 8 - 8 - prefix.length)}.example/v`;
  const headers = Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [`x-h${i}`, 'a'.repeat(4096)])
  );
  const mirrors = Array.from({ length: 10 }, (_, i) => originOf(`m${i}`, 500));
  const link = httpLink(`https://cdn.example/${'a'.repeat(7800)}`, headers, {
    format: 'hls',
    mirrors,
  })!;
  const headerBytes = Object.entries(link.headers).reduce(
    (sum, [name, value]) => sum + Buffer.byteLength(name) + Buffer.byteLength(value),
    0
  );
  expect(headerBytes).toBeLessThanOrEqual(8000);
  expect(link.headers['x-h0']).toBe('a'.repeat(4096));
  expect(Object.keys(link.headers).length).toBeLessThan(20);
  const mirrorBytes = (link.mirrors ?? []).reduce(
    (sum, origin) => sum + Buffer.byteLength(origin),
    0
  );
  expect(mirrorBytes).toBeLessThanOrEqual(4000);
  const sealed = realSeal(JSON.stringify({ kind: 'http', provider: provider.id, ...link }));
  expect(sealed.length).toBeLessThanOrEqual(32000);
  // A single oversized origin is dropped; a short one after it is kept.
  const mixed = httpLink(
    'https://cdn.example/v/index.m3u8',
    {},
    {
      mirrors: [originOf('big', 600), 'https://short.example/v'],
    }
  )!;
  expect(mixed.mirrors).toEqual(['https://short.example']);
  // Budgets count bytes, not characters: 4050 two-byte chars overflow past a small first header.
  const multibyte = httpLink('https://files.example/a', {
    'x-a': 'a'.repeat(20),
    'x-b': 'é'.repeat(4050),
    'x-c': 'ok',
  })!;
  expect(multibyte.headers).toEqual({ 'x-a': 'a'.repeat(20), 'x-c': 'ok' });
  // The URL cap applies to the stored href, which percent-encoding expands several-fold.
  expect(httpLink(`https://cdn.example/${'é'.repeat(8000)}`)).toBeNull();
  expect(httpLink('https://files.example/café')).toEqual({
    url: 'https://files.example/caf%C3%A9',
    headers: {},
  });
});

it('bounds the sealed http ref against JSON escaping of headers and URL', () => {
  const { seal: realSeal, open } = createSeal('unused', 'test');
  const originOf = (prefix: string, total: number) =>
    `https://${prefix}${'x'.repeat(total - 8 - 8 - prefix.length)}.example/v`;
  const mirrors = Array.from({ length: 10 }, (_, i) => originOf(`m${i}`, 500));
  const httpCandidate = (link: NonNullable<ReturnType<typeof httpLink>>) =>
    toCandidate(
      { title: 'Example Movie 2020 1080p', link, size: 1 },
      provider,
      'imdb',
      { kind: 'movie' },
      { ...movie, acceptHttp: true },
      realSeal
    )!;
  // Quotes double in JSON: the first header alone exceeds the escaped budget, the second fits.
  const quoted = httpLink(`https://cdn.example/${'a'.repeat(7800)}`, {
    'x-h0': '"'.repeat(4096),
    'x-h1': '"'.repeat(3895),
  })!;
  expect(Object.keys(quoted.headers)).toEqual(['x-h1']);
  const quotedCandidate = httpCandidate(quoted);
  expect(quotedCandidate.transport).toBe('http');
  expect(quotedCandidate.httpRef!.length).toBeLessThanOrEqual(32000);
  expect(JSON.parse(open(quotedCandidate.httpRef!)).headers).toEqual({
    'x-h1': '"'.repeat(3895),
  });
  // Other C0 controls expand sixfold in JSON (`\uXXXX`): one such header is dropped at ingestion.
  const control = httpLink('https://files.example/a', { 'x-h0': '\x01'.repeat(4096) })!;
  expect(control.headers).toEqual({});
  expect(httpCandidate(control).httpRef!.length).toBeLessThanOrEqual(32000);
  // Backslashes double in JSON too: an 8191-byte href of them, saturated ASCII headers (exactly
  // the escaped budget) and saturated mirrors seal over the guard cap, so the seal site drops
  // headers longest-first while the media term survives intact.
  const escaped = httpLink(
    `https://cdn.example/?q=${'\\'.repeat(8168)}`,
    { 'x-h0': 'a'.repeat(4096), 'x-h1': 'a'.repeat(3888) },
    { format: 'hls', mirrors }
  )!;
  expect(Object.keys(escaped.headers).sort()).toEqual(['x-h0', 'x-h1']);
  const escapedCandidate = httpCandidate(escaped);
  expect(escapedCandidate.httpRef!.length).toBeLessThanOrEqual(31000);
  const payload = JSON.parse(open(escapedCandidate.httpRef!));
  expect(payload.headers).toEqual({});
  expect(payload.url).toBe(escaped.url);
  expect(payload.mirrors).toEqual(escaped.mirrors);
});

// A synthetic master joining a video variant with audio and subtitles served apart.
const inlineMaster = (token: string, audio = 'a/it.m3u8') =>
  '#EXTM3U\n' +
  `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Italiano",LANGUAGE="it",DEFAULT=YES,URI="https://cdn.example/${audio}?t=${token}"\n` +
  `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="Italiano",LANGUAGE="it",URI="https://subs.example/s/it.m3u8?t=${token}"\n` +
  '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="aud",SUBTITLES="sub"\n' +
  `https://cdn.example/v/1080.m3u8?t=${token}\n`;
const base64Url = (text: string) =>
  `data:application/vnd.apple.mpegurl;base64,${Buffer.from(text).toString('base64')}`;

it('takes a data: master playlist whose URIs are all absolute', () => {
  const master = inlineMaster('1');
  const link = inlineHlsLink(base64Url(master), { Referer: 'https://site.example/' })!;
  expect(link).toEqual({
    url: 'https://cdn.example/v/1080.m3u8?t=1',
    headers: { referer: 'https://site.example/' },
    format: 'hls',
    playlist: master,
  });
  // Percent-encoded works too, and the link re-validates as sealed.
  expect(inlineHlsLink(`data:application/x-mpegURL,${encodeURIComponent(master)}`)?.playlist).toBe(
    master
  );
  expect(httpLink(link.url, link.headers, link)).toEqual(link);
  // A relative URI has nothing to resolve against; another scheme or credentials are refused.
  for (const bad of [
    master.replace('https://cdn.example/a/it.m3u8', 'a/it.m3u8'),
    master.replace('https://cdn.example/v/1080.m3u8', '/v/1080.m3u8'),
    master.replace('https://subs.example', 'ftp://subs.example'),
    master.replace('https://cdn.example/v', 'https://user:pw@cdn.example/v'),
  ])
    expect(inlineHlsLink(base64Url(bad))).toBeNull();
  // Not a master, not a playlist, a foreign media type or bad base64: refused.
  expect(inlineHlsLink(base64Url('#EXTM3U\n#EXTINF:6,\nhttps://cdn.example/0.ts\n'))).toBeNull();
  // VixSrc ends its first line with a lone carriage return
  const [firstLine, ...rest] = master.split('\n');
  expect(inlineHlsLink(base64Url(`${firstLine}\r${rest.join('\n')}`))?.playlist).toBe(master);
  expect(dataPlaylist(`data:text/html;base64,${btoa(master)}`)).toBeNull();
  expect(dataPlaylist('data:application/vnd.apple.mpegurl;base64,%%%')).toBeNull();
  expect(dataPlaylist(`data:,${encodeURIComponent('<html>')}`)).toBeNull();
  // The sealed playlist must name the url it travels with.
  expect(httpLink('https://cdn.example/other.m3u8', {}, { playlist: master })).toBeNull();
  expect(httpLink(link.url, {}, { playlist: 42 })).toBeNull();
});

it('budgets an inline playlist with its url and seals it under the guard cap', () => {
  const { seal: realSeal, open } = createSeal('unused', 'test');
  const pad = (size: number) =>
    inlineMaster('1').replace(
      '#EXTM3U\n',
      `#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="x",VALUE="${'x'.repeat(size)}"\n`
    );
  // Just past the shared budget: refused. Within it: kept whole.
  expect(inlineHlsLink(base64Url(pad(16000)))).toBeNull();
  const big = inlineHlsLink(
    base64Url(pad(15000)),
    { 'x-h0': 'a'.repeat(4096), 'x-h1': 'a'.repeat(3888) },
    { subtitles: [{ url: 'https://subs.example/en.vtt', language: 'en' }] }
  )!;
  expect(big.playlist).toBe(pad(15000));
  const candidate = toCandidate(
    { title: 'Example Movie 2020 1080p', link: big, size: 0 },
    provider,
    'imdb',
    { kind: 'movie' },
    { ...movie, acceptHttp: true },
    realSeal
  )!;
  expect(candidate.httpRef!.length).toBeLessThanOrEqual(31000);
  const payload = JSON.parse(open(candidate.httpRef!));
  expect(payload.playlist).toBe(big.playlist);
  expect(payload.url).toBe(big.url);
});

it('knows an inline playlist by every location it names, not by its tokens', () => {
  const hash = (master: string) =>
    httpSourceHash('script-x', 'Example.ts', 0, inlineHlsLink(base64Url(master))!);
  expect(hash(inlineMaster('1'))).toBe(hash(inlineMaster('2')));
  expect(hash(inlineMaster('1', 'a/en.m3u8'))).not.toBe(hash(inlineMaster('1')));
  // A plain link at the variant is another source than the master joining it with audio.
  expect(
    httpSourceHash('script-x', 'Example.ts', 0, {
      url: 'https://cdn.example/v/1080.m3u8',
      headers: {},
      format: 'hls',
    })
  ).not.toBe(hash(inlineMaster('1')));
});

it('charges mirrors at their JSON-escaped size so the zero-header media term fits', () => {
  const { seal: realSeal, open } = createSeal('unused', 'test');
  // Bun's URL serializer preserves raw quotes in the host: 500 raw bytes seal as 984 JSON bytes.
  const quoteMirrors = Array.from(
    { length: 10 },
    (_, i) => `https://${'"'.repeat(482)}m${i}.example/v`
  );
  const backslashHref = `https://cdn.example/?q=${'\\'.repeat(8168)}`;
  const httpCandidate = (link: NonNullable<ReturnType<typeof httpLink>>) =>
    toCandidate(
      { title: 'Example Movie 2020 1080p', link, size: 1 },
      provider,
      'imdb',
      { kind: 'movie' },
      { ...movie, acceptHttp: true },
      realSeal
    )!;
  const escapedMirrorBytes = (link: NonNullable<ReturnType<typeof httpLink>>) =>
    (link.mirrors ?? []).reduce(
      (sum, origin) => sum + Buffer.byteLength(JSON.stringify(origin)),
      0
    );
  // Zero headers: href JSON-doubles to ~16k, so mirrors must fit in escaped bytes alone.
  const bare = httpLink(backslashHref, {}, { format: 'hls', mirrors: quoteMirrors })!;
  expect(escapedMirrorBytes(bare)).toBeLessThanOrEqual(4000);
  expect(bare.mirrors!.length).toBeGreaterThan(0);
  const bareCandidate = httpCandidate(bare);
  expect(bareCandidate.httpRef!.length).toBeLessThanOrEqual(31000);
  const barePayload = JSON.parse(open(bareCandidate.httpRef!));
  expect(barePayload.mirrors).toEqual(bare.mirrors);
  expect(barePayload.url).toBe(bare.url);
  // Saturated headers on top: ingestion keeps them and the mirrors; the seal-site guard drops
  // the headers and the escaped-media term still fits under the guard cap.
  const saturated = httpLink(
    backslashHref,
    { 'x-h0': 'a'.repeat(4096), 'x-h1': 'a'.repeat(3888) },
    { format: 'hls', mirrors: quoteMirrors }
  )!;
  expect(Object.keys(saturated.headers).sort()).toEqual(['x-h0', 'x-h1']);
  expect(escapedMirrorBytes(saturated)).toBeLessThanOrEqual(4000);
  const saturatedCandidate = httpCandidate(saturated);
  expect(saturatedCandidate.httpRef!.length).toBeLessThanOrEqual(31000);
  const saturatedPayload = JSON.parse(open(saturatedCandidate.httpRef!));
  expect(saturatedPayload.headers).toEqual({});
  expect(saturatedPayload.mirrors).toEqual(saturated.mirrors);
  expect(saturatedPayload.url).toBe(saturated.url);
});

it('seals the torrent fileRef only when the measured sealed ref fits its cap', () => {
  const { seal: realSeal } = createSeal('unused', 'test');
  const candidate = (torrentUrl: string) =>
    toCandidate(
      { title: 'Example Movie 2020 1080p', hash: 'a'.repeat(40), torrentUrl },
      provider,
      'imdb',
      { kind: 'movie' },
      movie,
      realSeal
    )!;
  const kept = candidate(`https://tracker.example/${'a'.repeat(8000)}`);
  expect(kept.fileRef).toBeDefined();
  expect(kept.fileRef!.length).toBeLessThanOrEqual(15000);
  // Exact ASCII boundary for this provider id: 11159 a's seal to exactly 15000, one more drops.
  const boundary = candidate(`https://tracker.example/${'a'.repeat(11159)}`);
  expect(boundary.fileRef).toBeDefined();
  expect(boundary.fileRef!.length).toBeLessThanOrEqual(15000);
  expect(boundary.fileRef!.length).toBeGreaterThan(14900);
  const overBoundary = candidate(`https://tracker.example/${'a'.repeat(11160)}`);
  expect(overBoundary).not.toBeNull();
  expect(overBoundary.fileRef).toBeUndefined();
  expect(overBoundary.magnetLink).toContain('magnet:');
  // Quotes double in JSON, so 11000 raw bytes seal far past the cap.
  const quoted = candidate('"'.repeat(11000));
  expect(quoted.fileRef).toBeUndefined();
  expect(quoted.magnetLink).toContain('magnet:');
  // Multibyte characters seal by UTF-8 byte length, not character count.
  expect(candidate('é'.repeat(5000)).fileRef).toBeDefined();
  expect(candidate('é'.repeat(11000)).fileRef).toBeUndefined();
  const dropped = candidate(`https://tracker.example/${'a'.repeat(20000)}`);
  expect(dropped).not.toBeNull();
  expect(dropped.fileRef).toBeUndefined();
  expect(dropped.magnetLink).toContain('magnet:');
});

it('seals subtitle tracks and skip into the httpRef, unreadable and within the cap', () => {
  const { seal: realSeal, open } = createSeal('unused', 'test');
  const raw = streamToResult(SUBTITLED_STREAM, 'tt0000001', 'movie')!;
  const candidate = toCandidate(
    raw,
    provider,
    'imdb',
    { kind: 'movie' },
    { ...movie, acceptHttp: true },
    realSeal
  )!;
  expect(candidate.httpRef!.length).toBeLessThanOrEqual(32000);
  expect(candidate.httpRef).not.toContain('subs.example');
  expect(candidate.httpRef).not.toContain('files.example');
  expect(JSON.parse(open(candidate.httpRef!))).toEqual({
    kind: 'http',
    provider: 'stremio-files',
    ...SUBTITLED_LINK,
    renew: { query: { kind: 'movie' }, file: 'subtitled.mkv', size: 1_500_000_000 },
  });
});

it('drops trailing subtitles, never the media link, until the sealed ref fits the cap', () => {
  const { seal: realSeal, open } = createSeal('unused', 'test');
  const raw = streamToResult(OVERSIZED_STREAM, 'tt0000001', 'movie')!;
  // Ingestion kept all ten tracks: their headers are outside the per-track URL cap.
  expect(raw.link!.subtitles).toHaveLength(10);
  const candidate = toCandidate(
    raw,
    provider,
    'imdb',
    { kind: 'movie' },
    { ...movie, acceptHttp: true },
    realSeal
  )!;
  expect(candidate).not.toBeNull();
  expect(candidate.httpRef!.length).toBeLessThanOrEqual(31000);
  expect(candidate.httpRef).not.toContain('subs.example');
  const sealed = JSON.parse(open(candidate.httpRef!));
  expect(sealed.kind).toBe('http');
  expect(sealed.provider).toBe('stremio-files');
  expect(sealed.url).toBe(OVERSIZED_STREAM.url);
  expect(sealed.headers).toEqual({});
  expect(sealed.skip).toEqual({ intro: { start: 0, end: 90 } });
  // Earliest tracks survive as a prefix; later ones dropped last-first. Exactly three fit
  // (deterministic: sealed length depends only on plaintext byte length).
  expect(sealed.subtitles.length).toBe(3);
  expect(sealed.subtitles.map((t: { label: string }) => t.label)).toEqual(
    sealed.subtitles.map((_: unknown, i: number) => `Track ${i}`)
  );
});

it('resolves subtitles and skip through search, and an oversized set with surviving tracks', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sources-http-subs-'));
  dirs.push(dataDir);
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir,
    resolveHost: fixtureResolver,
    keyFile: join(dataDir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(url =>
      url.pathname.endsWith('/manifest.json')
        ? json(ADDON)
        : json({ streams: [SUBTITLED_STREAM, OVERSIZED_STREAM] })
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

  const found: SourceCandidate[] = [];
  for await (const item of client.search({ ...movie, acceptHttp: true, exhaustive: true }))
    if (item.type === 'candidate' && item.candidate.transport === 'http')
      found.push(item.candidate);
  const subtitled = found.find(c => c.filename === 'subtitled.mkv')!;
  const oversized = found.find(c => c.filename === 'oversized.mkv')!;
  expect(subtitled).toBeDefined();
  expect(oversized).toBeDefined();
  for (const candidate of [subtitled, oversized]) {
    expect(candidate.httpRef!.length).toBeLessThanOrEqual(32000);
    expect(candidate.httpRef).not.toContain('subs.example');
  }
  // The sealed schema must not strip the new fields on the way back out.
  expect(await client.resolveHttp({ ref: subtitled.httpRef! })).toEqual(SUBTITLED_LINK);
  // Oversized subtitles trimmed at sealing (last-first); media and skip intact, earliest
  // tracks survive, resolve still succeeds within the ref cap.
  expect(oversized.httpRef!.length).toBeLessThanOrEqual(32000);
  const resolved = await client.resolveHttp({ ref: oversized.httpRef! });
  expect(resolved.url).toBe(OVERSIZED_STREAM.url);
  expect(resolved.headers).toEqual({});
  expect(resolved.skip).toEqual({ intro: { start: 0, end: 90 } });
  expect(resolved.subtitles!.length).toBe(3);
  expect(resolved.subtitles!.map(t => t.label)).toEqual(
    resolved.subtitles!.map((_, i) => `Track ${i}`)
  );
});
