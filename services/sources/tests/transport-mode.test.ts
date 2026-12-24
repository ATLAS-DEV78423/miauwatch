import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient, localTransport, management } from '@miauwatch/contract';
import {
  type SourceCandidate,
  sources,
  type SourceSearchRequest,
} from '@miauwatch/service-contracts';
import { Database } from 'bun:sqlite';
import { afterEach, expect, it } from 'bun:test';

import { createSourcesService } from '../src/service';
import { fixtureFetch, fixtureResolver } from './http-fixture';
import { idTitle, useProviders } from './providers';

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
  },
};
const TORRENT_STREAM = {
  name: 'Example Torrents',
  title: 'Example.Movie.2020.1080p.WEB-DL\n💾 1.5 GB 👤 20',
  infoHash: 'b'.repeat(40),
  behaviorHints: { filename: 'Example.Movie.2020.1080p.WEB-DL.mkv', videoSize: 1_500_000_000 },
};
const movie: SourceSearchRequest = {
  media: { kind: 'movie', tmdbId: 1, imdbId: 'tt0000001', title: 'Example Movie', year: 2020 },
  purpose: 'background',
};

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One torrent-only Cardigann provider and one mixed Stremio addon, both serving the movie. */
async function setup(answer: () => Promise<void> = async () => {}) {
  const calls: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'sources-transport-'));
  dirs.push(dir);
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir: dir,
    resolveHost: fixtureResolver,
    keyFile: join(dir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(async url => {
      calls.push(url.href);
      if (['files.example', 'slow.example'].includes(url.host)) {
        if (!url.pathname.endsWith('/manifest.json')) await answer();
        return Response.json(
          url.pathname.endsWith('/manifest.json')
            ? ADDON
            : { streams: [URL_STREAM, TORRENT_STREAM] }
        );
      }
      if (url.host === 'index')
        return Response.json({
          results: [{ n: 'Example Movie 2020 1080p', h: 'a'.repeat(40), se: 20, i: 'tt0000001' }],
        });
      throw new Error('Unexpected fixture URL ' + url);
    }),
  });
  stops.push(created.stop);
  const transport = localTransport(created.service);
  const db = new Database(join(dir, 'sources.sqlite'));
  useProviders(db, [{ id: 'idtitle', yaml: idTitle('idtitle', 'index'), priority: 10 }]);
  const client = createClient(sources, transport);
  await createClient(management, transport).applyConfig({
    values: {
      SOURCES_DISABLE_VPN_CHECK: 'true',
      SOURCES_HEDGE_MS: '2000',
      SOURCES_MIN_SEEDERS: '5',
      SOURCES_MOVIE_MIN_HEALTHY: '3',
    },
  });
  const view = await client.addStremioProvider({ url: 'https://files.example/manifest.json' });
  await client.updateProvider({ id: view.id, enabled: true });
  const search = async (request: SourceSearchRequest) => {
    const found: SourceCandidate[] = [];
    for await (const item of client.search(request))
      if (item.type === 'candidate') found.push(item.candidate);
    return found;
  };
  const searchSummary = async (request: SourceSearchRequest) => {
    const found: SourceCandidate[] = [];
    let summary: { providersSearched: string[]; providersSkipped: string[] } | undefined;
    for await (const item of client.search(request)) {
      if (item.type === 'candidate') found.push(item.candidate);
      else summary = item;
    }
    return { found, summary };
  };
  calls.length = 0;
  return { calls, client, search, searchSummary, providerId: view.id, db };
}

it('asks no torrent-only provider when the transport is http', async () => {
  const { calls, search, db } = await setup();
  const found = await search({ ...movie, transport: 'http', acceptHttp: true });
  expect(found.length).toBeGreaterThan(0);
  expect(found.every(c => c.transport === 'http')).toBe(true);
  expect(calls.some(url => url.startsWith('https://index/'))).toBe(false);
  db.close();
});

it('asks every provider of direct links at once when a viewer waits', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => (release = resolve));
  const { calls, db, search, client } = await setup(() => gate);
  const second = await client.addStremioProvider({ url: 'https://slow.example/manifest.json' });
  await client.updateProvider({ id: second.id, enabled: true });
  calls.length = 0;
  const found = search({ ...movie, purpose: 'interactive', transport: 'http', acceptHttp: true });
  const asked = () => new Set(calls.map(url => new URL(url).host));
  // Neither has answered: the second isn't waiting for the first
  for (let i = 0; i < 100 && asked().size < 2; i++) await Bun.sleep(5);
  expect(asked()).toEqual(new Set(['files.example', 'slow.example']));
  release();
  expect((await found).length).toBeGreaterThan(0);
  db.close();
});

it('returns only torrent candidates when the transport is torrent, http accepted or not', async () => {
  const { search, db } = await setup();
  const found = await search({ ...movie, transport: 'torrent', acceptHttp: true });
  expect(found.length).toBeGreaterThan(0);
  expect(found.every(c => c.transport !== 'http')).toBe(true);
  db.close();
});

it('returns both transports when no transport is asked for', async () => {
  const { search, db } = await setup();
  const found = await search({ ...movie, acceptHttp: true });
  expect(found.some(c => c.transport === 'http')).toBe(true);
  expect(found.some(c => c.transport !== 'http')).toBe(true);
  db.close();
});

it('still asks a provider for http after it searched for torrent (and vice versa)', async () => {
  for (const [first, second] of [
    ['torrent', 'http'],
    ['http', 'torrent'],
  ] as const) {
    const { searchSummary, providerId, db } = await setup();
    const scope = { skipProviders: [providerId] };
    const firstRun = await searchSummary({
      ...movie,
      ...scope,
      transport: first,
      acceptHttp: true,
    });
    expect(firstRun.summary?.providersSearched).toContain(providerId);
    const secondRun = await searchSummary({
      ...movie,
      ...scope,
      transport: second,
      acceptHttp: true,
    });
    expect(secondRun.summary?.providersSearched).toContain(providerId);
    expect(secondRun.summary?.providersSkipped).not.toContain(providerId);
    expect(secondRun.found.length).toBeGreaterThan(0);
    expect(secondRun.found.every(c => c.transport === second || second === 'torrent')).toBe(true);
    db.close();
  }
});

it('still skips a freshly searched provider when no transport is asked for', async () => {
  const { searchSummary, providerId, db } = await setup();
  const scope = { skipProviders: [providerId] };
  const firstRun = await searchSummary({ ...movie, ...scope, acceptHttp: true });
  expect(firstRun.summary?.providersSearched).toContain(providerId);
  const secondRun = await searchSummary({ ...movie, ...scope, acceptHttp: true });
  expect(secondRun.summary?.providersSkipped).toContain(providerId);
  db.close();
});
