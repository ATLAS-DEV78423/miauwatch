import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient, isContractError, localTransport, management } from '@miauwatch/contract';
import {
  sources,
  type SourceSearchItem,
  type SourceSearchRequest,
} from '@miauwatch/service-contracts';
import { Database } from 'bun:sqlite';
import { afterEach, expect, it } from 'bun:test';

import { mergeCandidate, toCandidate } from '../src/normalize/candidate';
import { magnetHash, normalizeHash } from '../src/normalize/magnet';
import { variantsFor } from '../src/planner/query-variants';
import type { Provider } from '../src/providers/types';
import { createSourcesService } from '../src/service';
import { fixtureFetch, fixtureResolver } from './http-fixture';
import { idTitle, movieApi, tvApi, useProviders } from './providers';

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
const hash = 'a'.repeat(40);
/** Stands in for a provider where only its identity matters. */
const stubProvider = { id: 'eztv', name: 'eztv', kind: 'cardigann' } as unknown as Provider;
const request: SourceSearchRequest = {
  media: { kind: 'show', tmdbId: 123, imdbId: 'tt1234567', title: 'Example Show' },
  season: 1,
  episode: 1,
  purpose: 'background',
};
const setup = (
  handler: (url: URL, init?: RequestInit) => Promise<Response> | Response,
  now?: () => number
) => {
  const dir = mkdtempSync(join(tmpdir(), 'sources-test-'));
  dirs.push(dir);
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir: dir,
    resolveHost: fixtureResolver,
    keyFile: join(dir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(handler),
    now,
  });
  stops.push(created.stop);
  const transport = localTransport(created.service);
  const db = new Database(join(dir, 'sources.sqlite'));
  return {
    client: createClient(sources, transport),
    admin: createClient(management, transport),
    service: created.service,
    db,
    dir,
  };
};
const ready = async (
  admin: ReturnType<typeof setup>['admin'],
  values: Record<string, string> = {}
) =>
  admin.applyConfig({
    values: {
      SOURCES_DISABLE_VPN_CHECK: 'true',
      SOURCES_REQUEST_TIMEOUT_MS: '1000',
      SOURCES_HEDGE_MS: '10',
      SOURCES_MIN_SEEDERS: '5',
      SOURCES_MOVIE_MIN_HEALTHY: '3',
      SOURCES_DEFAULT_DAILY_BUDGET: '2000',
      ...values,
    },
  });
