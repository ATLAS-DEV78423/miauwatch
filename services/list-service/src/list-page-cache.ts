import type { Database } from 'bun:sqlite';

import type { AniListLists } from './anilist';
import {
  mapMixedItems,
  normalizeListItems,
  normalizeMixedListItems,
  type TraktIds,
  type TraktItem,
} from './list-normalization';

const PUBLIC_PAGE_TTL_MS = 15 * 60 * 1000;
const PERSONAL_PAGE_TTL_MS = 2 * 60 * 1000;

/** One Trakt endpoint of a list; `bare` endpoints answer movie objects, not `{ movie }` entries. */
type Part = { path: string; mediaType: 'movie' | 'tv'; bare: boolean };
/**
 * A Trakt list: one endpoint, or a movie and a show endpoint whose pages are interleaved (a
 * movie, a show, …). Parts of a mixed list ask for 25 entries each, so a page still holds 50.
 * `paginated: false` endpoints answer everything at once (recommendations).
 */
type TraktSource = { personal: boolean; parts: Part[]; paginated?: boolean };

const movies = (path: string, bare = false): Part => ({ path, mediaType: 'movie', bare });
const shows = (path: string, bare = false): Part => ({ path, mediaType: 'tv', bare });

const traktLists: Record<string, TraktSource> = {
  'trakt-trending': {
    personal: false,
    parts: [movies('/movies/trending?limit=25'), shows('/shows/trending?limit=25')],
  },
  'trakt-movies-popular': {
    personal: false,
    parts: [movies('/movies/popular?limit=50', true)],
  },
  'trakt-shows-popular': {
    personal: false,
    parts: [shows('/shows/popular?limit=50', true)],
  },
  'trakt-shows-trending': {
    personal: false,
    parts: [shows('/shows/trending?limit=50')],
  },
  // The US weekend box office: ten films, not paginated.
  'trakt-movies-boxoffice': {
    personal: false,
    paginated: false,
    parts: [movies('/movies/boxoffice')],
  },
  'trakt-movies-watched-weekly': {
    personal: false,
    parts: [movies('/movies/watched/weekly?limit=50')],
  },
  'trakt-shows-watched-weekly': {
    personal: false,
    parts: [shows('/shows/watched/weekly?limit=50')],
  },
  'trakt-recommendations': {
    personal: true,
    paginated: false,
    parts: [
      movies(
        '/recommendations/movies?limit=50&ignore_collected=true&ignore_watchlisted=true',
        true
      ),
      shows('/recommendations/shows?limit=50&ignore_collected=true&ignore_watchlisted=true', true),
    ],
  },
  // Read by the backend to merge them into the local watchlist; home doesn't show them.
  'trakt-watchlist-movies': {
    personal: true,
    parts: [movies('/sync/watchlist/movies?limit=50')],
  },
  'trakt-watchlist-shows': {
    personal: true,
    parts: [shows('/sync/watchlist/shows?limit=50')],
  },
  'trakt-favorites': {
    personal: true,
    parts: [
      movies('/users/me/favorites/movies?limit=25'),
      shows('/users/me/favorites/shows?limit=25'),
    ],
  },
};
/**
 * A page fetch shared by every caller asking for it meanwhile. Its `controller` aborts once every
 * caller has cancelled (a caller without a signal never does), so one caller giving up never fails
 * the others, and a fetch nobody waits for any more stops (or leaves AniList's queue).
 */
interface Flight {
  result: Promise<unknown>;
  controller: AbortController;
  waiting: number;
}
const flights = new Map<string, Flight>();

const joinFlight = (flight: Flight, signal: AbortSignal | undefined) => {
  flight.waiting += 1;
  if (!signal) return;
  const leave = () => {
    flight.waiting -= 1;
    if (!flight.waiting) flight.controller.abort(signal.reason);
  };
  if (signal.aborted) leave();
  else signal.addEventListener('abort', leave, { once: true });
};

const communityListPath = (listId: string): string | undefined => {
  const match = /^trakt-community-(\d+)$/.exec(listId);
  return match ? `/lists/${match[1]}/items?limit=50` : undefined;
};

/** Titles like one title (`trakt-related-movie-<TMDB id>`, `trakt-related-show-<TMDB id>`). */
export const RELATED_LIST_PATTERN = /^trakt-related-(movie|show)-([1-9]\d{0,9})$/;
const relatedList = (listId: string) => {
  const match = RELATED_LIST_PATTERN.exec(listId);
  return match ? { type: match[1] as 'movie' | 'show', tmdbId: Number(match[2]) } : undefined;
};

const withPage = (path: string, page: number) => path.replace(/limit=/, `page=${page}&limit=`);

/** Interleave the parts' entries: the first of each, then the second of each, and so on. */
const interleave = <T>(lists: T[][]): T[] => {
  const result: T[] = [];
  for (let index = 0; index < Math.max(0, ...lists.map(list => list.length)); index++)
    for (const list of lists) if (index < list.length) result.push(list[index]!);
  return result;
};

type Association = { connection_id: string };
type Page = {
  items: unknown[];
  totalItems: number;
  totalPages: number;
};
type FetchPage = (path: string, token?: string, options?: { paginated?: boolean }) => Promise<Page>;

/**
 * The related-titles endpoint of a TMDB title: Trakt's lookup by TMDB id gives its Trakt id.
 * Undefined for a title Trakt doesn't know, which has no related titles.
 */
