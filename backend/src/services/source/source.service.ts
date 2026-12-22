import { logger } from '@logger';
import type { SourceCandidate, SourceTransport } from '@miauwatch/service-contracts';
import parseTorrent from 'parse-torrent';

import type { Database } from '@database/database';
import type { ContentSource } from '@entities/content-source.entity';
import type { EpisodeSource } from '@entities/episode-source.entity';
import type { SearchCategory } from '@entities/provider-search.entity';
import { ErrorWithStatus } from '@errors/error-with-status.error';
import type { ConfigService, ServiceInstanceStatus } from '@mytypes/configuration';
import type {
  ContentSourceRepository,
  SourceFileQuota,
  SourceProcessingResult,
} from '@repositories/content-source.repository';
import type { EpisodeSourceRepository } from '@repositories/episode-source.repository';
import type { MovieRepository } from '@repositories/movie.repository';
import type {
  TitleEngagementRepository,
  TitleLevels,
} from '@repositories/title-engagement.repository';
import type { BackgroundJobService } from '@services/background-job/background-job.service';
import { currentJourney } from '@services/diagnostics/source-journey.recorder';
import { MIRROR_LANGUAGE } from '@services/media/mirror-language';
import type { NotificationService } from '@services/notifications/notification.service';
import type { SourceMetadata } from '@services/sources-client/source-candidate';
import { fromCandidate } from '@services/sources-client/source-candidate';
import type { SourcesClientService } from '@services/sources-client/sources-client.service';
import type { ReleaseLanguageContext } from '@utils/release-language-estimate.util';
import { scheduleNextCheck } from '@utils/scheduling.util';
import { SingleFlight } from '@utils/singleflight.util';
import { streamLanguageCode } from '@utils/stream-language.util';
import { sleep } from '@utils/time';
import { magnetForTorrentFile } from '@utils/torrent-file.util';
import { traced } from '@utils/tracing.util';
import { providerSourcesToEntities } from '@utils/transformers.util';

import {
  type EpisodeFileMatch,
  type EpisodeTitles,
  matchChosenFile,
  matchEpisodeFile,
} from './episode-file-matcher';
import type { ProviderLanguageStatsService, SearchPlan } from './provider-language-stats.service';
import { type ReleaseLanguageService, storedReleaseName } from './release-language.service';
import type { SearchTitlesService } from './search-titles.service';
import { sourceFileCounts } from './source.configuration';
import type { SourceAvailabilityService } from './source-availability.service';
import type { SourceMetadataFileService } from './source-metadata-file.service';
import { effectiveTransportOf, isHttpSource, knowsFiles, sourceAllowed } from './source-transport';

/** How long a source whose file list could not be fetched waits before another try. */
const UNRESOLVED_RETRY_MS = 60 * 60_000;
/** How long title levels (who watches what) are reused before being read again. */
const TITLE_LEVELS_TTL_MS = 10 * 60_000;
/**
 * Below this many seeders (or with unknown release languages), an episode's stored matches don't
 * stop another search.
 */
const WEAK_SWARM_BROADCASTERS = 10;
/** How long an episode whose matches are all weak waits before another search. */
const WEAK_RESEARCH_MS = 6 * 60 * 60_000;
/**
 * How long a search waits for its title's language context before it starts without one. The
 * lookup goes on and is cached; sources stored meanwhile are estimated by the `source.languages`
 * backfill.
 */

interface TVRelease {
  metadata: SourceMetadata;
  source: ContentSource;
}

function mayContainEpisode(
  metadata: SourceMetadata,
  seasonNumber: number,
  episodeNumber: number
): boolean {
  if (
    metadata.season === seasonNumber &&
    (metadata.episode === undefined || metadata.episode === 0 || metadata.episode === episodeNumber)
  )
    return true;

  const releaseName = metadata.releaseName ?? '';
  const episodes = [...releaseName.matchAll(/s(\d{1,2})[ ._-]*e(\d{1,3})/gi)];
  if (
    episodes.some(match => Number(match[1]) === seasonNumber && Number(match[2]) === episodeNumber)
  ) {
    return true;
  }

  const namedSeasons = [...releaseName.matchAll(/s(\d{1,2})(?=\D|$)/gi)].map(match =>
    Number(match[1])
  );
  return (
    namedSeasons.includes(seasonNumber) &&
    (namedSeasons.length > 1 || /\b(?:complete|pack)\b|season\s*\d+/i.test(releaseName))
  );
}

/**
 * Which providers a search asks: those not searched yet for the title, or, for a search in a
 * language, every one. English is the titles' own language: its search is the title's own, made
 * exhaustive so it doesn't stop at the first healthy release (an anime's Japanese-only fansub,
 * found before the providers that list the dubs).
 */
function searchScope(
  searched: string[],
  language?: string
): { skipProviders: string[]; language?: string; exhaustive?: boolean } {
  if (!language) return { skipProviders: searched };
  return language === MIRROR_LANGUAGE
    ? { skipProviders: [], exhaustive: true }
    : { skipProviders: [], language };
}

/** What a search plan adds to a request: a search in a language already asks every provider. */
function withPlan(plan: SearchPlan | null, scope: { language?: string }, audioLanguage?: string) {
  const wanted = streamLanguageCode(scope.language ?? audioLanguage);
  return {
    ...(wanted !== 'und' && /^[a-z]{2,3}$/.test(wanted) ? { audioLanguage: wanted } : {}),
    ...(plan?.showPreferenceCount ? { showPreferenceCount: plan.showPreferenceCount } : {}),
    ...(plan?.preferProviders.length ? { preferProviders: plan.preferProviders } : {}),
    ...(plan?.exhaustive && !scope.language ? { exhaustive: true } : {}),
  };
}

/** How long a caller waits for an episode search before taking what it has found so far. */
const TV_SEARCH_WAIT_MS = 20_000;
/**
 * How long an episode search may run in all: a search of every provider (a show's first
 * episode, English audio) can take a minute or more.
 */
const TV_SEARCH_MAX_MS = 120_000;

function releaseQualityRank(value: string | null | undefined): number {
  const type = value?.toUpperCase().replace(/[^A-Z0-9]/g, '') ?? '';
  if (type.includes('REMUX')) return 9;
  if (type.includes('BLURAY') || type.includes('BDRIP') || type.includes('BRRIP')) return 8;
  if (type.includes('WEBDL') || type === 'WEB') return 7;
  if (type.includes('WEBRIP')) return 6;
  if (type.includes('DVDSCR')) return 3;
  if (type.includes('HDTV')) return 4;
  if (type.includes('DVD')) return 5;
  if (type.includes('TELESYNC') || type === 'TS') return 2;
  if (type.includes('CAM')) return 1;
  return 0;
}

function releaseQualityName(rank: number): string {
  return (
    ['Unknown', 'CAM', 'TS', 'DVD screener', 'HDTV', 'DVD', 'WEB rip', 'WEB', 'Blu-ray', 'Remux'][
      rank
    ] ?? 'Unknown'
  );
}

export interface SourceServiceOptions {
  db: Database;
  /** media-load: reports whether its own connection is VPN-protected. */
  peers: { getStatus(): ServiceInstanceStatus };
  sourcesClient: SourcesClientService;
  magnetService: SourceMetadataFileService;
  config: ConfigService;
  backgroundJobs: BackgroundJobService;
  notifications: NotificationService;
  availability: SourceAvailabilityService;
  /** media-load's downloads, whose sources keep their torrent files when files are pruned. */
  storage?: { getInventory(): Promise<{ items: Array<{ sourceId: number }> }> };
  /** The title's names in the server's other languages; searches use the mirror's title alone without it. */
  searchTitles?: Pick<SearchTitlesService, 'titlesFor'>;
  /** Estimates release languages; without it, sources are stored without estimates. */
  releaseLanguages?: ReleaseLanguageService;
  /**
   * Learns which providers bring each audio language and plans searches with it; without it,
   * searches ask providers in their usual order.
   */
  providerStats?: ProviderLanguageStatsService;
}

/**
 * Service for searching and managing sources
 */
