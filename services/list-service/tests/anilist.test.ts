import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';

import { AniListLists, currentSeason } from '../src/anilist';
import { listPage } from '../src/list-page-cache';

const NOW = Date.parse('2026-11-07T12:00:00Z');
const URLS = { anilist: 'https://anilist.invalid/', animeLists: 'https://lists.invalid/ids.json' };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Two cours of one invented show, a film, an entry TMDB lacks and a film known only by IMDb.
const fribb = [
  { anilist_id: 11, themoviedb_id: { tv: 900 } },
  { anilist_id: 12, themoviedb_id: { tv: 900 } },
  { anilist_id: 13, themoviedb_id: { movie: [77] }, imdb_id: ['tt0000077'] },
  { anilist_id: 14 },
  { anilist_id: 15, imdb_id: 'tt0000015' },
];
const media = [
  { id: 12, format: 'TV' },
  { id: 11, format: 'TV' },
  { id: 13, format: 'MOVIE' },
  { id: 14, format: 'ONA' },
  { id: 15, format: 'MOVIE' },
];

const setup = (anilistStatus = 200) => {
  const dir = mkdtempSync(join(tmpdir(), 'anilist-'));
  dirs.push(dir);
  const calls: { url: string; variables?: Record<string, unknown> }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === URLS.animeLists) {
      calls.push({ url });
      return Response.json(fribb);
    }
    const body = JSON.parse(String(init?.body)) as { variables: Record<string, unknown> };
    calls.push({ url, variables: body.variables });
    if (anilistStatus !== 200) return new Response('busy', { status: anilistStatus });
    return Response.json({
      data: { Page: { pageInfo: { total: 120, lastPage: 3 }, media } },
    });
  }) as typeof fetch;
  return { dir, calls, aniList: new AniListLists(dir, fetchImpl, () => NOW, URLS, 0) };
};

