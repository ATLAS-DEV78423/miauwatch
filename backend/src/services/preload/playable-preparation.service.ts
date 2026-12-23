import { logger } from '@logger';
import type { Quality } from '@miauwatch/source-metadata-extractor';
import parseTorrent from 'parse-torrent';

import type { ContentSource } from '@entities/content-source.entity';
import type { EpisodeSource } from '@entities/episode-source.entity';
import { ErrorWithStatus } from '@errors/error-with-status.error';
import { ORIGINAL_AUDIO_LANGUAGE } from '@mytypes/language-preferences.types';
import type { PlayableRef } from '@mytypes/playable.types';
import type { PreloadWarmupSnapshot, PreloadWarmupState } from '@mytypes/preload.types';
import type { UserRepository } from '@repositories/user.repository';
import { currentJourney } from '@services/diagnostics/source-journey.recorder';
import type { MediaService } from '@services/media/media.service';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import { conversionLast } from '@services/playback/conversion-alternatives';
import type { PlaybackTarget } from '@services/playback/playback-target';
import type { PlaybackTargetService } from '@services/playback/playback-target.service';
import {
  filterSources,
  filterVideoCodecSources,
  type MaxVideoQuality,
  type PlayedSize,
  preferWithinBitrate,
  preferWithinQuality,
  type SourceLimits,
  withinLimits,
} from '@services/playback/source-filters';
import type { SourceService } from '@services/source/source.service';
import { isUsableSource } from '@services/source/source-availability.service';
import type { SourceHealthService } from '@services/source/source-health.service';
import { isHttpSource, knowsFiles } from '@services/source/source-transport';
import { containsPlayableVideo, isVideoFile, mainVideoPath } from '@services/source/video-files';
import { isAnimeDetail } from '@utils/media-language.util';
import {
  likelyHasAudio,
  madeForOtherLanguage,
  viewerLanguageFirst,
  viewerLanguages,
  wantedAudioFirst,
} from '@utils/release-language.util';
import { streamLanguageCode } from '@utils/stream-language.util';
import { byPlaybackRank } from '@utils/streaming-score.util';

import type { SourceWarmupController } from './source-warmup.controller';

export interface PlaybackPreferences {
  subtitleLanguage?: string;
  /** The browser's languages ("it-IT"); releases made for other languages rank last. */
  audioLanguages?: string[];
  /**
   * The audio language the viewer chose for this title (their profile's, the original resolved):
   * releases likely to have it rank first. Unset, the device's languages only demote others.
   */
  audioLanguage?: string;
  quality: Quality | 'auto';
  allowHevc: boolean;
  /**
   * The client decodes H.265 itself; `allowHevc` may also mean it is converted for it. Unset,
   * `allowHevc` tells. Sources whose name says they need converting rank after the rest.
   */
  decodesHevc?: boolean;
  /** The video codecs the client decodes, in ffprobe's names (a TV reports them). */
  supportedVideoCodecs?: string[];
  /** The highest average bitrate the client's connection sustains; leaner sources win. */
  maxBitrateKbps?: number;
  /** The highest picture class the viewer wants; sources within it win. */
  maxVideoQuality?: MaxVideoQuality;
}

/** What a bitrate cap needs to estimate a candidate's bitrate. */
interface BitrateBudget {
  runtimeSeconds: number;
  /** The bytes a candidate plays; the whole source by default. */
  sizeOf?: PlayedSize;
}

/** Torrent files parsed for their episode file sizes, by source and file. */
const EPISODE_FILE_SIZES_LIMIT = 500;

export interface PreparedPlayable {
  playable: PlayableRef;
  source: ContentSource | null;
  /** The file to play. Episodes always know it; movies resolve it once they are warmed. */
  target: PlaybackTarget | null;
  state: 'cold' | 'metadata' | 'ready' | 'warming';
  warmup: PreloadWarmupSnapshot;
  /** Sources were found, but every one is known to hold no playable video. */
  exhausted?: boolean;
  /** Verified local data for this exact file, independent of the speculative warmup slot. */
  localStart?: 'complete' | 'opening';
  /** Sources were found, but none fits in storage, even after freeing what can be freed. */
  noRoom?: boolean;
  /** The source's file could not be checked now (an error, not a verdict): it is not ruled out. */
  unresolved?: boolean;
}

/** Which candidate is being tried: `position` of `total` compatible sources. */
export interface SourceAttempt {
  sourceId: number;
  position: number;
  total: number;
}

export interface PreparationOptions {
  userId?: string;
  onProfileAudio?: (language: string) => void;
  through: 'catalog' | 'local' | 'metadata' | 'sources' | 'warm';
  preferences: PlaybackPreferences;
  workClass: 'background' | 'interactive';
  ownerKey?: string;
  signal?: AbortSignal;
  onSourceSelected?: (source: ContentSource) => void;
  /** Called before each candidate's file list is checked, so viewers can follow along. */
  onSourceAttempt?: (attempt: SourceAttempt) => void;
  /** Sources to leave out, e.g. the one a backup is being prepared for. */
  avoidSourceIds?: readonly number[];
  /**
   * Only sources this accepts are tried, checked before their files are resolved (which can
   * take a while for a pack fetched from peers).
   */
  acceptSource?: (source: ContentSource) => boolean;
  /** The source the viewer chose (one in another language): played while it is a candidate. */
  sourceId?: number;
  /**
   * Sources already downloading for this playable (the next episode's prefetch): picked after a
   * stored one and before the ranking, so playback opens on the data fetched ahead.
   */
  preferSourceIds?: readonly number[];
  /** The file selected by the language search, including its highest-ranked fallback. */
  languagePrefetchSourceId?: number;
  /** With `warm`: resolve the file to play but leave warming to the caller. */
  resolveOnly?: boolean;
  /** With `warm`: where playback will resume, as a fraction (0–1) of the playable's duration. */
  resumeFraction?: number;
}

/**
 * The source the viewer chose, alone, while it is among the candidates; the candidates as they
 * are otherwise (it was left out, or isn't known). Applied once storage has ruled sources out,
 * and the other candidates stay the fallback when the chosen one turns out unplayable.
 */
function chosen<T>(
  candidates: T[],
  sourceId: number | undefined,
  idOf: (candidate: T) => number = candidate => (candidate as { id: number }).id,
  /** Whether a candidate can be picked at all (codec, known video): the chosen one must be. */
  playable: (candidate: T) => boolean = () => true
): T[] {
  if (sourceId === undefined) return candidates;
  const only = candidates.filter(candidate => idOf(candidate) === sourceId && playable(candidate));
  return only.length ? only : candidates;
}

/** Record in the current journey the sources ruled out because they cannot fit in storage. */
function recordNoRoom(sourceIds: ReadonlySet<number>): void {
  currentJourney()?.event('selection', {
    status: 'ruled_out',
    reason: 'no_room',
    data: { sourceIds: [...sourceIds] },
  });
}

/** Sources tried for one preparation before reporting the last result. */
const MAX_SOURCE_ATTEMPTS = 8;