export class SourceService {
  /** On-demand movie searches in flight, by movie and the audio language that ordered them. */
  private readonly pendingOnDemandSearches = new Map<number, Map<string, Promise<unknown>>>();
  /** Wakes on-demand callers waiting for a movie's next stored batch. */
  private readonly storedBatches = new Map<number, PromiseWithResolvers<void>>();
  private readonly movieRepository: MovieRepository;
  private readonly contentSourceRepository: ContentSourceRepository;
  private readonly episodeSourceRepository: EpisodeSourceRepository;
  /** When episodes whose stored matches were all weak were last searched again. */
  private readonly weakEpisodeSearches = new Map<number, number>();
  /** A release's files in the torrent's own order, once its metadata has been read. */
  private readonly torrentFileLists = new WeakMap<SourceMetadata, string[]>();
  private readonly tvReleaseSearches = new Map<
    string,
    { expiresAt: number; promise: Promise<TVRelease[]>; releases: Map<string, TVRelease> }
  >();
  private readonly searchLifetime = new AbortController();
  /** Sources whose file list could not be fetched, and when they may be tried again. */
  private readonly unresolvedUntil = new Map<number, number>();

  /** media-load: reports whether its own connection is VPN-protected. */
  private readonly peers: { getStatus(): ServiceInstanceStatus };
  private readonly sourcesClient: SourcesClientService;
  private readonly magnetService: SourceMetadataFileService;
  private readonly config: ConfigService;
  private readonly titleEngagement: TitleEngagementRepository;
  /** Title levels, read again after `TITLE_LEVELS_TTL_MS`: every queued source asks for them. */
  private titleLevels: { at: number; levels: Promise<TitleLevels> } | null = null;
  private readonly backgroundJobs: BackgroundJobService;
  private readonly notifications: NotificationService;
  private readonly availability: SourceAvailabilityService;
  private readonly searchTitles?: Pick<SearchTitlesService, 'titlesFor'>;
  private readonly releaseLanguages?: ReleaseLanguageService;
  private readonly providerStats?: ProviderLanguageStatsService;
  private readonly storage?: SourceServiceOptions['storage'];

  constructor({
    db,
    peers,
    sourcesClient,
    magnetService,
    config,
    backgroundJobs,
    notifications,
    availability,
    searchTitles,
    releaseLanguages,
    providerStats,
    storage,
  }: SourceServiceOptions) {
    this.storage = storage;
    this.peers = peers;
    this.sourcesClient = sourcesClient;
    this.magnetService = magnetService;
    this.config = config;
    this.backgroundJobs = backgroundJobs;
    this.notifications = notifications;
    this.availability = availability;
    this.searchTitles = searchTitles;
    this.releaseLanguages = releaseLanguages;
    this.providerStats = providerStats;
    this.movieRepository = db.getMovieRepository();
    this.contentSourceRepository = db.getContentSourceRepository();
    this.titleEngagement = db.getTitleEngagementRepository();
    this.episodeSourceRepository = db.getEpisodeSourceRepository();
    config.registerService('SOURCE', this);
  }

  async reload(): Promise<void> {}

  testable = false;
  getStatus(): ServiceInstanceStatus {
    return { status: 'ready' };
  }

  public async canRunSourceJobs(): Promise<boolean> {
    return this.sourcesClient.isReady();
  }

  public stop(): void {
    this.searchLifetime.abort();
  }

  /**
   * Whether jobs that reach trackers or peers through media-load may run. media-load refuses them
   * itself without a protected connection; this only keeps the jobs from failing one by one.
   */
  public async canRunPeerJobs(): Promise<boolean> {
    return this.peers.getStatus().vpn !== 'unprotected';
  }

  public async canRunMetadataJobs(): Promise<boolean> {
    return this.sourcesClient.isReady();
  }

  /**
   * Process movies that need source search
   * This method is designed to be run by the source background-job handler
   */
  @traced('SourceService')
  public async searchSourcesForMovies(): Promise<void> {
    // Find movies that haven't been searched at all
    const moviesToSearch = await this.movieRepository.findMoviesPendingSourceSearch(1);

    if (moviesToSearch.length === 0) {
      await sleep(500);
      return;
    }

    for (const movie of moviesToSearch) {
      await this.searchSourcesForMovie(movie, false, 10);
    }
  }

  /**
   * Search for sources for a specific movie
   */
  // The audio language orders the providers: a search for another one is not the same search.
  @SingleFlight(
    (movie, _onDemand, _priority, language, audioLanguage, supplemental) =>
      movie.id +
      ':' +
      movie.contentDirectoriesSearched?.join(',') +
      (language ? `:${language}` : '') +
      (audioLanguage ? `|audio:${audioLanguage}` : '') +
      (supplemental ? '|refresh' : '')
  )
  private async searchSourcesForMovie(
    movie: {
      id: number;
      mediaId: number;
      year?: number | null;
      releaseDate?: string | null;
      imdbId: string | null;
      title: string;
      contentDirectoriesSearched?: string[];
    },
    isOnDemand: boolean = false,
    priority = 20,
    /** Look for releases in this language (ISO 639-1) instead: see `searchInLanguage`. */
    language?: string,
    /** The audio language the viewer wants: the providers bringing it for movies go first. */
    audioLanguage?: string,
    supplemental = false
  ): Promise<{ directory: string; sources: ContentSource[] } | void> {
    try {
      const previousSources = await this.contentSourceRepository.findByMovieId(movie.id);
      const previousBest = previousSources
        .filter(source => this.offers(source))
        .map(source => ({ source, rank: releaseQualityRank(source.sourceType) }))
        .sort((left, right) => right.rank - left.rank)[0];
      const previousQuality = previousBest?.rank ?? 0;
      const createdSources: ContentSource[] = [];
      let pending: SourceMetadata[] = [];
      /** The providers of each release found, credited once it is stored. */
      const providersOf = new Map<string, SourceCandidate>();
      /** Providers a stored source could not be credited to for the movie. */
      const unattributed = new Set<string>();
      let write = Promise.resolve();
      let trailerSaved = false;
      const languageContext = this.languageContextWhenReady('movie', movie.mediaId);
      const flush = (): Promise<void> => {
        const batch = pending;
        pending = [];
        if (batch.length) {
          write = write.then(async () => {
            const rows = providerSourcesToEntities(batch, undefined, languageContext());
            const stored = await this.contentSourceRepository.upsertForMovie(movie.id, rows);
            createdSources.push(...stored);
            if (stored.length) this.notifyStoredBatch(movie.id);
            for (const source of stored) {
              const candidate = providersOf.get(source.hash);
              if (candidate)
                for (const providerId of await this.creditProviders(
                  source.id,
                  candidate,
                  `m:${movie.id}`
                ))
                  unattributed.add(providerId);
            }
          });
        }
        return write;
      };
      // Flush even if the provider pauses before emitting its next candidate.
      const timer = setInterval(() => {
        void flush().catch(() => undefined);
      }, 250);
      const localizedTitles = await this.localizedTitles(
        'movie',
        movie.mediaId,
        movie.title,
        language ?? audioLanguage
      );
      const scope = searchScope(movie.contentDirectoriesSearched ?? [], language);
      const transport = this.effectiveTransport();
      const plan = await this.planSearch(() =>
        this.providerStats!.planMovie(language ?? audioLanguage)
      );
      try {
        for await (const item of this.sourcesClient.search(
          {
            media: {
              kind: 'movie',
              releaseDate: movie.releaseDate,
              tmdbId: movie.mediaId,
              imdbId: movie.imdbId,
              title: movie.title,
              ...(localizedTitles.length ? { localizedTitles } : {}),
              year:
                movie.year ?? (movie.releaseDate ? Number(movie.releaseDate.slice(0, 4)) : null),
            },
            purpose: isOnDemand ? 'interactive' : 'background',
            ...scope,
            ...withPlan(plan, scope, language ?? audioLanguage),
            ...(this.preferHttp() ? { preferHttp: true } : {}),
            ...(supplemental ? { supplemental: true } : {}),
            ...(transport ? { transport } : {}),
          },
          this.searchLifetime.signal
        )) {
          if (item.type === 'candidate') {
            providersOf.set(item.candidate.hash, item.candidate);
            pending.push(fromCandidate(item.candidate));
            if (!trailerSaved && item.candidate.trailerCode) {
              trailerSaved = true;
              await this.movieRepository.updateMovieTrailerIfDoesntExists(
                movie.id,
                item.candidate.trailerCode
              );
            }
          } else {
            await flush();
            await this.learn(() =>
              this.providerStats!.recordMovieSearch({
                movieId: movie.id,
                providerIds: item.providersSearched,
                ...(item.category ? { category: item.category } : {}),
                ...(unattributed.size ? { unattributed: [...unattributed] } : {}),
              })
            );
            // A search in a language doesn't stand for the title's own search
            if (language || supplemental || audioLanguage) continue;
            await this.movieRepository.recordSourceSearch(
              movie.id,
              item.providersSearched,
              item.retryAfter,
              item.complete
            );
          }
        }
      } finally {
        clearInterval(timer);
        await flush();
      }
      const nextQualitySource = createdSources
        .map(source => ({ source, rank: releaseQualityRank(source.sourceType) }))
        .sort((left, right) => right.rank - left.rank)[0];
      const mediaId = movie.mediaId ?? (await this.movieRepository.findById(movie.id))?.mediaId;
      if (
        !language &&
        !supplemental &&
        mediaId &&
        previousQuality > 0 &&
        nextQualitySource &&
        nextQualitySource.rank > previousQuality
      ) {
        const previousQualityName = releaseQualityName(previousQuality);
        const nextQualityName = releaseQualityName(nextQualitySource.rank);
        try {
          await this.notifications.movieQualityUpgrade({
            mediaId,
            title: movie.title,
            qualityKey: nextQualityName.toLowerCase(),
            previousQuality: previousQualityName,
            nextQuality: nextQualityName,
            source: {
              quality: nextQualitySource.source.quality,
              sourceType: nextQualitySource.source.sourceType,
            },
            previousSourceType: previousBest?.source.sourceType ?? null,
          });
        } catch (error) {
          logger.warn('SourceService', 'Movie quality notification could not be stored', error);
        }
      }
      this.backgroundJobs.bulkBestEffort(
        createdSources
          .filter(source => this.offers(source))
          .flatMap(source => [
            {
              type: 'source.metadata' as const,
              dedupeKey: String(source.id),
              payload: { sourceId: source.id },
              options: { priority: Math.max(1, priority) },
            },
            {
              type: 'source.stats' as const,
              dedupeKey: String(source.id),
              payload: { sourceId: source.id },
              options: { priority: Math.max(1, priority - 20) },
            },
          ])
      );
      logger.debug('SourceService', `Saved ${createdSources.length} sources for movie ${movie.id}`);
      return { directory: 'sources', sources: createdSources };
    } catch (error) {
      if (supplemental) throw error;
      await this.movieRepository.markSourceSearchAttempt(movie.id);
      logger.error('SourceService', `Error searching sources for movie ${movie.id}:`, error);
    }
  }

