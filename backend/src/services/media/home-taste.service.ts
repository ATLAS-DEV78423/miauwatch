import { logger } from '@logger';

import type { ProgressEntry } from '@mytypes/progress.types';
import type { MediaRatingRef, MediaRatingValue } from '@mytypes/ratings.types';
import type { MediaRef, MovieDetail, TVShowDetail } from '@services/catalog/catalog.types';
import type { CatalogClientService } from '@services/catalog/catalog-client.service';

/** Titles whose genres and seeds count: the most recent ones a profile watched, then rated ones. */
const TASTE_TITLES = 40;
/** Titles whose viewing time counts towards the mix: the most watched lately. */
const MIX_TITLES = 100;
const CATALOG_BATCH_LIMIT = 50;
const TASTE_TTL_MS = 5 * 60 * 1000;
const TASTE_CACHE_LIMIT = 256;
/** A genre needs this much weight (two watched titles, or one loved) to get a row. */
const MIN_GENRE_WEIGHT = 3;
const ANIMATION_GENRE = 16;
const DAY_MS = 86_400_000;
/** Viewing counts half after this many days, and not at all past the window. */
const HALF_LIFE_DAYS = 30;
const WINDOW_DAYS = 180;
/** One title counts for at most this many (decayed) hours, so a long binge can't fill the mix. */
const TITLE_CAP_HOURS = 10;
/** The default mix counts as this many hours of viewing: real history soon outweighs it. */
const PRIOR_HOURS = 10;
/** Every kind keeps at least this share of home's rows. */
export const MIN_SHARE = 0.1;

/** What a row or title is, for the viewing mix: anime, a (non-anime) movie or a (non-anime) show. */
export type ContentKind = 'anime' | 'movie' | 'tv';
export type ViewingMix = Record<ContentKind, number>;
export const CONTENT_KINDS: readonly ContentKind[] = ['anime', 'movie', 'tv'];

/** A new profile's mix, before it has watched anything. */
export const DEFAULT_MIX: ViewingMix = { movie: 0.4, tv: 0.35, anime: 0.25 };

/** A title home rows are built from: "Because you watched …". */
export interface TasteSeed extends MediaRef {
  title: string;
  kind: ContentKind;
  /** Watched: finished, or a show with an episode watched. Loved: rated, not watched here. */
  reason: 'loved' | 'watched';
}

/** What a profile watches, for its home rows. */
export interface HomeTaste {
  /** Each kind's share of home's rows; the shares add up to 1, none below `MIN_SHARE`. */
  mix: ViewingMix;
  /** Titles to find related titles for, the most telling first. */
  seeds: TasteSeed[];
  /** Genres it watches most per kind, heaviest first, named in the requested language. */
  genres: Array<{ id: number; name: string; kind: ContentKind }>;
}

export const EMPTY_TASTE: HomeTaste = { mix: DEFAULT_MIX, seeds: [], genres: [] };

type Rating = MediaRatingRef & { rating: MediaRatingValue };
type Detail = MovieDetail | TVShowDetail;

const refKey = (ref: MediaRef) => `${ref.mediaType}:${ref.mediaId}`;

const entryRef = (entry: ProgressEntry): MediaRef =>
  entry.playable.kind === 'movie'
    ? { mediaType: 'movie', mediaId: entry.playable.mediaId }
    : { mediaType: 'tv', mediaId: entry.playable.showMediaId };

/** Anime as search's Anime shortcut has it: animation made in Japanese. */
export const isAnime = (detail: Detail) =>
  detail.originalLanguage === 'ja' && detail.genres.some(genre => genre.id === ANIMATION_GENRE);

export const contentKind = (detail: Detail): ContentKind =>
  isAnime(detail) ? 'anime' : detail.mediaType;

/**
 * The titles a profile's progress and ratings point at, newest progress first: a movie it
 * finished or a show it watched an episode of (finished or not) is watched, a movie still playing
 * isn't yet. Titles rated but not watched follow, loved before liked. Disliked titles are left out.
 */