export interface PlayablePreparationServiceOptions {
  users?: Pick<UserRepository, 'findAudioPreference'>;
  mediaService: MediaService;
  sourceService: SourceService;
  warmup?: SourceWarmupController;
  storage?: PreparationStorage;
  targets?: Pick<PlaybackTargetService, 'forEpisode' | 'forMovie'>;
  sourceHealth?: Pick<SourceHealthService, 'hasFailed'>;
}

/** Stored copies, and whether a playback has room (an engine without the check skips it). */
type PreparationStorage = Partial<
  Pick<
    MediaLoadClientService,
    'getWarmupTargetBytes' | 'isFileComplete' | 'isRangeVerified' | 'playbackFits'
  >
> &
  Pick<MediaLoadClientService, 'getStorageStates'>;

/** Shared inline preparation seam for focus, details, and Watch. */
export class PlayablePreparationService {
  private readonly users?: PlayablePreparationServiceOptions['users'];
  private readonly mediaService: MediaService;
  private readonly sourceService: SourceService;
  private readonly warmup?: SourceWarmupController;
  private readonly storage?: PreparationStorage;
  private readonly targets?: Pick<PlaybackTargetService, 'forEpisode' | 'forMovie'>;
  private readonly sourceHealth?: Pick<SourceHealthService, 'hasFailed'>;

  constructor({
    users,
    mediaService,
    sourceService,
    warmup,
    storage,
    targets,
    sourceHealth,
  }: PlayablePreparationServiceOptions) {
    this.users = users;
    this.mediaService = mediaService;
    this.sourceService = sourceService;
    this.warmup = warmup;
    this.storage = storage;
    this.targets = targets;
    this.sourceHealth = sourceHealth;
  }

  // Read only when the client omitted its choice. The catalog request runs concurrently.
  private async withProfile<T extends { detail: Parameters<typeof isAnimeDetail>[0] }>(
    lookup: Promise<T | null>,
    options: PreparationOptions
  ): Promise<[T | null, PreparationOptions]> {
    if (
      !options.userId ||
      options.preferences.audioLanguage ||
      !this.users ||
      options.through === 'catalog'
    )
      return [await lookup, options];
    const [media, audio] = await Promise.all([
      lookup,
      this.users.findAudioPreference(options.userId),
    ]);
    if (!media || !audio) return [media, options];
    const choice = audio.anime && isAnimeDetail(media.detail) ? audio.anime : audio.default;
    const language = streamLanguageCode(
      choice === ORIGINAL_AUDIO_LANGUAGE ? media.detail.originalLanguage : choice
    );
    if (language === 'und' || !/^[a-z]{2,3}$/.test(language)) return [media, options];
    options.onProfileAudio?.(language);
    return [
      media,
      { ...options, preferences: { ...options.preferences, audioLanguage: language } },
    ];
  }

  private readonly episodeFileSizeCache = new Map<string, PlayedFile | null>();