  public async processSourceDiscovery(
    movieId: number,
    priority = 20
  ): Promise<{ complete: boolean; sourceCount: number }> {
    const movie = await this.movieRepository.findById(movieId);
    if (!movie) return { complete: true, sourceCount: 0 };
    if (movie.nextSourceSearchAt && movie.nextSourceSearchAt > new Date()) {
      return { complete: true, sourceCount: 0 };
    }
    const result = await this.searchSourcesForMovie(movie, false, priority);
    const refreshed = await this.movieRepository.findById(movieId);
    return {
      complete: refreshed?.sourceSearchComplete ?? false,
      sourceCount: result?.sources.length ?? 0,
    };
  }

  public async processSourceDiscoveryByMediaId(movieMediaId: number, priority = 20): Promise<void> {
    const movie = await this.movieRepository.findByMediaId(movieMediaId);
    if (movie) await this.processSourceDiscovery(movie.id, priority);
  }

  /**
   * The video a stream addon chose for this episode, by its index in the torrent: for packs whose
   * file names do not say which episode they hold. Only once the torrent's own file list is known.
   */
  private streamFileMatch(
    metadata: SourceMetadata,
    seasonNumber: number,
    episodeNumber: number,
    allowCombined: boolean,
    titles: EpisodeTitles
  ): EpisodeFileMatch | null {
    const chosen = metadata.streamFile;
    if (chosen?.season !== seasonNumber || chosen.episode !== episodeNumber) return null;
    const path = this.torrentFileLists.get(metadata)?.[chosen.index];
    return path
      ? matchChosenFile(path, seasonNumber, episodeNumber, allowCombined, {
          ...titles,
          special: titles.special ?? metadata.specialNames,
          anime: titles.anime ?? metadata.animeTitles,
        })
      : null;
  }

  /** The episode's stored sources the server's transport setting allows to be offered. */
  public async getSourcesForEpisode(episodeId: number): Promise<EpisodeSource[]> {
    const existing = await this.episodeSourceRepository.findByEpisodeId(episodeId);
    return existing.filter(association => this.offers(association.source));
  }

