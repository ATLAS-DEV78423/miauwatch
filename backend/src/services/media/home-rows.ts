import type { ListServiceDefinition } from '@miauwatch/service-contracts';

import {
  CONTENT_KINDS,
  type ContentKind,
  type HomeTaste,
  type TasteSeed,
  type ViewingMix,
} from './home-taste.service';

/** How the app names a home row in its own language; rows without one use their name. */
export type HomeRowLabel =
  | { genre: string; key: 'genreAnime' | 'genreMovies' | 'genreShows' }
  | { key: 'allTimeAnime' | 'animeMovies' | 'animeThisSeason' | 'topRatedAnime' | 'trendingAnime' }
  | { key: 'becauseYouLoved' | 'becauseYouWatched'; title: string }
  | { key: 'boxOffice' | 'mostWatchedMovies' | 'popularMovies' }
  | { key: 'favorites' | 'myWatchlist' | 'topPicks' | 'trendingNow' }
  | { key: 'mostWatchedShows' | 'popularShows' | 'trendingShows' };

export type HomeRow = ListServiceDefinition & { label?: HomeRowLabel };

/** A home row of popular movies or shows in a catalog genre, served from catalog discovery. */
export const GENRE_ROW_PATTERN = /^genre-(movie|tv)-([1-9]\d{0,9})$/;
export const genreRowSlug = (mediaType: 'movie' | 'tv', genreId: number) =>
  `genre-${mediaType}-${genreId}`;
/** Related titles of a catalog (TMDB) title, served by the list service. */
export const RELATED_ROW_PATTERN = /^trakt-related-(movie|show)-([1-9]\d{0,9})$/;
export const relatedRowSlug = (seed: Pick<TasteSeed, 'mediaId' | 'mediaType'>) =>
  `trakt-related-${seed.mediaType === 'movie' ? 'movie' : 'show'}-${seed.mediaId}`;
/** Popular anime of an AniList genre, served by the list service. */
export const ANIME_GENRE_ROW_PATTERN = /^anilist-genre-[a-z-]+$/;

/** The AniList genre (list id suffix) closest to a catalog (TMDB) genre, for anime genre rows. */
const ANILIST_GENRE: Record<number, string> = {
  28: 'action',
  10759: 'action',
  12: 'adventure',
  35: 'comedy',
  18: 'drama',
  14: 'fantasy',
  10765: 'fantasy',
  27: 'horror',
  10402: 'music',
  9648: 'mystery',
  10749: 'romance',
  878: 'sci-fi',
  53: 'thriller',
};

/** Lists the backend reads but home doesn't show: Trakt's watchlists are part of My watchlist. */
const HIDDEN = new Set(['trakt-watchlist-movies', 'trakt-watchlist-shows']);

const LABELS: Record<string, HomeRowLabel> = {
  'trakt-recommendations': { key: 'topPicks' },
  'trakt-trending': { key: 'trendingNow' },
  'my-watchlist': { key: 'myWatchlist' },
  'trakt-favorites': { key: 'favorites' },
  'trakt-movies-watched-weekly': { key: 'mostWatchedMovies' },
  'trakt-movies-boxoffice': { key: 'boxOffice' },
  'trakt-movies-popular': { key: 'popularMovies' },
  'trakt-shows-watched-weekly': { key: 'mostWatchedShows' },
  'trakt-shows-trending': { key: 'trendingShows' },
  'trakt-shows-popular': { key: 'popularShows' },
  'anilist-season-popular': { key: 'animeThisSeason' },
  'anilist-trending': { key: 'trendingAnime' },
  'anilist-top-rated': { key: 'topRatedAnime' },
  'anilist-movies': { key: 'animeMovies' },
  'anilist-all-time-popular': { key: 'allTimeAnime' },
};

/** Home opens with these, whatever the profile watches. */
const PINNED = ['trakt-recommendations', 'my-watchlist', 'trakt-trending'];
/** After the rows of each kind. */
const TAIL = ['trakt-favorites'];

/**
 * Each kind's rows, most telling first. `seed:N` is "Because you watched" the kind's Nth seed and
 * `genre:N` its Nth genre; a slot without its list (no Trakt account, nothing watched yet) is
 * skipped.
 */
const POOLS: Record<ContentKind, string[]> = {
  anime: [
    'seed:0',
    'genre:0',
    'anilist-season-popular',
    'seed:1',
    'anilist-trending',
    'anilist-top-rated',
    'anilist-movies',
    'anilist-all-time-popular',
  ],
  movie: [
    'seed:0',
    'genre:0',
    'trakt-movies-watched-weekly',
    'seed:1',
    'genre:1',
    'trakt-movies-boxoffice',
    'trakt-movies-popular',
  ],
  tv: [
    'seed:0',
    'genre:0',
    'trakt-shows-watched-weekly',
    'seed:1',
    'genre:1',
    'trakt-shows-trending',
    'trakt-shows-popular',
  ],
};

const seedRow = (seed: TasteSeed): HomeRow => ({
  id: relatedRowSlug(seed),
  slug: relatedRowSlug(seed),
  name: `Because you ${seed.reason === 'loved' ? 'loved' : 'watched'} ${seed.title}`,
  description: `Titles like ${seed.title}`,
  provider: 'trakt',
  scope: 'public',
  requiresConnection: false,
  label: {
    key: seed.reason === 'loved' ? 'becauseYouLoved' : 'becauseYouWatched',
    title: seed.title,
  },
});

