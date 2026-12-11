import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';

import { listPage } from '../src/list-page-cache';
import { TraktClient } from '../src/trakt-client';

const setup = () => {
  const database = new Database(':memory:');
  database.run(`CREATE TABLE list_pages (
    subject_id TEXT NOT NULL, list_id TEXT NOT NULL, page INTEGER NOT NULL,
    payload TEXT NOT NULL, fetched_at INTEGER NOT NULL,
    PRIMARY KEY (subject_id, list_id, page)
  )`);
  let connection: { connection_id: string } | null = { connection_id: 'account-a' };
  const fetchPage = async (_path: string) => ({
    items: [{ movie: { ids: { trakt: 1, tmdb: 10 } } }],
    totalItems: 1,
    totalPages: 1,
  });
  const call = (overrides: Partial<Parameters<typeof listPage>[0]> = {}) =>
    listPage({
      database,
      listId: 'trakt-watchlist-movies',
      subjectId: 'user-1',
      page: 1,
      association: () => connection,
      accessToken: async (_subject, id) => {
        if (connection?.connection_id !== id) throw new Error('Trakt account connection changed');
        return 'token';
      },
      fetchPage,
      seal: value => value,
      open: value => value,
      ...overrides,
    });
  return { database, call, setConnection: (next: typeof connection) => (connection = next) };
};

describe('personal Trakt list page cache', () => {
  it('requires a live association before serving a fresh cached personal page', async () => {
    const { database, call, setConnection } = setup();
    await call();
    database.query('UPDATE list_pages SET fetched_at = ?1').run(Date.now());
    setConnection(null);
    await expect(call()).rejects.toThrow('not connected');
    database.close();
  });

  it('does not use an expired personal cache as a disconnected fallback', async () => {
    const { database, call, setConnection } = setup();
    await call();
    database.query('UPDATE list_pages SET fetched_at = 0').run();
    setConnection(null);
    await expect(call()).rejects.toThrow('not connected');
    database.close();
  });

  it('does not return or cache a page fetched under a replaced account', async () => {
    const { database, call, setConnection } = setup();
    let finish!: (value: { items: unknown[]; totalItems: number; totalPages: number }) => void;
    const pending = call({
      fetchPage: () => new Promise(resolve => (finish = resolve)),
    });
    await Promise.resolve();
    setConnection({ connection_id: 'account-b' });
    finish({ items: [{ movie: { ids: { trakt: 2, tmdb: 20 } } }], totalItems: 1, totalPages: 1 });
    await expect(pending).rejects.toThrow('connection changed');
    expect(database.query('SELECT COUNT(*) AS count FROM list_pages').get()).toEqual({ count: 0 });
    database.close();
  });

  it('serves an expired personal page after a provider timeout while its account remains connected', async () => {
    const { database, call } = setup();
    const cached = await call();
    database.query('UPDATE list_pages SET fetched_at = 0').run();
    const stale = await call({
      fetchPage: async () => {
        throw new Error('provider unavailable');
      },
    });
    expect(stale).toEqual(cached);
    database.close();
  });

  it('serves stale public pages after provider failure', async () => {
    const { database } = setup();
    const first = await listPage({
      database,
      listId: 'trakt-movies-watched-weekly',
      subjectId: 'user-1',
      page: 1,
      association: () => null,
      accessToken: async () => 'unused',
      fetchPage: async () => ({
        items: [{ movie: { ids: { trakt: 3, tmdb: 30 } } }],
        totalItems: 1,
        totalPages: 1,
      }),
      seal: value => value,
      open: value => value,
    });
    expect(database.query('SELECT subject_id FROM list_pages').get()).toEqual({ subject_id: '' });
    database.query('UPDATE list_pages SET fetched_at = 0').run();
    const stale = await listPage({
      database,
      listId: 'trakt-movies-watched-weekly',
      page: 1,
      association: () => null,
      accessToken: async () => 'unused',
      fetchPage: async () => {
        throw new Error('provider unavailable');
      },
      seal: value => value,
      open: value => value,
    });
    expect(stale).toEqual(first);
    database.close();
  });
});

describe('popular community Trakt list pages', () => {
  it('loads mixed movies and shows from the list endpoint by Trakt id', async () => {
    const database = new Database(':memory:');
    database.run(`CREATE TABLE list_pages (
      subject_id TEXT NOT NULL, list_id TEXT NOT NULL, page INTEGER NOT NULL,
      payload TEXT NOT NULL, fetched_at INTEGER NOT NULL,
      PRIMARY KEY (subject_id, list_id, page)
    )`);
    let requestedPath = '';
    const result = await listPage({
      database,
      listId: 'trakt-community-42',
      page: 1,
      association: () => null,
      accessToken: async () => 'unused',
      fetchPage: async path => {
        requestedPath = path;
        return {
          items: [
            { movie: { ids: { trakt: 1, tmdb: 10 } } },
            { movie: { ids: { trakt: 1, tmdb: 10 } } },
            { show: { ids: { trakt: 2, tmdb: 20 } } },
          ],
          totalItems: 3,
          totalPages: 1,
        };
      },
      seal: value => value,
      open: value => value,
    });
    expect(requestedPath).toBe('/lists/42/items?page=1&limit=50');
    expect(result.items.map(item => item.media.mediaType)).toEqual(['movie', 'tv']);
    expect(result.items.map(item => item.media.ids.tmdb)).toEqual([10, 20]);
    expect(result.totalItems).toBe(2);
    database.close();
  });
});