  /** Search once per show, then associate exact torrent files with catalog episodes. */
  public async getSourcesForEpisodeWithOnDemandSearch(
    episode: Parameters<SourceService['lookUpEpisodeSources']>[0]
  ): Promise<EpisodeSource[]> {
    const journey = currentJourney();
    if (!journey || episode.localOnly) return this.lookUpEpisodeSources(episode);
    const startedAt = Date.now();
    const notes: Record<string, unknown> = {};
    const span = journey.span('lookup', {
      status: 'running',
      data: {
        kind: 'episode',
        ...(episode.language ? { language: episode.language } : {}),
        ...(episode.audioLanguage ? { audioLanguage: episode.audioLanguage } : {}),
      },
    });
    try {
      const matches = await this.lookUpEpisodeSources(episode, note => Object.assign(notes, note));
      span.end({
        status: 'complete',
        reason: typeof notes.outcome === 'string' ? notes.outcome : 'unknown',
        data: {
          ...notes,
          returned: matches.length,
          single: matches.filter(match => match.matchKind === 'single').length,
          waitedMs: Date.now() - startedAt,
        },
      });
      return matches;
    } catch (error) {
      span.end({
        status: 'failed',
        reason: 'error',
        data: { ...notes, error: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  }

  private async lookUpEpisodeSources(
    episode: {
      episodeId: number;
      showMediaId?: number;
      showTitle?: string;
      showTmdbId?: number;
      showYear?: number | null;
      showImdbId: string | null;
      seasonNumber: number;
      episodeNumber: number;
      /** The catalog's episode name: a special (season 0) is matched by it as well as its number. */
      episodeTitle?: string | null;
      /** TMDB's numbering of an anime numbered by AniList entry; sources speak TMDB's. */
      providerSeasonNumber?: number | null;
      providerEpisodeNumber?: number | null;
      airDate?: string | null;
      /** Look for releases in this language (ISO 639-1) too, whatever is stored already. */
      language?: string;
      /**
       * The audio language the viewer wants (ISO 639-1): a search asks first the providers that
       * brought it for this show (or its kind). Cached matches return while missing language coverage is refreshed.
       */
      audioLanguage?: string;
      /**
       * The releases the caller may keep: files are resolved only for these, and matches of the
       * others alone don't stop that (they are still linked).
       */
      acceptSource?: (source: ContentSource) => boolean;
      localOnly?: boolean;
      /** A local playback can proceed without waiting for a weak swarm refresh. */
      locallyPlayable?: (matches: EpisodeSource[]) => Promise<boolean>;
    },
    /** Told how the lookup went, for the journey being recorded. */
    note: (details: Record<string, unknown>) => void = () => undefined
  ): Promise<EpisodeSource[]> {
    if (!this.isEpisodeWithinLeakTolerance(episode.airDate)) {
      note({ outcome: 'not_aired' });
      return [];
    }
    const existing = await this.episodeSourceRepository.findByEpisodeId(episode.episodeId);
    note({ existing: existing.length });
    if (episode.localOnly) return existing;
    // Only matches the caller may keep stop a search.
    const single = existing.filter(
      association =>
        association.matchKind === 'single' &&
        this.offers(association.source) &&
        (!episode.acceptSource ||
          (!!association.source && episode.acceptSource(association.source)))
    );
    if (
      !episode.language &&
      existing.some(
        match =>
          match.source &&
          !!match.videoFilePath &&
          this.offers(match.source) &&
          match.source.hasVideo !== false &&
          (episode.acceptSource?.(match.source) ?? true)
      ) &&
      (episode.audioLanguage || this.preferHttp())
    ) {
      this.refreshCached('episode:' + episode.episodeId, episode.audioLanguage, () =>
        this.searchEpisode(episode, true)
      );
      note({ outcome: 'existing' });
      return existing.filter(match => this.offers(match.source));
    }
    // Matches with a live swarm are enough. Weak ones are searched again now and then: a provider
    // enabled since (or newer releases) may have a better copy. So are ones stored before release
    // languages were recorded: the search records them, and selection needs them.
    // A search for a language always runs: it looks for what isn't stored yet.
    if (
      !episode.language &&
      (single.some(
        association =>
          (association.source?.broadcasters ?? 0) >= WEAK_SWARM_BROADCASTERS &&
          association.source?.languages !== null
      ) ||
        (single.length &&
          Date.now() - (this.weakEpisodeSearches.get(episode.episodeId) ?? 0) < WEAK_RESEARCH_MS))
    ) {
      note({ outcome: 'existing' });
      return existing.filter(association => this.offers(association.source));
    }
    if (single.length && !episode.language) {
      if (await episode.locallyPlayable?.(single)) {
        note({ outcome: 'locally_playable' });
        return existing;
      }
      note({ weakSwarm: true });
      this.weakEpisodeSearches.set(episode.episodeId, Date.now());
      if (this.weakEpisodeSearches.size > 1000)
        this.weakEpisodeSearches.delete(this.weakEpisodeSearches.keys().next().value!);
    }
    note({ outcome: 'searched' });
    return this.searchEpisode(episode, false);
  }

  private async searchEpisode(
    episode: Parameters<SourceService['getSourcesForEpisodeWithOnDemandSearch']>[0],
    supplemental: boolean
  ) {
    const searched = {
      ...episode,
      seasonNumber: episode.providerSeasonNumber ?? episode.seasonNumber,
      episodeNumber: episode.providerEpisodeNumber ?? episode.episodeNumber,
    };
    const releases = await this.getTVReleases(
      {
        ...searched,
        supplemental,
        catalogSeasonNumber: episode.seasonNumber,
        catalogEpisodeNumber: episode.episodeNumber,
      },
      episode.language,
      // Releases found after the caller stopped waiting are linked too, for the next look
      late => {
        void this.associateEpisodeReleases(episode, searched, late).catch(error =>
          logger.warn('SourceService', 'Could not link the releases a search found late', error)
        );
      }
    );
    if (supplemental && (!releases.length || this.searchLifetime.signal.aborted)) return [];
    return this.associateEpisodeReleases(episode, searched, releases);
  }

  /**
   * Link the episode to the releases holding it, resolving file lists when none matches by name,
   * and announce it once a link is verified (announcements are kept once per episode).
   */
  private async associateEpisodeReleases(
    episode: Parameters<SourceService['getSourcesForEpisodeWithOnDemandSearch']>[0],
    searched: { seasonNumber: number; episodeNumber: number },
    releases: TVRelease[]
  ): Promise<EpisodeSource[]> {
    const accepted = (release: TVRelease) =>
      this.offers(release.source) && (episode.acceptSource?.(release.source) ?? true);
    const titles: EpisodeTitles = { episode: episode.episodeTitle, show: episode.showTitle };
    const associate = (allowCombined: boolean) =>
      releases.flatMap(release => {
        const match =
          matchEpisodeFile(
            release.metadata,
            searched.seasonNumber,
            searched.episodeNumber,
            allowCombined,
            titles
          ) ??
          this.streamFileMatch(
            release.metadata,
            searched.seasonNumber,
            searched.episodeNumber,
            allowCombined,
            titles
          );
        return match ? [{ release, match }] : [];
      });
    let matches = associate(false);
    if (!matches.some(({ release }) => accepted(release))) {
      const metadataCandidates = releases
        .filter(
          release =>
            accepted(release) &&
            mayContainEpisode(release.metadata, searched.seasonNumber, searched.episodeNumber)
        )
        .sort((left, right) => {
          const exact = (release: TVRelease) =>
            (release.metadata.season === searched.seasonNumber &&
              release.metadata.episode === searched.episodeNumber) ||
            (release.metadata.streamFile?.season === searched.seasonNumber &&
              release.metadata.streamFile.episode === searched.episodeNumber)
              ? 1
              : 0;
          return (
            exact(right) - exact(left) ||
            (right.metadata.broadcasters ?? 0) - (left.metadata.broadcasters ?? 0)
          );
        })
        .slice(0, 2);
      // Each lookup can wait out a slow swarm: run them side by side, not one after another.
      const resolveFiles = async (candidate: TVRelease): Promise<void> => {
        try {
          const source =
            (await this.contentSourceRepository.findById(candidate.source.id)) ?? candidate.source;
          // An http source is its one file: there is no .torrent to read the list from.
          if (source.transport === 'http') {
            const files = source.filename ? [source.filename] : [];
            candidate.metadata.files = files;
            this.torrentFileLists.set(candidate.metadata, files);
            return;
          }
          // A torrent source the server's setting excludes is never fetched from peers.
          if (!this.offers(source)) return;
          let torrentFile: Buffer | undefined =
            source.file ??
            (await this.sourcesClient
              .torrentFile(source.hash, source.url ?? undefined)
              .catch(error => {
                logger.debug(
                  'SourceService',
                  `Sources lookup failed for TV source ${source.id}`,
                  error
                );
                return null;
              })) ??
            undefined;
          if (!torrentFile && source.magnetLink && (await this.canRunPeerJobs())) {
            torrentFile =
              (await this.magnetService.getPlaybackTorrentMetadataFile(
                source.magnetLink,
                source.hash
              )) ?? undefined;
          }
          if (!torrentFile) return;

          const parsed = await parseTorrent(torrentFile);
          if (parsed.infoHash?.toLowerCase() !== source.hash.toLowerCase()) {
            logger.warn(
              'SourceService',
              `Ignoring torrent metadata with a mismatched hash for TV source ${source.id}`
            );
            return;
          }
          const files = (parsed.files ?? []).map(file => file.path).filter(Boolean);
          if (!source.file) {
            await this.contentSourceRepository.updateSourceFile(source.id, torrentFile);
            source.file = torrentFile;
          }
          source.hasVideo =
            (await this.availability.recordTorrentFile(source.id, torrentFile)) ?? source.hasVideo;
          candidate.source = source;
          candidate.metadata.files = files;
          this.torrentFileLists.set(candidate.metadata, files);
        } catch (error) {
          logger.warn(
            'SourceService',
            `Unable to resolve torrent files for TV source ${candidate.source.id}`,
            error
          );
        }
      };
      await Promise.all(metadataCandidates.map(resolveFiles));
      matches = associate(false);
    }
    // No match the caller may keep: combined files may hold one (the others' matches stay).
    if (!matches.some(({ release }) => accepted(release))) matches = associate(true);

    for (const { release, match } of matches) {
      await this.episodeSourceRepository.associate(
        episode.episodeId,
        release.source.id,
        match.videoFilePath,
        match.matchKind
      );
    }
    const associations = await this.episodeSourceRepository.findByEpisodeId(episode.episodeId);
    // Announce the episode only once a source is verified to hold real video; unverified
    // matches are checked in the background, which announces it when one proves real.
    const verified = associations.find(
      association => association.source?.hasVideo === true && this.offers(association.source)
    )?.source;
    if (!verified) this.requestSourceVerification(associations.map(({ source }) => source));
    if (verified && episode.showMediaId && episode.showTitle) {
      try {
        await this.notifications.episodeAvailable({
          showMediaId: episode.showMediaId,
          showTitle: episode.showTitle,
          seasonNumber: episode.seasonNumber,
          episodeNumber: episode.episodeNumber,
          airDate: episode.airDate ?? null,
          source: { quality: verified.quality, sourceType: verified.sourceType },
        });
      } catch (error) {
        logger.warn('SourceService', 'TV episode notification could not be stored', error);
      }
    }
    return associations.filter(association => this.offers(association.source));
  }

  /**
   * The title's names in the other languages profiles use, or in `language` alone; none when they
   * can't be had.
   */
  private async localizedTitles(
    kind: 'movie' | 'show',
    mediaId: number,
    title: string,
    language?: string
  ): Promise<string[]> {
    if (!this.searchTitles) return [];
    try {
      return await this.searchTitles.titlesFor(
        kind,
        mediaId,
        title,
        language ? [language] : undefined
      );
    } catch (error) {
      logger.warn('SourceService', `Searching ${kind} ${mediaId} by its English title only`, error);
      return [];
    }
  }

  /**
   * Looks the title's language context up alongside a search, which doesn't wait for it: the
   * getter gives the context once it is had, else null. Sources stored without it are estimated
   * later (`estimateMissingLanguages`).
   */
  private languageContextWhenReady(
    kind: 'movie' | 'show',
    mediaId: number
  ): () => ReleaseLanguageContext | null {
    let context: ReleaseLanguageContext | null = null;
    void this.releaseLanguages?.tryContextFor(kind, mediaId).then(
      found => (context = found),
      () => undefined
    );
    return () => context;
  }

  /** Unknown air dates preserve on-demand behavior; known upcoming episodes wait for the configured window. */
  public isEpisodeWithinLeakTolerance(airDate?: string | null, now = Date.now()): boolean {
    if (!airDate) return true;
    const airTime = Date.parse(airDate);
    if (!Number.isFinite(airTime)) return true;
    return airTime <= now + (this.config.get('LEAK_TOLERANCE') ?? 0);
  }

  /** A search's plan; none without the stats, or when they can't be read. */
  private async planSearch(plan: () => Promise<SearchPlan>): Promise<SearchPlan | null> {
    if (!this.providerStats) return null;
    try {
      return await plan();
    } catch (error) {
      logger.warn('SourceService', 'Could not plan the search from provider stats', error);
      return null;
    }
  }

  /**
   * Record what a search taught about providers; a failure never fails the search. False when it
   * could not be recorded.
   */
  private async learn(record: () => Promise<void>): Promise<boolean> {
    if (!this.providerStats) return false;
    try {
      await record();
      return true;
    } catch (error) {
      logger.warn('SourceService', 'Could not record provider stats', error);
      return false;
    }
  }

  /**
   * Credit a stored source to every provider that returned it, and for the episode or movie
   * (`unit`) it was returned for. Returns the providers whose unit credit could not be recorded:
   * their search isn't recorded as attributed, so they keep the inferred credit for that unit.
   */
  private async creditProviders(
    sourceId: number,
    candidate: Pick<SourceCandidate, 'provider' | 'providers'>,
    unit: string | undefined
  ): Promise<readonly string[]> {
    const providerIds = candidate.providers?.length ? candidate.providers : [candidate.provider];
    await this.learn(() => this.providerStats!.addSourceProviders(sourceId, providerIds));
    if (!unit) return [];
    const credited = await this.learn(() =>
      this.providerStats!.addUnitSourceProviders(unit, sourceId, providerIds)
    );
    return credited ? [] : providerIds;
  }

  private async getTVReleases(
    episode: {
      showImdbId: string | null;
      showTmdbId?: number;
      showTitle?: string;
      showYear?: number | null;
      seasonNumber: number;
      episodeNumber: number;
      episodeTitle?: string | null;
      airDate?: string | null;
      /** The catalog's episode, for learning which providers bring which languages. */
      episodeId?: number;
      catalogSeasonNumber?: number;
      catalogEpisodeNumber?: number;
      supplemental?: boolean;
      /** The audio language the viewer wants: its best providers are asked first. */
      audioLanguage?: string;
    },
    language?: string,
    /** Called with every release once a search the caller stopped waiting for ends. */
    onLate?: (releases: TVRelease[]) => void
  ): Promise<TVRelease[]> {
    // The audio language orders the providers: a search for another one is not the same search.
    // Neither is a search for another transport: its releases are another mode's to offer.
    const transport = this.effectiveTransport();
    const key = `${episode.showImdbId ?? episode.showTmdbId}:${episode.seasonNumber}:${episode.episodeNumber}${language ? `:${language}` : episode.audioLanguage ? `|audio:${episode.audioLanguage}` : ''}${transport ? `|transport:${transport}` : ''}${this.preferHttp() ? '|prefer-http' : ''}${episode.supplemental ? '|refresh' : ''}`;
    const cached = this.tvReleaseSearches.get(key);
    currentJourney()?.event('lookup', {
      status: 'search',
      reason: cached && cached.expiresAt > Date.now() ? 'joined' : 'started',
    });
    const entry =
      cached && cached.expiresAt > Date.now() ? cached : this.startTVSearch(key, episode, language);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const first = await Promise.race([
        entry.promise,
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), TV_SEARCH_WAIT_MS);
        }),
      ]);
      if (first) return first;
    } catch (error) {
      if (this.tvReleaseSearches.get(key) === entry) this.tvReleaseSearches.delete(key);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    // Still searching (every provider, or slow ones): answer with what it has found so far
    entry.promise.then(
      // A shutdown links nothing more, even from a search that finished as it began.
      all => {
        if (!this.searchLifetime.signal.aborted) onLate?.(all);
      },
      error => {
        if (this.tvReleaseSearches.get(key) === entry) this.tvReleaseSearches.delete(key);
        logger.warn(
          'SourceService',
          'An episode search failed after its caller stopped waiting',
          error
        );
        // What it found before failing is still linked; a shutdown links nothing more.
        if (!this.searchLifetime.signal.aborted && entry.releases.size)
          onLate?.([...entry.releases.values()]);
      }
    );
    return [...entry.releases.values()];
  }