export function tasteTitles(
  progress: ProgressEntry[],
  ratings: Rating[]
): Array<MediaRef & { watched: boolean; rating?: MediaRatingValue }> {
  const rated = new Map(ratings.map(rating => [refKey(rating), rating.rating]));
  const titles = new Map<string, MediaRef & { watched: boolean; rating?: MediaRatingValue }>();
  const newestFirst = [...progress].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt)
  );
  for (const entry of newestFirst) {
    if (entry.nextEpisode) continue;
    const ref = entryRef(entry);
    const key = refKey(ref);
    const rating = rated.get(key);
    if (rating === 'dislike') continue;
    const watched = entry.playable.kind === 'episode' || entry.state === 'completed';
    const existing = titles.get(key);
    if (existing) existing.watched ||= watched;
    else titles.set(key, { ...ref, watched, rating });
  }
  const ratedOnly = ratings
    .filter(rating => rating.rating !== 'dislike' && !titles.has(refKey(rating)))
    .sort((left, right) => Number(right.rating === 'love') - Number(left.rating === 'love'));
  for (const rating of ratedOnly)
    titles.set(refKey(rating), {
      mediaType: rating.mediaType,
      mediaId: rating.mediaId,
      watched: false,
      rating: rating.rating,
    });
  return [...titles.values()];
}

/** How much an entry `age` ms old counts: 1 now, ½ after the half-life, 0 past the window. */
const decay = (age: number) =>
  age > WINDOW_DAYS * DAY_MS ? 0 : 0.5 ** (Math.max(0, age) / (HALF_LIFE_DAYS * DAY_MS));

/**
 * The titles watched in the window, most watched first (decayed entries: episodes and movies),
 * for the details the mix needs.
 */
export function recentlyWatched(progress: ProgressEntry[], now: number): MediaRef[] {
  const counts = new Map<string, { ref: MediaRef; count: number }>();
  for (const entry of progress) {
    if (entry.nextEpisode) continue;
    const weight = decay(now - Date.parse(entry.updatedAt));
    if (!weight) continue;
    const ref = entryRef(entry);
    const current = counts.get(refKey(ref)) ?? { ref, count: 0 };
    current.count += weight;
    counts.set(refKey(ref), current);
  }
  return [...counts.values()].sort((left, right) => right.count - left.count).map(({ ref }) => ref);
}

/**
 * Seconds an entry stands for: an unfinished one where it stopped, a finished one its duration,
 * or the title's runtime for Trakt's imported history (completed at position 1 of 1).
 */
const entrySeconds = (entry: ProgressEntry, detail: Detail): number => {
  if (entry.state !== 'completed') return entry.positionSeconds;
  if (entry.durationSeconds > 1) return entry.durationSeconds;
  const minutes =
    detail.mediaType === 'movie'
      ? detail.runtime || 110
      : detail.episodeRunTime[0] || (isAnime(detail) ? 24 : 45);
  return minutes * 60;
};

/**
 * Decayed hours watched per kind: every entry in the window, each title capped at
 * `TITLE_CAP_HOURS`. Titles without details are left out.
 */
export function viewingHours(
  progress: ProgressEntry[],
  details: Detail[],
  now: number
): ViewingMix {
  const byKey = new Map(details.map(detail => [refKey(detail), detail]));
  const perTitle = new Map<string, { kind: ContentKind; hours: number }>();
  for (const entry of progress) {
    if (entry.nextEpisode) continue;
    const detail = byKey.get(refKey(entryRef(entry)));
    const weight = decay(now - Date.parse(entry.updatedAt));
    if (!detail || !weight) continue;
    const title = perTitle.get(refKey(detail)) ?? { kind: contentKind(detail), hours: 0 };
    title.hours += (weight * entrySeconds(entry, detail)) / 3600;
    perTitle.set(refKey(detail), title);
  }
  const hours: ViewingMix = { anime: 0, movie: 0, tv: 0 };
  for (const title of perTitle.values())
    hours[title.kind] += Math.min(TITLE_CAP_HOURS, title.hours);
  return hours;
}

/**
 * Each kind's share of rows: the hours watched, with the default mix counting as `PRIOR_HOURS`,
 * then raised to `MIN_SHARE` where lower, taken from the larger shares in proportion.
 */
export function viewingMix(hours: ViewingMix): ViewingMix {
  const total = CONTENT_KINDS.reduce((sum, kind) => sum + hours[kind], 0);
  const mix = Object.fromEntries(
    CONTENT_KINDS.map(kind => [
      kind,
      (DEFAULT_MIX[kind] * PRIOR_HOURS + hours[kind]) / (PRIOR_HOURS + total),
    ])
  ) as ViewingMix;
  const floored = new Set<ContentKind>();
  for (;;) {
    const low = CONTENT_KINDS.filter(kind => !floored.has(kind) && mix[kind] < MIN_SHARE);
    if (!low.length) return mix;
    low.forEach(kind => floored.add(kind));
    const free = CONTENT_KINDS.filter(kind => !floored.has(kind));
    const freeTotal = free.reduce((sum, kind) => sum + mix[kind], 0);
    const remaining = 1 - floored.size * MIN_SHARE;
    for (const kind of floored) mix[kind] = MIN_SHARE;
    for (const kind of free) mix[kind] = (mix[kind] / freeTotal) * remaining;
  }
}

