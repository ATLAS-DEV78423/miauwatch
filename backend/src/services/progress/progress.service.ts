import { logger } from '@logger';

import type { Database } from '@database/database';
import type { PlaybackGrant } from '@entities/playback-grant.entity';
import type { Progress } from '@entities/progress.entity';
import { playableKey } from '@mytypes/playable.types';
import type { ProgressEntry, ProgressUpdateRequest } from '@mytypes/progress.types';
import type { PlaybackGrantRepository } from '@repositories/playback-grant.repository';
import type { ProgressRepository } from '@repositories/progress.repository';
import type { ListClientService } from '@services/list/list-client.service';
import type { EpisodeNumberingService } from '@services/media/episode-numbering.service';
import type { WatchOnceService } from '@services/playback/watch-once.service';

import { mergeProgress } from './progress.merge';

export class ProgressService {
  private readonly progressRepository: ProgressRepository;
  private readonly backgroundPlaybackCache = new Map<
    string,
    { expiresAt: number; entries: ProgressEntry[] }
  >();

  constructor(
    database: Database,
    private readonly listClient?: ListClientService,
    /** Trakt speaks TMDB's episode numbers; anime the catalog renumbers are translated. */
    private readonly numbering?: EpisodeNumberingService,
    /** Optional: absent means watch-once is off and no grant lookup happens. */
    private readonly grants?: Pick<
      PlaybackGrantRepository,
      'deleteByIds' | 'findActiveForCompletion' | 'findAllForSource' | 'findWatchOnceForCompletion'
    >,
    private readonly watchOnce?: Pick<
      WatchOnceService,
      'hasInFlight' | 'hasSiblingVideoFiles' | 'release'
    >
  ) {
    this.progressRepository = database.getProgressRepository();
  }

  /**
   * Save local progress before attempting export through a ready list service.
   * Export failures are ignored after the save succeeds; repository failures propagate.
   */
  async update(userId: string, update: ProgressUpdateRequest): Promise<void> {
    await this.progressRepository.upsert(userId, update);
    if (update.state === 'completed' && this.grants && this.watchOnce) {
      try {
        const now = new Date();
        const key = playableKey(update.playable);
        const grant = await this.grants.findWatchOnceForCompletion(
          userId,
          update.playable.kind,
          key,
          now
        );
        if (grant) {
          // A leave-and-return playback creates a second grant on this source; consume those
          // or a stale one would keep the file pinned after this completion. Grants for other
          // sources of the same title are untouched: their storage is not being released here.
          const userGrants = await this.grants.findActiveForCompletion(
            userId,
            grant.playableKind,
            grant.playableKey,
            grant.sourceId,
            now
          );
          // Storage is global: any live grant for this source holds the file, including one
          // from a viewer without watch-once. A grant for the same title on another source is
          // irrelevant, so the check is by sourceId, not playableKey.
          const sourceGrants = await this.grants.findAllForSource(grant.sourceId);
          const shared = sourceGrants.some(other => other.id !== grant.id && other.expiresAt > now);
          // A claim still verifying this source has no grant yet, so it is absent from
          // sourceGrants. Releasing now would delete the file under it and abort that
          // verification, so hold the marker until the claim settles.
          const inFlight = this.watchOnce.hasInFlight(grant.sourceId);
          const held = shared || inFlight;
          // A season pack shares one storage record: deleting it would also remove unplayed
          // episodes. Keep the source until a per-file reclaim exists.
          const siblings =
            held || grant.matchKind === 'combined'
              ? false
              : await this.watchOnce.hasSiblingVideoFiles(grant.sourceId);
          const outcome =
            held || siblings || grant.matchKind === 'combined'
              ? undefined
              : await this.watchOnce.release(grant.sourceId);
          // Keep one grant as the pending-delete marker while someone else holds the file or
          // release is still retryable; the sweep finishes cleanup once the last holder goes.
          const keepMarker =
            held || (outcome !== undefined && !['removed', 'not_found'].includes(outcome.status));
          // Only consume grants once the storage is gone. While a marker is kept, another
          // active grant may belong to a still-streaming session (a leave-and-return or a
          // second tab); deleting it would 401 that player. The sweep reclaims those once
          // they expire.
          const consumed: PlaybackGrant[] = keepMarker ? [] : userGrants;
          if (consumed.length) await this.grants.deleteByIds(consumed.map(other => other.id));
        }
      } catch (error) {
        // Cleanup is best-effort: a grant or storage failure must not lose the saved progress.
        logger.warn('Progress', 'Watch-once completion cleanup failed', error);
      }
    }
    if (this.listClient?.isReady()) {
      await this.exported(update)
        .then(exported => this.listClient!.syncPlayback(userId, exported))
        .catch(() => {
          // Local progress remains authoritative when the optional Trakt sync is unavailable.
          logger.warn('Progress', 'Trakt playback export failed; local progress was saved');
        });
    }
  }

