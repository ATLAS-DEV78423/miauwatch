import { logger } from '@logger';

import type { MediaIntentRef } from '@mytypes/playable.types';
import { playableFromKey } from '@mytypes/playable.types';
import type { CacheService } from '@services/cache/cache.service';
import {
  playableJourneyKey,
  type SourceJourneyHandle,
  type SourceJourneyRecorder,
  withJourney,
} from '@services/diagnostics/source-journey.recorder';
import type { ListClientService } from '@services/list/list-client.service';
import type { ListService } from '@services/media/list.service';
import type { MediaService } from '@services/media/media.service';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import type { NotificationService } from '@services/notifications/notification.service';
import type { PlaybackTargetService } from '@services/playback/playback-target.service';
import type { WatchOnceCleanupService } from '@services/playback/watch-once-cleanup.service';
import type { ProgressService } from '@services/progress/progress.service';
import type { SourceMetadataFileService } from '@services/source';
import type { SourceService } from '@services/source/source.service';
import { knowsFiles } from '@services/source/source-transport';
import type { StorageCleanupService } from '@services/storage/storage-cleanup.service';
import { byPlaybackRank } from '@utils/streaming-score.util';

import type { BackgroundJobService } from './background-job.service';
import type { BackgroundJobWorker } from './background-job.worker';

const AVAILABILITY_CHECK_PAGE_SIZE = 50;

/** How a watchlist download ended, for its journey. */
interface WatchlistOutcome {
  status: 'failed' | 'ready' | 'skipped';
  reason: string;
  sourceId?: number;
}

/**
 * A watchlist run is kept out of the database this long, so one ending as the title's last did
 * (a scan every 15 minutes renewing a complete download) can be dropped instead of recorded.
 */
const WATCHLIST_HOLD_MS = 5 * 60_000;