  /** Search an episode's releases, storing each as it arrives; shared for five minutes. */
  private startTVSearch(
    key: string,
    episode: Parameters<SourceService['getTVReleases']>[0],
    language: string | undefined
  ): { expiresAt: number; promise: Promise<TVRelease[]>; releases: Map<string, TVRelease> } {
    const releases = new Map<string, TVRelease>();
    /** Providers a stored source could not be credited to for the episode. */
    const unattributed = new Set<string>();
    /** Providers that returned a release, and whether the search's summary was recorded. */
    const answered = new Set<string>();
    let summarized = false;
    const recordSearch = (providerIds: readonly string[], category?: SearchCategory) =>
      episode.episodeId && episode.showTmdbId
        ? this.learn(() =>
            this.providerStats!.recordEpisodeSearch({
              episodeId: episode.episodeId!,
              showTmdbId: episode.showTmdbId!,
              seasonNumber: episode.catalogSeasonNumber ?? episode.seasonNumber,
              episodeNumber: episode.catalogEpisodeNumber ?? episode.episodeNumber,
              providerIds,
              ...(category ? { category } : {}),
              ...(unattributed.size ? { unattributed: [...unattributed] } : {}),
            })
          )
        : Promise.resolve(false);
    const timeout = AbortSignal.timeout(TV_SEARCH_MAX_MS);
    const promise = (async () => {
      const localizedTitles = episode.showTmdbId
        ? await this.localizedTitles(
            'show',
            episode.showTmdbId,
            episode.showTitle ?? '',
            language ?? episode.audioLanguage
          )
        : [];
      const languageContext = episode.showTmdbId
        ? this.languageContextWhenReady('show', episode.showTmdbId)
        : () => null;
      const scope = language ? searchScope([], language) : {};
      const plan = episode.showTmdbId
        ? await this.planSearch(() =>
            this.providerStats!.planEpisode(episode.showTmdbId!, language ?? episode.audioLanguage)
          )
        : null;
      const transport = this.effectiveTransport();
      for await (const item of this.sourcesClient.search(
        {
          media: {
            kind: 'show',
            tmdbId: episode.showTmdbId ?? 0,
            imdbId: episode.showImdbId,
            title: episode.showTitle ?? '',
            ...(localizedTitles.length ? { localizedTitles } : {}),
            year: episode.showYear,
          },
          season: episode.seasonNumber,
          episode: episode.episodeNumber,
          airDate: episode.airDate,
          ...(episode.episodeTitle ? { episodeTitle: episode.episodeTitle } : {}),
          purpose: 'interactive',
          ...scope,
          ...withPlan(plan, scope, language ?? episode.audioLanguage),
          ...(this.preferHttp() ? { preferHttp: true } : {}),
          ...(episode.supplemental ? { supplemental: true } : {}),
          ...(transport ? { transport } : {}),
        },
        AbortSignal.any([this.searchLifetime.signal, timeout])
      )) {
        if (item.type !== 'candidate') {
          summarized = true;
          await recordSearch(item.providersSearched, item.category);
          continue;
        }
        for (const providerId of item.candidate.providers?.length
          ? item.candidate.providers
          : [item.candidate.provider])
          answered.add(providerId);
        const metadata = fromCandidate(item.candidate);
        const row = providerSourcesToEntities([metadata], undefined, languageContext())[0];
        const source = await this.contentSourceRepository.upsertByHash(row);
        for (const providerId of await this.creditProviders(
          source.id,
          item.candidate,
          episode.episodeId ? `e:${episode.episodeId}` : undefined
        ))
          unattributed.add(providerId);
        releases.set(source.hash, { metadata, source });
        if (this.offers(source))
          this.backgroundJobs.enqueueBestEffort({
            type: 'source.stats',
            dedupeKey: String(source.id),
            payload: { sourceId: source.id },
            options: { priority: 20 },
          });
      }
      return [...releases.values()];
    })().catch(async error => {
      // A search past its limit keeps what it found; any other failure is the caller's
      if (timeout.aborted && !this.searchLifetime.signal.aborted && releases.size) {
        logger.warn('SourceService', `Episode search ${key} stopped at its time limit`);
        // Its summary never came: the providers that answered were searched (the others are
        // unknown), so the show's next episode isn't taken for its first search.
        if (!summarized) await recordSearch([...answered]);
        return [...releases.values()];
      }
      throw error;
    });
    const entry = { expiresAt: Date.now() + 5 * 60_000, promise, releases };
    this.tvReleaseSearches.set(key, entry);
    return entry;
  }

