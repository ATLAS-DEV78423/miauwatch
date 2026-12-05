import { logger } from '@logger';

import {
  type PlaybackGrantRepository,
  WATCH_ONCE_SWEEP_BATCH,
} from '@repositories/playback-grant.repository';
import type { ProgressRepository } from '@repositories/progress.repository';

import type { WatchOnceService } from './watch-once.service';

export interface WatchOnceCleanupOptions {
  grants: Pick<PlaybackGrantRepository, 'deleteByIds' | 'findAllForSource' | 'findWatchOnceGrants'>;
  progress: Pick<ProgressRepository, 'findByKey'>;
  watchOnce: Pick<WatchOnceService, 'hasInFlight' | 'hasSiblingVideoFiles' | 'release'>;
  abandonedHours: number;
  now?: () => Date;
}

/** Reclaims watch-once files after a completion left them shared, or after everyone walked away. */
export class WatchOnceCleanupService {
  private readonly grants: WatchOnceCleanupOptions['grants'];
  private readonly progress: WatchOnceCleanupOptions['progress'];
  private readonly watchOnce: WatchOnceCleanupOptions['watchOnce'];
  private readonly abandonedMs: number;
  private readonly now: () => Date;

  constructor(options: WatchOnceCleanupOptions) {
    this.grants = options.grants;
    this.progress = options.progress;
    this.watchOnce = options.watchOnce;
    this.abandonedMs = options.abandonedHours * 3_600_000;
    this.now = options.now ?? (() => new Date());
  }

  async cleanup(): Promise<void> {
    const now = this.now();
    const cutoff = new Date(now.getTime() - this.abandonedMs);
    let afterId = 0;
    for (;;) {
      const batch = await this.grants.findWatchOnceGrants(afterId, WATCH_ONCE_SWEEP_BATCH);
      const sourceIds = [...new Set(batch.map(grant => grant.sourceId))];
      for (const sourceId of sourceIds) {
        try {
          await this.cleanupSource(sourceId, now, cutoff);
        } catch (error) {
          logger.warn('WatchOnceCleanup', `Cleanup of source ${sourceId} failed`, error);
        }
      }
      if (batch.length < WATCH_ONCE_SWEEP_BATCH) return;
      afterId = batch[batch.length - 1].id;
    }
  }

  private async cleanupSource(sourceId: number, now: Date, cutoff: Date): Promise<void> {
    // The claim before verification has no grant yet; deleting now would pull a new file away.
    if (this.watchOnce.hasInFlight(sourceId)) return;
    const sourceGrants = await this.grants.findAllForSource(sourceId);
    const watchOnceGrants = sourceGrants.filter(grant => grant.watchOnce);
    // A season pack feeds several playable keys from one file; deleting it loses unplayed ones.
    if (watchOnceGrants.some(grant => grant.matchKind === 'combined')) return;

    const holders = await Promise.all(
      sourceGrants.map(async grant => ({
        grant,
        progress: await this.progress.findByKey(grant.userId, grant.playableKey),
      }))
    );
    // Only the grant that predates the completed progress is a marker. A new session on a title
    // whose progress still says `completed` is a live holder, not a pending deletion.
    if (holders.some(({ grant, progress }) => grant.expiresAt > now && !isMarker(grant, progress)))
      return;

    const pending = holders.some(({ grant, progress }) => isMarker(grant, progress));
    const latestGrantAt = maxDate(sourceGrants.map(grant => grant.createdAt));
    const latestProgressAt = maxDate(holders.map(({ progress }) => progress?.updatedAt));
    const abandoned =
      latestGrantAt !== null &&
      latestGrantAt < cutoff &&
      (latestProgressAt === null || latestProgressAt < cutoff);
    if (!pending && !abandoned) return;
    if (await this.watchOnce.hasSiblingVideoFiles(sourceId)) return;

    const outcome = await this.watchOnce.release(sourceId);
    // Keep grants on active playback or cleanup failure so a later sweep can retry.
    if (outcome.status !== 'removed' && outcome.status !== 'not_found') return;
    // A session may have created its grant while release was running; that file is gone now,
    // but its grant must survive so its own completion can account for it.
    const knownIds = new Set(sourceGrants.map(grant => grant.id));
    const current = await this.grants.findAllForSource(sourceId);
    if (current.some(grant => !knownIds.has(grant.id) && grant.expiresAt > now)) return;
    await this.grants.deleteByIds(sourceGrants.map(grant => grant.id));
  }
}

/** A marker is the watch-once grant whose completion wrote the current progress row. */
function isMarker(
  grant: { watchOnce: boolean; createdAt: Date },
  progress: { state: string; updatedAt: Date } | null | undefined
): boolean {
  return (
    grant.watchOnce && progress?.state === 'completed' && grant.createdAt <= progress.updatedAt
  );
}

/** Latest non-null date, or null when there is none. */
function maxDate(dates: Array<Date | null | undefined>): Date | null {
  const present = dates.filter((date): date is Date => date instanceof Date);
  return present.length ? present.reduce((latest, date) => (date > latest ? date : latest)) : null;
}
