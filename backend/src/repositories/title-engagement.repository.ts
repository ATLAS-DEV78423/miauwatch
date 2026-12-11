import type { Repository } from 'typeorm';

import type { Database } from '@database/database';
import { Progress } from '@entities/progress.entity';
import { playableFromKey } from '@mytypes/playable.types';
import { LOCAL_WATCHLIST_SLUG } from '@services/media/list.service';
import { sqliteTime } from '@utils/sqlite-time.util';

/** Days since a title was last played for it to still count as being watched. */
export const ENGAGED_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Titles by how likely they are to be watched, keyed `m:<movieId>` or `e:<episodeId>`. Titles
 * in neither list are unlikely to be watched.
 */
export interface TitleLevels {
  /**
   * Played in the last `ENGAGED_DAYS` and not finished, the next episodes of such shows, and
   * what users saved to their watchlist.
   */
  engagedTitles: string[];
  /** Nobody started them but someone may: in a list, later episodes, left unfinished long ago. */
  notStartedTitles: string[];
}

type EpisodeRow = { id: number; showMediaId: number; season: number; episode: number };

/** Where a show's latest progress stands. */
type ShowPosition = { season: number; episode: number; completed: boolean; at: number };

/** `a` before `b` in airing order (specials, season 0, first). */
const before = (a: { season: number; episode: number }, b: { season: number; episode: number }) =>
  a.season < b.season || (a.season === b.season && a.episode < b.episode);

/**
 * Reads what users watched (their progress) and what the lists show them, to tell how likely
 * each movie or episode is to be watched, for how many of its sources keep their torrent file.
 */
export class TitleEngagementRepository {
  private readonly progress: Repository<Progress>;

  constructor(db: Database) {
    this.progress = db.getRepository(Progress);
  }

  /**
   * When each title was last played, as epoch ms, keyed `m:<movieId>` / `e:<episodeId>`. An
   * episode counts any episode of its show: watching season 1 still needs the season 2 pack.
   * Titles nobody played are left out.
   */
  async findLastPlayed(titles: string[]): Promise<Map<string, number>> {
    const ids = (prefix: string) =>
      JSON.stringify(
        titles.filter(title => title.startsWith(prefix)).map(title => +title.slice(2))
      );
    const rows: Array<{ key: string; at: string }> = await this.progress.query(
      `
SELECT 'm:' || m.id AS key, MAX(p.updatedAt) AS at
FROM movie m
JOIN progress p ON p.playableKey = 'm:' || m.tmdbId
WHERE m.id IN (SELECT value FROM json_each(?))
GROUP BY m.id
UNION ALL
SELECT 'e:' || e.id, MAX(p.updatedAt)
FROM episode e
JOIN season s ON s.id = e.seasonId
JOIN tv_show t ON t.id = s.tvShowId
JOIN progress p ON p.playableKey LIKE 'e:' || t.tmdbId || ':%'
WHERE e.id IN (SELECT value FROM json_each(?))
GROUP BY e.id`,
      [ids('m:'), ids('e:')]
    );
    return new Map(rows.map(({ key, at }) => [key, sqliteTime(at)]));
  }

  /**
   * Which of `titles` (`m:<movieId>` / `e:<episodeId>`) are on a user's own watchlist: the movie,
   * or any episode of the show.
   */
  async findWatchlisted(titles: string[]): Promise<Set<string>> {
    const ids = (prefix: string) =>
      JSON.stringify(
        titles.filter(title => title.startsWith(prefix)).map(title => +title.slice(2))
      );
    const rows: Array<{ key: string }> = await this.progress.query(
      `
WITH saved AS (
  SELECT DISTINCT i.mediaType, i.tmdbId
  FROM media_list l
  JOIN media_list_item i ON i.listId = l.id AND i.generation = l.activeGeneration
  WHERE l.slug = ? AND l.ownerKey != 'public'
)
SELECT 'm:' || m.id AS key
FROM saved JOIN movie m ON m.tmdbId = saved.tmdbId
WHERE saved.mediaType = 'movie' AND m.id IN (SELECT value FROM json_each(?))
UNION
SELECT 'e:' || e.id
FROM saved
JOIN tv_show t ON t.tmdbId = saved.tmdbId
JOIN season s ON s.tvShowId = t.id
JOIN episode e ON e.seasonId = s.id
WHERE saved.mediaType = 'tv' AND e.id IN (SELECT value FROM json_each(?))`,
      [LOCAL_WATCHLIST_SLUG, ids('m:'), ids('e:')]
    );
    return new Set(rows.map(row => row.key));
  }