/**
 * Genres and seeds from a profile's titles (`tasteTitles`) and their details. Each title weighs 1,
 * 2 when watched, plus 2 when loved or 1 when liked; genres are weighed per kind, and anime titles
 * don't count towards Animation. Seeds are the watched titles, newest first, then loved ones.
 */
export function computeTaste(
  titles: ReturnType<typeof tasteTitles>,
  details: Detail[]
): Pick<HomeTaste, 'genres' | 'seeds'> {
  const byKey = new Map(details.map(detail => [refKey(detail), detail]));
  const genreWeights = new Map<
    string,
    { id: number; name: string; kind: ContentKind; weight: number }
  >();
  const seeds: TasteSeed[] = [];
  for (const title of titles) {
    const detail = byKey.get(refKey(title));
    if (!detail) continue;
    const weight =
      (title.watched ? 2 : 1) + (title.rating === 'love' ? 2 : title.rating === 'like' ? 1 : 0);
    const kind = contentKind(detail);
    for (const genre of detail.genres) {
      if (kind === 'anime' && genre.id === ANIMATION_GENRE) continue;
      const key = `${kind}:${genre.id}`;
      const current = genreWeights.get(key) ?? { id: genre.id, name: genre.name, kind, weight: 0 };
      current.weight += weight;
      genreWeights.set(key, current);
    }
    if (title.watched || title.rating === 'love')
      seeds.push({
        mediaType: detail.mediaType,
        mediaId: detail.mediaId,
        title: detail.mediaType === 'movie' ? detail.title : detail.name,
        kind,
        reason: title.watched ? 'watched' : 'loved',
      });
  }
  const genres = [...genreWeights.values()]
    .filter(genre => genre.weight >= MIN_GENRE_WEIGHT)
    .sort((left, right) => right.weight - left.weight)
    .map(({ id, name, kind }) => ({ id, name, kind }));
  return {
    seeds: [
      ...seeds.filter(seed => seed.reason === 'watched'),
      ...seeds.filter(seed => seed.reason === 'loved'),
    ],
    genres,
  };
}

/**
 * Each profile's taste for its home rows, from its progress (local, and Trakt's history and
 * playback when connected) and its ratings. Answers are kept five minutes per profile and
 * language. Failures give no taste: home then shows its other rows in the default mix.
 */
export class HomeTasteService {
  private readonly cache = new Map<string, { at: number; taste: Promise<HomeTaste> }>();

  constructor(
    private readonly progress: { findByUser(userId: string): Promise<ProgressEntry[]> },
    private readonly ratings: { findByUser(userId: string): Promise<Rating[]> },
    private readonly catalog: Pick<CatalogClientService, 'batch'>,
    private readonly now: () => number = Date.now
  ) {}

  taste(userId: string, language: string): Promise<HomeTaste> {
    const key = `${userId}:${language}`;
    const cached = this.cache.get(key);
    if (cached && cached.at + TASTE_TTL_MS > this.now()) return cached.taste;
    const taste = this.load(userId, language).catch(error => {
      logger.warn('HomeTaste', 'Unable to work out what a profile watches', error);
      this.cache.delete(key);
      return EMPTY_TASTE;
    });
    this.cache.delete(key);
    this.cache.set(key, { at: this.now(), taste });
    for (const oldest of this.cache.keys()) {
      if (this.cache.size <= TASTE_CACHE_LIMIT) break;
      this.cache.delete(oldest);
    }
    return taste;
  }

  private async load(userId: string, language: string): Promise<HomeTaste> {
    const [progress, ratings] = await Promise.all([
      this.progress.findByUser(userId),
      this.ratings.findByUser(userId),
    ]);
    const now = this.now();
    const titles = tasteTitles(progress, ratings).slice(0, TASTE_TITLES);
    const refs = new Map<string, MediaRef>();
    for (const { mediaType, mediaId } of [
      ...titles,
      ...recentlyWatched(progress, now).slice(0, MIX_TITLES),
    ])
      refs.set(refKey({ mediaType, mediaId }), { mediaType, mediaId });
    if (!refs.size) return EMPTY_TASTE;
    const wanted = [...refs.values()];
    const details: Detail[] = [];
    for (let index = 0; index < wanted.length; index += CATALOG_BATCH_LIMIT) {
      const { items } = await this.catalog.batch(
        wanted.slice(index, index + CATALOG_BATCH_LIMIT),
        language,
        'background'
      );
      details.push(...items);
    }
    return {
      mix: viewingMix(viewingHours(progress, details, now)),
      ...computeTaste(titles, details),
    };
  }
}