const memoryDatabase = () => {
  const database = new Database(':memory:');
  database.run(`CREATE TABLE list_pages (
    subject_id TEXT NOT NULL, list_id TEXT NOT NULL, page INTEGER NOT NULL,
    payload TEXT NOT NULL, fetched_at INTEGER NOT NULL,
    PRIMARY KEY (subject_id, list_id, page)
  )`);
  return database;
};

describe('mixed Trakt lists', () => {
  it('interleaves trending movies and shows, 25 of each per page', async () => {
    const database = memoryDatabase();
    const paths: string[] = [];
    const result = await listPage({
      database,
      listId: 'trakt-trending',
      page: 2,
      association: () => null,
      accessToken: async () => 'unused',
      fetchPage: async path => {
        paths.push(path);
        return path.startsWith('/movies')
          ? {
              items: [
                { watchers: 9, movie: { ids: { trakt: 1, tmdb: 10 } } },
                { watchers: 8, movie: { ids: { trakt: 2, tmdb: 11 } } },
              ],
              totalItems: 60,
              totalPages: 3,
            }
          : {
              items: [{ watchers: 7, show: { ids: { trakt: 3, tmdb: 20 } } }],
              totalItems: 26,
              totalPages: 2,
            };
      },
      seal: value => value,
      open: value => value,
    });
    expect(paths.sort()).toEqual([
      '/movies/trending?page=2&limit=25',
      '/shows/trending?page=2&limit=25',
    ]);
    expect(result.items.map(item => `${item.media.mediaType}:${item.media.ids.tmdb}`)).toEqual([
      'movie:10',
      'tv:20',
      'movie:11',
    ]);
    expect(result.totalItems).toBe(86);
    expect(result.totalPages).toBe(3);
    database.close();
  });

  it('reads recommendations once, unpaginated, with the user token', async () => {
    const database = memoryDatabase();
    const calls: Array<{ path: string; token?: string; paginated?: boolean }> = [];
    const call = (page: number) =>
      listPage({
        database,
        listId: 'trakt-recommendations',
        subjectId: 'user-1',
        page,
        association: () => ({ connection_id: 'account-a' }),
        accessToken: async () => 'token',
        fetchPage: async (path, token, options) => {
          calls.push({ path, token, paginated: options?.paginated });
          return path.startsWith('/recommendations/movies')
            ? { items: [{ ids: { trakt: 1, tmdb: 10 } }], totalItems: 1, totalPages: 1 }
            : { items: [{ ids: { trakt: 2, tmdb: 20 } }], totalItems: 1, totalPages: 1 };
        },
        seal: value => value,
        open: value => value,
      });
    const first = await call(1);
    expect(first.items.map(item => item.media.mediaType)).toEqual(['movie', 'tv']);
    expect(first.totalItems).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls.every(entry => entry.token === 'token' && entry.paginated === false)).toBe(true);
    expect(calls.map(entry => entry.path)).toContain(
      '/recommendations/movies?limit=50&ignore_collected=true&ignore_watchlisted=true'
    );
    const second = await call(2);
    expect(second.items).toEqual([]);
    expect(calls).toHaveLength(2);
    database.close();
  });

  it('refuses recommendations without a connected account', async () => {
    const database = memoryDatabase();
    await expect(
      listPage({
        database,
        listId: 'trakt-recommendations',
        subjectId: 'user-1',
        page: 1,
        association: () => null,
        accessToken: async () => 'token',
        fetchPage: async () => ({ items: [], totalItems: 0, totalPages: 0 }),
        seal: value => value,
        open: value => value,
      })
    ).rejects.toThrow('not connected');
    database.close();
  });
});