  /**
   * Prepare a playable through catalog lookup, source discovery, metadata resolution, or payload warmup.
   * Missing catalog data and empty source lists return a cold result with no source.
   * Completed local downloads take priority over fresh torrents, unless they exceed the client's
   * bitrate cap. Quality ranks copies within that group; HEVC compatibility still applies. With
   * a bitrate cap, copies within it rank first and the rest follow from the leanest (episodes by
   * their own file in a pack, against the show's typical episode length). workClass sets the discovery wait budget.
   * Metadata-resolution failures permit fallback selection, and warmup failures retain the source.
   * Lookup and source-selection callback errors propagate; observed cancellation rejects with
   * AbortError, or with an in-flight error if cancellation coincides with a failure.
   */
  async prepare(playable: PlayableRef, options: PreparationOptions): Promise<PreparedPlayable> {
    if (playable.kind === 'episode') return this.prepareEpisode(playable, options);

    this.throwIfAborted(options.signal);
    const [media, resolved] = await this.withProfile(
      this.mediaService.getMovieByMediaId(playable.mediaId),
      options
    );
    options = resolved;
    this.throwIfAborted(options.signal);
    if (!media) {
      return { playable, source: null, target: null, state: 'cold', warmup: emptyWarmup() };
    }
    currentJourney()?.label(media.local.title);
    if (options.through === 'catalog') {
      return { playable, source: null, target: null, state: 'metadata', warmup: emptyWarmup() };
    }

    /** Sources that cannot fit in storage, found when playback is about to start. */
    let noRoom = new Set<number>();
    // The pinned source is never avoided: a viewer may pick again one that failed before.
    const avoided = (sourceId: number) =>
      sourceId !== options.sourceId && !!options.avoidSourceIds?.includes(sourceId);
    const avoid = (list: ContentSource[]) =>
      list.filter(
        source =>
          !avoided(source.id) && !noRoom.has(source.id) && (options.acceptSource?.(source) ?? true)
      );
    const pickable = (source: ContentSource) =>
      isUsableSource(source) && filterVideoCodecSources([source], options.preferences).length > 0;
    /** Every eligible source: the fallbacks when the viewer's choice turns out unplayable. */
    let eligible =
      options.through === 'local'
        ? avoid(await this.sourceService.getSourcesForMovie(media.local.id))
        : await this.sourceService
            .getSourcesForMovieWithOnDemandSearch(
              {
                id: media.local.id,
                mediaId: media.local.mediaId,
                releaseDate: media.local.releaseDate,
                imdbId: media.local.imdbId,
                title: media.local.title,
                contentDirectoriesSearched: media.local.contentDirectoriesSearched,
              },
              options.workClass === 'interactive' ? 3_000 : 500,
              options.preferences.audioLanguage,
              // A batch with nothing this client can play waits for the next one
              found => avoid(found).some(pickable)
            )
            .then(avoid);
    this.throwIfAborted(options.signal);
    if (!eligible.length) {
      return { playable, source: null, target: null, state: 'cold', warmup: emptyWarmup() };
    }
    if (!eligible.some(isUsableSource)) return exhausted(playable);
    if (options.through === 'warm') {
      // Playback streams only the main video: size by it, once the torrent's files are known
      const usable = eligible.filter(isUsableSource);
      const files = await Promise.all(usable.map(source => this.movieFile(source)));
      noRoom = await this.withoutRoom(
        usable.map((source, index) => ({
          sourceId: source.id,
          bytes: files[index]?.length ?? 0,
          path: files[index]?.path,
        }))
      );
      if (noRoom.size) recordNoRoom(noRoom);
      eligible = avoid(eligible);
      if (!eligible.some(isUsableSource)) return withoutRoomResult(playable);
    }
    let sources = chosen(eligible, options.sourceId, undefined, pickable);
    if (options.through !== 'local' && !sources.some(source => source.hasVideo === true)) {
      // Nothing verified yet: check the candidates in the background, well before Watch.
      this.sourceService.requestMovieVerification(media.local.id, 10);
    }
    const candidates = filterVideoCodecSources(sources, options.preferences);
    // Every eligible source, not only the chosen one: a stored fallback is not judged by its swarm.
    const complete = await this.storedSourceIds(
      filterVideoCodecSources(eligible, options.preferences).map(source => source.id)
    );
    const completedSources = candidates.filter(source => complete.has(source.id));
    this.throwIfAborted(options.signal);
    const runtimeSeconds = media.local.runtime > 0 ? media.local.runtime * 60 : undefined;
    const bitrate = runtimeSeconds ? { runtimeSeconds } : undefined;
    // A finished download over the client's bitrate cap would stall it, and one above the viewer's
    // picture class is not what they want: fetch one within them.
    const storedWithinCap = (list: ContentSource[]) =>
      list.filter(
        source =>
          complete.has(source.id) && withinLimits(source, options.preferences, runtimeSeconds)
      );
    const localSource = this.select(
      storedWithinCap(completedSources),
      options.preferences,
      false,
      bitrate,
      complete
    );
    const slot =
      options.through === 'warm' || options.through === 'local' ? this.warmup?.getState?.() : null;
    const warmSourceId =
      slot?.playableKey === playableKey(playable) &&
      (slot.state === 'ready' || slot.state === 'warming')
        ? slot.sourceId
        : undefined;
    const usableSource =
      localSource ??
      this.select(sources, options.preferences, true, bitrate, complete, warmSourceId);
    if (options.through === 'local') {
      if (usableSource) {
        const file = await this.movieFile(usableSource);
        const stored = complete.has(usableSource.id);
        if (
          file?.playable &&
          (stored ||
            (!options.resumeFraction && (await this.openingVerified(usableSource.id, file))))
        ) {
          return {
            playable,
            source: usableSource,
            target: { source: usableSource, filePath: file.path, matchKind: 'movie' },
            state: 'ready',
            localStart: stored ? 'complete' : 'opening',
            warmup: emptyWarmup('ready'),
          };
        }
      }
      return { playable, source: null, target: null, state: 'cold', warmup: emptyWarmup() };
    }
    if (options.through === 'sources') {
      const source =
        usableSource ?? this.select(sources, options.preferences, false, bitrate, complete);
      if (source) options.onSourceSelected?.(source);
      return {
        playable,
        source,
        target: null,
        state: 'metadata',
        warmup: emptyWarmup(),
      };
    }
    const movieTarget = (source: ContentSource) => this.resolveMovieTarget(media.local.id, source);
    // A source can turn out to hold no video (a fake torrent); try the next candidates.
    const finishMovie = async (
      first: ContentSource,
      fallback?: ContentSource
    ): Promise<PreparedPlayable> => {
      const tried = new Set<number>();
      let source = first;
      for (;;) {
        tried.add(source.id);
        this.reportAttempt(sources, source, options, complete);
        const result = await this.finish(playable, source, options, movieTarget);
        if (!result.target && fallback && !tried.has(fallback.id)) {
          source = fallback;
          continue;
        }
        const rejected = source.hasVideo === false || this.hasFailed(source.id, complete);
        if (result.target || !rejected) return result;
        if (!eligible.some(isUsableSource)) return exhausted(playable);
        if (tried.size >= MAX_SOURCE_ATTEMPTS) return result;
        const untried = (list: ContentSource[]) => list.filter(item => !tried.has(item.id));
        const remaining = untried(sources);
        const pool = remaining.length ? remaining : untried(eligible);
        // A stored copy within the cap goes first, as it would have without the failed choice.
        const next =
          this.select(storedWithinCap(pool), options.preferences, false, bitrate, complete) ??
          this.select(pool, options.preferences, false, bitrate, complete);
        if (!next || this.hasFailed(next.id, complete)) return result;
        source = next;
      }
    };
    const language = options.preferences.audioLanguage;
    if (
      options.through === 'warm' &&
      !options.sourceId &&
      language &&
      (!usableSource || !likelyHasAudio(usableSource, language))
    ) {
      // The ready-file filter can hide every matching release. Keep the current slot
      // intact while resolving just the highest-ranked language matches.
      const matches = this.sortCandidates(
        sources,
        options.preferences,
        false,
        bitrate,
        complete
      ).filter(source => likelyHasAudio(source, language) && !this.hasFailed(source.id, complete));
      // Among the matches with known files, as `select` picks: the requested quality first.
      const ready = this.select(
        matches.filter(source => knowsFiles(source)),
        options.preferences,
        false,
        bitrate,
        complete
      );
      const pending = matches.filter(source => !isHttpSource(source) && !source.file).slice(0, 4);
      if (ready || pending.length) {
        const match =
          ready ?? (await this.resolveAudioMatch(pending, language, options, !!usableSource));
        this.throwIfAborted(options.signal);
        if (match) {
          sources = sources.map(source => (source.id === match.id ? match : source));
          return finishMovie(match, usableSource ?? undefined);
        }
        if (!usableSource) {
          // Metadata can rule out fake releases. Re-read before falling back to a magnet.
          eligible = avoid(await this.sourceService.getSourcesForMovie(media.local.id));
          this.throwIfAborted(options.signal);
          sources = eligible;
          if (!eligible.some(isUsableSource)) return exhausted(playable);
          const fallback =
            this.select(sources, options.preferences, true, bitrate, complete) ??
            this.select(sources, options.preferences, false, bitrate, complete);
          if (fallback) return finishMovie(fallback);
        }
      }
    }
    if (usableSource) {
      return finishMovie(usableSource);
    }
    // The viewer's choice, still without its file list: its peers send that list too, so start
    // it now. Asking the metadata caches first cost a minute when they didn't have it.
    const pinned = sources.length === 1 ? sources[0] : undefined;
    if (options.through === 'warm' && pinned && pinned.id === options.sourceId) {
      return finishMovie(pinned);
    }

    let fallbackSource = this.select(sources, options.preferences, false, bitrate, complete);
    const metadataCandidates = this.sortCandidates(
      sources,
      options.preferences,
      false,
      bitrate,
      complete
    )
      .filter(source => !source.file)
      .slice(0, 2);
    for (const source of metadataCandidates) {
      this.throwIfAborted(options.signal);
      if (!source.file) {
        try {
          await this.sourceService.processSourceMetadata(source.id);
        } catch (error) {
          if (options.signal?.aborted) throw error;
          // A source can still be prepared directly from its magnet link. Metadata
          // resolution is an optimization for selection, not a playback prerequisite.
        }
        this.throwIfAborted(options.signal);
      }
      eligible = avoid(await this.sourceService.getSourcesForMovie(media.local.id));
      sources = chosen(eligible, options.sourceId, undefined, pickable);
      const selected = this.select(sources, options.preferences, true, bitrate, complete);
      if (selected) {
        return finishMovie(selected);
      }
      fallbackSource = this.select(sources, options.preferences, false, bitrate, complete);
    }

    if (fallbackSource && options.through === 'warm') {
      return finishMovie(fallbackSource);
    }
    return {
      playable,
      source: fallbackSource,
      target: null,
      state: 'metadata',
      warmup: emptyWarmup(),
    };
  }