const episodeLabel = (show: string, season: number, episode: number) =>
  `${show} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;

/**
 * Handler registration for the backend-owned queues. Catalog maintenance
 * (hydration, change scans, season sync) is consumed by the media-catalog
 * service directly from the shared broker — see
 * services/media-catalog/src/workers/.
 */
export function registerBackgroundJobHandlers({
  backgroundJobs,
  cacheService,
  listService,
  listClient,
  magnetService,
  mediaService,
  notificationService,
  sourceService,
  mediaLoadClient,
  progressService,
  playbackTargets,
  watchOnceCleanup,
  securityCleanup,
  storageCleanup,
  worker,
  journeys,
}: {
  backgroundJobs: BackgroundJobService;
  cacheService: CacheService;
  listService: ListService;
  listClient: ListClientService;
  magnetService: SourceMetadataFileService;
  mediaService: MediaService;
  notificationService: Pick<NotificationService, 'requestedPlayableKeys'>;
  sourceService: SourceService;
  mediaLoadClient: MediaLoadClientService;
  progressService: ProgressService;
  playbackTargets: Pick<PlaybackTargetService, 'forEpisode' | 'forMovie'>;
  watchOnceCleanup: WatchOnceCleanupService;
  securityCleanup: () => Promise<void>;
  storageCleanup: Pick<StorageCleanupService, 'cleanup'>;
  worker: BackgroundJobWorker;
  /** Records watchlist downloads as `watchlist` journeys, for a later Watch to link to. */
  journeys?: Pick<SourceJourneyRecorder, 'begin'>;
}): void {
  /**
   * Run a watchlist download as a journey of `ref`, ended the way the run says. A run that throws
   * is retried by the queue: its journey ends failed (`discovery_pending` while sources are still
   * being looked for).
   */
  const lastOutcome = new Map<string, string>();
  const recordWatchlist = async (
    ref: MediaIntentRef,
    run: (journey: SourceJourneyHandle | undefined) => Promise<WatchlistOutcome>
  ): Promise<void> => {
    const journey = journeys?.begin('watchlist', ref, null, { holdMs: WATCHLIST_HOLD_MS });
    const end = (outcome: WatchlistOutcome) => {
      if (!journey) return;
      const key = playableJourneyKey(ref);
      const summary = `${outcome.status}|${outcome.reason}|${outcome.sourceId ?? ''}`;
      // Only a change is news: the same outcome as the title's last run is dropped.
      if (lastOutcome.get(key) === summary && journey.discard()) return;
      lastOutcome.delete(key);
      lastOutcome.set(key, summary);
      if (lastOutcome.size > 5_000) lastOutcome.delete(lastOutcome.keys().next().value!);
      journey.finish(outcome.status, outcome.reason, outcome.sourceId);
    };
    try {
      end(await withJourney(journey, () => run(journey)));
    } catch (error) {
      end({
        status: 'failed',
        reason:
          error instanceof Error && /discovery is still pending/.test(error.message)
            ? 'discovery_pending'
            : 'error',
      });
      throw error;
    }
  };

  worker.register('list.refresh.plan', {
    concurrency: 1,
    leaseMs: 2 * 60 * 1000,
    run: async ({ maxPages, slug, subjectId }) => {
      const plan = await listService.createRefreshPlan(slug, maxPages, subjectId);
      const pages = Array.from({ length: plan.pageCount }, (_, index) => ({
        type: 'list.page.stage' as const,
        dedupeKey: `${plan.generation}:${index + 1}`,
        payload: {
          slug,
          listId: plan.listId,
          generation: plan.generation,
          page: index + 1,
          pageSize: plan.pageSize,
          subjectId,
        },
        options: {
          priority: Math.max(20, 90 - plan.listRank * 3 - Math.floor(index / 2)),
        },
      }));
      // A provider listing nothing empties the list from the plan's own read; staging would read
      // its pages again and could find titles, which then all lost must not empty it
      if (!pages.length || plan.providerItems === 0) {
        await listService.activateRefreshGeneration(plan.listId, plan.generation, true);
        return;
      }
      await backgroundJobs.addFanIn(pages, {
        type: 'list.generation.activate',
        dedupeKey: plan.generation,
        payload: { listId: plan.listId, generation: plan.generation },
        options: { priority: 70 },
      });
    },
  });
  worker.register('list.page.stage', {
    concurrency: 3,
    leaseMs: 3 * 60 * 1000,
    run: payload =>
      listService.stageRefreshPage(
        payload.slug,
        payload.listId,
        payload.generation,
        payload.page,
        payload.pageSize,
        payload.subjectId
      ),
  });
  worker.register('list.generation.activate', {
    concurrency: 1,
    // Staged pages that lost every title leave the list as it was
    run: ({ generation, listId }) => listService.activateRefreshGeneration(listId, generation),
  });
  worker.register('source.discover', {
    concurrency: 1,
    leaseMs: 2 * 60 * 1000,
    run: async ({ movieId, movieMediaId, priority }) => {
      if (!(await sourceService.canRunSourceJobs())) return;
      if (movieMediaId) {
        // Lazy mirror: make sure the local index holds fresh details (imdbId)
        // before searching for sources.
        await mediaService.getMovieByMediaId(movieMediaId);
        await sourceService.processSourceDiscoveryByMediaId(movieMediaId, priority);
      } else if (movieId) {
        await sourceService.processSourceDiscovery(movieId, priority);
      } else {
        await sourceService.seedSourceDiscoveryJobs();
      }
    },
  });
  worker.register('source.metadata', {
    concurrency: Math.max(1, magnetService.getAvailableConcurrency()),
    leaseMs: 2 * 60 * 1000,
    run: async ({ sourceId }) => {
      if (!(await sourceService.canRunMetadataJobs())) return;
      if (sourceId) await sourceService.processQueuedSourceMetadata(sourceId);
      else await sourceService.seedSourceMetadataJobs();
    },
  });
  worker.register('source.files.prune', {
    concurrency: 1,
    leaseMs: 10 * 60 * 1000,
    run: async () => {
      await sourceService.pruneSourceFiles();
    },
  });
  worker.register('storage.duplicates.prune', {
    concurrency: 1,
    leaseMs: 10 * 60 * 1000,
    run: async () => {
      await storageCleanup.cleanup();
    },
  });
  worker.register('source.stats', {
    concurrency: 5,
    leaseMs: 60_000,
    run: async ({ sourceId }) => {
      if (!(await sourceService.canRunPeerJobs())) return;
      if (sourceId) await sourceService.processSourceStats(sourceId);
      else await sourceService.seedSourceStatsJobs();
    },
  });
  worker.register('source.languages', {
    concurrency: 1,
    leaseMs: 5 * 60 * 1000,
    run: async () => {
      // Batches until none are left, at most 20. Sources whose title the catalog can't give now
      // are passed over, so they don't hold up the rest; the next run starts over and retries them.
      let after = 0;
      for (let batch = 0; batch < 20; batch++) {
        const { lastId } = await sourceService.estimateMissingLanguages(200, after);
        if (lastId === null) return;
        after = lastId;
      }
    },
  });
  worker.register('source.verify', {
    concurrency: 1,
    leaseMs: 5 * 60 * 1000,
    run: async ({ sourceId, movieId }) => {
      if (!(await sourceService.canRunPeerJobs())) return;
      if (movieId) await sourceService.verifyMovieSources(movieId);
      else if (sourceId) await sourceService.verifySource(sourceId);
    },
  });
  worker.register('availability.check', {
    concurrency: 1,
    leaseMs: 10 * 60 * 1000,
    run: async () => {
      if (!notificationService || !(await sourceService.canRunSourceJobs())) return;
      // Collect every pending key first: fulfilled requests are deleted while checking.
      const keys: string[] = [];
      for (let page: string[]; ; ) {
        page = await notificationService.requestedPlayableKeys(
          AVAILABILITY_CHECK_PAGE_SIZE,
          keys.length
        );
        keys.push(...page);
        if (page.length < AVAILABILITY_CHECK_PAGE_SIZE) break;
      }
      const checkAvailability = async (key: string): Promise<void> => {
        const playable = playableFromKey(key);
        if (!playable) return;
        if (playable.kind === 'movie') {
          const media = await mediaService.getMovieByMediaId(playable.mediaId);
          if (!media) return;
          await sourceService.processSourceDiscovery(media.local.id);
          sourceService.requestMovieVerification(media.local.id);
          return;
        }
        const show = await mediaService.getTVShowByMediaId(playable.showMediaId);
        const season = show
          ? await mediaService.getSeason(playable.showMediaId, playable.seasonNumber)
          : null;
        const episode = season?.episodes.find(
          item => item.episodeNumber === playable.episodeNumber
        );
        if (!show || !episode) return;
        // A real match notifies. Matching skips verification when a single-file match already
        // exists, so queue unverified matches here as well (already-verified ones are ignored).
        const associations = await sourceService.getSourcesForEpisodeWithOnDemandSearch({
          episodeId: episode.id,
          showMediaId: show.local.mediaId,
          showTitle: show.local.name,
          showTmdbId: show.local.mediaId,
          showYear: show.local.firstAirDate ? Number(show.local.firstAirDate.slice(0, 4)) : null,
          showImdbId: show.local.imdbId ?? null,
          seasonNumber: playable.seasonNumber,
          episodeNumber: playable.episodeNumber,
          episodeTitle: episode.name,
          providerSeasonNumber: episode.providerSeasonNumber,
          providerEpisodeNumber: episode.providerEpisodeNumber,
          airDate: episode.airDate,
        });
        sourceService.requestSourceVerification(associations.map(({ source }) => source));
      };
      // One failing key must not skip the rest; rethrow afterwards so the broker retries.
      let firstError: unknown;
      let failed = false;
      for (const key of keys) {
        try {
          await checkAvailability(key);
        } catch (error) {
          if (!failed) firstError = error;
          failed = true;
          logger.error('BackgroundJobHandlers', `Availability check failed for ${key}`, error);
        }
      }
      if (failed) throw firstError;
    },
  });
  worker.register('watchlist.movie.download', {
    concurrency: 1,
    leaseMs: 10 * 60 * 1000,
    run: ({ movieMediaId }) =>
      recordWatchlist({ kind: 'movie', mediaId: movieMediaId }, async journey => {
        if (!(await listService.hasAnyMovieWatchlistInterest(movieMediaId)))
          return { status: 'skipped', reason: 'no_interest' };
        const media = await mediaService.getMovieByMediaId(movieMediaId);
        if (!media) return { status: 'skipped', reason: 'media_missing' };
        journey?.label(media.local.title);
        const sources = await sourceService.getSourcesForMovieWithOnDemandSearch(
          {
            id: media.local.id,
            mediaId: media.local.mediaId,
            releaseDate: media.local.releaseDate,
            imdbId: media.local.imdbId,
            title: media.local.title,
            contentDirectoriesSearched: media.local.contentDirectoriesSearched,
          },
          3000
        );
        // Known fakes never become background downloads.
        let source = sources
          .filter(candidate => knowsFiles(candidate) && candidate.hasVideo !== false)
          .sort(byPlaybackRank())[0];
        if (!source && sources[0]) {
          await sourceService.processSourceMetadata(sources[0].id);
          source = (await sourceService.getSourcesForMovie(media.local.id))
            .filter(candidate => knowsFiles(candidate) && candidate.hasVideo !== false)
            .sort(byPlaybackRank())[0];
        }
        if (!source) {
          if (sourceService.isOnDemandSearchPending(media.local.id))
            throw new Error('Watchlist source discovery is still pending');
          return { status: 'failed', reason: sources.length ? 'no_playable_source' : 'no_source' };
        }
        // Re-check after source discovery and after the settling delay. A removal
        // during discovery must never turn into a new background download.
        if (!(await listService.hasAnyMovieWatchlistInterest(movieMediaId)))
          return { status: 'skipped', reason: 'no_interest' };
        journey?.activated(source.id);
        const started = await mediaLoadClient.predownload(
          await playbackTargets.forMovie(media.local.id, source),
          {
            kind: 'watchlist',
            ownerKey: `watchlist:movie:${movieMediaId}`,
            ttlMs: null,
          }
        );
        return started
          ? { status: 'ready', reason: 'downloading', sourceId: source.id }
          : { status: 'skipped', reason: 'network_fenced', sourceId: source.id };
      }),
  });
  worker.register('watchlist.tv.scan', {
    concurrency: 1,
    leaseMs: 2 * 60 * 1000,
    run: async () => {
      const interests = await listService.getLocalTVWatchlistInterests();
      const prioritized = await Promise.all(
        interests.map(async ({ mediaId, ownerCount }) => {
          const owners = await listService.getLocalTVWatchlistOwners(mediaId);
          const progress = await progressService.findEpisodeProgressForShow(mediaId, owners);
          const mostRecent = progress[0]?.updatedAt.getTime() ?? 0;
          const age = mostRecent ? Date.now() - mostRecent : Number.POSITIVE_INFINITY;
          const recentInterest =
            age < 86_400_000 ? 30 : age < 7 * 86_400_000 ? 20 : age < 30 * 86_400_000 ? 10 : 0;
          return {
            type: 'watchlist.tv.acquire' as const,
            dedupeKey: `watchlist:tv:${mediaId}`,
            payload: { showMediaId: mediaId },
            options: { priority: Math.min(95, 35 + ownerCount * 5 + recentInterest) },
          };
        })
      );
      await backgroundJobs.enqueueBulk(
        prioritized.map(({ type, dedupeKey, payload, options }) => ({
          type,
          dedupeKey,
          payload,
          options,
        }))
      );
    },
  });
  worker.register('watchlist.tv.acquire', {
    concurrency: 1,
    leaseMs: 10 * 60 * 1000,
    run: async ({ showMediaId }) => {
      // Recorded against the show until an episode is reached, then against each episode.
      const skip = (reason: string) =>
        recordWatchlist({ kind: 'show', mediaId: showMediaId }, async () => ({
          status: 'skipped',
          reason,
        }));
      if (!(await sourceService.canRunPeerJobs())) return skip('peers_unavailable');
      const owners = await listService.getLocalTVWatchlistOwners(showMediaId);
      if (!owners.length) return skip('no_interest');
      const show = await mediaService.getTVShowByMediaId(showMediaId);
      if (!show) return skip('media_missing');
      const progress = await progressService.findEpisodeProgressForShow(showMediaId, owners);
      const episodes: Array<{
        id: number;
        seasonNumber: number;
        episodeNumber: number;
        providerSeasonNumber: number | null;
        providerEpisodeNumber: number | null;
        airDate: string | null;
      }> = [];
      for (const seasonSummary of show.detail.seasons
        .filter(season => season.seasonNumber > 0)
        .sort((left, right) => left.seasonNumber - right.seasonNumber)) {
        const season = await mediaService.getSeason(showMediaId, seasonSummary.seasonNumber);
        for (const episode of season?.episodes ?? []) {
          episodes.push({
            id: episode.id,
            seasonNumber: seasonSummary.seasonNumber,
            episodeNumber: episode.episodeNumber,
            providerSeasonNumber: episode.providerSeasonNumber,
            providerEpisodeNumber: episode.providerEpisodeNumber,
            airDate: episode.airDate,
          });
        }
      }
      episodes.sort(
        (left, right) =>
          left.seasonNumber - right.seasonNumber || left.episodeNumber - right.episodeNumber
      );
      if (!episodes.length) return skip('no_episodes');

      const episodeIndex = new Map(
        episodes.map((episode, index) => [
          `${episode.seasonNumber}:${episode.episodeNumber}`,
          index,
        ])
      );
      const latest = progress[0];
      const lastWatched = latest ? playableFromKey(latest.playableKey) : null;
      const lastWatchedIndex =
        lastWatched?.kind === 'episode'
          ? episodeIndex.get(`${lastWatched.seasonNumber}:${lastWatched.episodeNumber}`)
          : undefined;
      const startAt =
        lastWatchedIndex === undefined
          ? 0
          : latest?.state === 'completed'
            ? lastWatchedIndex + 1
            : lastWatchedIndex;

      const candidates = episodes.slice(startAt);
      if (!candidates.length) return skip('watched_all');
      for (const [offset, episode] of candidates.entries()) {
        if (!(await listService.hasAnyTVWatchlistInterest(showMediaId)))
          return offset ? undefined : skip('no_interest');
        const airTime = episode.airDate ? Date.parse(episode.airDate) : NaN;
        if (!Number.isFinite(airTime)) continue;
        const now = Date.now();
        // Unaired episodes are searched once they enter the configured LEAK_TOLERANCE window.
        // Only the first episode looked at tells: later ones are expected to stop the scan.
        if (!sourceService.isEpisodeWithinLeakTolerance(episode.airDate, now))
          return offset ? undefined : skip('not_aired');
        // Always keep the immediate next episode eligible. Beyond that, background
        // acquisition follows recent releases instead of filling old back catalogs.
        if (offset > 0 && now - airTime > 45 * 86_400_000) return;
        let stop = false;
        await recordWatchlist(
          {
            kind: 'episode',
            showMediaId,
            seasonNumber: episode.seasonNumber,
            episodeNumber: episode.episodeNumber,
          },
          async journey => {
            journey?.label(
              episodeLabel(show.local.name, episode.seasonNumber, episode.episodeNumber)
            );
            const matches = await sourceService.getSourcesForEpisodeWithOnDemandSearch({
              episodeId: episode.id,
              showMediaId,
              showTitle: show.local.name,
              showTmdbId: show.local.mediaId,
              showYear: show.local.firstAirDate
                ? Number(show.local.firstAirDate.slice(0, 4))
                : null,
              showImdbId: show.local.imdbId ?? null,
              seasonNumber: episode.seasonNumber,
              episodeNumber: episode.episodeNumber,
              providerSeasonNumber: episode.providerSeasonNumber,
              providerEpisodeNumber: episode.providerEpisodeNumber,
              airDate: episode.airDate,
            });
            const rank = byPlaybackRank(now);
            const allUsable = matches
              .filter(match => match.videoFilePath)
              .sort((left, right) => rank(left.source, right.source));
            const exactMatches = allUsable.filter(match => match.matchKind === 'single');
            const usable = exactMatches.length ? exactMatches : allUsable;
            stop = true;
            if (!usable.length)
              return {
                status: 'failed',
                reason: matches.length ? 'no_playable_source' : 'no_source',
              };
            const completeFlags = await Promise.all(
              usable.map(match =>
                mediaLoadClient.isFileComplete(match.source.id, match.videoFilePath!)
              )
            );
            const completeMatch = usable.find((_, index) => completeFlags[index]);
            if (completeMatch) {
              // Renew the claim so storage cleanup does not reclaim the completed file.
              // Layout resolution may itself fetch metadata from peers.
              if (!(await sourceService.canRunPeerJobs()))
                return { status: 'skipped', reason: 'peers_unavailable' };
              const target = (await playbackTargets.forEpisode(completeMatch))!;
              if (!(await sourceService.canRunPeerJobs()))
                return { status: 'skipped', reason: 'peers_unavailable' };
              await mediaLoadClient.predownload(target, {
                kind: 'watchlist',
                ownerKey: `watchlist:tv:${showMediaId}`,
              });
              stop = false;
              return { status: 'ready', reason: 'complete', sourceId: completeMatch.source.id };
            }

            const selected = usable[0]!;
            try {
              // Each scan renews the claim; it lapses once the show leaves every watchlist.
              if (!(await sourceService.canRunPeerJobs()))
                return { status: 'skipped', reason: 'peers_unavailable' };
              const target = (await playbackTargets.forEpisode(selected))!;
              if (!(await sourceService.canRunPeerJobs()))
                return { status: 'skipped', reason: 'peers_unavailable' };
              journey?.activated(selected.source.id);
              const started = await mediaLoadClient.predownload(target, {
                kind: 'watchlist',
                ownerKey: `watchlist:tv:${showMediaId}`,
              });
              return started
                ? { status: 'ready', reason: 'downloading', sourceId: selected.source.id }
                : { status: 'skipped', reason: 'network_fenced', sourceId: selected.source.id };
            } catch (error) {
              if (error instanceof Error && /insufficient .* capacity/i.test(error.message))
                return { status: 'failed', reason: 'insufficient_storage' };
              throw error;
            }
          }
        );
        if (stop) return;
      }
    },
  });
  worker.register('watchlist.sync', {
    concurrency: 2,
    leaseMs: 2 * 60 * 1000,
    run: async ({ subjectId, mediaType, mediaId }) => {
      if (!listClient.isReady()) throw new Error('List service is not ready');
      const inWatchlist = await listService.getWatchlistMembership(subjectId, mediaType, mediaId);
      await listClient.syncWatchlist(subjectId, {
        mediaType,
        mediaId,
        operation: inWatchlist ? 'add' : 'remove',
      });
    },
  });
  worker.register('cache.cleanup', {
    concurrency: 1,
    run: () => cacheService.cleanup(),
  });
  worker.register('watchOnce.cleanup', {
    concurrency: 1,
    leaseMs: 10 * 60 * 1000,
    run: () => watchOnceCleanup.cleanup(),
  });
  worker.register('security.cleanup', {
    concurrency: 1,
    leaseMs: 10 * 60 * 1000,
    run: () => securityCleanup(),
  });
}