  public async seedSourceDiscoveryJobs(limit = 25): Promise<void> {
    const movies = await this.movieRepository.findMoviesPendingSourceSearch(limit);
    await this.backgroundJobs.enqueueBulk(
      movies.map(movie => ({
        type: 'source.discover',
        dedupeKey: String(movie.id),
        payload: { movieId: movie.id },
        options: { priority: 20 },
      }))
    );
  }

  /**
   * Estimate the languages of stored sources that have none yet (stored before estimates were
   * recorded, or while the catalog couldn't be reached), from their stored release name and their
   * title's context. Reads the `limit` sources after `afterId`; a title whose context can't be had
   * now is left for a later sweep. Returns how many sources were estimated, and the last source
   * read (where the next batch starts), null when none was left.
   */
  public async estimateMissingLanguages(
    limit = 200,
    afterId = 0
  ): Promise<{ estimated: number; lastId: number | null }> {
    const releaseLanguages = this.releaseLanguages;
    if (!releaseLanguages) return { estimated: 0, lastId: null };
    const sources = await this.contentSourceRepository.findWithoutLanguageEstimate(limit, afterId);
    let estimated = 0;
    for (const source of sources) {
      const title = source.movies?.[0]?.movie
        ? { kind: 'movie' as const, mediaId: source.movies[0].movie.mediaId }
        : source.episodes?.[0]?.episode?.season?.tvShow
          ? { kind: 'show' as const, mediaId: source.episodes[0].episode.season.tvShow.mediaId }
          : null;
      if (!title) continue;
      const context = await releaseLanguages.tryContextFor(title.kind, title.mediaId);
      if (!context) continue;
      // Without a name, the estimate is what the title alone says (its original language).
      const name = (await storedReleaseName(source)) ?? '';
      await this.contentSourceRepository.updateLanguageEstimate(
        source.id,
        releaseLanguages.estimateColumns(name, context)
      );
      estimated++;
    }
    return { estimated, lastId: sources.at(-1)?.id ?? null };
  }

  /**
   * How many sources of each movie or episode keep their torrent file: the configured count of
   * the title's level (see `TitleEngagementRepository`).
   */
  private async fileQuota(): Promise<SourceFileQuota> {
    const now = Date.now();
    if (!this.titleLevels || now - this.titleLevels.at > TITLE_LEVELS_TTL_MS) {
      const levels = this.titleEngagement.findTitleLevels(now);
      this.titleLevels = { at: now, levels };
      levels.catch(() => {
        if (this.titleLevels?.levels === levels) this.titleLevels = null;
      });
    }
    return { ...sourceFileCounts(this.config), ...(await this.titleLevels.levels) };
  }

  public async seedSourceMetadataJobs(): Promise<void> {
    // Torrent metadata fetches are torrent traffic: http-only seeds none.
    if (this.effectiveTransport() === 'http') return;
    const sources = await this.contentSourceRepository.getNextSourcesToProcess(
      Math.max(2, this.magnetService.getAvailableConcurrency()),
      await this.fileQuota()
    );
    await this.backgroundJobs.enqueueBulk(
      sources.map(source => ({
        type: 'source.metadata',
        dedupeKey: String(source.id),
        payload: { sourceId: source.id },
        options: { priority: 40 },
      }))
    );
  }

  public async seedSourceStatsJobs(limit = 25): Promise<void> {
    // Tracker scrapes are torrent traffic: http-only seeds none.
    if (this.effectiveTransport() === 'http') return;
    const sources = await this.contentSourceRepository.findSourceThatNeedsStatsUpdate(limit);
    await this.backgroundJobs.enqueueBulk(
      sources.map(source => ({
        type: 'source.stats',
        dedupeKey: String(source.id),
        payload: { sourceId: source.id },
        options: { priority: 20 },
      }))
    );
  }

  /**
   * A queued metadata job: fetch the source's torrent file only when the source is one that
   * keeps it. Every found source is queued, and the others' files would be dropped again.
   */
  public async processQueuedSourceMetadata(sourceId: number): Promise<void> {
    if (!(await this.contentSourceRepository.isAmongKeptFiles(sourceId, await this.fileQuota())))
      return;
    await this.processSourceMetadata(sourceId);
  }

  /**
   * Drop the torrent files of the sources that do not keep one (see `fileQuota`).
   * Returns how many were dropped.
   */
  public async pruneSourceFiles(): Promise<number> {
    // Media-load's downloads keep their files; when it can't answer, the prune fails and drops
    // nothing. Without media-load (no `storage`), no source is protected as downloaded.
    const stored = this.storage
      ? (await this.storage.getInventory()).items.map(item => item.sourceId)
      : [];
    const cleared = await this.contentSourceRepository.dropSurplusFiles(
      await this.fileQuota(),
      stored
    );
    if (cleared) logger.info('SourceService', `Dropped ${cleared} surplus torrent files`);
    return cleared;
  }

  // Preload, Watch and queued verification can all ask for the same torrent at once.
  @SingleFlight(sourceId => sourceId)
  public async processSourceMetadata(sourceId: number): Promise<ContentSource | undefined> {
    const source = await this.contentSourceRepository.findById(sourceId);
    // An http source has no .torrent to fetch, whatever it knows; a torrent source the server's
    // setting excludes is never fetched either (http-only means no torrent traffic).
    if (!source || isHttpSource(source) || !this.offers(source)) return;
    if (knowsFiles(source)) return source;
    await this.downloadSourceFileForSource(source as unknown as SourceProcessingResult);
    const updated = await this.contentSourceRepository.findById(sourceId);
    if (!updated?.file) throw new Error('Source metadata could not be resolved');
    return updated;
  }

  public async processSourceStats(sourceId: number): Promise<Date> {
    const source = await this.contentSourceRepository.findById(sourceId);
    // An http source has no swarm; its next check never comes (see `providerSourceToEntity`).
    // A torrent source the server's setting excludes is not scraped either.
    if (!source || isHttpSource(source) || !this.offers(source))
      return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const { broadcasters, watchers } = await this.magnetService.getStats(
      source.hash,
      await trackerMagnet(source)
    );
    const nextCheckTime = scheduleNextCheck(
      source.lastStatsCheck && source.nextStatsCheckAt
        ? source.nextStatsCheckAt.getTime() - source.lastStatsCheck.getTime()
        : undefined,
      { old: source.broadcasters ?? 0, new: broadcasters },
      { old: source.watchers ?? 0, new: watchers }
    );
    await this.contentSourceRepository.updateStats(source, broadcasters, watchers, nextCheckTime);
    return nextCheckTime;
  }