const collect = async (iter: AsyncIterable<SourceSearchItem>) => {
  const items: SourceSearchItem[] = [];
  for await (const item of iter) items.push(item);
  return items;
};
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('starts in standby and fails closed when VPN is not protected', async () => {
  const { client, admin, service, db } = setup(() => Response.json({ protected: false }));
  expect((await admin.status()).state).toBe('standby');
  const initial = await collect(client.search(request)).catch(e => e);
  expect(isContractError(initial, 'not_configured')).toBe(true);
  await ready(admin, { SOURCES_DISABLE_VPN_CHECK: 'false' });
  const error = await collect(client.search(request)).catch(e => e);
  expect(isContractError(error, 'vpn_required')).toBe(true);
  expect((await service.fetch(new Request('http://x/health'))).status).toBe(200);
  db.close();
});
it('finds an older season pack from paged title search after irrelevant IMDb results, then serves cache', async () => {
  const calls: string[] = [];
  const { client, admin, db } = setup(url => {
    calls.push(url.href);
    if (url.host === 'api.nordvpn.com') return Response.json({ protected: false });
    if (url.pathname.includes('by-imdb'))
      return Response.json({
        results: [{ n: 'Example.Show.S02E08.1080p', h: 'b'.repeat(40), se: 20, i: 'tt1234567' }],
      });
    if (url.pathname.includes('S01E01')) return Response.json({ results: [] });
    if (url.pathname.includes('S01'))
      return Response.json({
        results:
          url.searchParams.get('page') === '2'
            ? [{ n: 'Example.Show.S01.Complete.1080p', h: hash, se: 20, s: 1000, i: 'tt1234567' }]
            : [{ n: 'Example.Show.S03.Complete.1080p', h: 'c'.repeat(40), se: 20, i: 'tt1234567' }],
      });
    throw new Error('Unexpected fixture URL ' + url);
  });
  useProviders(db, [{ id: 'idtitle', yaml: idTitle('idtitle', 'index'), priority: 10 }]);
  await ready(admin);
  const items = await collect(client.search(request));
  expect(items.filter(i => i.type === 'candidate').map(i => i.candidate.hash)).toEqual([hash]);
  expect(items.at(-1)).toMatchObject({
    type: 'summary',
    providersSearched: ['test-idtitle'],
    complete: true,
    providers: { 'test-idtitle': { outcome: 'searched', releases: 1, cached: 0 } },
  });
  const timing = (
    items.at(-1) as { providers: Record<string, { queries: number; durationMs: number }> }
  ).providers['test-idtitle']!;
  expect(timing.queries).toBeGreaterThan(0);
  expect(timing.durationMs).toBeGreaterThanOrEqual(0);
  const before = calls.length;
  const again = await collect(client.search(request));
  expect(again.some(i => i.type === 'candidate')).toBe(true);
  expect(calls.length).toBe(before);
  // Answered from the cache this time
  expect(again.at(-1)).toMatchObject({
    providers: { 'test-idtitle': { outcome: 'searched', cached: timing.queries } },
  });
  db.close();
});
it('opens the breaker after three failures and persists cooldown', async () => {
  const { client, admin, db } = setup(url => {
    if (url.host === 'api.nordvpn.com') return Response.json({ protected: false });
    throw new Error('fixture offline');
  });
  useProviders(db, [{ id: 'tvapi', yaml: tvApi('tvapi', 'tv'), priority: 10 }]);
  await ready(admin);
  for (let i = 0; i < 3; i++)
    expect((await collect(client.search(request))).at(-1)).toMatchObject({
      providersFailed: ['test-tvapi'],
      providers: { 'test-tvapi': { outcome: 'failed', reason: 'error', error: 'fixture offline' } },
    });
  expect((await collect(client.search(request))).at(-1)).toMatchObject({
    providers: { 'test-tvapi': { outcome: 'skipped', reason: 'cooldown' } },
    providersSkipped: ['test-tvapi'],
    complete: false,
  });
  db.close();
});
it('asks a provider that was only slow again within minutes', async () => {
  const { client, admin, db } = setup(url => {
    if (url.host === 'api.nordvpn.com') return Response.json({ protected: false });
    throw new DOMException('The operation timed out.', 'TimeoutError');
  });
  useProviders(db, [{ id: 'tvapi', yaml: tvApi('tvapi', 'tv'), priority: 10 }]);
  await ready(admin);
  for (let i = 0; i < 3; i++) await collect(client.search(request));
  const row = db
    .query<
      { cooldown_until: number },
      []
    >("SELECT cooldown_until FROM providers WHERE id='test-tvapi'")
    .get()!;
  expect(row.cooldown_until).toBeGreaterThan(Date.now());
  expect(row.cooldown_until).toBeLessThanOrEqual(Date.now() + 60_000);
  db.close();
});
it('keeps provider outcomes independent of failed history writes', async () => {
  let offline = false;
  const { client, admin, db } = setup(url => {
    if (url.host === 'api.nordvpn.com') return Response.json({ protected: false });
    if (offline) throw new Error('fixture offline');
    return Response.json({ torrents: [], torrents_count: 0 });
  });
  useProviders(db, [{ id: 'tvapi', yaml: tvApi('tvapi', 'tv'), priority: 10 }]);
  await ready(admin);
  db.exec(
    "CREATE TRIGGER reject_history BEFORE INSERT ON provider_search_hour BEGIN SELECT RAISE(FAIL, 'history unavailable'); END"
  );
  expect((await collect(client.search(request))).at(-1)).toMatchObject({
    providersSearched: ['test-tvapi'],
    providersFailed: [],
  });
  offline = true;
  expect(
    (await collect(client.search({ ...request, media: { ...request.media, imdbId: 'tt2' } }))).at(
      -1
    )
  ).toMatchObject({
    providersFailed: ['test-tvapi'],
    providers: { 'test-tvapi': { error: 'fixture offline' } },
  });
  db.close();
});
it('records each search that reaches a provider by hour, keeps 30 days and reports them', async () => {
  let time = Date.UTC(2026, 11, 1, 10, 30);
  let offline = false;
  const { client, admin, db } = setup(
    url => {
      if (url.host === 'api.nordvpn.com') return Response.json({ protected: false });
      if (offline) throw new Error('fixture offline');
      return Response.json({ torrents: [], torrents_count: 0 });
    },
    () => time
  );
  useProviders(db, [{ id: 'tvapi', yaml: tvApi('tvapi', 'tv'), priority: 10 }]);
  await ready(admin);
  await collect(client.search(request));
  offline = true;
  await collect(client.search({ ...request, media: { ...request.media, imdbId: 'tt2' } }));
  time += 3600_000;
  await collect(client.search({ ...request, media: { ...request.media, imdbId: 'tt3' } }));
  const hour = Date.UTC(2026, 11, 1, 10);
  expect(await client.searchHistory({ since: hour + 1 })).toEqual([
    { providerId: 'test-tvapi', hour, searches: 2, succeeded: 1, failed: 1 },
    { providerId: 'test-tvapi', hour: hour + 3600_000, searches: 1, succeeded: 0, failed: 1 },
  ]);
  expect(await client.searchHistory({ since: 0, providerId: 'other' })).toEqual([]);
  db.query("INSERT INTO provider_search_hour VALUES ('old',?,4,4,0)").run(time - 31 * 86400_000);
  const { Store } = await import('../src/db/store');
  new Store(
    db,
    s => s,
    s => s,
    () => time
  ).prune();
  expect(db.query("SELECT * FROM provider_search_hour WHERE provider_id='old'").all()).toHaveLength(
    0
  );
  db.close();
});
it('hedges a slow first tier and propagates cancellation to outstanding requests', async () => {
  const calls: string[] = [];
  const abort = new AbortController();
  const { client, admin, db } = setup(async (url, init) => {
    if (url.host === 'api.nordvpn.com') return Response.json({ protected: false });
    calls.push(url.host);
    if (url.host === 'slow')
      return new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      );
    return Response.json({
      data: {
        movies: [
          {
            title_long: 'Example Movie (2020)',
            imdb_code: 'tt1234567',
            torrents: [{ hash, quality: '1080p', seeds: 20 }],
          },
        ],
      },
    });
  });
  useProviders(db, [
    { id: 'slow', yaml: idTitle('slow', 'slow'), priority: 10 },
    { id: 'fast', yaml: movieApi('fast', 'fast'), priority: 20 },
  ]);
  await ready(admin);
  const timer = setTimeout(() => abort.abort(), 100);
  await collect(
    client.search(
      {
        ...request,
        media: { ...request.media, kind: 'movie', title: 'Example Movie', year: 2020 },
        purpose: 'interactive',
      },
      { signal: abort.signal }
    )
  ).catch(() => undefined);
  clearTimeout(timer);
  expect(calls).toContain('fast');
  db.close();
});
it('reserves background budget and charges every HTTP request', async () => {
  const { client, admin, db } = setup(url =>
    url.host === 'api.nordvpn.com'
      ? Response.json({ protected: false })
      : Response.json({ torrents: [], torrents_count: 0 })
  );
  useProviders(db, [{ id: 'tvapi', yaml: tvApi('tvapi', 'tv'), priority: 10 }]);
  await ready(admin, { SOURCES_DEFAULT_DAILY_BUDGET: '1' });
  expect((await collect(client.search(request))).at(-1)).toMatchObject({
    providersSkipped: ['test-tvapi'],
  });
  expect(db.query('SELECT * FROM provider_usage').all()).toHaveLength(0);
  db.close();
});
it('normalizes base32 hashes, rejects invalid hashes and merges stats without changing provider', () => {
  expect(normalizeHash('A'.repeat(32))).toBe('0'.repeat(40));
  expect(magnetHash('magnet:?xt=urn:btih:' + 'A'.repeat(32))).toBe('0'.repeat(40));
  expect(normalizeHash('bad')).toBeNull();
  const p = stubProvider;
  expect(
    toCandidate(
      { title: 'Example Show S01E01', hash: 'bad' },
      p,
      'imdb',
      { kind: 'tv' },
      request,
      v => v
    )
  ).toBeNull();
  const a = toCandidate(
    { title: 'Example Show S01E01', hash, seeders: 1 },
    p,
    'imdb',
    { kind: 'tv' },
    request,
    v => v
  )!;
  expect(
    mergeCandidate(a, { ...a, provider: 'other', broadcasters: 8, watchers: 3 })
  ).toMatchObject({ provider: 'eztv', broadcasters: 8, watchers: 3 });
  expect(
    toCandidate(
      { title: 'Example Showdown S01E01', hash },
      p,
      'title',
      { kind: 'tv' },
      request,
      v => v
    )
  ).toBeNull();
});
it('keeps outbound fetch calls confined to http/', () => {
  const visit = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (file.endsWith('.ts') && !file.includes('/http/'))
        expect(readFileSync(file, 'utf8')).not.toMatch(/\bfetch\s*\(/);
    }
  };
  visit(join(import.meta.dir, '../src'));
});

