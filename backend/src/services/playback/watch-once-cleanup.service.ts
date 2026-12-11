import { logger } from '@logger';

import type { PlaybackGrant } from '@entities/playback-grant.entity';
import {
  type PlaybackGrantRepository,
  WATCH_ONCE_SWEEP_BATCH,
} from '@repositories/playback-grant.repository';
import type { ProgressRepository } from '@repositories/progress.repository';

import type { WatchOnceReleaseResult, WatchOnceService } from './watch-once.service';

export interface WatchOnceCleanupOptions {
  grants: Pick<PlaybackGrantRepository, 'deleteByIds' | 'findAllForSource' | 'findWatchOnceGrants'>;
  progress: Pick<ProgressRepository, 'findByKey'>;
  watchOnce: Pick<
    WatchOnceService,
    'hasSiblingVideoFiles' | 'isStored' | 'release' | 'retryReleases'
  >;
  /** Read on every sweep, so a saved setting applies without a restart. */
  abandonedHours: number | (() => number);
  now?: () => Date;
}

/** Reclaims watch-once files after a completion left them shared, or after everyone walked away. */
export class WatchOnceCleanupService {
  private readonly grants: WatchOnceCleanupOptions['grants'];
  private readonly progress: WatchOnceCleanupOptions['progress'];
  private readonly watchOnce: WatchOnceCleanupOptions['watchOnce'];
  private readonly abandonedHours: () => number;
  private readonly now: () => Date;

  constructor(options: WatchOnceCleanupOptions) {
    this.grants = options.grants;
    this.progress = options.progress;
    this.watchOnce = options.watchOnce;
    const { abandonedHours } = options;
    this.abandonedHours =
      typeof abandonedHours === 'function' ? abandonedHours : () => abandonedHours;
    this.now = options.now ?? (() => new Date());
  }

  async cleanup(): Promise<void> {
    await this.watchOnce.retryReleases();
    let afterId = 0;
    for (;;) {
      const batch = await this.grants.findWatchOnceGrants(afterId, WATCH_ONCE_SWEEP_BATCH);
      const sourceIds = [...new Set(batch.map(grant => grant.sourceId))];
      for (const sourceId of sourceIds) {
        try {
          await this.reclaimSource(sourceId);
        } catch (error) {
          logger.warn('WatchOnceCleanup', `Cleanup of source ${sourceId} failed`, error);
        }
      }
      if (batch.length < WATCH_ONCE_SWEEP_BATCH) return;
      afterId = batch[batch.length - 1].id;
    }
  }

  /**
   * Remove a watch-once source once a session finished it (its grant is `completedAt`) or
   * everyone walked away, and nobody else holds it. The decision is made again on every removal
   * attempt and media-load refuses the removal if an admission claimed the source after it, so a
   * playback that starts meanwhile keeps its file. Grants are deleted only once the file is gone.
   */
  async reclaimSource(sourceId: number): Promise<WatchOnceReleaseResult> {
    let decided: PlaybackGrant[] = [];
    const outcome = await this.watchOnce.release(sourceId, async () => {
      decided = [];
      const now = this.now();
      const sourceGrants = await this.grants.findAllForSource(sourceId);
      // A season pack feeds several playable keys from one file; deleting it loses unplayed ones.
      if (sourceGrants.some(grant => grant.watchOnce && grant.matchKind === 'combined'))
        return false;
      // Storage is global: any live grant holds the file, including one from a viewer without
      // watch-once, except a session that already finished its title.
      if (sourceGrants.some(grant => grant.expiresAt > now && !grant.completedAt)) return false;
      const pending = sourceGrants.some(grant => grant.watchOnce && grant.completedAt);
      if (!pending && !(await this.abandoned(sourceGrants, now))) return false;
      // Asking for the files of a source no longer stored would store it again (to fetch its
      // metadata). Gone, the removal finds nothing and the grants go; created since, the removal
      // is refused for it.
      if (
        (await this.watchOnce.isStored(sourceId)) &&
        (await this.watchOnce.hasSiblingVideoFiles(sourceId))
      )
        return false;
      decided = sourceGrants;
      return true;
    });
    // Keep grants on a held source, active playback or cleanup failure so a later sweep retries.
    // A grant created after the decision is not among them: its session keeps it.
    if (outcome.status === 'removed' || outcome.status === 'not_found')
      await this.grants.deleteByIds(decided.map(grant => grant.id));
    return outcome;
  }

  /** Nobody started or reported progress on this source within the abandoned window. */
  private async abandoned(sourceGrants: PlaybackGrant[], now: Date): Promise<boolean> {
    if (!sourceGrants.some(grant => grant.watchOnce)) return false;
    const cutoff = new Date(now.getTime() - this.abandonedHours() * 3_600_000);
    const latestGrantAt = maxDate(sourceGrants.map(grant => grant.createdAt));
    if (latestGrantAt === null || latestGrantAt >= cutoff) return false;
    const progress = await Promise.all(
      sourceGrants.map(grant => this.progress.findByKey(grant.userId, grant.playableKey))
    );
    const latestProgressAt = maxDate(progress.map(entry => entry?.updatedAt));
    return latestProgressAt === null || latestProgressAt < cutoff;
  }
}

/** Latest non-null date, or null when there is none. */
function maxDate(dates: Array<Date | null | undefined>): Date | null {
  const present = dates.filter((date): date is Date => date instanceof Date);
  return present.length ? present.reduce((latest, date) => (date > latest ? date : latest)) : null;
}