  /** Use the first playable match. Slow lookups can still fill the shared metadata cache. */
  private async resolveAudioMatch(
    candidates: ContentSource[],
    language: string,
    options: PreparationOptions,
    hasFallback: boolean
  ): Promise<ContentSource | undefined> {
    const signal = options.signal;
    this.throwIfAborted(signal);
    const stop = new AbortController();
    const cancel = () => stop.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(
      cancel,
      hasFallback && options.workClass === 'interactive' ? 1500 : 5000
    );
    try {
      const first = Promise.any(
        candidates.map(async candidate => {
          const source = await this.sourceService.processSourceMetadata(candidate.id);
          stop.signal.throwIfAborted();
          if (
            !source ||
            !filterSources([source], options.preferences).length ||
            this.hasFailed(source.id) ||
            !likelyHasAudio(source, language) ||
            !(options.acceptSource?.(source) ?? true)
          )
            throw Error('Unavailable audio match');
          return source;
        })
      ).catch(() => undefined);
      return await Promise.race([
        first,
        new Promise<undefined>(resolve =>
          stop.signal.addEventListener('abort', () => resolve(undefined), { once: true })
        ),
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      stop.abort();
    }
  }

  private async prepareEpisode(
    playable: Extract<PlayableRef, { kind: 'episode' }>,
    options: PreparationOptions
  ): Promise<PreparedPlayable> {
    this.throwIfAborted(options.signal);
    const [show, resolved] = await this.withProfile(
      this.mediaService.getTVShowByMediaId(playable.showMediaId),
      options
    );
    options = resolved;
    if (!show)
      return { playable, source: null, target: null, state: 'cold', warmup: emptyWarmup() };
    if (options.through === 'catalog')
      return { playable, source: null, target: null, state: 'metadata', warmup: emptyWarmup() };
    const [season] = await Promise.all([
      this.mediaService.getSeason(playable.showMediaId, playable.seasonNumber),
      options.through !== 'local' ? this.mediaService.markShowAsWatching(show.local.id) : undefined,
    ]);
    this.throwIfAborted(options.signal);
    const episode = season?.episodes.find(item => item.episodeNumber === playable.episodeNumber);
    if (!episode)
      return { playable, source: null, target: null, state: 'cold', warmup: emptyWarmup() };
    currentJourney()?.label(
      `${show.local.name} S${String(playable.seasonNumber).padStart(2, '0')}E${String(playable.episodeNumber).padStart(2, '0')}`
    );

    const activating =
      options.through === 'warm' && options.workClass === 'interactive' && !options.resolveOnly;
    const eligibleMatch = (match: EpisodeSource) =>
      !!match.videoFilePath &&
      // The pinned source is never avoided: a viewer may pick again one that failed before.
      (match.source.id === options.sourceId ||
        !options.avoidSourceIds?.includes(match.source.id)) &&
      (options.acceptSource?.(match.source) ?? true) &&
      filterVideoCodecSources([match.source], options.preferences).length > 0;
    let local: Map<number, EpisodeSource> | undefined;
    const verifiedOpenings = new Set<EpisodeSource>();
    const hasOpening = async (match: EpisodeSource, file: PlayedFile) => {
      if (options.resumeFraction) return false;
      if (verifiedOpenings.has(match)) return true;
      if (!(await this.openingVerified(match.source.id, file))) return false;
      verifiedOpenings.add(match);
      return true;
    };
    const matches = await this.sourceService.getSourcesForEpisodeWithOnDemandSearch({
      ...(options.through === 'local' ? { localOnly: true } : {}),
      locallyPlayable:
        options.through === 'warm' && !options.resolveOnly
          ? async candidates => {
              const usable = candidates.filter(
                match => eligibleMatch(match) && isUsableSource(match.source)
              );
              const stored = await this.storedEpisodeMatches(usable);
              // Selection puts a stored or prefetched copy first only within the viewer's limits
              // (a chosen source plays whatever its bitrate): one over them would not be played.
              const maxBitrateKbps = options.preferences.maxBitrateKbps;
              const runtimeMinutes = show.local.episodeRuntime;
              const sizeOf =
                maxBitrateKbps && runtimeMinutes && options.sourceId === undefined
                  ? // Each source by the file selection measures: its stored one, else its first.
                    await this.episodeFileSizes([...stored.values(), ...usable])
                  : undefined;
              const played = (match: EpisodeSource) =>
                options.sourceId !== undefined ||
                withinLimits(
                  match.source,
                  options.preferences,
                  runtimeMinutes ? runtimeMinutes * 60 : undefined,
                  sizeOf
                );
              const complete =
                options.sourceId !== undefined
                  ? stored.has(options.sourceId)
                  : [...stored.values()].some(played);
              if (!complete) {
                const slot = this.warmup?.getState?.();
                const focused =
                  slot?.playableKey === playableKey(playable) ? slot.sourceId : undefined;
                const ahead = usable.find(match =>
                  options.sourceId !== undefined
                    ? match.source.id === options.sourceId
                    : (options.preferSourceIds?.includes(match.source.id) ||
                        focused === match.source.id) &&
                      played(match)
                );
                if (!ahead || this.hasFailed(ahead.source.id)) return false;
                const file = (await this.episodeFiles([ahead]))(ahead.source);
                if (!file?.playable || !(await hasOpening(ahead, file))) return false;
              }
              local = stored;
              return true;
            }
          : undefined,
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
      ...(options.preferences.audioLanguage
        ? { audioLanguage: options.preferences.audioLanguage }
        : {}),
      ...(options.acceptSource ? { acceptSource: options.acceptSource } : {}),
    });
    this.throwIfAborted(options.signal);
    /** Every eligible match: the fallbacks when the viewer's choice turns out unplayable. */
    const eligible = matches.filter(eligibleMatch);
    if (eligible.length && !eligible.some(match => isUsableSource(match.source)))
      return exhausted(playable);
    if (options.through === 'warm' && eligible.length) {
      // A season pack streams only the episode's file: its own size, once the torrent is known
      const fileOf = await this.episodeFiles(eligible);
      const noRoom = await this.withoutRoom(
        eligible
          .filter(match => isUsableSource(match.source))
          .map(match => {
            const file = fileOf(match.source);
            return { sourceId: match.source.id, bytes: file?.length ?? 0, path: file?.path };
          })
      );
      if (noRoom.size) {
        recordNoRoom(noRoom);
        const fitting = eligible.filter(match => !noRoom.has(match.source.id));
        if (!fitting.some(match => isUsableSource(match.source)))
          return withoutRoomResult(playable);
        eligible.splice(0, eligible.length, ...fitting);
      }
    }
    const compatible = chosen(
      eligible,
      options.sourceId,
      match => match.source.id,
      match => isUsableSource(match.source)
    );
    // A downloaded episode plays first, even if its swarm was judged failed: the file is here.
    const storedMatches =
      local ??
      (await this.storedEpisodeMatches(
        eligible.filter(match => match.matchKind === 'single' && isUsableSource(match.source))
      ));
    const stored = new Set(storedMatches.keys());
    const runtimeMinutes = show.local.episodeRuntime;
    // Each source is measured by the file it would play: its stored one, else its first single
    // match (as the pick below takes it), else its first.
    const bitrate: BitrateBudget | undefined =
      options.preferences.maxBitrateKbps && runtimeMinutes
        ? {
            runtimeSeconds: runtimeMinutes * 60,
            sizeOf: await this.episodeFileSizes([
              ...storedMatches.values(),
              ...eligible.filter(match => match.matchKind === 'single'),
              ...eligible,
            ]),
          }
        : undefined;
    this.throwIfAborted(options.signal);
    const tried = new Set<number>();
    // The stored and prefetched tiers go first only within the viewer's limits: an over-cap file
    // would stall playback, so the full ranking (which tries those last) decides then.
    const withinCap = (source: ContentSource) =>
      withinLimits(source, options.preferences, bitrate?.runtimeSeconds, bitrate?.sizeOf);
    // The last attempt's result, so running out of candidates still reports the source tried.
    let lastResult: PreparedPlayable | null = null;
    const audioLanguage = options.preferences.audioLanguage;
    /** Its file was probed and has the requested audio language. */
    const confirmed = (source: ContentSource) =>
      !!audioLanguage &&
      (source.audioLangProbed?.includes(streamLanguageCode(audioLanguage)) ?? false);
    for (;;) {
      const untried = (list: typeof eligible) =>
        list.filter(match => !tried.has(match.source.id) && isUsableSource(match.source));
      const preferred = untried(compatible);
      const candidates = preferred.length ? preferred : untried(eligible);
      const exactCandidates = candidates.filter(match => match.matchKind === 'single');
      const usableCandidates = exactCandidates.length ? exactCandidates : candidates;
      const storedInLanguage = (item: EpisodeSource) =>
        stored.has(item.source.id) &&
        withinCap(item.source) &&
        !!audioLanguage &&
        likelyHasAudio(item.source, audioLanguage);
      const languagePrefetch = usableCandidates.find(
        ({ source }) =>
          source.id === options.languagePrefetchSourceId &&
          withinCap(source) &&
          !this.hasFailed(source.id, stored)
      )?.source;
      // The language search's pick may be a fallback that lacks the language: a stored file that
      // has it goes first then (the stored tier below picks it), the fallback otherwise.
      const selected =
        (languagePrefetch &&
        (confirmed(languagePrefetch) || !usableCandidates.some(storedInLanguage))
          ? languagePrefetch
          : undefined) ??
        this.select(
          usableCandidates
            .filter(item => stored.has(item.source.id) && withinCap(item.source))
            .map(item => item.source),
          options.preferences,
          false,
          bitrate,
          stored
        ) ??
        // A prefetch whose swarm has since failed is not preferred: the ranking skips it too.
        this.select(
          usableCandidates
            .filter(
              item =>
                options.preferSourceIds?.includes(item.source.id) &&
                withinCap(item.source) &&
                !this.hasFailed(item.source.id, stored)
            )
            .map(item => item.source),
          options.preferences,
          false,
          bitrate,
          stored
        ) ??
        this.select(
          usableCandidates.map(item => item.source),
          options.preferences,
          false,
          bitrate,
          stored
        );
      // A stored source plays the file whose completion was recorded.
      const storedMatch = selected ? storedMatches.get(selected.id) : undefined;
      const match =
        usableCandidates.find(candidate => candidate === storedMatch) ??
        usableCandidates.find(candidate => candidate.source.id === selected?.id);
      if (!selected || !match) {
        if (tried.size && !eligible.some(item => isUsableSource(item.source)))
          return exhausted(playable);
        return (
          lastResult ?? {
            playable,
            source: null,
            target: null,
            state: 'cold',
            warmup: emptyWarmup(),
          }
        );
      }
      tried.add(selected.id);
      const target: PlaybackTarget = {
        source: selected,
        filePath: match.videoFilePath!,
        matchKind: match.matchKind,
      };
      options.onSourceSelected?.(selected);
      if (options.through === 'sources')
        return { playable, source: selected, target, state: 'metadata', warmup: emptyWarmup() };
      this.reportAttempt(
        compatible.map(item => item.source),
        selected,
        options,
        stored
      );
      // A verified file already has a resolved torrent path. Adopt it without adding or
      // pausing a torrent in the speculative slot. Session admission and promotion still run.
      if ((activating || options.through === 'local') && match.matchKind === 'single') {
        const file = (await this.episodeFiles([match]))(selected);
        if (file?.playable && (match === storedMatch || (await hasOpening(match, file)))) {
          this.throwIfAborted(options.signal);
          currentJourney()?.activated(selected.id);
          currentJourney()?.event('activation', {
            status: 'local',
            reason: match === storedMatch ? 'stored' : 'opening_verified',
            sourceId: selected.id,
          });
          return {
            playable,
            source: selected,
            target: { ...target, filePath: file.path },
            state: 'ready',
            localStart: match === storedMatch ? 'complete' : 'opening',
            warmup: emptyWarmup('ready'),
          };
        }
      }
      if (options.through === 'local')
        return { playable, source: null, target: null, state: 'cold', warmup: emptyWarmup() };
      const result = await this.finish(playable, selected, options, async () =>
        this.targets ? this.targets.forEpisode(match) : target
      );
      lastResult = result;
      const rejected = selected.hasVideo === false || this.hasFailed(selected.id, stored);
      if (result.target || !rejected || tried.size >= MAX_SOURCE_ATTEMPTS) {
        if (!result.target && !eligible.some(item => isUsableSource(item.source)))
          return exhausted(playable);
        return result;
      }
    }
  }

  /**
   * The sources whose file cannot fit in storage even once everything evictable is freed. A size
   * still unknown (0), or an engine that cannot tell, rules nothing out: admission still decides.
   */
  private async withoutRoom(
    items: Array<{ sourceId: number; bytes: number; path?: string }>
  ): Promise<Set<number>> {
    const sized = items.filter(item => item.bytes > 0);
    const fits = this.storage?.playbackFits ? await this.storage.playbackFits(sized) : null;
    if (!fits) return new Set();
    const tooLarge = new Set(
      sized.filter((_, index) => fits[index] === false).map(i => i.sourceId)
    );
    if (tooLarge.size)
      logger.info(
        'PlayablePreparationService',
        `Skipping ${tooLarge.size} of ${items.length} source(s): not enough storage to play them`
      );
    return tooLarge;
  }

  /**
   * The sources whose video is already stored here, as media-load recorded it (`downloaded` is
   * rounded, so it doesn't count). An unreachable engine has no local copy to offer: playback
   * falls back to the swarm.
   */
  private async storedSourceIds(sourceIds: number[]): Promise<Set<number>> {
    if (!this.storage || !sourceIds.length) return new Set();
    const states = await this.storage.getStorageStates(sourceIds).catch(() => []);
    return new Set(
      states.filter(state => state.videoComplete || state.localOnly).map(state => state.sourceId)
    );
  }

  /**
   * The matches whose file of the episode is stored here, by source (a source linked by two files
   * keeps the complete one). The file must be known from the torrent: a torrent whose only video
   * it is counts by its recorded completion; in a season pack, whose completion covers the files
   * claimed so far, the file itself must be complete.
   */
  private async storedEpisodeMatches(
    matches: EpisodeSource[]
  ): Promise<Map<number, EpisodeSource>> {
    if (!this.storage || !matches.length) return new Map();
    // Each match's own file: a source linked by two files has one per link.
    const known = (
      await Promise.all(
        matches.map(async match => {
          const file = (await this.episodeFiles([match]))(match.source);
          return file ? [{ match, file }] : [];
        })
      )
    ).flat();
    if (!known.length) return new Map();
    const states = await this.storage
      .getStorageStates([...new Set(known.map(item => item.match.source.id))])
      .catch(() => []);
    const stateOf = new Map(states.map(state => [state.sourceId, state]));
    const complete = await Promise.all(
      known.map(async ({ match, file }) => {
        const sourceId = match.source.id;
        const state = stateOf.get(sourceId);
        if (!state) return false;
        if (file.onlyVideo && (state.videoComplete || state.localOnly)) return true;
        return (
          (await this.storage?.isFileComplete?.(sourceId, file.path).catch(() => false)) ?? false
        );
      })
    );
    const stored = new Map<number, EpisodeSource>();
    known.forEach(({ match }, index) => {
      if (complete[index] && !stored.has(match.source.id)) stored.set(match.source.id, match);
    });
    return stored;
  }

  /**
   * A failure judges the swarm (it stopped delivering), so it does not count against a source
   * whose video is already stored. Fakes are ruled out by `hasVideo` instead.
   */
  private hasFailed(sourceId: number, stored?: ReadonlySet<number>): boolean {
    return !stored?.has(sourceId) && (this.sourceHealth?.hasFailed(sourceId) ?? false);
  }

  /** Tell the caller which candidate is tried, counting the ones already ruled out. */
  /**
   * Record in the current journey the candidates a source was picked from: their rank, what
   * ruled the others out, and why this one was picked.
   */
  private recordSelection(
    sources: ContentSource[],
    source: ContentSource,
    options: PreparationOptions,
    stored?: ReadonlySet<number>
  ): void {
    const journey = currentJourney();
    if (!journey) return;
    const compatible = new Set(
      filterVideoCodecSources([...sources], options.preferences).map(item => item.id)
    );
    const ranked = this.sortCandidates(sources, options.preferences, false, undefined, stored);
    const rankOf = new Map(ranked.map((item, index) => [item.id, index + 1]));
    const excluded = (item: ContentSource): string | null =>
      !compatible.has(item.id)
        ? 'codec'
        : item.hasVideo === false
          ? 'no_video'
          : this.hasFailed(item.id, stored)
            ? 'failed_before'
            : !isUsableSource(item)
              ? 'unusable'
              : null;
    const picked =
      options.sourceId === source.id
        ? 'viewer_choice'
        : stored?.has(source.id)
          ? 'stored'
          : options.languagePrefetchSourceId === source.id
            ? 'language_search'
            : options.preferSourceIds?.includes(source.id)
              ? 'prefetched'
              : this.warmup?.getState?.()?.sourceId === source.id
                ? 'warm_slot'
                : 'rank';
    const candidates = sources
      .map(item => ({
        id: item.id,
        rank: rankOf.get(item.id) ?? null,
        excluded: excluded(item),
        provider: item.source,
        quality: item.quality,
        codec: item.videoCodec,
        size: item.size,
        seeders: item.broadcasters ?? null,
        leechers: item.watchers ?? null,
        score: item.streamingScore,
        hasVideo: item.hasVideo,
        stored: stored?.has(item.id) ?? false,
        hasFile: !!item.file,
        languages: item.languages ?? null,
      }))
      .sort((left, right) => (left.rank ?? 1e9) - (right.rank ?? 1e9))
      .slice(0, 30);
    journey.event('selection', {
      status: options.through,
      reason: picked,
      sourceId: source.id,
      data: {
        workClass: options.workClass,
        ...(options.resolveOnly ? { resolveOnly: true } : {}),
        pickedProvider: source.source,
        pickedRank: rankOf.get(source.id) ?? null,
        total: sources.length,
        ...(options.avoidSourceIds?.length ? { avoided: [...options.avoidSourceIds] } : {}),
        preferences: {
          quality: options.preferences.quality,
          allowHevc: options.preferences.allowHevc,
          ...(options.preferences.audioLanguage
            ? { audioLanguage: options.preferences.audioLanguage }
            : {}),
          ...(options.preferences.maxBitrateKbps
            ? { maxBitrateKbps: options.preferences.maxBitrateKbps }
            : {}),
          ...(options.preferences.maxVideoQuality
            ? { maxVideoQuality: options.preferences.maxVideoQuality }
            : {}),
        },
        candidates,
      },
    });
  }

  private reportAttempt(
    sources: ContentSource[],
    source: ContentSource,
    options: PreparationOptions,
    stored?: ReadonlySet<number>
  ): void {
    this.recordSelection(sources, source, options, stored);
    if (!options.onSourceAttempt) return;
    const compatible = filterVideoCodecSources([...sources], options.preferences);
    const ruledOut = compatible.filter(
      candidate =>
        candidate.id !== source.id &&
        (!isUsableSource(candidate) || this.hasFailed(candidate.id, stored))
    ).length;
    const total = Math.max(compatible.length, ruledOut + 1);
    options.onSourceAttempt({ sourceId: source.id, position: ruledOut + 1, total });
  }

  /** Movie targets need the source's file list; a missing resolver or file list leaves it unknown. */
  private async resolveMovieTarget(
    movieId: number,
    source: ContentSource
  ): Promise<PlaybackTarget | null> {
    if (!this.targets) return null;
    return this.targets.forMovie(movieId, source);
  }

  /**
   * Notify the caller of the selected source and optionally request payload warmup.
   * Return warmup byte counts and percentage when available. Warmup failures become a cold result
   * unless aborted; callback errors, cancellation, and failures while pausing on abort propagate.
   */
  private async finish(
    playable: PlayableRef,
    source: ContentSource,
    options: PreparationOptions,
    resolveTarget: (source: ContentSource) => Promise<PlaybackTarget | null>
  ): Promise<PreparedPlayable> {
    options.onSourceSelected?.(source);
    if (options.through !== 'warm') {
      return { playable, source, target: null, state: 'ready', warmup: emptyWarmup() };
    }
    const journey = currentJourney();
    if (!options.resolveOnly) journey?.activated(source.id);
    const activation = journey?.span('activation', {
      status: 'resolving',
      sourceId: source.id,
      data: { hasFile: !!source.file, ...(options.resolveOnly ? { resolveOnly: true } : {}) },
    });
    const result = await this.warmTarget(playable, source, options, resolveTarget).catch(
      (error: unknown) => {
        activation?.end({
          status: 'failed',
          reason: options.signal?.aborted ? 'aborted' : 'error',
          data: { error: error instanceof Error ? error.message : String(error) },
        });
        throw error;
      }
    );
    activation?.end({
      status: result.target ? result.warmup.state : 'failed',
      reason: result.target
        ? (result.localStart ?? result.state)
        : result.unresolved
          ? 'file_unresolved'
          : source.hasVideo === false
            ? 'no_video'
            : 'file_unavailable',
      data: {
        verifiedBytes: result.warmup.verifiedBytes,
        targetBytes: result.warmup.targetBytes,
        ...(result.target ? { matchKind: result.target.matchKind } : {}),
      },
    });
    return result;
  }

  private async warmTarget(
    playable: PlayableRef,
    source: ContentSource,
    options: PreparationOptions,
    resolveTarget: (source: ContentSource) => Promise<PlaybackTarget | null>
  ): Promise<PreparedPlayable> {
    let target: PlaybackTarget | null;
    try {
      target = await resolveTarget(source);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      logger.warn(
        'PlayablePreparationService',
        `Source ${source.id} file could not be resolved`,
        error
      );
      // Without the source's file list nothing can be warmed or played yet.
      const ruledOut =
        error instanceof ErrorWithStatus && error.status === 'source_file_unavailable';
      return {
        playable,
        source,
        target: null,
        state: 'cold',
        warmup: emptyWarmup('failed'),
        ...(ruledOut ? {} : { unresolved: true }),
      };
    }
    this.throwIfAborted(options.signal);
    if (!this.warmup || !target || options.resolveOnly) {
      return { playable, source, target, state: 'cold', warmup: emptyWarmup() };
    }
    let slot: Awaited<ReturnType<SourceWarmupController['warm']>>;
    try {
      slot = await this.warmup.warm(
        target,
        options.ownerKey ?? playableKey(playable),
        playableKey(playable),
        {
          ...(options.preferences.subtitleLanguage
            ? { subtitleLanguage: options.preferences.subtitleLanguage }
            : {}),
          ...(options.resumeFraction ? { startFraction: options.resumeFraction } : {}),
        }
      );
    } catch (error) {
      if (options.signal?.aborted) throw error;
      // Payload warming is optional. Keep the exact prepared source available
      // so Watch can use the normal cold streaming path.
      return { playable, source, target, state: 'cold', warmup: emptyWarmup('failed') };
    }
    if (options.signal?.aborted) {
      // With its claim: a replacement that reused the slot since keeps it warming.
      await this.warmup.pause(
        options.ownerKey ?? playableKey(playable),
        slot.generation,
        slot.claim
      );
      this.throwIfAborted(options.signal);
    }
    if (slot.state === 'ready') {
      return {
        playable,
        source,
        target,
        state: 'ready',
        warmup: {
          state: 'ready',
          progress: slot.progress,
          verifiedBytes: slot.verifiedBytes,
          targetBytes: slot.targetVerifiedBytes,
        },
      };
    }
    if (
      slot.state === 'warming' ||
      slot.state === 'adding_torrent' ||
      slot.state === 'resolving_store'
    ) {
      return {
        playable,
        source,
        target,
        state: 'warming',
        warmup: {
          state: 'warming',
          progress: slot.progress,
          verifiedBytes: slot.verifiedBytes,
          targetBytes: slot.targetVerifiedBytes,
        },
      };
    }
    if (slot.state === 'paused') {
      return {
        playable,
        source,
        target,
        state: 'cold',
        warmup: {
          state: 'paused',
          progress: slot.progress,
          verifiedBytes: slot.verifiedBytes,
          targetBytes: slot.targetVerifiedBytes,
        },
      };
    }
    return {
      playable,
      source,
      target,
      state: 'cold',
      warmup: {
        state: 'failed',
        progress: slot.progress,
        verifiedBytes: slot.verifiedBytes,
        targetBytes: slot.targetVerifiedBytes,
      },
    };
  }

  /** `bitrate`, the playable's runtime and size, lets the client's bitrate cap rank them. */
  private select(
    sources: ContentSource[],
    preferences: PlaybackPreferences,
    requireFile = true,
    bitrate?: BitrateBudget,
    stored?: ReadonlySet<number>,
    warmSourceId?: number
  ): ContentSource | null {
    const compatible = this.sortCandidates(
      sources,
      preferences,
      requireFile,
      bitrate,
      stored,
      warmSourceId
    );
    if (!compatible.length) return null;
    if (preferences.quality === 'auto') return compatible[0];
    // As `sortCandidates` ranks them: the chosen audio language first of all, even in a release
    // made for another market, then the bitrate cap (an over-cap match would stall playback),
    // then releases in the viewer's language. The requested quality is looked for in what's left.
    const { audioLanguage } = preferences;
    const wanted = audioLanguage
      ? compatible.filter(source => likelyHasAudio(source, audioLanguage))
      : [];
    const group = wanted.length ? wanted : compatible;
    const within = (limits: SourceLimits) =>
      group.filter(source =>
        withinLimits(source, limits, bitrate?.runtimeSeconds, bitrate?.sizeOf)
      );
    const { maxBitrateKbps, maxVideoQuality } = preferences;
    // Within both limits; else within the bitrate (a stall is worse than a picture above the
    // class); else within the class.
    const capped =
      [{ maxBitrateKbps, maxVideoQuality }, { maxBitrateKbps }, { maxVideoQuality }]
        .map(within)
        .find(sources => sources.length) ?? group;
    const understood = capped.filter(
      source => !madeForOtherLanguage(source, viewerLanguages(preferences))
    );
    const pool = understood.length ? understood : capped;
    const matchesQuality = (source: ContentSource) =>
      source.quality?.toLowerCase() === preferences.quality.toLowerCase();
    return pool.find(matchesQuality) ?? pool[0]!;
  }

  private sortCandidates(
    sources: ContentSource[],
    preferences: PlaybackPreferences,
    requireFile: boolean,
    bitrate?: BitrateBudget,
    stored?: ReadonlySet<number>,
    warmSourceId?: number
  ): ContentSource[] {
    const compatible = requireFile
      ? filterSources([...sources], preferences)
      : filterVideoCodecSources([...sources], preferences).sort(byPlaybackRank());
    // Known fakes are never picked. A source that failed during playback is skipped while any
    // other candidate remains, unless its video is already stored here.
    const real = compatible.filter(isUsableSource);
    const healthy = real.filter(source => !this.hasFailed(source.id, stored));
    const ranked = healthy.length ? healthy : real;
    // Keep the live buffer ahead of a better score, subject to all playback preferences below.
    if (warmSourceId !== undefined) {
      const index = ranked.findIndex(source => source.id === warmSourceId);
      if (index > 0) ranked.unshift(...ranked.splice(index, 1));
    }
    // Stable within each transport. Audio, device compatibility and bitrate still take precedence.
    if (this.sourceService.preferHttp?.())
      ranked.sort((a, b) => Number(isHttpSource(b)) - Number(isHttpSource(a)));
    // Releases named as needing video conversion (Hi10P, H.265 the client does not decode) go
    // after the rest. A release made for another language's market (a French dub) plays last,
    // whatever its quality or bitrate: the viewer may not understand it.
    const playable = conversionLast(ranked, preferences.decodesHevc ?? preferences.allowHevc);
    // Releases likely in the viewer's chosen audio language go first of all.
    // Within the viewer's picture class first, then within the bitrate cap (a stall is worse).
    const withinQuality = preferences.maxVideoQuality
      ? preferWithinQuality(playable, preferences.maxVideoQuality)
      : playable;
    return wantedAudioFirst(
      viewerLanguageFirst(
        preferences.maxBitrateKbps && bitrate
          ? preferWithinBitrate(
              withinQuality,
              preferences.maxBitrateKbps,
              bitrate.runtimeSeconds,
              bitrate.sizeOf
            )
          : withinQuality,
        viewerLanguages(preferences)
      ),
      preferences.audioLanguage
    );
  }

  /**
   * Each candidate's episode file size, from its torrent file; null while the torrent is unknown.
   * A season pack's size is the whole season, so it cannot stand for the episode.
   */
  /**
   * The length of the movie's main video (the largest video file, as playback picks it), or null
   * while the torrent's files are unknown: fetching them is left to playback.
   */
  private async movieFile(source: ContentSource): Promise<PlayedFile | null> {
    if (!source.file) return null;
    const key = `${source.id}:movie`;
    let played = this.episodeFileSizeCache.get(key);
    if (played === undefined) {
      try {
        const torrent = await parseTorrent(source.file);
        const files = torrent.files ?? [];
        const path = mainVideoPath(files);
        const file = files.find(item => item.path === path);
        played = file
          ? {
              path: file.path,
              length: file.length,
              offset: file.offset,
              pieceLength: torrent.pieceLength,
              playable: containsPlayableVideo(files),
            }
          : null;
      } catch {
        played = null;
      }
      if (this.episodeFileSizeCache.size >= EPISODE_FILE_SIZES_LIMIT)
        this.episodeFileSizeCache.clear();
      this.episodeFileSizeCache.set(key, played);
    }
    return played;
  }

  /** Check the opening buffer and the final piece (container indexes can live at EOF). */
  private async openingVerified(sourceId: number, file: PlayedFile): Promise<boolean> {
    const { offset, pieceLength, length, path } = file;
    if (!this.storage?.isRangeVerified || offset === undefined || !pieceLength || length <= 0)
      return false;
    const first = Math.floor(offset / pieceLength);
    const last = Math.floor((offset + length - 1) / pieceLength);
    const buffer = this.storage.getWarmupTargetBytes?.() ?? 64 * 1024 * 1024;
    if (!(buffer > 0)) return false;
    const end = Math.floor((offset + Math.min(length, buffer) - 1) / pieceLength);
    try {
      return (
        (await this.storage.isRangeVerified(sourceId, path, first, end)) &&
        (end === last || (await this.storage.isRangeVerified(sourceId, path, last, last)))
      );
    } catch {
      return false;
    }
  }

  private async episodeFileSizes(matches: EpisodeSource[]): Promise<PlayedSize> {
    const fileOf = await this.episodeFiles(matches);
    return source => fileOf(source)?.length ?? null;
  }

  /**
   * Each candidate's episode file in its torrent (a source's first match), null while the torrent
   * is unknown.
   */
  private async episodeFiles(
    matches: EpisodeSource[]
  ): Promise<(source: ContentSource) => PlayedFile | null> {
    const played = new Map<number, PlayedFile | null>();
    for (const match of matches) {
      // A source linked by two files: its first match stands for it.
      if (played.has(match.source.id)) continue;
      const key = `${match.source.id}:${match.videoFilePath ?? ''}`;
      let entry = this.episodeFileSizeCache.get(key);
      if (entry === undefined && match.source.file) {
        try {
          const torrent = await parseTorrent(match.source.file);
          const files = torrent.files ?? [];
          const videos = files.filter(file => isVideoFile(file.path));
          const exact = match.videoFilePath
            ? files.find(item => item.path === match.videoFilePath)
            : undefined;
          // A provider-relative path lacks the torrent's root folder; only a unique suffix counts.
          const suffixed = match.videoFilePath
            ? files.filter(item => item.path.endsWith('/' + match.videoFilePath))
            : [];
          const file = match.videoFilePath
            ? (exact ?? (suffixed.length === 1 ? suffixed[0] : undefined))
            : videos.length === 1
              ? videos[0]
              : undefined;
          entry = file
            ? {
                ...playedFile(file)!,
                playable: isVideoFile(file.path) && containsPlayableVideo(files),
                offset: file.offset,
                pieceLength: torrent.pieceLength,
                onlyVideo: videos.length === 1,
              }
            : null;
        } catch {
          entry = null;
        }
        if (this.episodeFileSizeCache.size >= EPISODE_FILE_SIZES_LIMIT)
          this.episodeFileSizeCache.clear();
        this.episodeFileSizeCache.set(key, entry);
      }
      played.set(match.source.id, entry ?? null);
    }
    return source => played.get(source.id) ?? null;
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new DOMException('Preparation cancelled', 'AbortError');
  }
}

/** The file playback streams from a torrent: its path there (as media-load records it) and length. */
interface PlayedFile {
  path: string;
  length: number;
  /** The torrent holds no other video: its completion is this file's. */
  onlyVideo?: boolean;
  playable?: boolean;
  offset?: number;
  pieceLength?: number;
}

const playedFile = (file?: { path: string; length: number }): PlayedFile | null =>
  file ? { path: file.path, length: file.length } : null;

/** Every source found for the playable proved fake. */
function exhausted(playable: PlayableRef): PreparedPlayable {
  return {
    playable,
    source: null,
    target: null,
    state: 'cold',
    warmup: emptyWarmup(),
    exhausted: true,
  };
}

/** Sources exist, but none fits in storage. */
function withoutRoomResult(playable: PlayableRef): PreparedPlayable {
  return {
    playable,
    source: null,
    target: null,
    state: 'cold',
    warmup: emptyWarmup(),
    noRoom: true,
  };
}

/** Create a warmup snapshot with zero measured progress and byte counts. */
function emptyWarmup(state: PreloadWarmupState = 'not_requested'): PreloadWarmupSnapshot {
  return { state, progress: 0, verifiedBytes: 0, targetBytes: 0 };
}

function playableKey(playable: PlayableRef): string {
  if (playable.kind === 'movie') return `m:${playable.mediaId}`;
  return `e:${playable.showMediaId}:${playable.seasonNumber}:${playable.episodeNumber}`;
}