it('normalizes a cached ID-only response separately for each requested episode', async () => {
  let requests = 0;
  const { client, admin, db } = setup(url => {
    if (url.host === 'api.nordvpn.com') return Response.json({ protected: false });
    requests++;
    return Response.json({
      torrents_count: 2,
      torrents: [1, 2].map(episode => ({
        title: `Example Show S01E0${episode} 1080p`,
        hash: String(episode).repeat(40),
        seeds: 10,
        size_bytes: '1000',
        date_released_unix: 0,
      })),
    });
  });
  useProviders(db, [{ id: 'tvapi', yaml: tvApi('tvapi', 'tv'), priority: 10 }]);
  await ready(admin);
  expect((await collect(client.search(request))).find(i => i.type === 'candidate')).toMatchObject({
    candidate: { episode: 1 },
  });
  expect(
    (await collect(client.search({ ...request, episode: 2 }))).find(i => i.type === 'candidate')
  ).toMatchObject({ candidate: { episode: 2 } });
  expect(requests).toBe(1);
  db.close();
});

it("searches and matches the titles in the profiles' other languages", () => {
  const movie: SourceSearchRequest = {
    media: {
      kind: 'movie',
      tmdbId: 120,
      imdbId: null,
      title: 'The Lord of the Rings',
      localizedTitles: ['Il Signore degli Anelli'],
      year: 2001,
    },
    purpose: 'interactive',
  };
  const provider = {
    ...stubProvider,
    caps: { movie: ['q'], tv: [], anime: [] },
  } as unknown as Provider;
  expect(variantsFor(provider, movie).map(variant => variant.query)).toEqual([
    { kind: 'movie', q: 'The Lord of the Rings 2001' },
    { kind: 'movie', q: 'Il Signore degli Anelli 2001' },
  ]);
  const match = (title: string) =>
    toCandidate({ title, hash }, stubProvider, 'title', { kind: 'movie' }, movie, v => v);
  expect(match('Il Signore degli Anelli 2001 1080p ITA')).not.toBeNull();
  expect(match('The Lord of the Rings 2001 1080p')).not.toBeNull();
  expect(match('Il Signore del Mondo 2001 1080p')).toBeNull();
});
it('searches a language by its titles and the title with its release tag only', () => {
  const provider = {
    ...stubProvider,
    caps: { movie: ['q', 'imdbid'], tv: ['q', 'imdbid'], anime: [] },
  } as unknown as Provider;
  const media = {
    kind: 'movie' as const,
    tmdbId: 120,
    imdbId: 'tt0120737',
    title: 'The Lord of the Rings',
    localizedTitles: ['Il Signore degli Anelli'],
    year: 2001,
  };
  expect(
    variantsFor(provider, { media, purpose: 'interactive', language: 'it' }).map(v => v.query)
  ).toEqual([
    { kind: 'movie', q: 'Il Signore degli Anelli 2001' },
    { kind: 'movie', q: 'The Lord of the Rings 2001 ITA' },
  ]);
  // A language without a common tag: its own titles alone
  expect(
    variantsFor(provider, {
      media: { ...media, kind: 'show', localizedTitles: ['Žiedų valdovas'] },
      season: 1,
      episode: 2,
      purpose: 'interactive',
      language: 'xx',
    }).map(v => v.query)
  ).toEqual([
    { kind: 'tv', q: 'Žiedų valdovas S01E02' },
    { kind: 'tv', q: 'Žiedų valdovas S01' },
  ]);
  // Neither a tag nor titles of its own: the title's own queries, rather than none
  expect(
    variantsFor(provider, {
      media: { ...media, localizedTitles: undefined },
      purpose: 'interactive',
      language: 'lt',
    }).map(v => v.query)
  ).toEqual([{ kind: 'movie', q: 'The Lord of the Rings 2001' }]);
});
it('asks a provider serving only that language by id in a language search', () => {
  const addon = {
    ...stubProvider,
    caps: { movie: ['imdbid'], tv: ['imdbid', 'season', 'ep'], anime: [] },
  } as unknown as Provider;
  const media = {
    kind: 'movie' as const,
    tmdbId: 259316,
    imdbId: 'tt3183660',
    title: 'Fantastic Beasts and Where to Find Them',
    localizedTitles: ['Animali fantastici e dove trovarli'],
    year: 2016,
  };
  const search = (provider: Provider, language: string) =>
    variantsFor(provider, { media, purpose: 'interactive', language }).map(v => v.query);
  // An Italian addon in an Italian search: by IMDb id, as its catalogue is all Italian
  const italian = { ...addon, targetLanguages: ['it'] } as unknown as Provider;
  expect(search(italian, 'it')).toEqual([{ kind: 'movie', imdbid: 'tt3183660' }]);
  // Not for another language, nor for an addon of every language (its own search did that)
  expect(search(italian, 'fr')).toEqual([]);
  expect(search(addon, 'it')).toEqual([]);
  // One serving more languages than the one asked for: its id search isn't the language's
  const bilingual = { ...addon, targetLanguages: ['es', 'en'] } as unknown as Provider;
  expect(search(bilingual, 'es')).toEqual([]);
});
it('preserves season zero specials', () => {
  const c = toCandidate(
    { title: 'Example Show S00E01', hash, season: 0, episode: 1 },
    stubProvider,
    'imdb',
    { kind: 'tv' },
    { ...request, season: 0 },
    v => v
  );
  expect(c).toMatchObject({ season: 0, episode: 1, batch: false });
});
it('spreads background searches across equally ranked providers by remaining budget', async () => {
  let time = Date.now();
  const calls: string[] = [];
  const { client, admin, db } = setup(
    url => {
      calls.push(url.host);
      if (url.host === 'a')
        return Response.json({
          results: [
            { n: 'Example Movie 2020 1080p', h: 'a'.repeat(40), se: 20 },
            { n: 'Example Movie 2020 720p', h: 'b'.repeat(40), se: 20 },
            { n: 'Example Movie 2020 2160p', h: 'c'.repeat(40), se: 20 },
          ],
        });
      return Response.json({
        data: {
          movies: [
            {
              title_long: 'Another Movie 2020 1080p',
              imdb_code: 'tt7654321',
              torrents: ['d', 'e', 'f'].map(h => ({ hash: h.repeat(40), seeds: 20 })),
            },
          ],
        },
      });
    },
    () => time
  );
  useProviders(db, [
    { id: 'a', yaml: idTitle('a', 'a'), priority: 10 },
    { id: 'b', yaml: movieApi('b', 'b'), priority: 10 },
  ]);
  await ready(admin);
  await collect(
    client.search({
      ...request,
      media: { kind: 'movie', tmdbId: 1, imdbId: 'tt1234567', title: 'Example Movie', year: 2020 },
    })
  );
  time += 60_000;
  await collect(
    client.search({
      ...request,
      media: { kind: 'movie', tmdbId: 2, imdbId: 'tt7654321', title: 'Another Movie', year: 2020 },
    })
  );
  expect(calls).toEqual(['a', 'b']);
  db.close();
});

