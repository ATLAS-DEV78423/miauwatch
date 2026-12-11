import type { ConfigService } from '@mytypes/configuration';
import type { BackgroundJobSchedule } from '@services/background-job/background-job.types';
import { ANIME_GENRE_ROW_PATTERN } from '@services/media/home-rows';
import { DEFAULT_LIST_REFRESH_PAGES } from '@services/media/list.service';

/**
 * Pages kept of an anime genre row: home shows one per profile at most, and refreshing all of
 * them in full would use most of AniList's request budget.
 */
const ANIME_GENRE_REFRESH_PAGES = 2;

/**
 * A refresh of every public list (AniList's too) each `REFRESH_LISTS_INTERVAL`: home then reads
 * them from the database, and fetches a list live only until its first refresh is stored.
 */
export function listSchedules(
  config: ConfigService,
  lists: ReadonlyArray<{ slug: string }>
): BackgroundJobSchedule[] {
  const intervalSeconds = Number(config.getOrThrow('REFRESH_LISTS_INTERVAL'));
  return lists.map((list, index) => ({
    job: 'list.refresh.plan',
    id: `refresh-${list.slug}`,
    intervalSeconds,
    payload: {
      slug: list.slug,
      maxPages: ANIME_GENRE_ROW_PATTERN.test(list.slug)
        ? ANIME_GENRE_REFRESH_PAGES
        : DEFAULT_LIST_REFRESH_PAGES,
      subjectId: 'public',
    },
    priority: Math.max(20, 90 - index * 3),
    runOnStart: true,
  }));
}

export function tvWatchlistSchedules(): BackgroundJobSchedule[] {
  return [
    {
      job: 'watchlist.tv.scan',
      id: 'watchlist-tv-scan',
      intervalSeconds: 15 * 60,
      payload: {},
      priority: 55,
      runOnStart: true,
    },
  ];
}