const genreRow = (kind: ContentKind, genre: { id: number; name: string }): HomeRow | undefined => {
  if (kind === 'anime') {
    const suffix = ANILIST_GENRE[genre.id];
    if (!suffix) return undefined;
    return {
      id: `anilist-genre-${suffix}`,
      slug: `anilist-genre-${suffix}`,
      name: `${genre.name} anime for you`,
      description: `Popular ${genre.name} anime`,
      provider: 'anilist',
      scope: 'public',
      requiresConnection: false,
      label: { key: 'genreAnime', genre: genre.name },
    };
  }
  const slug = genreRowSlug(kind, genre.id);
  return {
    id: slug,
    slug,
    name: `${genre.name} ${kind === 'movie' ? 'movies' : 'shows'} for you`,
    description: `Popular ${genre.name} ${kind === 'movie' ? 'movies' : 'shows'}`,
    provider: 'catalog',
    scope: 'public',
    requiresConnection: false,
    label: { key: kind === 'movie' ? 'genreMovies' : 'genreShows', genre: genre.name },
  };
};

/**
 * Interleave the kinds' rows by their shares (smooth weighted round-robin): each turn every kind
 * with rows left gains its share, and the kind with the most takes the slot and gives back the
 * total. 60/30/10 gives anime, movie, anime, anime, movie, anime, TV, anime, movie, anime; a small
 * share still lands in the middle of the page. A kind without rows left gives its turns up.
 */
export function interleaveByMix<T>(pools: Record<ContentKind, T[]>, mix: ViewingMix): T[] {
  const queues = Object.fromEntries(CONTENT_KINDS.map(kind => [kind, [...pools[kind]]])) as Record<
    ContentKind,
    T[]
  >;
  const credit: ViewingMix = { anime: 0, movie: 0, tv: 0 };
  const result: T[] = [];
  for (;;) {
    const active = CONTENT_KINDS.filter(kind => queues[kind].length && mix[kind] > 0);
    if (!active.length) return result;
    const total = active.reduce((sum, kind) => sum + mix[kind], 0);
    for (const kind of active) credit[kind] += mix[kind];
    // The most credit wins; a tie goes to the larger share, then anime, movie, TV.
    const next = active.reduce((best, kind) =>
      credit[kind] > credit[best] + 1e-9 ||
      (Math.abs(credit[kind] - credit[best]) <= 1e-9 && mix[kind] > mix[best])
        ? kind
        : best
    );
    credit[next] -= total;
    result.push(queues[next].shift()!);
  }
}

/**
 * Home's fixed rows in order, from the definitions the list service gave (and My watchlist) and
 * the profile's taste: the pinned rows, then anime, movie and TV rows interleaved by the
 * profile's viewing mix (`interleaveByMix`), then Your favorites and definitions home doesn't
 * know, in the order given. Related-title and anime genre rows need the list service: without its
 * definitions (unreachable or unconfigured), only movie and TV genre rows are personal.
 */
export function composeHomeRows(definitions: ListServiceDefinition[], taste: HomeTaste): HomeRow[] {
  const bySlug = new Map(definitions.map(definition => [definition.slug, definition]));
  const listServiceReady = definitions.some(definition => definition.provider !== 'local');
  const fixed = (slug: string): HomeRow | undefined => {
    const definition = bySlug.get(slug);
    return definition && { ...definition, label: LABELS[slug] };
  };

  const slotRow = (kind: ContentKind, slot: string): HomeRow | undefined => {
    const [type, index] = slot.split(':');
    if (type === 'seed') {
      const seed = taste.seeds.filter(candidate => candidate.kind === kind)[Number(index)];
      return listServiceReady && seed ? seedRow(seed) : undefined;
    }
    if (type === 'genre') {
      const rows = taste.genres
        .filter(genre => genre.kind === kind)
        .map(genre => genreRow(kind, genre))
        .filter((row): row is HomeRow => Boolean(row))
        .filter(row => listServiceReady || row.provider === 'catalog');
      return rows[Number(index)];
    }
    return fixed(slot);
  };

  const rows: HomeRow[] = [];
  const placed = new Set<string>();
  const add = (row: HomeRow | undefined) => {
    if (!row || placed.has(row.slug)) return;
    placed.add(row.slug);
    rows.push(row);
  };
  PINNED.forEach(slug => add(fixed(slug)));
  const pools = Object.fromEntries(
    CONTENT_KINDS.map(kind => [
      kind,
      POOLS[kind]
        .map(slot => slotRow(kind, slot))
        .filter((row): row is HomeRow => Boolean(row) && !PINNED.includes(row!.slug)),
    ])
  ) as Record<ContentKind, HomeRow[]>;
  interleaveByMix(pools, taste.mix).forEach(add);
  TAIL.forEach(slug => add(fixed(slug)));
  // Anime genre rows are definitions so they are stored; home shows only the profile's own
  for (const definition of definitions)
    if (!HIDDEN.has(definition.slug) && !ANIME_GENRE_ROW_PATTERN.test(definition.slug))
      add({ ...definition, label: LABELS[definition.slug] });
  return rows;
}