it('stops at a healthy release, unless the search is exhaustive', async () => {
  const calls: string[] = [];
  const { client, admin, db } = setup(url => {
    calls.push(url.host);
    if (url.host === 'a')
      return Response.json({
        results: [{ n: 'Example.Show.S01E01.1080p', h: 'a'.repeat(40), se: 50, i: 'tt1234567' }],
      });
    return Response.json({
      results: [{ n: 'Example.Show.S01E01.1080p.DUAL', h: 'b'.repeat(40), se: 20, i: 'tt1234567' }],
    });
  });
  useProviders(db, [
    { id: 'a', yaml: idTitle('a', 'a'), priority: 10 },
    { id: 'b', yaml: idTitle('b', 'b'), priority: 20 },
  ]);
  await ready(admin);
  const hashes = (items: SourceSearchItem[]) =>
    items.filter(i => i.type === 'candidate').map(i => i.candidate.hash);

  expect(hashes(await collect(client.search(request)))).toEqual(['a'.repeat(40)]);
  expect(calls).toEqual(['a']);

  const exhaustive = await collect(client.search({ ...request, exhaustive: true }));
  expect(new Set(hashes(exhaustive))).toEqual(new Set(['a'.repeat(40), 'b'.repeat(40)]));
  expect(calls).toContain('b');
  expect(exhaustive.at(-1)).toMatchObject({ type: 'summary', complete: true });
  db.close();
});