  async findTitleLevels(now = Date.now()): Promise<TitleLevels> {
    const since = now - ENGAGED_DAYS * DAY_MS;
    const engaged = new Set<string>();
    const notStarted = new Set<string>();
    const finished = new Set<string>();
    // Episodes of shows someone has progress in.
    const showEpisodes = new Set<string>();

    const rows = await this.progress.find({
      select: { userId: true, playableKey: true, state: true, updatedAt: true },
    });

    // Movies by catalog id: watching (any user, recently), left unfinished, or finished.
    const movies = new Map<number, 'engaged' | 'finished' | 'lapsed'>();
    // Where each viewer is in each show: show id, then user id.
    const shows = new Map<number, Map<string, ShowPosition>>();
    // Episodes with their own progress, `<show>:<season>:<episode>`.
    const episodes = new Map<string, 'engaged' | 'finished' | 'lapsed'>();
    const rank = { finished: 0, lapsed: 1, engaged: 2 } as const;
    const keep = <K>(map: Map<K, keyof typeof rank>, key: K, status: keyof typeof rank) => {
      const current = map.get(key);
      if (current === undefined || rank[status] > rank[current]) map.set(key, status);
    };

    for (const row of rows) {
      const ref = playableFromKey(row.playableKey);
      if (!ref) continue;
      const at = new Date(row.updatedAt).getTime();
      const status =
        row.state === 'completed' ? 'finished' : at >= since ? 'engaged' : ('lapsed' as const);
      if (ref.kind === 'movie') {
        keep(movies, ref.mediaId, status);
        continue;
      }
      keep(episodes, `${ref.showMediaId}:${ref.seasonNumber}:${ref.episodeNumber}`, status);
      const viewers = shows.get(ref.showMediaId) ?? new Map<string, ShowPosition>();
      shows.set(ref.showMediaId, viewers);
      const latest = viewers.get(row.userId);
      const position = { season: ref.seasonNumber, episode: ref.episodeNumber };
      // Saved in the same instant (a season marked at once): the furthest episode is the position.
      if (!latest || at > latest.at || (at === latest.at && before(latest, position))) {
        viewers.set(row.userId, {
          season: ref.seasonNumber,
          episode: ref.episodeNumber,
          completed: row.state === 'completed',
          at,
        });
      }
    }

    const bucket = { engaged, lapsed: notStarted, finished } as const;

    if (movies.size) {
      const found: Array<{ id: number; mediaId: number }> = await this.progress.query(
        `SELECT id, tmdbId AS mediaId FROM movie WHERE tmdbId IN (SELECT value FROM json_each(?))`,
        [JSON.stringify([...movies.keys()])]
      );
      for (const movie of found) bucket[movies.get(movie.mediaId)!].add(`m:${movie.id}`);
    }

    if (shows.size) {
      const found: EpisodeRow[] = await this.progress.query(
        `
SELECT e.id, t.tmdbId AS showMediaId, s.seasonNumber AS season, e.episodeNumber AS episode
FROM tv_show t
JOIN season s ON s.tvShowId = t.id
JOIN episode e ON e.seasonId = s.id
WHERE t.tmdbId IN (SELECT value FROM json_each(?))`,
        [JSON.stringify([...shows.keys()])]
      );
      for (const row of found) {
        const key = `e:${row.id}`;
        showEpisodes.add(key);
        const own = episodes.get(`${row.showMediaId}:${row.season}:${row.episode}`);
        // The episode ranks by the viewer it matters most to.
        let status: keyof typeof rank = 'finished';
        for (const position of shows.get(row.showMediaId)!.values()) {
          const watched =
            before(row, position) ||
            (position.completed &&
              row.season === position.season &&
              row.episode === position.episode);
          // The rest of the season being watched and the next one come up soon.
          const next = watched
            ? 'finished'
            : position.at >= since && row.season <= position.season + 1
              ? 'engaged'
              : 'lapsed';
          if (rank[next] > rank[status]) status = next;
        }
        // Its own progress stands, unless a viewer is coming up to it.
        if (own && status !== 'engaged') status = own;
        bucket[status].add(key);
      }
    }

    // What the lists hold, movies and the first season of shows: a user's own watchlist means
    // they mean to watch it, the other lists only show it to them.
    const listed: Array<{ key: string; saved: number }> = await this.progress.query(
      `
WITH items AS (
  SELECT i.mediaType, i.tmdbId, MAX(l.slug = ? AND l.ownerKey != 'public') AS saved
  FROM media_list l
  JOIN media_list_item i ON i.listId = l.id AND i.generation = l.activeGeneration
  GROUP BY i.mediaType, i.tmdbId
)
SELECT 'm:' || m.id AS key, items.saved
FROM items JOIN movie m ON m.tmdbId = items.tmdbId
WHERE items.mediaType = 'movie'
UNION ALL
SELECT 'e:' || e.id, items.saved
FROM items
JOIN tv_show t ON t.tmdbId = items.tmdbId
JOIN season s ON s.tvShowId = t.id AND s.seasonNumber = 1
JOIN episode e ON e.seasonId = s.id
WHERE items.mediaType = 'tv'`,
      [LOCAL_WATCHLIST_SLUG]
    );
    for (const { key, saved } of listed) {
      if (engaged.has(key) || finished.has(key)) continue;
      // A show someone started follows their progress, not the list.
      if (key.startsWith('e:') && showEpisodes.has(key)) continue;
      (saved ? engaged : notStarted).add(key);
    }

    for (const key of engaged) notStarted.delete(key);
    return { engagedTitles: [...engaged], notStartedTitles: [...notStarted] };
  }
}