  /**
   * Return local and imported progress, newest first, with local entries winning timestamp ties.
   * An unavailable or failing list service contributes no entries. Repository failures propagate;
   * imported entries are neither persisted locally nor exported again.
   */
  async findByUser(userId: string): Promise<ProgressEntry[]> {
    const remote = this.listClient?.isReady()
      ? await this.imported(userId).catch(() => {
          logger.warn('Progress', 'Trakt playback import failed; returning local progress');
          return [];
        })
      : [];
    const progress = await this.progressRepository.findByUser(userId);
    return mergeProgress(
      progress.map(item => ({
        playable:
          item.playableKind === 'movie'
            ? { kind: 'movie' as const, mediaId: Number(item.playableKey.slice(2)) }
            : parseEpisodeKey(item.playableKey),
        positionSeconds: item.positionSeconds,
        durationSeconds: item.durationSeconds,
        state: item.state,
        updatedAt: item.updatedAt.toISOString(),
      })),
      remote
    );
  }

  /** Local and imported episode progress used by the background TV acquisition planner. */
  async findEpisodeProgressForShow(
    showMediaId: number,
    userIds: string[]
  ): Promise<Array<Pick<Progress, 'playableKey' | 'state' | 'updatedAt' | 'userId'>>> {
    const local = await this.progressRepository.findEpisodeProgressForShow(showMediaId, userIds);
    if (!userIds.length || !this.listClient?.isReady()) return local;

    const merged = new Map(
      local.map(item => [
        `${item.userId}:${item.playableKey}`,
        {
          userId: item.userId,
          playableKey: item.playableKey,
          state: item.state,
          updatedAt: item.updatedAt,
        },
      ])
    );
    await Promise.all(
      userIds.map(async userId => {
        const remote = await this.getBackgroundPlayback(userId);
        for (const item of remote) {
          if (item.playable.kind !== 'episode' || item.playable.showMediaId !== showMediaId)
            continue;
          const updatedAt = new Date(item.updatedAt);
          if (!Number.isFinite(updatedAt.getTime())) continue;
          const key = `${userId}:${playableKey(item.playable)}`;
          const existing = merged.get(key);
          if (!existing || updatedAt > existing.updatedAt) {
            merged.set(key, {
              userId,
              playableKey: playableKey(item.playable),
              state: item.state,
              updatedAt,
            });
          }
        }
      })
    );
    return [...merged.values()].sort(
      (left, right) => right.updatedAt.getTime() - left.updatedAt.getTime()
    );
  }

  private async exported(update: ProgressUpdateRequest): Promise<ProgressUpdateRequest> {
    if (!this.numbering) return update;
    return { ...update, playable: await this.numbering.toProvider(update.playable) };
  }

  /** Trakt's playback in the catalog's numbering; episodes without a counterpart are left out. */
  private async imported(userId: string): Promise<ProgressEntry[]> {
    const entries = await this.listClient!.getPlayback(userId);
    if (!this.numbering) return entries;
    const translated = await Promise.all(
      entries.map(async entry => {
        const playable = await this.numbering!.fromProvider(entry.playable);
        return playable ? { ...entry, playable } : null;
      })
    );
    return translated.filter(entry => entry !== null);
  }

  private async getBackgroundPlayback(userId: string): Promise<ProgressEntry[]> {
    const cached = this.backgroundPlaybackCache.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.entries;
    try {
      const entries = await this.imported(userId);
      if (this.backgroundPlaybackCache.size >= 256)
        this.backgroundPlaybackCache.delete(this.backgroundPlaybackCache.keys().next().value!);
      this.backgroundPlaybackCache.set(userId, { entries, expiresAt: Date.now() + 15 * 60_000 });
      return entries;
    } catch {
      logger.warn(
        'Progress',
        'Trakt playback import failed for TV acquisition; using local progress'
      );
      this.backgroundPlaybackCache.set(userId, {
        entries: [],
        expiresAt: Date.now() + 2 * 60_000,
      });
      return [];
    }
  }
}

/** Decode a stored e:showMediaId:seasonNumber:episodeNumber key without validating its parts. */
function parseEpisodeKey(key: string) {
  const [, showMediaId, seasonNumber, episodeNumber] = key.split(':').map(Number);
  return { kind: 'episode' as const, showMediaId, seasonNumber, episodeNumber };
}