it('asks preferred providers first, one at a time, and credits every provider of a release', async () => {
  const calls: string[] = [];
  const { client, admin, db } = setup(url => {
    calls.push(url.host);
    return Response.json({
      results: [{ n: 'Example.Show.S01E01.1080p', h: 'a'.repeat(40), se: 50, i: 'tt1234567' }],
    });
  });
  useProviders(db, [
    { id: 'a', yaml: idTitle('a', 'a'), priority: 10 },
    { id: 'b', yaml: idTitle('b', 'b'), priority: 20 },
    { id: 'c', yaml: idTitle('c', 'c'), priority: 30 },
  ]);
  await ready(admin);

  const preferred = await collect(
    client.search({ ...request, purpose: 'interactive', preferProviders: ['test-c', 'nope'] })
  );
  // The first preferred provider was enough: nobody else was asked
  expect(calls).toEqual(['c']);
  expect(preferred.at(-1)).toMatchObject({ type: 'summary', category: 'tv' });

  calls.length = 0;
  const all = await collect(client.search({ ...request, exhaustive: true }));
  const last = all.filter(i => i.type === 'candidate').at(-1);
  expect(last?.type === 'candidate' && [...last.candidate.providers!].sort()).toEqual([
    'test-a',
    'test-b',
    'test-c',
  ]);
  db.close();
});

