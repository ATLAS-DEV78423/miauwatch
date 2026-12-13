import { logger } from '@logger';

import type { Database } from '@database/database';
import type { Progress } from '@entities/progress.entity';
import { playableKey } from '@mytypes/playable.types';
import type {
  PlaybackProgressState,
  ProgressEntry,
  ProgressUpdateRequest,
} from '@mytypes/progress.types';
import type { PlaybackGrantRepository } from '@repositories/playback-grant.repository';
import { type ProgressRepository, SUBTITLES_OFF } from '@repositories/progress.repository';
import type { ListClientService } from '@services/list/list-client.service';
import type { EpisodeNumberingService } from '@services/media/episode-numbering.service';
import type { WatchOnceCleanupService } from '@services/playback/watch-once-cleanup.service';
import { hashToken } from '@utils/token-hash.util';

import { mergeProgress } from './progress.merge';

export class ProgressService {
  private readonly progressRepository: ProgressRepository;
  private readonly backgroundPlaybackCache = new Map<
    string,
    { expiresAt: number; entries: ProgressEntry[] }
  >();
  private readonly listeners = new Set<(userId: string, update: ProgressUpdateRequest) => void>();

  constructor(
    database: Database,
    private readonly listClient?: ListClientService,
    /** Trakt speaks TMDB's episode numbers; anime the catalog renumbers are translated. */
    private readonly numbering?: EpisodeNumberingService,
    /** Optional: absent means watch-once is off and no grant lookup happens. */
    private readonly grants?: Pick<PlaybackGrantRepository, 'findByHash' | 'markCompleted'>,
    private readonly reclaim?: Pick<WatchOnceCleanupService, 'reclaimSource'>
  ) {
    this.progressRepository = database.getProgressRepository();
  }

  /**
   * Save local progress before attempting export through a ready list service.
   * Export failures are ignored after the save succeeds; repository failures propagate.
   */
  async update(userId: string, update: ProgressUpdateRequest): Promise<void> {
    await this.progressRepository.upsert(userId, update);
    for (const listener of this.listeners) {
      try {
        listener(userId, update);
      } catch (error) {
        logger.warn('Progress', 'A progress listener failed', error);
      }
    }
    if (update.state === 'completed' && update.streamingKey && this.grants && this.reclaim) {
      try {
        // The streaming key names this session's grant: progress is per user and title, so the
        // title alone cannot tell a finished session from another tab or device still watching.
        const grant = await this.grants.findByHash(hashToken(update.streamingKey));
        if (
          grant?.watchOnce &&
          grant.userId === userId &&
          grant.playableKind === update.playable.kind &&
          grant.playableKey === playableKey(update.playable)
        ) {
          // Only this grant stops holding the file; it stays valid for the player until it
          // expires and marks the source for the sweep while anyone else still holds it.
          await this.grants.markCompleted(grant.id, new Date());
          // A season pack shares one storage record: keep it until a per-file reclaim exists.
          if (grant.matchKind !== 'combined') await this.reclaim.reclaimSource(grant.sourceId);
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

  /** Hear every saved progress update (the next episode's prefetch follows it). */
  onUpdate(listener: (userId: string, update: ProgressUpdateRequest) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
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
        ...(item.audioLanguage ? { audioLanguage: item.audioLanguage } : {}),
        ...(item.subtitleLanguage
          ? {
              subtitleLanguage:
                item.subtitleLanguage === SUBTITLES_OFF ? null : item.subtitleLanguage,
            }
          : {}),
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

  /** The progress Trakt receives: its numbering, and never the session's key or languages. */
  private async exported({
    streamingKey: _streamingKey,
    audioLanguage: _audioLanguage,
    subtitleLanguage: _subtitleLanguage,
    ...progress
  }: ProgressUpdateRequest): Promise<PlaybackProgressState> {
    if (!this.numbering) return progress;
    return { ...progress, playable: await this.numbering.toProvider(progress.playable) };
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