describe('AniList lists', () => {
  it.each([
    ['2026-01-15', 'WINTER', 2026],
    ['2026-04-01', 'SPRING', 2026],
    ['2026-08-31', 'SUMMER', 2026],
    ['2026-11-07', 'FALL', 2026],
    ['2026-12-20', 'WINTER', 2027],
  ])('places %s in the %s %d season', (date, season, seasonYear) => {
    expect(currentSeason(new Date(date))).toEqual({ season, seasonYear });
  });

  it('asks AniList for this season and maps entries to TMDB', async () => {
    const { aniList, calls } = setup();
    const page = await aniList.page('anilist-season-popular', 2);
    expect(calls.find(c => c.url === URLS.anilist)?.variables).toEqual({
      page: 2,
      perPage: 50,
      sort: ['POPULARITY_DESC'],
      season: 'FALL',
      seasonYear: 2026,
    });
    expect(page).toEqual({
      items: [
        { show: { ids: { tmdb: 900 } } },
        { show: { ids: { tmdb: 900 } } },
        { movie: { ids: { tmdb: 77, imdb: 'tt0000077' } } },
        { movie: { ids: { tmdb: null, imdb: 'tt0000015' } } },
      ],
      totalItems: 120,
      totalPages: 3,
    });
  });

  it('holds AniList requests for the Retry-After of a 429', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anilist-'));
    dirs.push(dir);
    const times: number[] = [];
    let limited = true;
    const fetchImpl = (async (input: string | URL | Request) => {
      // A slow id download must not hold back the cooldown
      if (String(input) === URLS.animeLists)
        return new Promise<Response>(resolve =>
          setTimeout(() => resolve(Response.json(fribb)), 300)
        );
      times.push(Date.now());
      if (limited) {
        limited = false;
        return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
      }
      return Response.json({ data: { Page: { pageInfo: { total: 1, lastPage: 1 }, media } } });
    }) as typeof fetch;
    const aniList = new AniListLists(dir, fetchImpl, () => NOW, URLS, 0);
    const [limitedPage, nextPage] = await Promise.allSettled([
      aniList.page('anilist-trending', 1),
      aniList.page('anilist-trending', 2),
    ]);
    expect(limitedPage.status).toBe('rejected');
    expect(nextPage.status).toBe('fulfilled');
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(950);
  });

  it('fails a page whose wait in the lane runs past its deadline, without fetching it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anilist-'));
    dirs.push(dir);
    let fetched = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input) === URLS.animeLists) return Response.json(fribb);
      fetched += 1;
      return Response.json({ data: { Page: { pageInfo: { total: 1, lastPage: 1 }, media } } });
    }) as typeof fetch;
    // Requests 1 s apart, 300 ms for each page
    const aniList = new AniListLists(dir, fetchImpl, () => NOW, URLS, 1_000, 300);
    const [first, second] = await Promise.allSettled([
      aniList.page('anilist-trending', 1),
      aniList.page('anilist-trending', 2),
    ]);
    expect(first.status).toBe('fulfilled');
    expect(second.status).toBe('rejected');
    expect(fetched).toBe(1);
  });

  it('stops waiting for a slow id download at the page deadline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anilist-'));
    dirs.push(dir);
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input) === URLS.animeLists)
        return new Promise<Response>(resolve =>
          setTimeout(() => resolve(Response.json(fribb)), 2_000)
        );
      return Response.json({ data: { Page: { pageInfo: { total: 1, lastPage: 1 }, media } } });
    }) as typeof fetch;
    const aniList = new AniListLists(dir, fetchImpl, () => NOW, URLS, 0, 300);
    const begin = Date.now();
    await expect(aniList.page('anilist-trending', 1)).rejects.toThrow();
    expect(Date.now() - begin).toBeLessThan(1_500);
  });

  it('filters anime movies and genre rows with the filtered query', async () => {
    const { aniList, calls } = setup();
    await aniList.page('anilist-movies', 1);
    await aniList.page('anilist-genre-sci-fi', 1);
    const requests = calls.filter(c => c.url === URLS.anilist).map(c => c.variables);
    expect(requests).toEqual([
      { page: 1, perPage: 50, sort: ['POPULARITY_DESC'], formats: ['MOVIE'] },
      {
        page: 1,
        perPage: 50,
        sort: ['POPULARITY_DESC'],
        genres: ['Sci-Fi'],
        formats: ['TV', 'TV_SHORT', 'ONA', 'OVA', 'MOVIE', 'SPECIAL'],
      },
    ]);
    expect(aniList.has('anilist-genre-cooking')).toBe(false);
    expect(aniList.has('anilist-top-rated')).toBe(true);
  });

  it('serves one row per show and keeps the id list on disk', async () => {
    const { dir, aniList, calls } = setup();
    const database = new Database(':memory:');
    database.run(`CREATE TABLE list_pages (
      subject_id TEXT NOT NULL, list_id TEXT NOT NULL, page INTEGER NOT NULL,
      payload TEXT NOT NULL, fetched_at INTEGER NOT NULL,
      PRIMARY KEY (subject_id, list_id, page)
    )`);
    const result = await listPage({
      database,
      listId: 'anilist-trending',
      page: 1,
      association: () => null,
      accessToken: async () => 'unused',
      fetchPage: async () => {
        throw new Error('Trakt is not used');
      },
      seal: value => value,
      open: value => value,
      aniList,
    });
    expect(result.items.map((item: { media: unknown }) => item.media)).toEqual([
      { mediaType: 'tv', ids: { tmdb: 900 } },
      { mediaType: 'movie', ids: { tmdb: 77, imdb: 'tt0000077' } },
      { mediaType: 'movie', ids: { imdb: 'tt0000015' } },
    ]);
    database.close();
    // A restarted service reads the saved ids instead of downloading them again.
    const restarted = new AniListLists(
      dir,
      (async () => Response.json({ data: { Page: { media } } })) as unknown as typeof fetch,
      () => NOW,
      URLS,
      0
    );
    expect((await restarted.page('anilist-all-time-popular', 1)).items).toHaveLength(4);
    expect(calls.filter(c => c.url === URLS.animeLists)).toHaveLength(1);
  });

  it('fails a page AniList does not answer', async () => {
    const { aniList } = setup(429);
    await expect(aniList.page('anilist-trending', 1)).rejects.toThrow('AniList HTTP 429');
    await expect(aniList.page('unknown', 1)).rejects.toThrow('List not found');
  });

  it('does not take inherited names for lists', async () => {
    const { aniList } = setup();
    expect(aniList.has('constructor')).toBe(false);
    await expect(aniList.page('toString', 1)).rejects.toThrow('List not found');
  });

  it('serves a stale id list while it refreshes, and waits before retrying a failed refresh', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anilist-'));
    dirs.push(dir);
    let now = NOW;
    let listDownloads = 0;
    let finishDownload: (response: Response) => void = () => undefined;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input) === URLS.animeLists) {
        listDownloads++;
        // The first download succeeds; later ones hang until told to fail.
        if (listDownloads === 1) return Response.json(fribb);
        return new Promise<Response>(resolve => {
          finishDownload = resolve;
        });
      }
      return Response.json({ data: { Page: { media } } });
    }) as typeof fetch;
    const aniList = new AniListLists(dir, fetchImpl, () => now, URLS, 0);
    expect((await aniList.page('anilist-trending', 1)).items).toHaveLength(4);

    now += 8 * 86400_000;
    // The refresh is still running, yet the page is served from the old copy.
    expect((await aniList.page('anilist-trending', 1)).items).toHaveLength(4);
    expect(listDownloads).toBe(2);
    finishDownload(new Response('down', { status: 503 }));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect((await aniList.page('anilist-trending', 1)).items).toHaveLength(4);
    expect(listDownloads).toBe(2);
    now += 3600_000;
    await aniList.page('anilist-trending', 1);
    expect(listDownloads).toBe(3);
  });

  it('retries a failed first download after seconds, not an hour', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'anilist-'));
    dirs.push(dir);
    let now = NOW;
    let listDownloads = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input) === URLS.animeLists) {
        listDownloads++;
        return listDownloads === 1 ? new Response('down', { status: 503 }) : Response.json(fribb);
      }
      return Response.json({ data: { Page: { media } } });
    }) as typeof fetch;
    const aniList = new AniListLists(dir, fetchImpl, () => now, URLS, 0);

    await expect(aniList.page('anilist-trending', 1)).rejects.toThrow();
    // Within the short cooldown nothing new starts.
    await expect(aniList.page('anilist-trending', 1)).rejects.toThrow('Anime list unavailable');
    expect(listDownloads).toBe(1);

    now += 30_000;
    expect((await aniList.page('anilist-trending', 1)).items).toHaveLength(4);
    expect(listDownloads).toBe(2);
  });
});