it('waits for a slow preferred provider instead of hedging past it', async () => {
  const log: string[] = [];
  const { client, admin, db } = setup(async url => {
    log.push(`${url.host}:start`);
    // Far past the 10 ms hedge
    if (url.host === 'slow') await new Promise(resolve => setTimeout(resolve, 80));
    log.push(`${url.host}:end`);
    return Response.json({ results: [] });
  });
  useProviders(db, [
    { id: 'slow', yaml: idTitle('slow', 'slow'), priority: 30 },
    { id: 'b', yaml: idTitle('b', 'b'), priority: 10 },
  ]);
  await ready(admin);

  await collect(
    client.search({ ...request, purpose: 'interactive', preferProviders: ['test-slow'] })
  );

  // Each provider asks once per title variant: none of B's before the slow one's last answer
  expect(log.indexOf('b:start')).toBeGreaterThan(log.lastIndexOf('slow:end'));
  expect(log.indexOf('slow:start')).toBe(0);
  db.close();
});

it('accepts the longest provider IDs a definition source can make', async () => {
  const { client, admin, db } = setup(() => Response.json({ results: [] }));
  useProviders(db, [{ id: 'a', yaml: idTitle('a', 'a'), priority: 10 }]);
  await ready(admin);
  // A hostname slug (up to 253 characters), a dash, and a definition ID (up to 64)
  const longest = `${'h'.repeat(253)}-${'d'.repeat(64)}`;

  const items = await collect(
    client.search({ ...request, preferProviders: [longest], skipProviders: [longest] })
  );

  expect(items.at(-1)).toMatchObject({ type: 'summary' });
  db.close();
});