describe('related Trakt titles', () => {
  it('finds the Trakt id of a TMDB title, then its related titles', async () => {
    const database = memoryDatabase();
    const paths: string[] = [];
    const result = await listPage({
      database,
      listId: 'trakt-related-show-1396',
      page: 1,
      association: () => null,
      accessToken: async () => 'unused',
      fetchPage: async path => {
        paths.push(path);
        return path.startsWith('/search')
          ? {
              items: [{ type: 'show', show: { ids: { trakt: 1388 } } }],
              totalItems: 1,
              totalPages: 1,
            }
          : { items: [{ ids: { trakt: 5, tmdb: 60059 } }], totalItems: 1, totalPages: 1 };
      },
      seal: value => value,
      open: value => value,
    });
    expect(paths).toEqual(['/search/tmdb/1396?type=show', '/shows/1388/related?limit=50']);
    expect(result.items.map(item => item.media)).toEqual([
      { mediaType: 'tv', ids: { trakt: 5, tmdb: 60059 } },
    ]);
    database.close();
  });

  it('reads Trakt answers without pagination headers as one page', async () => {
    const database = memoryDatabase();
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      return Response.json(
        url.includes('/search/')
          ? [{ type: 'movie', movie: { ids: { trakt: 7, tmdb: 438631 } } }]
          : [{ ids: { trakt: 8, tmdb: 693134 } }, { ids: { trakt: 9, tmdb: 49751 } }]
      );
    }) as typeof fetch;
    try {
      const client = new TraktClient('client', 'https://trakt.example', 'https://auth', 'cb');
      const call = (page: number) =>
        listPage({
          database,
          listId: 'trakt-related-movie-438631',
          page,
          association: () => null,
          accessToken: async () => 'unused',
          fetchPage: (path, token, options) => client.page(path, token, options),
          seal: value => value,
          open: value => value,
        });
      const first = await call(1);
      expect(first.items.map(item => item.media.ids.tmdb)).toEqual([693134, 49751]);
      expect(first).toMatchObject({ totalItems: 2, totalPages: 1 });
      const second = await call(2);
      expect(second.items).toEqual([]);
      expect(urls).toHaveLength(2);
    } finally {
      globalThis.fetch = realFetch;
      database.close();
    }
  });

  it('is empty for a title Trakt does not know', async () => {
    const database = memoryDatabase();
    const result = await listPage({
      database,
      listId: 'trakt-related-movie-42',
      page: 1,
      association: () => null,
      accessToken: async () => 'unused',
      fetchPage: async () => ({ items: [], totalItems: 0, totalPages: 0 }),
      seal: value => value,
      open: value => value,
    });
    expect(result.items).toEqual([]);
    expect(result.totalItems).toBe(0);
    database.close();
  });

  it('rejects unknown list ids', async () => {
    const database = memoryDatabase();
    await expect(
      listPage({
        database,
        listId: 'trakt-related-person-1',
        page: 1,
        association: () => null,
        accessToken: async () => 'unused',
        fetchPage: async () => ({ items: [], totalItems: 0, totalPages: 0 }),
        seal: value => value,
        open: value => value,
      })
    ).rejects.toThrow('List not found');
    database.close();
  });
});

describe('AniList page cancellation', () => {
  it('stops a shared AniList page only once every caller has cancelled', async () => {
    const { database, call } = setup();
    let signal!: AbortSignal;
    const aniList = {
      has: () => true,
      page: (_listId: string, _page: number, pageSignal?: AbortSignal) => {
        signal = pageSignal!;
        return new Promise<never>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        );
      },
    } as unknown as NonNullable<Parameters<typeof listPage>[0]['aniList']>;
    const first = new AbortController();
    const second = new AbortController();
    const pages = [
      call({ listId: 'anilist-trending', aniList, signal: first.signal }),
      call({ listId: 'anilist-trending', aniList, signal: second.signal }),
    ].map(page => page.catch((error: unknown) => error));

    first.abort(new Error('first left'));
    expect(signal.aborted).toBe(false);
    second.abort(new Error('second left'));
    expect(signal.aborted).toBe(true);
    expect(await Promise.all(pages)).toEqual([new Error('second left'), new Error('second left')]);
    database.close();
  });

  it('starts a new fetch for a caller arriving after every earlier one cancelled', async () => {
    const { database, call } = setup();
    let calls = 0;
    const aniList = {
      has: () => true,
      page: (_listId: string, _page: number, signal?: AbortSignal) => {
        calls += 1;
        if (calls > 1) return Promise.resolve({ items: [], totalItems: 0, totalPages: 1 });
        // The first fetch settles a moment after its abort, like a request leaving the lane
        return new Promise<never>((_resolve, reject) =>
          signal!.addEventListener('abort', () => setTimeout(() => reject(signal!.reason), 20), {
            once: true,
          })
        );
      },
    } as unknown as NonNullable<Parameters<typeof listPage>[0]['aniList']>;
    const leaving = new AbortController();
    const first = call({ listId: 'anilist-trending', aniList, signal: leaving.signal }).catch(
      (error: unknown) => error
    );
    leaving.abort(new Error('caller left'));

    await expect(call({ listId: 'anilist-trending', aniList })).resolves.toMatchObject({
      listId: 'anilist-trending',
      items: [],
    });
    expect(await first).toEqual(new Error('caller left'));
    expect(calls).toBe(2);
    database.close();
  });
});