const relatedPart = async (
  { type, tmdbId }: { type: 'movie' | 'show'; tmdbId: number },
  fetchPage: FetchPage
): Promise<Part | undefined> => {
  // Neither the id lookup nor related titles carry Trakt's pagination headers
  const found = await fetchPage(`/search/tmdb/${tmdbId}?type=${type}`, undefined, {
    paginated: false,
  });
  const entry = found.items[0] as
    | { movie?: { ids?: TraktIds }; show?: { ids?: TraktIds } }
    | undefined;
  const traktId = (type === 'movie' ? entry?.movie : entry?.show)?.ids?.trakt;
  if (!traktId) return undefined;
  const path = `/${type === 'movie' ? 'movies' : 'shows'}/${traktId}/related?limit=50`;
  return type === 'movie' ? movies(path, true) : shows(path, true);
};

export const listPage = async (args: {
  database: Database;
  listId: string;
  subjectId?: string;
  page: number;
  association: (subjectId: string) => Association | null;
  accessToken: (subjectId: string, connectionId: string) => Promise<string>;
  fetchPage: FetchPage;
  seal: (value: string) => string;
  open: (value: string) => string;
  /** Anime rankings from AniList, public like Trakt's. */
  aniList?: AniListLists;
  /** The caller's cancel (the RPC's): stops an AniList page once every caller sharing it left. */
  signal?: AbortSignal;
}) => {
  const { database, listId, subjectId, page, association, accessToken, fetchPage, seal, open } =
    args;
  const fromAniList = args.aniList?.has(listId) ? args.aniList : undefined;
  const fixed = Object.hasOwn(traktLists, listId) ? traktLists[listId] : undefined;
  const communityPath = communityListPath(listId);
  const related = relatedList(listId);
  if (!fixed && !communityPath && !related && !fromAniList) throw new Error('List not found');
  const personal = Boolean(fixed?.personal);

  const connectionId = personal ? subjectId && association(subjectId)?.connection_id : undefined;
  if (personal && !connectionId) throw new Error('Trakt account is not connected');

  const cacheSubject = personal ? subjectId! : '';
  const cacheKey = `${cacheSubject}:${personal ? connectionId : ''}:${listId}:${page}`;
  const cached = database
    .query(
      'SELECT payload, fetched_at FROM list_pages WHERE subject_id = ?1 AND list_id = ?2 AND page = ?3'
    )
    .get(cacheSubject, listId, page) as { payload: string; fetched_at: number } | null;
  const parseCached = () => JSON.parse(open(cached!.payload));
  const ttl = personal ? PERSONAL_PAGE_TTL_MS : PUBLIC_PAGE_TTL_MS;
  const connectionStillCurrent = () =>
    !personal || association(subjectId!)?.connection_id === connectionId;

  if (cached && cached.fetched_at + ttl > Date.now()) return parseCached();
  const flight = flights.get(cacheKey);
  // A fetch every earlier caller left is ending: this caller starts its own
  if (flight && !flight.controller.signal.aborted) {
    joinFlight(flight, args.signal);
    const result = await flight.result;
    if (!connectionStillCurrent()) throw new Error('Trakt account connection changed');
    return result;
  }

  const controller = new AbortController();
  const refresh = (async () => {
    try {
      const token = personal ? await accessToken(subjectId!, connectionId!) : undefined;
      let result: Page;
      let items: ReturnType<typeof mapMixedItems>;
      if (fromAniList) {
        result = await fromAniList.page(listId, page, controller.signal);
        items = mapMixedItems(result.items as TraktItem[]);
      } else if (communityPath) {
        result = await fetchPage(withPage(communityPath, page), token);
        items = mapMixedItems(normalizeMixedListItems(result.items));
      } else {
        // Related titles are one page, like recommendations.
        const paginated = fixed ? fixed.paginated !== false : false;
        const relatedTo =
          related && (paginated || page === 1) ? await relatedPart(related, fetchPage) : undefined;
        const parts = fixed?.parts ?? (relatedTo ? [relatedTo] : []);
        // An unpaginated endpoint has only the first page.
        const pages = await Promise.all(
          parts.map(part =>
            paginated || page === 1
              ? fetchPage(paginated ? withPage(part.path, page) : part.path, token, { paginated })
              : { items: [], totalItems: 0, totalPages: 1 }
          )
        );
        result = {
          items: [],
          totalPages: Math.max(0, ...pages.map(part => part.totalPages)),
          totalItems: paginated
            ? pages.reduce((sum, part) => sum + part.totalItems, 0)
            : pages.reduce((sum, part) => sum + part.items.length, 0),
        };
        items = mapMixedItems(
          interleave(
            pages.map((part, index) =>
              normalizeListItems(part.items, parts[index]!.mediaType, parts[index]!.bare)
            )
          )
        );
      }
      const parsed = {
        listId,
        page,
        totalPages: result.totalPages,
        // A single-page list has enough information to publish an exact
        // deduplicated total. For paginated lists retain the provider total;
        // later pages may contain identities not visible in this request.
        totalItems: result.totalPages === 1 ? items.length : result.totalItems,
        items,
      };
      if (!connectionStillCurrent()) throw new Error('Trakt account connection changed');
      database
        .query(
          `INSERT INTO list_pages (subject_id, list_id, page, payload, fetched_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(subject_id, list_id, page) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at`
        )
        .run(cacheSubject, listId, page, seal(JSON.stringify(parsed)), Date.now());
      return parsed;
    } catch (error) {
      if (!connectionStillCurrent()) throw new Error('Trakt account connection changed');
      if (cached) {
        console.warn(`Serving stale list page ${listId}/${page}:`, error);
        return parseCached();
      }
      throw error;
    }
  })();
  const started: Flight = { result: refresh, controller, waiting: 0 };
  joinFlight(started, args.signal);
  flights.set(cacheKey, started);
  try {
    return await refresh;
  } finally {
    if (flights.get(cacheKey) === started) flights.delete(cacheKey);
  }
};