  /**
   * Find all sources for a specific movie
   */
  @traced('SourceService')
  /**
   * Look for a movie's releases in a language (ISO 639-1): by its title in that language and by
   * its title with the language's release tag, from every provider. Returns the movie's sources
   * once the search ends or `timeoutMs` passes; the search goes on storing what it finds.
   */
  public async searchMovieSourcesInLanguage(
    movieId: number,
    language: string,
    timeoutMs = 15_000
  ): Promise<ContentSource[]> {
    const movie = await this.movieRepository.findById(movieId);
    if (!movie) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.searchSourcesForMovie(movie, true, 30, language),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
      return this.offeredTo(await this.getSourcesForMovie(movieId));
    } finally {
      clearTimeout(timer);
    }
  }

  public async getSourcesForMovie(movieId: number): Promise<ContentSource[]> {
    return this.offeredTo(await this.contentSourceRepository.findByMovieId(movieId));
  }

  /**
   * The one transport the server allows (`SOURCE_ALLOWED_TRANSPORTS`): `http-only` admits
   * http, `torrent-only` admits torrent, and unset/`all`/unknown admits both (`undefined`).
   * Transport is a server decision, never a per-user one, so every search and offer — on-demand
   * and background alike — is scoped by this alone. Public so the audio hunts
   * (playback-session, next-episode prefetch) scope their sources to the same transport.
   */
  public effectiveTransport(): SourceTransport | undefined {
    return effectiveTransportOf(this.config.get('SOURCE_ALLOWED_TRANSPORTS'));
  }

  public preferHttp(): boolean {
    return this.config.get('SOURCE_PREFER_HTTP') === true && !this.effectiveTransport();
  }

  // A browse heartbeat and Watch often follow one another. Share their work, including
  // episode association. The planner tracks freshness per provider beyond this short debounce.
  private readonly refreshTimes = new Map<string, number>();
  private refreshCached(key: string, audio: string | undefined, run: () => Promise<unknown>) {
    if ((!audio && !this.preferHttp()) || this.searchLifetime.signal.aborted) return;
    const scope = [key, audio, this.effectiveTransport(), this.preferHttp()].join(':');
    const now = Date.now();
    if ((this.refreshTimes.get(scope) ?? 0) > now) return;
    this.refreshTimes.set(scope, now + 60_000);
    if (this.refreshTimes.size > 1000)
      this.refreshTimes.delete(this.refreshTimes.keys().next().value!);
    void run().catch(error => {
      this.refreshTimes.delete(scope);
      if (!this.searchLifetime.signal.aborted)
        logger.warn('SourceService', 'Background source refresh failed', error);
    });
  }

  /** Whether a source may be offered under the server's transport setting. */
  private offers(source: Pick<ContentSource, 'transport'> | null | undefined): boolean {
    return !source || sourceAllowed(source, this.effectiveTransport());
  }

  /** The stored sources the server's transport setting allows to be offered. */
  private offeredTo(sources: ContentSource[]): ContentSource[] {
    return sources.filter(source => this.offers(source));
  }

  /**
   * Search for sources for a specific movie with timeout (for on-demand requests)
   * If the movie has no sources and hasn't been searched yet, search immediately
   * Returns sources within timeout, but continues search in background if needed
   */
  public async getSourcesForMovieWithOnDemandSearch(
    movie: Parameters<SourceService['lookUpMovieSources']>[0],
    timeoutMs: number = 1200,
    audioLanguage?: string,
    accept?: (sources: ContentSource[]) => boolean
  ): Promise<ContentSource[]> {
    const journey = currentJourney();
    if (!journey) return this.lookUpMovieSources(movie, timeoutMs, audioLanguage, accept);
    const startedAt = Date.now();
    const notes: Record<string, unknown> = {};
    const span = journey.span('lookup', {
      status: 'running',
      data: { kind: 'movie', timeoutMs, ...(audioLanguage ? { audioLanguage } : {}) },
    });
    try {
      const sources = await this.lookUpMovieSources(movie, timeoutMs, audioLanguage, accept, note =>
        Object.assign(notes, note)
      );
      span.end({
        status: 'complete',
        reason: typeof notes.outcome === 'string' ? notes.outcome : 'unknown',
        data: {
          ...notes,
          returned: sources.length,
          waitedMs: Date.now() - startedAt,
          searchStillRunning: this.pendingOnDemandSearches.has(movie.id),
        },
      });
      return sources;
    } catch (error) {
      span.end({
        status: 'failed',
        reason: 'error',
        data: { ...notes, error: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  }

  private async lookUpMovieSources(
    movie: {
      id: number;
      mediaId: number;
      releaseDate?: string | null;
      imdbId: string | null;
      title: string;
      contentDirectoriesSearched: string[];
    },
    timeoutMs: number = 1200,
    /** The audio language the viewer wants: the providers bringing it for movies go first. */
    audioLanguage?: string,
    /**
     * Whether the sources found so far will do. Until they do, later batches are awaited within
     * the same timeout (a first batch of only AV1 releases is no use to a TV that can't decode it).
     */
    accept?: (sources: ContentSource[]) => boolean,
    /** Told how the lookup went, for the journey being recorded. */
    note: (details: Record<string, unknown>) => void = () => undefined
  ): Promise<ContentSource[]> {
    const readOfferedSources = async () => this.offeredTo(await this.getSourcesForMovie(movie.id));
    // First check if we already have sources. Ones the caller can't use still return at once,
    // unless a search for the movie is running that may yet find better.
    const existingSources = await readOfferedSources();
    let pending = this.pendingOnDemandSearches.get(movie.id);
    note({ existing: existingSources.length });
    if (existingSources.length > 0 && (!accept || accept(existingSources) || !pending)) {
      if (!pending?.has(audioLanguage ?? '')) {
        this.refreshCached('movie:' + movie.id, audioLanguage, () =>
          this.searchSourcesForMovie(movie, true, 20, undefined, audioLanguage, true)
        );
      }
      note({ outcome: 'existing' });
      return existingSources;
    }

    // Concurrent callers join the in-flight search instead of returning before it has results.
    // The audio language orders the providers, so a caller wanting another one searches in its
    // own order; one with no preference (or with sources already) joins any.
    const languageKey = audioLanguage ?? '';
    let search =
      pending?.get(languageKey) ??
      (audioLanguage && !existingSources.length ? undefined : pending?.values().next().value);
    if (!search) {
      if (!pending) {
        pending = new Map();
        this.pendingOnDemandSearches.set(movie.id, pending);
      }
      const searches = pending;
      // Keep the search registered until providers finish so verification and concurrent
      // lookups still see it in progress.
      search = this.searchSourcesForMovie(movie, true, 20, undefined, audioLanguage).finally(() => {
        searches.delete(languageKey);
        if (!searches.size && this.pendingOnDemandSearches.get(movie.id) === searches) {
          this.pendingOnDemandSearches.delete(movie.id);
          this.storedBatches.delete(movie.id);
        }
      });
      searches.set(languageKey, search);
      note({ search: 'started' });
    } else note({ search: 'joined' });
    const finished = search;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<true>(resolve => {
      timer = setTimeout(() => resolve(true), timeoutMs);
    });
    try {
      for (;;) {
        // Taken before reading, so a batch stored during the read wakes the wait below
        const batch = this.nextStoredBatch(movie.id);
        // The stream continues to drain after the caller's deadline; each batch remains usable.
        const sources = await readOfferedSources();
        if (sources.length && (!accept || accept(sources))) {
          note({ outcome: 'accepted' });
          return sources;
        }
        let timeUp = false;
        const done = await Promise.race([
          batch.then(() => false),
          finished.then(() => true),
          timedOut.then(() => (timeUp = true)),
        ]);
        if (done) {
          note({ outcome: timeUp ? 'timed_out' : 'search_finished' });
          return await readOfferedSources();
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Settles when any search next stores sources for the movie. Searches share their run with
   * `@SingleFlight`, so a caller joining one can't hand it a callback of its own.
   */
  private nextStoredBatch(movieId: number): Promise<void> {
    let next = this.storedBatches.get(movieId);
    if (!next) {
      next = Promise.withResolvers<void>();
      this.storedBatches.set(movieId, next);
    }
    return next.promise;
  }

  private notifyStoredBatch(movieId: number): void {
    const next = this.storedBatches.get(movieId);
    if (!next) return;
    this.storedBatches.delete(movieId);
    next.resolve();
  }

  /** Queue background checks of whether unverified sources hold real video. */
  public requestSourceVerification(
    sources: ReadonlyArray<Pick<ContentSource, 'hasVideo' | 'id' | 'transport'> | undefined>,
    priority = 30
  ): void {
    const unverified = sources.filter(
      (source): source is Pick<ContentSource, 'hasVideo' | 'id' | 'transport'> =>
        !!source && source.hasVideo === null && this.offers(source)
    );
    if (!unverified.length) return;
    this.backgroundJobs.bulkBestEffort(
      unverified.map(source => ({
        type: 'source.verify' as const,
        dedupeKey: `source:${source.id}`,
        payload: { sourceId: source.id },
        options: { priority },
      }))
    );
  }

  /** Queue a check of a movie's candidates until one proves real or all prove fake. */
  public requestMovieVerification(movieId: number, priority = 30): void {
    this.backgroundJobs.enqueueBestEffort({
      type: 'source.verify',
      dedupeKey: `movie:${movieId}`,
      payload: { movieId },
      options: { priority },
    });
  }

  /**
   * Learn whether a source holds real video by fetching its file list, without downloading
   * any payload. Uses the bounded playback metadata lane (one torrent at a time, with a
   * timeout), so background checks never pile up peer-discovery state.
   */
  public async verifySource(sourceId: number): Promise<boolean | null> {
    const source = await this.contentSourceRepository.findById(sourceId);
    if (!source) return null;
    if (source.hasVideo !== null) return source.hasVideo;
    // A source the server's setting excludes is not verified: fetching a torrent's file list
    // is peer traffic http-only forbids. Http verification (its file name) is local and kept.
    if (!this.offers(source)) return null;
    // An http source is its one file: its name says whether it is video (an HLS stream's `.ts`).
    if (isHttpSource(source))
      return source.filename && source.url
        ? await this.availability.recordFiles(sourceId, [
            { path: source.filename, length: Math.max(1, Number(source.size) || 0) },
          ])
        : null;
    let file = source.file ?? null;
    if (!file && source.magnetLink) {
      file = await this.magnetService
        .getPlaybackTorrentMetadataFile(source.magnetLink, source.hash)
        .catch(error => {
          logger.debug('SourceService', `File list of source ${sourceId} unavailable`, error);
          return null;
        });
      if (file) await this.contentSourceRepository.updateSourceFile(sourceId, file);
    }
    if (!file) return null;
    return await this.availability.recordTorrentFile(sourceId, file);
  }

  /**
   * Verify a movie's candidates, best first, until one proves real. Each check is bounded by
   * the metadata timeout, so a run touches at most a handful of sources.
   */
  public async verifyMovieSources(movieId: number, maxChecks = 6): Promise<void> {
    for (let check = 0; check < maxChecks; check++) {
      const sources = await this.contentSourceRepository.findByMovieId(movieId);
      if (sources.some(source => source.hasVideo === true && this.offers(source))) return;
      const now = Date.now();
      const next = sources
        .filter(
          source =>
            source.hasVideo === null &&
            this.offers(source) &&
            (this.unresolvedUntil.get(source.id) ?? 0) <= now
        )
        .sort((left, right) => (right.streamingScore ?? 0) - (left.streamingScore ?? 0))[0];
      if (!next) return;
      const verdict = await this.verifySource(next.id);
      // A file list that could not be fetched (no peers yet) is retried later, after the rest.
      if (verdict === null) this.unresolvedUntil.set(next.id, now + UNRESOLVED_RETRY_MS);
      else this.unresolvedUntil.delete(next.id);
      if (verdict === true) return;
    }
  }

  /** Whether an on-demand source search is still running after its caller timed out. */
  public isOnDemandSearchPending(movieId: number): boolean {
    return this.pendingOnDemandSearches.has(movieId);
  }

  /**
   * Find all sources with source metadata files for a specific movie
   */
  @traced('SourceService')
  public async getSourcesWithFilesForMovie(movieId: number): Promise<ContentSource[]> {
    return (await this.getSourcesForMovie(movieId)).filter(knowsFiles);
  }

  @traced('SourceService')
  public async syncStatsForSources(): Promise<void> {
    // Tracker scrapes are torrent traffic: http-only syncs none.
    if (this.effectiveTransport() === 'http') return;
    if (!(await this.canRunPeerJobs())) {
      logger.warn('SourceService', `media-load is not behind a VPN, skipping stats sync`);
      await sleep(5000);
      return;
    }

    const sourcesToUpdate = await this.contentSourceRepository.findSourceThatNeedsStatsUpdate(5);
    if (sourcesToUpdate.length === 0) {
      return;
    }
    logger.debug('SourceService', `Updating stats for ${sourcesToUpdate.length} sources`);
    await Promise.all(
      sourcesToUpdate.map(async source => {
        try {
          const { broadcasters, watchers } = await this.magnetService.getStats(
            source.hash,
            await trackerMagnet(source)
          );
          const nextCheckTime = scheduleNextCheck(
            source.lastStatsCheck && source.nextStatsCheckAt
              ? source.nextStatsCheckAt.getTime() - source.lastStatsCheck.getTime()
              : undefined,
            { old: source.broadcasters ?? 0, new: broadcasters },
            { old: source.watchers ?? 0, new: watchers }
          );

          await this.contentSourceRepository.updateStats(
            source,
            broadcasters,
            watchers,
            nextCheckTime
          );
          logger.debug(
            'SourceService',
            `Updated stats for source ${source.id} (quality: ${source.quality})`
          );
        } catch (error) {
          if (error instanceof ErrorWithStatus && error.status === 'scrape_timeout') {
            logger.debug(
              'SourceService',
              `Stats scrape timed out for source ${source.id} (quality: ${source.quality})`
            );
          } else {
            logger.error(
              'SourceService',
              `Error updating stats for source ${source.id} (quality: ${source.quality}):`,
              error
            );
          }
        }
      })
    );
  }

  /**
   * Search and save source file for a specific source
   */
  private async downloadSourceFileForSource(source: SourceProcessingResult): Promise<void> {
    logger.debug(
      'SourceService',
      `Searching file for source ${source.id} (quality: ${source.quality})`
    );

    try {
      let file = await this.sourcesClient.torrentFile(source.hash, source.url ?? undefined);
      // Asking the sources service a second time, through the resolver's one-at-a-time queue,
      // only doubled a miss (and queued a viewer's choice behind background jobs).
      if (!file && this.magnetService.resolvesBeyondSources()) {
        file = await this.magnetService.getSourceMetadataFile(source.magnetLink, source.hash);
      }

      if (!file) {
        logger.warn(
          'SourceService',
          `No file found for source ${source.id} (quality: ${source.quality})`
        );
        return;
      }

      // The source service resolves untrusted files; identity verification stays here.
      const parsed = await parseTorrent(file);
      if (parsed.infoHash?.toLowerCase() !== source.hash.toLowerCase()) {
        logger.warn(
          'SourceService',
          `Ignoring metadata with a mismatched hash for source ${source.id}`
        );
        return;
      }

      // Save the source file to the database
      await this.contentSourceRepository.updateSourceFile(source.id, file);
      await this.availability.recordTorrentFile(source.id, file);

      logger.debug(
        'SourceService',
        `Successfully saved file for source ${source.id} (quality: ${source.quality}, size: ${file.length} bytes)`
      );
    } catch (error) {
      logger.error(
        'SourceService',
        `Error searching file for source ${source.id} (quality: ${source.quality}):`,
        error
      );
    }
  }
}

/**
 * The magnet naming a source's trackers. Saving its torrent file clears its magnet link, so its
 * trackers then come from the file: a release announced only on its own tracker keeps its counts.
 */
async function trackerMagnet(source: {
  hash: string;
  magnetLink?: string | null;
  file?: Uint8Array | null;
}): Promise<string | undefined> {
  if (source.magnetLink) return source.magnetLink;
  return source.file ? magnetForTorrentFile(source.hash, source.file) : undefined;
}