it('keeps the interactive budget reserve usable while the same background query is rejected', async () => {
  const { client, admin, db } = setup(() =>
    Response.json({
      torrents_count: 1,
      torrents: [
        {
          title: 'Example Show S01E01 1080p',
          hash,
          seeds: 10,
          size_bytes: '1000',
          date_released_unix: 0,
        },
      ],
    })
  );
  useProviders(db, [{ id: 'tvapi', yaml: tvApi('tvapi', 'tv'), priority: 10 }]);
  await ready(admin, { SOURCES_DEFAULT_DAILY_BUDGET: '1' });
  const [background, interactive] = await Promise.all([
    collect(client.search(request)),
    collect(client.search({ ...request, purpose: 'interactive' })),
  ]);
  expect(background.at(-1)).toMatchObject({ providersSkipped: ['test-tvapi'] });
  expect(interactive.find(i => i.type === 'candidate')).toMatchObject({ candidate: { hash } });
  db.close();
});

it('orders show evidence, language matches, category evidence, unrestricted and fallback providers', async () => {
  const calls: string[] = [];
  const { client, admin, db } = setup(url => {
    calls.push(url.host);
    return Response.json({ results: [] });
  });
  useProviders(
    db,
    ['fallback', 'general', 'category', 'italian', 'show'].map((id, index) => ({
      id,
      priority: 10 * (index + 1),
      yaml: idTitle(id, id).replace('en-US', id === 'italian' ? 'it-IT' : 'en-US'),
    }))
  );
  await ready(admin);
  await client.updateProvider({ id: 'test-general', settings: { targetLanguages: '*' } });
  await client.updateProvider({ id: 'test-fallback', settings: { targetLanguages: 'fr' } });
  await client.updateProvider({ id: 'test-italian', settings: { targetLanguages: 'it' } });
  await collect(
    client.search({
      ...request,
      audioLanguage: 'it',
      exhaustive: true,
      preferProviders: ['test-show', 'test-category'],
      showPreferenceCount: 1,
    })
  );
  expect([...new Set(calls)]).toEqual(['show', 'italian', 'category', 'general', 'fallback']);
  calls.length = 0;
  await client.updateProvider({ id: 'test-fallback', settings: { targetLanguages: 'es,it' } });
  await client.updateProvider({ id: 'test-italian', settings: { targetLanguages: '' } });
  await collect(
    client.search({
      ...request,
      media: { ...request.media, tmdbId: 124, imdbId: 'tt7654321', title: 'Another Show' },
      audioLanguage: 'it',
    })
  );
  expect([...new Set(calls)]).toEqual(['fallback', 'italian', 'general', 'category', 'show']);
  db.close();
});

it('scopes supplemental coverage by language and HTTP preference across the service boundary', async () => {
  const { client, admin, db } = setup(() => Response.json({ results: [] }));
  useProviders(db, [{ id: 'a', yaml: idTitle('a', 'a'), priority: 10 }]);
  await ready(admin);
  const refresh = { ...request, supplemental: true, audioLanguage: 'it', acceptHttp: true };
  await collect(client.search(request));
  for (const [options, skipped] of [
    [refresh, false],
    [refresh, true],
    [{ ...refresh, preferHttp: true }, false],
    [{ ...refresh, audioLanguage: 'fr' }, false],
    [{ ...refresh, supplemental: false }, false],
  ] as const) {
    const items = await collect(client.search(options));
    expect(items.at(-1)).toMatchObject({ providersSkipped: skipped ? ['test-a'] : [] });
  }
  db.close();
});
