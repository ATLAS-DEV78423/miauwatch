import { createHash, randomBytes } from 'node:crypto';

import { logger } from '@logger';
import type { PlaybackHealth, RemuxStatus } from '@miauwatch/service-contracts';
import { type Quality, VideoCodec } from '@miauwatch/source-metadata-extractor';

import type { Database } from '@database/database';
import type { ContentSource } from '@entities/content-source.entity';
import type { PlaybackGrant } from '@entities/playback-grant.entity';
import type { ConfigService } from '@mytypes/configuration';
import type { PlayableRef } from '@mytypes/playable.types';
import type { ContentSourceRepository } from '@repositories/content-source.repository';
import type { PlaybackGrantRepository } from '@repositories/playback-grant.repository';
import type { ProgressRepository } from '@repositories/progress.repository';
import type { UserRepository } from '@repositories/user.repository';
import type { BetterVideoService } from '@services/av-sync/better-video.service';
import type { SyncPairingService } from '@services/av-sync/sync-pairing.service';
import {
  type DualSourceOffer,
  qualityLabel,
  type SyncedTracksService,
} from '@services/av-sync/synced-tracks.service';
import {
  currentJourney,
  type SourceJourneyHandle,
  type SourceJourneyRecorder,
  withJourney,
} from '@services/diagnostics/source-journey.recorder';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import type { PlaybackTarget } from '@services/playback/playback-target';
import type {
  PlayablePreparationService,
  PlaybackPreferences,
  SourceAttempt,
} from '@services/preload/playable-preparation.service';
import type { SourceWarmupController } from '@services/preload/source-warmup.controller';
import { findResumeFraction } from '@services/progress/resume-fraction';
import type { SourceHealthService } from '@services/source/source-health.service';
import type { SourcesClientService } from '@services/sources-client/sources-client.service';
import { likelyHasAudio, viewerLanguages } from '@utils/release-language.util';
import { probedLanguages, streamLanguageCode } from '@utils/stream-language.util';

import {
  type AudioHuntService,
  audioVerdict,
  PLAYING_HUNT,
  PRELOAD_HUNT,
} from './audio-hunt.service';
import {
  AudioConversionRequiredError,
  AudioPlaybackError,
  type AudioPlaybackPreferences,
  type AudioPlaybackService,
  type AudioStreamStage,
  type ExternalSkip,
  type PlaybackDelivery,
  type ProbeResult,
} from './audio-playback.service';
import { ClamAvUnavailableError } from './clamav.service';
import { namedStandIn, standsIn, type VideoSize } from './conversion-alternatives';
import { assessSwarm, type SwarmSample } from './swarm-health';
import {
  codecsPlayable,
  remuxCodecs,
  remuxDelivery,
  remuxPlayable,
  remuxReplaces,
  type RemuxRequest,
  type TvRemuxService,
} from './tv-remux.service';
import {
  MAX_CLAMAV_SCAN_BYTES,
  WatchOnceRejectedError,
  type WatchOnceService,
  WatchOnceSizeRejectedError,
  WatchOnceTimeoutError,
} from './watch-once.service';

/** How often live sessions' sources are sampled. */
const HEALTH_SAMPLE_MS = 1_000;
/** Files whose health is looked up at once in a cycle, so one slow file does not stall the rest. */
const HEALTH_LOOKUP_CONCURRENCY = 4;
const SAMPLE_HISTORY = 15;
/** A session whose stream has not opened yet is watched this long (it may be waiting on metadata). */
const STARTUP_WINDOW_MS = 60_000;
/**
 * Uninterrupted streaming without starving that proves a source plays; it is then recorded once
 * per session as a ranking signal.
 */
const PROVEN_PLAY_MS = 180_000;
/**
 * A stream that delivers nothing for this long (backpressure, pause) starts its proof over; the
 * proof only completes when bytes are still reaching the viewer at its end.
 */
const PROVEN_PLAY_DELIVERY_MS = 30_000;
/** The primary must deliver this long before its backup torrent is released. */
const HEDGE_RELEASE_MS = 10_000;
/** Bitrate assumed before a file's size is known. */
const DEFAULT_REQUIRED_BYTES_PER_SECOND = 512 * 1024;
const DEFAULT_DURATION_SECONDS = { movie: 7_200, episode: 2_700 } as const;

export interface PlaybackSessionSource {
  id: number;
  quality: Quality | '3D' | null;
  size: number;
  videoCodec: VideoCodec | null;
  broadcasters: number | null;
  watchers: number | null;
}

/**
 * The delivery found once a session's background probe finishes. `recreate` means the
 * optimistic source cannot play here; the client asks for a new session, which now knows why.
 * `unprobed` means the probe gave up: the direct stream stands, so a direct-stream failure the
 * client held while waiting is now final.
 */
export interface PlaybackDeliveryUpdate {
  userId: string;
  sessionId?: string;
  playbackId: string;
  /**
   * `audio-found`: another source has audio in the viewer's language, which this one lacks.
   * `recreate` with `sourceFailed`: the session's source stopped delivering data, so a new session
   * should not ask for it again, even when the viewer chose it.
   * `better-video`: a source with a better picture plays this audio synced (found by the
   * background search the viewer's setting asks for): the player switches to it.
   */
  update:
    | { type: 'audio-found'; sourceId: number; language: string }
    | { type: 'better-video'; offer: DualSourceOffer }
    | { type: 'delivery'; delivery: PlaybackDelivery; streamUrl: string }
    | { type: 'recreate'; reason: string; sourceFailed?: boolean }
    | { type: 'unprobed' };
}

/** A session that may still be playing, for per-playback pushes. */
export interface LivePlayback {
  transfer?: PlaybackHealth['transfer'];
  playbackId: string;
  userId: string;
  sessionId?: string;
  sourceId: number;
  /** The played file; unknown until the stream route resolves it. */
  filePath?: string;
}

/** Where a playback's converted stream is while its player waits for it (after a seek, say). */
export interface PlaybackStreamStage {
  userId: string;
  sessionId?: string;
  playbackId: string;
  stage: AudioStreamStage;
}

/** A candidate source being checked while a viewer waits for playback to start. */
export interface PlaybackSourceAttempt {
  userId: string;
  sessionId?: string;
  playable: PlayableRef;
  attempt: SourceAttempt;
}

export interface CreateSessionOptions {
  previousPlaybackId?: string;
  showSourceStats?: boolean;
  /**
   * Look for a better picture with this audio synced onto it, while the viewer watches in a
   * language other than the original (their setting).
   */
  dualSourceOffer?: boolean;
  avoidSourceIds?: readonly number[];
  /** The source the viewer chose; played while it is a candidate. */
  sourceId?: number;
  deferDownload?: boolean;
  prebufferKey?: string;
  onStage?: (name: string) => void;
  sessionId?: string;
}

/** A fixed code for why a viewer was told to start a new session, from the message they get. */
function recreateReason(message: string): string {
  if (message === 'The source stopped delivering data.') return 'source_failed';
  if (message === 'A TV version of this file is ready.') return 'remux_ready';
  if (message.startsWith('The source needs')) return 'needs_conversion';
  return 'other';
}

/** No session could be created: no source exists, or every source proved fake. */
export class PlaybackUnavailableError extends Error {
  constructor(readonly reason: 'exhausted' | 'insufficient_storage' | 'not_found') {
    super(
      reason === 'exhausted'
        ? 'Every source found for this title is fake'
        : reason === 'insufficient_storage'
          ? 'There is not enough storage to play any source of this title'
          : 'No playable source available'
    );
  }
}

/** Waits before inspecting a playing source's audio again after a failed inspection. */
const INSPECTION_RETRY_DELAYS_MS = [5_000, 15_000];

/** Other sources checked for one that plays without converting audio, before converting. */
const MAX_CONVERSION_ALTERNATIVES = 3;
/** How long a stand-in's file may take to probe before its name alone decides. */
const STAND_IN_PROBE_MS = 10_000;
/** How long the whole look for a stand-in may take before the source is converted instead. */
const STAND_IN_SEARCH_MS = 20_000;
/**
 * How long resolving provider skip times may stall session creation. The normal resolve is an
 * in-memory unseal in the sources service; past this, chapters stand and playback proceeds.
 */
const SKIP_RESOLVE_TIMEOUT_MS = 2_000;

interface LiveSession {
  /** Hash of the session's streaming key, to tell which playback a stream request serves. */
  keyHash: string;
  showSourceStats?: boolean;
  /**
   * The viewer wants a better picture looked for (their setting): the playing file, until the
   * search starts once the file's delivery is known.
   */
  betterVideo?: { target: PlaybackTarget; preferences: AudioPlaybackPreferences };
  /** Where the viewer last read the file (0–1), from health checks. */
  readFraction?: number;
  transfer?: PlaybackHealth['transfer'];
  /** The source journey the session belongs to, when one is recorded. */
  journey?: SourceJourneyHandle;
  /** What the health samples saw over the session, summarised in its journey when it ends. */
  observed?: {
    samples: number;
    speedSum: number;
    maxPeers: number;
    weakVerdicts: number;
    firstByteAt?: number;
    lastByteAt?: number;
    deliveringSince?: number;
    proven?: boolean;
    streamSeen: boolean;
  };
  sourceId: number;
  userId: string;
  sessionId?: string;
  expiresAt: number;
  createdAt: number;
  playable: PlayableRef;
  /** The preferences the session's source was selected with, reused for its backup. */
  preferences: AudioPlaybackPreferences & PlaybackPreferences;
  filePath?: string;
  durationSeconds?: number;
  samples: SwarmSample[];
  /**
   * When its source was first observed with the viewer waiting on it (a torrent fetching the file
   * list, or an open stream). Startup starvation counts from here, not from `createdAt`: time
   * spent preparing the source on the server is not the swarm's fault.
   */
  watchedSince?: number;
  healthySince?: number;
  /**
   * When the engine's connection last came back after an outage. Starvation counts from here at
   * the earliest: a stall while the engine was fenced off is not the swarm's fault.
   */
  networkRestoredAt?: number;
  /** The engine was last seen fenced off the network (its VPN down). */
  networkDown?: boolean;
  /**
   * When the current unstarved, delivering stretch began; cleared when the stream starves,
   * closes, or delivers nothing for PROVEN_PLAY_DELIVERY_MS.
   */
  provenSince?: number;
  /** The source was recorded as proven playable for this session. */
  provenRecorded?: boolean;
  /** A second source warming in case this one fails; `sourceId` once its claim exists. */
  hedge?: { ownerKey: string; sourceId?: number };
  /**
   * Plays converted audio while its file's TV remux is built; recreated once the remux is ready
   * where the viewer is.
   */
  awaitingRemux?: boolean;
  /**
   * Told to move to another source: still streaming until its player switches, but no longer a
   * reason to keep its source for the viewer, so the replacement's admission can reclaim it.
   */
  retiring?: boolean;
  /** The viewer chose the source: it plays as chosen, converted when it needs it. */
  chosenSource?: boolean;
  /**
   * Prepared ahead (the next episode) with its download deferred: nobody waits on its source
   * until a stream opens, so a swarm that has not started yet is not starving anyone.
   */
  deferred?: boolean;
  /**
   * Plays unprobed because its probe failed: what gives it its delivery once a background retry
   * probes the file (see AudioPlaybackService.onProbed).
   */
  unprobed?: {
    target: PlaybackTarget;
    preferences: AudioPlaybackPreferences;
    session: { userId: string; sessionId?: string; playbackId: string; streamingKey: string };
  };
}

/**
 * What a source played instead of one needing conversion must avoid: any conversion (when the
 * client asked to avoid converting audio) or only video conversion.
 */
type ConversionAvoided = 'any' | 'video';

/** The source that needs converting, which another must stand in for (see `standsIn`). */
/** The stream a viewer watches, as `liveStream` reports it. */
export interface LiveStream {
  playbackId: string;
  userId: string;
  sessionId?: string;
  playable: PlayableRef;
  preferences: AudioPlaybackPreferences & PlaybackPreferences;
  sourceId: number;
  /** The file played; unknown until the stream route resolves it. */
  filePath?: string;
  /** The viewer's source journey of it, when one is recorded. */
  journey?: SourceJourneyHandle;
}

interface ConversionReference {
  source: Parameters<typeof standsIn>[0]['reference'] & { id: number };
  avoid: ConversionAvoided;
  /** The client decodes H.265 itself, without conversion. */
  decodesHevc: boolean;
  /** The converted file: its probed frame size is what a stand-in is compared with. */
  target?: PlaybackTarget;
  /**
   * The audio language the viewer chose the source for: a stand-in must likely have it, since an
   * English release (which `namedStandIn` always accepts) would undo the viewer's choice.
   */
  audioLanguage?: string;
}

export interface PlaybackSession {
  playbackId: string;
  streamingKey: string;
  streamUrl: string;
  delivery?: PlaybackDelivery;
  /** Streams start before the file is probed; the delivery follows over realtime. */
  deliveryPending?: boolean;
  episodeMatchKind?: 'combined' | 'single';
  source: PlaybackSessionSource;
  /** Which of the compatible sources this session plays. */
  sourceAttempt?: { position: number; total: number };
  preparation: {
    state: 'cold' | 'warm' | 'warming';
    localStart?: 'complete' | 'opening';
    verifiedBytes: number;
    allocatedBytes: number;
  };
  expiresAt: string;
}

export interface PlaybackSessionServiceOptions {
  db: Database;
  preparation: PlayablePreparationService;
  config: ConfigService;
  warmup?: SourceWarmupController;
  storage?: Pick<MediaLoadClientService, 'getStorageState'>;
  audioPlaybackService?: AudioPlaybackService;
  sourceHealth?: Pick<SourceHealthService, 'hasFailed' | 'markFailed' | 'onFailed'>;
  downloads?: Pick<
    MediaLoadClientService,
    'getPlaybackHealth' | 'getWarmupTargetBytes' | 'releaseClaims' | 'warmSource'
  >;
  progress?: Pick<ProgressRepository, 'findByKey'>;
  playedSources?: Pick<ContentSourceRepository, 'recordPlayed'>;
  remux?: Pick<TvRemuxService, 'existing' | 'onChange' | 'request' | 'status' | 'usable'>;
  watchOnce?: WatchOnceService;
  users?: Pick<UserRepository, 'findWatchOnceById'>;
  /** Looks for a source with the viewer's audio language when the chosen one lacks it. */
  audioHunt?: Pick<AudioHuntService, 'hunt'>;
  /** Records each Watch as a source journey, for diagnosing slow or failed starts. */
  journeys?: Pick<SourceJourneyRecorder, 'beginPlay' | 'forPlayback'>;
  /** Resolves an http source's link for its provider-supplied skip times. */
  sourcesClient?: Pick<SourcesClientService, 'resolveHttp'>;
  /** Better pictures carrying a playing file's audio, synced (dual-source playback). */
  dualSource?: Pick<SyncedTracksService, 'offerFor'>;
  /** Looks for such a picture while the viewer watches a dub. */
  betterVideo?: Pick<BetterVideoService, 'search'>;
  /** Viewers' reports of a combined track out of sync. */
  syncReports?: Pick<SyncPairingService, 'report'>;
}

/** The source a viewer's next episode is downloading on; see `notePrefetched`. */
interface PrefetchedSource {
  sourceId: number;
  expiresAt: number;
  audioLanguage?: string;
  /** The preferences it was found to play with as it is; unset while that is not settled. */
  settledFor?: AudioPlaybackPreferences & PlaybackPreferences;
}

/**
 * The source a search found that plays without conversion; `incomplete` when the search could not
 * finish, null when it finished without one.
 */
type ConversionFreeSearch = { incomplete: true } | { sourceId: number; avoided: number[] } | null;

/** Lists whose order is a priority (the first language wins), kept as they are. */
const ORDERED_PREFERENCES = new Set(['audioLanguages']);

/**
 * A value with its keys sorted and lists of names in order (codecs, containers: sets), unset fields
 * dropped. A priority list keeps its order.
 */
const canonical = (value: unknown, key?: string): unknown => {
  if (Array.isArray(value))
    return value.every(item => typeof item === 'string') && !ORDERED_PREFERENCES.has(key ?? '')
      ? [...value].sort()
      : value.map(item => canonical(item));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, field]) => [name, canonical(field, name)])
    );
  return value;
};

/** Whether two clients' playback preferences are the same, whatever their order. */
const samePreferences = (left: object, right: object): boolean =>
  JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

export class PlaybackSessionService {
  private readonly grants: PlaybackGrantRepository;
  private readonly deliveryListeners = new Set<(event: PlaybackDeliveryUpdate) => void>();
  private readonly attemptListeners = new Set<(event: PlaybackSourceAttempt) => void>();
  private readonly stageListeners = new Set<(event: PlaybackStreamStage) => void>();
  /** Sessions that may still be streaming, so a failed source can move them elsewhere. */
  private readonly liveSessions = new Map<string, LiveSession>();
  /**
   * The source each viewer's next episode is downloading on, by `userId` and playable key, so
   * the session started when it plays opens on that download rather than ranking afresh.
   */
  private readonly prefetchedSources = new Map<string, PrefetchedSource>();
  /** Sessions whose viewer position is being compared with their remux's progress. */
  private readonly checkingRemux = new Set<string>();
  /** The latest remux status heard while a session was being checked, checked next. */
  private readonly nextRemuxStatus = new Map<string, RemuxStatus>();
  private healthTimer: ReturnType<typeof setInterval> | undefined;
  private checkingHealth = false;
  private readonly ttlMs: number;

  private readonly preparation: PlayablePreparationService;
  private readonly warmup?: SourceWarmupController;
  private readonly storage?: Pick<MediaLoadClientService, 'getStorageState'>;
  private readonly audioPlaybackService?: AudioPlaybackService;
  private readonly sourceHealth?: Pick<
    SourceHealthService,
    'hasFailed' | 'markFailed' | 'onFailed'
  >;
  private readonly downloads?: Pick<
    MediaLoadClientService,
    'getPlaybackHealth' | 'getWarmupTargetBytes' | 'releaseClaims' | 'warmSource'
  >;
  private readonly progress?: Pick<ProgressRepository, 'findByKey'>;
  private readonly playedSources?: Pick<ContentSourceRepository, 'recordPlayed'>;
  private readonly remux?: Pick<
    TvRemuxService,
    'existing' | 'onChange' | 'request' | 'status' | 'usable'
  >;
  private readonly watchOnce?: WatchOnceService;
  private readonly users?: Pick<UserRepository, 'findWatchOnceById'>;
  private readonly audioHunt?: Pick<AudioHuntService, 'hunt'>;
  private readonly journeys?: Pick<SourceJourneyRecorder, 'beginPlay' | 'forPlayback'>;
  private readonly sourcesClient?: Pick<SourcesClientService, 'resolveHttp'>;
  private readonly dualSource?: Pick<SyncedTracksService, 'offerFor'>;
  private readonly betterVideo?: Pick<BetterVideoService, 'search'>;
  private readonly syncReports?: Pick<SyncPairingService, 'report'>;

  constructor({
    db,
    preparation,
    config,
    warmup,
    storage,
    audioPlaybackService,
    sourceHealth,
    downloads,
    progress,
    playedSources,
    remux,
    watchOnce,
    users,
    audioHunt,
    journeys,
    sourcesClient,
    dualSource,
    betterVideo,
    syncReports,
  }: PlaybackSessionServiceOptions) {
    this.dualSource = dualSource;
    this.betterVideo = betterVideo;
    this.syncReports = syncReports;
    this.journeys = journeys;
    this.preparation = preparation;
    this.warmup = warmup;
    this.storage = storage;
    this.audioPlaybackService = audioPlaybackService;
    this.sourceHealth = sourceHealth;
    this.downloads = downloads;
    this.progress = progress;
    this.playedSources = playedSources;
    this.remux = remux;
    this.watchOnce = watchOnce;
    this.users = users;
    this.audioHunt = audioHunt;
    this.sourcesClient = sourcesClient;
    this.grants = db.getPlaybackGrantRepository();
    this.ttlMs = config.getOrThrow('STREAM_TOKEN_EXPIRATION');
    sourceHealth?.onFailed(sourceId => this.failOver(sourceId));
    remux?.onChange(
      status => this.remuxChanged(status),
      () => void this.resyncRemuxes()
    );
    audioPlaybackService?.onProbed?.(target => this.probedLate(target));
    this.onDeliveryUpdate(event => {
      if (event.update.type !== 'recreate') return;
      const journey = this.liveSessions.get(event.playbackId)?.journey;
      (journey ?? this.journeys?.forPlayback(event.playbackId))?.event('recreate', {
        reason: recreateReason(event.update.reason),
        data: { message: event.update.reason },
      });
    });
  }

  /** A file a session plays unprobed was probed at last: give the session its delivery. */
  private probedLate(target: PlaybackTarget): void {
    for (const live of this.liveSessions.values()) {
      const unprobed = live.unprobed;
      if (
        !unprobed ||
        unprobed.target.source.id !== target.source.id ||
        unprobed.target.filePath !== target.filePath ||
        live.expiresAt <= Date.now()
      )
        continue;
      live.unprobed = undefined;
      this.deliverWhenProbed(unprobed.target, unprobed.preferences, unprobed.session);
    }
  }

  // The TV may read an already stored file before Play. No watched grant, health
  // monitoring or progress until create() independently admits this exact file.
  private readonly buffers = new Map<
    string,
    {
      userId: string;
      sessionId: string;
      playableKey: string;
      playableKind: PlayableRef['kind'];
      sourceId: number;
      filePath: string;
      expiresAt: number;
      resumeFraction?: number;
      activating?: boolean;
      preferences: AudioPlaybackPreferences & PlaybackPreferences;
    }
  >();

  async prebuffer(
    userId: string,
    sessionId: string,
    playable: PlayableRef,
    preferences: AudioPlaybackPreferences & PlaybackPreferences
  ) {
    if (!sessionId || !preferences.nativeAudioTracks) return null;
    const [user, resumeFraction] = await Promise.all([
      this.users?.findWatchOnceById(userId),
      findResumeFraction(this.progress, userId, playable),
    ]);
    if (user?.watchOnce) return null;
    const ahead = this.prefetchedSource(userId, playable, [], preferences.audioLanguage);
    const prepared = await this.preparation.prepare(playable, {
      through: 'local',
      userId,
      workClass: 'background',
      preferences,
      resumeFraction,
      ...(ahead ? { preferSourceIds: [ahead.sourceId] } : {}),
      ...(ahead?.audioLanguage ? { languagePrefetchSourceId: ahead.sourceId } : {}),
    });
    const target = prepared.target;
    if (!prepared.localStart || !target || target.matchKind === 'combined') return null;
    const delivery = await this.audioPlaybackService
      ?.inspect(target, preferences, true)
      .catch(() => null);
    if (delivery?.mode !== 'direct' || !(delivery.durationSeconds > 0)) return null;
    const now = Date.now();
    // Focus requests can finish out of order. Keep the last two keys per TV
    // and never interrupt a grant being written for an admitted player.
    let previous: string | undefined;
    for (const [hash, item] of this.buffers) {
      if (item.activating) continue;
      if (item.expiresAt <= now) this.buffers.delete(hash);
      else if (item.sessionId === sessionId && item.userId === userId) {
        if (previous) this.buffers.delete(previous);
        previous = hash;
      }
    }
    const key = randomBytes(32).toString('base64url');
    const lifetime = Math.min(this.ttlMs, 45 * 60_000);
    this.buffers.set(this.hash(key), {
      userId,
      sessionId,
      playableKey: this.playableKey(playable),
      playableKind: playable.kind,
      sourceId: target.source.id,
      filePath: target.filePath,
      expiresAt: now + lifetime,
      resumeFraction,
      preferences,
    });
    return {
      key,
      streamUrl: this.streamUrl(key),
      lifetime,
      startSeconds: Math.min(
        (resumeFraction ?? 0) * delivery.durationSeconds,
        Math.max(0, delivery.durationSeconds - 1)
      ),
    };
  }

  prebufferTarget(key: string) {
    const item = this.buffers.get(this.hash(key));
    return item && item.expiresAt > Date.now() ? item : undefined;
  }

  /**
   * Provider-supplied skip times for an http source, from its resolved link. Undefined for
   * torrent sources and whenever the resolve fails or stalls past
   * `SKIP_RESOLVE_TIMEOUT_MS`: skip metadata never blocks playback, so the chapter-derived
   * windows stand. The returned promise is what `create()` caches per source, so a timed-out
   * resolve is never re-waited. The sealed reference is never logged.
   */
  private async resolveExternalSkip(source: ContentSource): Promise<ExternalSkip | undefined> {
    if (source.transport !== 'http' || !source.url || !this.sourcesClient) return undefined;
    try {
      const link = await beforeDeadline(
        this.sourcesClient.resolveHttp(source.url),
        Date.now() + SKIP_RESOLVE_TIMEOUT_MS
      );
      if (!link.skip?.intro && !link.skip?.credits) return undefined;
      const externalSkip: ExternalSkip = {
        ...(link.skip.intro
          ? { introStartSeconds: link.skip.intro.start, introEndSeconds: link.skip.intro.end }
          : {}),
        ...(link.skip.credits
          ? {
              creditsStartSeconds: link.skip.credits.start,
              creditsEndSeconds: link.skip.credits.end,
            }
          : {}),
      };
      return Object.keys(externalSkip).length ? externalSkip : undefined;
    } catch {
      logger.warn(
        'PlaybackSessionService',
        `Could not resolve skip times for source ${source.id}; using chapter values`
      );
      return undefined;
    }
  }

  /**
   * Create a playback session on the best source for the viewer. Recorded as a step of the
   * viewer's source journey (see `SourceJourneyRecorder`), except a deferred next episode's,
   * whose journey starts once its stream is asked for.
   */
  async create(
    userId: string,
    playable: PlayableRef,
    preferences: AudioPlaybackPreferences & PlaybackPreferences,
    options: CreateSessionOptions = {}
  ): Promise<PlaybackSession | null> {
    const journey = options.deferDownload
      ? undefined
      : this.journeys?.beginPlay(userId, playable, options.previousPlaybackId, options.sessionId);
    if (!journey) return this.createSession(userId, playable, preferences, options);
    const span = journey.span('session', {
      status: 'creating',
      data: {
        ...(options.avoidSourceIds?.length ? { avoided: [...options.avoidSourceIds] } : {}),
        ...(options.sourceId ? { chosenSource: options.sourceId } : {}),
        quality: preferences.quality,
        allowHevc: preferences.allowHevc,
        ...(preferences.audioLanguage ? { audioLanguage: preferences.audioLanguage } : {}),
        ...(preferences.maxBitrateKbps ? { maxBitrateKbps: preferences.maxBitrateKbps } : {}),
        ...(preferences.maxVideoQuality ? { maxVideoQuality: preferences.maxVideoQuality } : {}),
      },
    });
    const stages: Record<string, number> = {};
    const startedAt = Date.now();
    const onStage = (name: string) => {
      stages[name] = Date.now() - startedAt;
      options.onStage?.(name);
    };
    try {
      const session = await withJourney(journey, () =>
        this.createSession(userId, playable, preferences, { ...options, onStage })
      );
      if (!session) {
        span.end({ status: 'failed', reason: 'no_source', data: { stages } });
        journey.failed('no_source');
        return null;
      }
      span.end({
        status: 'created',
        reason: session.preparation.localStart ?? session.preparation.state,
        sourceId: session.source.id,
        data: {
          stages,
          delivery: session.delivery?.mode ?? (session.deliveryPending ? 'pending' : null),
          ...(session.sourceAttempt ? { attempt: session.sourceAttempt } : {}),
          verifiedBytes: session.preparation.verifiedBytes,
          quality: session.source.quality,
          seeders: session.source.broadcasters,
        },
      });
      journey.sessionCreated(session.playbackId, session.source.id);
      return session;
    } catch (error) {
      const reason =
        error instanceof PlaybackUnavailableError
          ? error.reason
          : error instanceof AudioPlaybackError
            ? 'needs_conversion'
            : 'error';
      span.end({
        status: 'failed',
        reason,
        data: { stages, error: error instanceof Error ? error.message : String(error) },
      });
      journey.failed(reason);
      throw error;
    }
  }

  private async createSession(
    userId: string,
    playable: PlayableRef,
    preferences: AudioPlaybackPreferences & PlaybackPreferences,
    options: CreateSessionOptions
  ): Promise<PlaybackSession | null> {
    // Prefetches never download or download-verify a file, so watch-once does not apply to them.
    const [user, resumeFraction] = await Promise.all([
      options.deferDownload ? undefined : this.users?.findWatchOnceById(userId),
      options.deferDownload ? undefined : findResumeFraction(this.progress, userId, playable),
    ]);
    options.onStage?.('profile');
    const watchOnce = user?.watchOnce === true ? this.watchOnce : undefined;
    const watchOwner = this.watchOwnerKey(userId, playable);
    let lastAttempt: SourceAttempt | undefined;
    const avoidSourceIds = [...(options.avoidSourceIds ?? [])];
    // With the antivirus scan on, a file over its ceiling can never be admitted. Sources are not
    // sorted by size, so filter the oversized ones out up front: otherwise the three source
    // attempts a session gets can all land on files the scan will reject. A movie's torrent size
    // is its file size; a season pack's is not, so leave episodes to the per-file check.
    const acceptSource =
      watchOnce?.avScanActive && playable.kind === 'movie'
        ? (source: ContentSource) => source.size <= MAX_CLAMAV_SCAN_BYTES
        : undefined;
    const prefetchedEntry = options.deferDownload
      ? undefined
      : this.prefetchedSource(userId, playable, avoidSourceIds, preferences.audioLanguage);
    const prefetched = prefetchedEntry?.sourceId;
    // `sourceId` pins a source validated as a stand-in, which the plain ranking may not pick.
    const prepare = (
      allowHevc: boolean,
      avoid: readonly number[] = avoidSourceIds,
      sourceId = options.sourceId
    ) =>
      this.preparation.prepare(playable, {
        through: options.deferDownload ? 'sources' : 'warm',
        userId,
        onProfileAudio: audioLanguage => {
          preferences = { ...preferences, audioLanguage };
        },
        ...(resumeFraction ? { resumeFraction } : {}),
        ...(avoid.length ? { avoidSourceIds: avoid } : {}),
        ...(sourceId ? { sourceId } : {}),
        ...(prefetched !== undefined && !avoid.includes(prefetched)
          ? {
              preferSourceIds: [prefetched],
              ...(prefetchedEntry?.audioLanguage ? { languagePrefetchSourceId: prefetched } : {}),
            }
          : {}),
        ...(acceptSource ? { acceptSource } : {}),
        preferences: { ...preferences, allowHevc, decodesHevc },
        workClass: 'interactive',
        ownerKey: this.playableKey(playable),
        onSourceAttempt: attempt => {
          lastAttempt = attempt;
          if (options.deferDownload) return;
          for (const listener of this.attemptListeners)
            listener({ userId, sessionId: options.sessionId, playable, attempt });
        },
      });
    const decodesHevc =
      preferences.allowHevc || preferences.supportedMseVideoCodecs?.includes('hevc') === true;
    let allowHevc = decodesHevc || (this.audioPlaybackService?.canConvertHevc?.() ?? false);
    let verifiedTarget: PlaybackTarget | undefined;
    // This admission's watched claim is shared with the viewer's other tabs and sessions on the
    // source: it is only released once none of them uses it.
    const dropClaim = (target: PlaybackTarget) =>
      this.watchOnce!.releaseClaim(target, watchOwner, () =>
        this.ownerPlays(target.source.id, watchOwner)
      );
    /**
     * Watch-once never serves bytes from an unverified file. Every target chosen for a session
     * passes here, including replacements picked by the audio-fallback/switch paths below.
     */
    const admit = async (result: Awaited<ReturnType<typeof prepare>>, hevc: boolean) => {
      // A previous admission claimed a source that is now being replaced (HEVC/audio fallback).
      // That claim never becomes a grant, so retire it before switching or it pins storage
      // forever. A same-target re-admission keeps the claim it already holds.
      if (verifiedTarget && !sameTarget(verifiedTarget, result.target))
        await dropClaim(verifiedTarget);
      // Same target: it is claimed again below, which counts it again; settle this count first.
      else if (verifiedTarget) watchOnce?.claimSettled(verifiedTarget, watchOwner);
      verifiedTarget = undefined;
      if (!watchOnce) return result;
      for (let failures = 0; ; ) {
        if (!result.target) {
          // No file resolved to verify: fail closed instead of serving unverified bytes later.
          throw new PlaybackUnavailableError('not_found');
        }
        // Whether this attempt counted a claim: a failure before it has none of its own to drop,
        // and dropping one would settle another admission's count.
        let claimed = false;
        try {
          // Before claiming: an oversized file can never pass the scan, so download nothing.
          await watchOnce.checkSize(result.target);
          claimed = true;
          await watchOnce.claim(result.target, watchOwner);
          const admission = currentJourney()?.span('admission', {
            status: 'verifying',
            sourceId: result.source?.id ?? null,
          });
          try {
            await watchOnce.verify(result.target);
          } catch (error) {
            admission?.end({
              status: 'rejected',
              reason:
                error instanceof WatchOnceSizeRejectedError
                  ? 'av_size'
                  : error instanceof ClamAvUnavailableError
                    ? 'av_unavailable'
                    : error instanceof WatchOnceTimeoutError
                      ? 'download_timeout'
                      : error instanceof WatchOnceRejectedError
                        ? 'rejected'
                        : 'error',
              data: { error: error instanceof Error ? error.message : String(error) },
            });
            throw error;
          }
          admission?.end({ status: 'passed' });
          verifiedTarget = result.target;
          return result;
        } catch (error) {
          if (error instanceof WatchOnceSizeRejectedError) {
            // Storage is shared with other profiles: skip the source instead of deleting it. The
            // pre-claim check usually throws before claiming, but the post-claim re-check can too.
            const skippedId = result.source?.id;
            if (!claimed)
              currentJourney()?.event('admission', {
                status: 'rejected',
                reason: 'av_size',
                sourceId: skippedId ?? null,
              });
            if (skippedId === undefined) throw new PlaybackUnavailableError('not_found');
            if (result.target && claimed) await dropClaim(result.target);
            logger.info(
              'PlaybackSessionService',
              `Source ${skippedId} is larger than the antivirus scan limit; skipping it`
            );
            if (!avoidSourceIds.includes(skippedId)) avoidSourceIds.push(skippedId);
            if (++failures >= 3) throw new PlaybackUnavailableError('not_found');
            result = await prepare(hevc);
            if (result.exhausted) throw new PlaybackUnavailableError('exhausted');
            if (result.noRoom) throw new PlaybackUnavailableError('insufficient_storage');
            continue;
          }
          if (error instanceof ClamAvUnavailableError) {
            // A scanner outage is infrastructure: keep the file, skip the source, never delete it.
            // The watched claim never expires, so drop it or this source pins storage forever.
            const failedId = result.source?.id;
            if (failedId === undefined || !result.target)
              throw new PlaybackUnavailableError('not_found');
            await dropClaim(result.target);
            logger.warn(
              'PlaybackSessionService',
              `ClamAV scan of source ${failedId} failed: ${error.message}`
            );
            if (!avoidSourceIds.includes(failedId)) avoidSourceIds.push(failedId);
            if (++failures >= 3) throw new PlaybackUnavailableError('not_found');
            result = await prepare(hevc);
            if (result.exhausted) throw new PlaybackUnavailableError('exhausted');
            if (result.noRoom) throw new PlaybackUnavailableError('insufficient_storage');
            continue;
          }
          if (error instanceof WatchOnceTimeoutError) {
            // A download timeout only means the swarm is slow: the file may be fine and another
            // profile may be watching it, so keep it and skip the source instead of deleting it.
            const timedOutId = result.source?.id;
            if (timedOutId === undefined || !result.target)
              throw new PlaybackUnavailableError('not_found');
            await dropClaim(result.target);
            logger.warn(
              'PlaybackSessionService',
              `Download of source ${timedOutId} timed out; skipping it`
            );
            if (!avoidSourceIds.includes(timedOutId)) avoidSourceIds.push(timedOutId);
            if (++failures >= 3) throw new PlaybackUnavailableError('not_found');
            result = await prepare(hevc);
            if (result.exhausted) throw new PlaybackUnavailableError('exhausted');
            if (result.noRoom) throw new PlaybackUnavailableError('insufficient_storage');
            continue;
          }
          // Infrastructure failures are not rejections: they must not delete an in-flight file.
          if (!(error instanceof WatchOnceRejectedError)) {
            // Any other error (e.g. media-load unreachable during the isFileComplete poll) must
            // drop the claim we took, or the non-expiring `watched` claim pins storage forever and
            // `inFlight` blocks the sweep until a restart.
            if (result.target && claimed) await dropClaim(result.target);
            throw error;
          }
          if (!result.source) throw new PlaybackUnavailableError('not_found');
          const rejectedId = result.source.id;
          // A season pack holds other episodes in the same storage: deleting it for this file
          // would take them too, so only this admission's claim goes and the source is skipped.
          const pack =
            result.target.matchKind === 'combined' ||
            (await watchOnce.hasSiblingVideoFiles(rejectedId).catch(() => true));
          if (pack) await dropClaim(result.target);
          else {
            const removal = await watchOnce.release(rejectedId).catch(() => null);
            // Kept (still streamed, its files could not be deleted, media-load unreachable): its
            // claim goes instead, so the rejected file is not held forever.
            if (removal?.status === 'removed' || removal?.status === 'not_found')
              watchOnce.claimSettled(result.target, watchOwner);
            else await dropClaim(result.target);
          }
          if (!avoidSourceIds.includes(rejectedId)) avoidSourceIds.push(rejectedId);
          if (++failures >= 3) throw new PlaybackUnavailableError('not_found');
          result = await prepare(hevc);
          if (result.exhausted) throw new PlaybackUnavailableError('exhausted');
          if (result.noRoom) throw new PlaybackUnavailableError('insufficient_storage');
        }
      }
    };
    // Provider skip times are resolved per selected source, once per create: retries and
    // stand-ins re-resolve for their own source, the pending delivery reuses the cached one.
    const skipCache = new Map<number, Promise<ExternalSkip | undefined>>();
    const withSkip = async (
      source: ContentSource | null | undefined,
      prefs: AudioPlaybackPreferences & PlaybackPreferences
    ) => {
      if (!source) return prefs;
      let cached = skipCache.get(source.id);
      if (!cached) {
        cached = this.resolveExternalSkip(source);
        skipCache.set(source.id, cached);
      }
      const externalSkip = await cached;
      return externalSkip ? { ...prefs, externalSkip } : prefs;
    };
    let prepared: Awaited<ReturnType<typeof prepare>>;
    let storage: Awaited<ReturnType<MediaLoadClientService['getStorageState']>> | null | undefined;
    let streamingKey: string;
    let expiresAt: Date;
    let delivery: PlaybackDelivery | undefined;
    let pendingTarget: PlaybackTarget | undefined;
    let awaitingRemux = false;
    try {
      prepared = await prepare(allowHevc);
      options.onStage?.('prepare');
      if (prepared.exhausted) throw new PlaybackUnavailableError('exhausted');
      if (prepared.noRoom) throw new PlaybackUnavailableError('insufficient_storage');
      if (!prepared.source) return null;
      prepared = await admit(prepared, allowHevc);
      options.onStage?.('admit');
      // Each viewer keeps what they started watching; another viewer's claim is independent.
      const ownerKey = watchOwner;
      if (prepared.target && (prepared.state === 'ready' || prepared.state === 'warming')) {
        await this.warmup?.promote(prepared.target, this.playableKey(playable), ownerKey);
      }
      options.onStage?.('promote');
      for (let attempt = 0; !options.deferDownload && attempt < 2; attempt++) {
        const { source, target } = prepared;
        if (!source) return null;
        // Without a resolved file the stream route resolves it later; deliver directly.
        if (!target) break;
        try {
          // Only a finished probe is consulted: an unknown file streams directly at once and
          // is probed in the background (see deliverWhenProbed).
          const known = await this.audioPlaybackService?.knownDelivery(
            target,
            await withSkip(source, preferences)
          );
          if (known === null) pendingTarget = target;
          else delivery = known;
          break;
        } catch (error) {
          if (error instanceof AudioConversionRequiredError) {
            logger.warn('PlaybackSessionService', `Source ${source.id}: ${error.message}`);
            // A source chosen for its audio language is only replaced by one likely to have it
            // (the search below): falling back to H.264 might pick any language.
            const chosenForLanguage = !!options.sourceId && !!preferences.audioLanguage;
            if (
              attempt === 0 &&
              !chosenForLanguage &&
              (source.videoCodec === VideoCodec.X265 || source.videoCodec === VideoCodec.X265_10BIT)
            ) {
              const fallback = await prepare(false);
              currentJourney()?.event('delivery', {
                status: fallback.source ? 'switched' : 'kept',
                reason: 'hevc_fallback',
                sourceId: fallback.source?.id ?? null,
                data: { from: source.id, error: error.message },
              });
              if (fallback.source) {
                allowHevc = false;
                prepared = await admit(fallback, false);
                if (prepared.target && prepared.state !== 'cold') {
                  await this.warmup?.promote(prepared.target, this.playableKey(playable), ownerKey);
                }
                continue;
              }
            }
            // Not converted (disabled, no CPU to spare, a codec nothing converts): another source
            // that plays without converting video. A source the viewer chose stays theirs, unless
            // it was chosen for its audio language: then a source likely to have it plays instead.
            const alternative =
              attempt === 0 && (!options.sourceId || chosenForLanguage) && this.audioPlaybackService
                ? await this.conversionFreeCandidate(
                    playable,
                    { ...preferences, allowHevc },
                    [...avoidSourceIds, source.id],
                    'interactive',
                    {
                      source,
                      avoid: 'video',
                      decodesHevc,
                      target: prepared.target ?? undefined,
                      ...(chosenForLanguage ? { audioLanguage: preferences.audioLanguage } : {}),
                    }
                  )
                : null;
            if (alternative) await this.releaseWatched(source.id, ownerKey);
            const switched =
              alternative && (await prepare(allowHevc, alternative.avoided, alternative.sourceId));
            currentJourney()?.event('delivery', {
              status: switched?.source?.id === alternative?.sourceId ? 'switched' : 'kept',
              reason: 'conversion_unavailable',
              sourceId: switched?.source?.id ?? null,
              data: { from: source.id, found: alternative?.sourceId ?? null },
            });
            if (switched?.source && switched.source.id === alternative?.sourceId) {
              logger.info(
                'PlaybackSessionService',
                `Source ${source.id} cannot be converted now; playing source ${switched.source.id} instead`
              );
              prepared = await admit(switched, allowHevc);
              if (prepared.target && prepared.state !== 'cold')
                await this.warmup?.promote(prepared.target, this.playableKey(playable), ownerKey);
              continue;
            }
            throw new AudioPlaybackError(error.message, 422);
          }
          logger.warn(
            'PlaybackSessionService',
            'Audio inspection failed; using direct delivery',
            error
          );
          break;
        }
      }
      // A TV plays a file's remux natively instead of converted audio, once it is ready. Where the
      // viewer resumes depends on the file played, so it is worked out for the delivery at hand.
      const startOf = (current: PlaybackDelivery) =>
        (resumeFraction ?? 0) * (current.durationSeconds ?? 0);
      if (remuxReplaces(delivery) && preferences.playsRemux && prepared.target) {
        const existing = await this.remux?.existing(prepared.target);
        if (existing && remuxFits(existing, preferences, startOf(delivery)))
          delivery = remuxDelivery(
            delivery,
            existing.plan,
            existing.probe,
            preferences.supportedAudioCodecs
          );
      }
      // A source the viewer chose plays as chosen, converted when it needs it. Otherwise a source
      // that needs no conversion is preferred: of audio when the client asks, of video when
      // conversion is automatic.
      const avoid = this.avoidedConversion(delivery, preferences);
      // The prefetch already looked for a source that plays as it is and kept this one, for a
      // client that plays what this one does (another client still opens on its download).
      const settledAhead =
        !!prefetchedEntry?.settledFor &&
        prepared.source?.id === prefetched &&
        samePreferences(prefetchedEntry.settledFor, { ...preferences, allowHevc, decodesHevc });
      if (
        avoid &&
        !settledAhead &&
        !options.sourceId &&
        prepared.source &&
        this.audioPlaybackService &&
        !(await this.hasUsableRemux(prepared.target, delivery, preferences))
      ) {
        const converting = prepared.source.id;
        const alternative = await this.conversionFreeCandidate(
          playable,
          { ...preferences, allowHevc },
          [...avoidSourceIds, converting],
          'interactive',
          {
            source: prepared.source,
            avoid,
            decodesHevc,
            target: prepared.target ?? undefined,
          }
        );
        // Candidate lookup does not warm the file. Release our old claim before the replacement
        // asks for space, so its admission can reclaim the abandoned source.
        const released = alternative && (await this.releaseWatched(converting, ownerKey));
        const switched =
          alternative && (await prepare(allowHevc, alternative.avoided, alternative.sourceId));
        currentJourney()?.event('delivery', {
          status:
            switched && switched.source?.id === alternative.sourceId && switched.target
              ? 'switched'
              : 'kept',
          reason: avoid === 'video' ? 'avoid_video_conversion' : 'avoid_audio_conversion',
          sourceId: switched ? (switched.source?.id ?? null) : converting,
          data: { from: converting, found: alternative ? alternative.sourceId : null },
        });
        if (switched && switched.source?.id === alternative.sourceId && switched.target) {
          prepared = await admit(switched, allowHevc);
          logger.info(
            'PlaybackSessionService',
            `Source ${converting} needs ${avoid === 'video' ? 'video' : 'audio'} conversion; playing source ${alternative.sourceId} instead`
          );
          const target = prepared.target!;
          if (prepared.state === 'ready' || prepared.state === 'warming')
            await this.warmup?.promote(target, this.playableKey(playable), ownerKey);
          const known = await this.audioPlaybackService
            .knownDelivery(target, await withSkip(prepared.source, preferences))
            .catch(() => null);
          delivery = known ?? undefined;
          pendingTarget = known ? undefined : target;
        } else if (
          released &&
          prepared.target &&
          (prepared.state === 'ready' || prepared.state === 'warming')
        ) {
          await this.warmup?.promote(prepared.target, this.playableKey(playable), ownerKey);
        }
      }
      if (remuxReplaces(delivery) && preferences.playsRemux && prepared.target) {
        const requested = await this.remux?.request(prepared.target, 'watching');
        if (requested && remuxFits(requested, preferences, startOf(delivery)))
          delivery = remuxDelivery(
            delivery,
            requested.plan,
            requested.probe,
            preferences.supportedAudioCodecs
          );
        else awaitingRemux = !!requested && remuxFits(requested, preferences);
      }
      if (!prepared.source) return null;
      options.onStage?.('delivery');
      // Download state is informational here: an unreachable engine reports nothing stored.
      const storageState = this.storage?.getStorageState(prepared.source.id).catch(() => null);

      const key = options.prebufferKey;
      const buffer = key && this.prebufferTarget(key);
      if (
        key &&
        buffer &&
        !buffer.activating &&
        !options.deferDownload &&
        !user?.watchOnce &&
        delivery?.mode === 'direct' &&
        buffer.userId === userId &&
        buffer.sessionId === options.sessionId &&
        buffer.playableKey === this.playableKey(playable) &&
        buffer.sourceId === prepared.source.id &&
        buffer.filePath === prepared.target?.filePath &&
        buffer.resumeFraction === resumeFraction &&
        samePreferences(buffer.preferences, preferences)
      ) {
        streamingKey = key;
        // Keep serving speculative range requests until the durable grant is visible.
        buffer.activating = true;
      } else streamingKey = randomBytes(32).toString('base64url');
      expiresAt = new Date(Date.now() + this.ttlMs);
      const keyHash = this.hash(streamingKey);
      try {
        await this.grants.create({
          keyHash,
          userId,
          sourceId: prepared.source.id,
          playableKind: playable.kind,
          playableKey: this.playableKey(playable),
          expiresAt,
          watchOnce: verifiedTarget !== undefined && verifiedTarget === prepared.target,
          matchKind: prepared.target?.matchKind ?? 'single',
        });
      } finally {
        if (key === streamingKey) this.buffers.delete(keyHash);
      }
      options.onStage?.('grant');
      storage = await storageState;
      options.onStage?.('storage');
    } catch (error) {
      // The admitted source never got its grant: its non-expiring watched claim would pin it.
      if (verifiedTarget) {
        const claimed = verifiedTarget;
        verifiedTarget = undefined;
        await dropClaim(claimed);
      }
      throw error;
    }
    if (verifiedTarget) watchOnce?.claimSettled(verifiedTarget, watchOwner);

    const playbackId = randomBytes(16).toString('hex');
    const journey = currentJourney();
    this.rememberSession(playbackId, {
      keyHash: this.hash(streamingKey),
      showSourceStats: options.showSourceStats,
      ...(options.dualSourceOffer && prepared.target?.matchKind === 'movie'
        ? { betterVideo: { target: prepared.target, preferences: { ...preferences, allowHevc } } }
        : {}),
      ...(journey ? { journey } : {}),
      sourceId: prepared.source.id,
      userId,
      sessionId: options.sessionId,
      expiresAt: expiresAt.getTime(),
      createdAt: Date.now(),
      playable,
      preferences: { ...preferences, allowHevc, decodesHevc },
      filePath: prepared.target?.filePath,
      ...(options.sourceId ? { chosenSource: true } : {}),
      ...(options.deferDownload ? { deferred: true } : {}),
      durationSeconds: delivery?.durationSeconds,
      samples: [],
      ...(awaitingRemux ? { awaitingRemux } : {}),
    });
    // The remux may have progressed while the session was set up, with no event left to hear.
    if (awaitingRemux) void this.recheckRemux(playbackId);
    if (options.deferDownload)
      void this.huntAudioAhead(playable, prepared.target ?? null, {
        ...preferences,
        allowHevc,
        decodesHevc,
      });
    else if (delivery && !pendingTarget) {
      this.huntAudio(playbackId, delivery);
      this.searchBetterVideo(playbackId, delivery);
    }
    if (pendingTarget) {
      this.deliverWhenProbed(pendingTarget, await withSkip(pendingTarget.source, preferences), {
        userId,
        sessionId: options.sessionId,
        playbackId,
        streamingKey,
      });
    }

    return {
      playbackId,
      streamingKey,
      streamUrl: this.streamUrl(streamingKey, delivery),
      delivery,
      ...(pendingTarget ? { deliveryPending: true } : {}),
      episodeMatchKind:
        prepared.target && prepared.target.matchKind !== 'movie'
          ? prepared.target.matchKind
          : undefined,
      ...(lastAttempt?.sourceId === prepared.source.id
        ? { sourceAttempt: { position: lastAttempt.position, total: lastAttempt.total } }
        : {}),
      source: {
        id: prepared.source.id,
        quality: prepared.source.quality,
        size: prepared.source.size,
        videoCodec: prepared.source.videoCodec,
        broadcasters: prepared.source.broadcasters ?? null,
        watchers: prepared.source.watchers ?? null,
      },
      preparation: {
        state:
          prepared.state === 'ready' ? 'warm' : prepared.state === 'warming' ? 'warming' : 'cold',
        ...(prepared.localStart ? { localStart: prepared.localStart } : {}),
        verifiedBytes: storage?.verifiedBytes ?? 0,
        allocatedBytes: storage?.allocatedBytes ?? 0,
      },
      expiresAt: expiresAt.toISOString(),
    };
  }

  /**
   * The viewer heard the combined track from `fromSourceId` in `language` out of sync, in their
   * playback `playbackId`. False when the playback isn't theirs or no such map plays.
   */
  async reportOutOfSync(
    userId: string,
    playbackId: string,
    fromSourceId: number,
    language: string
  ): Promise<boolean> {
    const live = this.liveSessions.get(playbackId);
    if (!live || live.userId !== userId || !live.filePath || !this.syncReports) return false;
    const outcome = await this.syncReports.report(
      { sourceId: live.sourceId, filePath: live.filePath, matchKind: 'movie' },
      fromSourceId,
      language
    );
    return outcome !== null;
  }

  /**
   * The viewer watches a movie in a language other than its original one and wants a better
   * picture looked for: search in the background, and switch them once one plays their audio
   * synced. Once per session.
   */
  private searchBetterVideo(playbackId: string, delivery: PlaybackDelivery): void {
    const live = this.liveSessions.get(playbackId);
    const wanted = live?.betterVideo;
    if (!this.betterVideo || !live || !wanted || live.retiring) return;
    live.betterVideo = undefined;
    const playing = delivery.audioTracks?.find(
      track => track.index === delivery.defaultAudioTrackIndex
    );
    if (!playing?.language || playing.synced) return;
    const current = () => this.liveSessions.get(playbackId) === live && !live.retiring;
    void this.betterVideo
      .search({
        key: `${wanted.target.source.id}:${wanted.target.filePath}:${streamLanguageCode(playing.language)}`,
        viewer: live.userId,
        playable: live.playable,
        b: wanted.target,
        language: playing.language,
        preferences: live.preferences,
        // Their last progress report, which the switch's new session resumes from too
        position: async () =>
          (await findResumeFraction(this.progress, live.userId, live.playable)) ??
          live.readFraction ??
          0,
        wanted: current,
      })
      .then(async found => {
        if (!found || !current()) return;
        const offer = found.native
          ? await this.nativeOffer(found.target, playing.language!, wanted.preferences)
          : await this.dualSourceOffer(wanted.target, delivery, wanted.preferences, found.target);
        if (!offer || !current()) return;
        for (const listener of this.deliveryListeners)
          listener({
            userId: live.userId,
            ...(live.sessionId ? { sessionId: live.sessionId } : {}),
            playbackId,
            update: { type: 'better-video', offer },
          });
      });
  }

  /**
   * A better picture that has this session's audio language itself: its own track in that
   * language, as this client's delivery of the file lists it. Never throws.
   */
  private async nativeOffer(
    target: PlaybackTarget,
    language: string,
    preferences: AudioPlaybackPreferences
  ): Promise<DualSourceOffer | null> {
    try {
      const code = streamLanguageCode(language);
      const delivery = await this.audioPlaybackService?.knownDelivery(target, preferences);
      const tracks = (delivery?.audioTracks ?? []).filter(
        track => !track.synced && streamLanguageCode(track.language ?? undefined) === code
      );
      const track = tracks.find(item => item.isDefault) ?? tracks[0];
      if (!track) return null;
      const probe = (await this.audioPlaybackService?.knownProbe(target)) ?? null;
      const quality = qualityLabel(probe, target.source);
      return {
        sourceId: target.source.id,
        filePath: target.filePath,
        audioTrackIndex: track.index,
        video: { quality, language: code },
        audio: { quality, language: code },
      };
    } catch (error) {
      logger.debug('PlaybackSessionService', 'No better-video offer', error);
      return null;
    }
  }

  /**
   * `a`, the better picture the search checked, playing this session's audio language synced:
   * only from a map from `a` itself (never another file's, which no one checked for this viewer),
   * and only when this client's delivery of `a` lists the synced track where the offer says.
   * Never throws.
   */
  private async dualSourceOffer(
    target: PlaybackTarget,
    delivery: PlaybackDelivery,
    preferences: AudioPlaybackPreferences,
    a: PlaybackTarget
  ): Promise<DualSourceOffer | null> {
    try {
      const playing = delivery.audioTracks?.find(
        track => track.index === delivery.defaultAudioTrackIndex
      );
      const offer = await this.dualSource?.offerFor(target, playing?.language ?? undefined, {
        sourceId: a.source.id,
        filePath: a.filePath,
      });
      if (!offer) return null;
      const better = await this.audioPlaybackService?.knownDelivery(
        {
          source: { id: offer.sourceId } as ContentSource,
          filePath: offer.filePath,
          matchKind: 'movie',
        },
        preferences
      );
      const track = better?.audioTracks?.find(item => item.index === offer.audioTrackIndex);
      return track?.synced ? offer : null;
    } catch (error) {
      logger.debug('PlaybackSessionService', 'No dual-source offer', error);
      return null;
    }
  }

  private rememberSession(playbackId: string, session: LiveSession): void {
    const now = Date.now();
    for (const [id, live] of this.liveSessions) if (live.expiresAt <= now) this.forget(id, live);
    this.liveSessions.set(playbackId, session);
    if (this.downloads && !this.healthTimer) {
      this.healthTimer = setInterval(() => {
        void this.checkHealth().catch(error =>
          logger.warn('PlaybackSessionService', 'Playback health check failed', error)
        );
      }, HEALTH_SAMPLE_MS);
      this.healthTimer.unref?.();
    }
  }

  private forget(playbackId: string, live: LiveSession): void {
    this.liveSessions.delete(playbackId);
    this.releaseHedge(live);
    this.endJourneySession(playbackId, live, 'expired');
  }

  /** Summarise a session's time on its source in its journey, which it no longer keeps open. */
  private endJourneySession(playbackId: string, live: LiveSession, reason: string): void {
    const journey = live.journey;
    if (!journey) return;
    live.journey = undefined;
    const observed = live.observed;
    journey.event('playback', {
      status: 'ended',
      reason,
      sourceId: live.sourceId,
      data: {
        durationMs: Date.now() - live.createdAt,
        proven: !!observed?.proven,
        ...(observed
          ? {
              samples: observed.samples,
              averageSpeed: observed.samples ? Math.round(observed.speedSum / observed.samples) : 0,
              maxPeers: observed.maxPeers,
              weakVerdicts: observed.weakVerdicts,
            }
          : {}),
      },
    });
    journey.sessionEnded(playbackId);
  }

  /**
   * Judge each watched source from what its viewers experience. A weak source gets a backup
   * warming in parallel; a failed one is reported, which moves its viewers to another source.
   */
  async checkHealth(now = Date.now()): Promise<void> {
    const downloads = this.downloads;
    if (!downloads || this.checkingHealth) return;
    this.checkingHealth = true;
    try {
      // Viewers of one file share its observations: ask media-load once per file each cycle. An
      // unresolved file path is its own lookup, never merged with a resolved file of the source.
      const files = new Map<string, { sourceId: number; filePath?: string; viewers: string[] }>();
      for (const [playbackId, live] of [...this.liveSessions]) {
        if (live.expiresAt <= now) {
          this.forget(playbackId, live);
          continue;
        }
        const key =
          live.filePath === undefined ? `${live.sourceId}` : `${live.sourceId}/${live.filePath}`;
        const file = files.get(key);
        if (file) file.viewers.push(playbackId);
        else
          files.set(key, {
            sourceId: live.sourceId,
            filePath: live.filePath,
            viewers: [playbackId],
          });
      }
      await forEachConcurrently([...files.values()], HEALTH_LOOKUP_CONCURRENCY, async file => {
        const includeTransfer = file.viewers.some(id => this.liveSessions.get(id)?.showSourceStats);
        const health = await downloads
          .getPlaybackHealth(file.sourceId, file.filePath, includeTransfer)
          .catch(error => {
            logger.debug(
              'PlaybackSessionService',
              `Could not sample source ${file.sourceId}`,
              error
            );
            return null;
          });
        // The lookup took time: a session that expired meanwhile is not judged.
        const answeredAt = Math.max(now, Date.now());
        for (const playbackId of file.viewers) {
          // Looked up while sessions changed: a session failed over, replaced or forgotten
          // meanwhile (or by a verdict just applied to another viewer) is no longer judged.
          const live = this.liveSessions.get(playbackId);
          if (
            !live ||
            live.expiresAt <= answeredAt ||
            live.sourceId !== file.sourceId ||
            live.filePath !== file.filePath
          )
            continue;
          try {
            if (live.showSourceStats) live.transfer = health?.transfer;
            if (health && !health.local) this.assessHealth(playbackId, live, health, now);
          } catch (error) {
            logger.warn('PlaybackSessionService', `Could not judge ${playbackId}`, error);
          }
        }
      });
    } finally {
      this.checkingHealth = false;
      if (!this.liveSessions.size && this.healthTimer) {
        clearInterval(this.healthTimer);
        this.healthTimer = undefined;
      }
    }
  }

  /** Judge one viewer's session from its file's health; startup, history and hedging stay its own. */
  private assessHealth(
    playbackId: string,
    live: LiveSession,
    health: PlaybackHealth,
    now: number
  ): void {
    if (health.networkProtected === false) {
      // Every source starves while the engine is fenced off: judge none, start over after.
      live.networkDown = true;
      live.samples = [];
      live.watchedSince = undefined;
      live.healthySince = undefined;
      live.provenSince = undefined;
      return;
    }
    if (live.networkDown) {
      live.networkDown = false;
      live.networkRestoredAt = now;
    }
    const startup = health.lastDeliveryAt === null || health.lastDeliveryAt < live.createdAt;
    // Before the stream opens, only a missing file list can be what the viewer waits on, and
    // only when the viewer pressed play: a deferred session downloads nothing until then.
    const watched =
      health.streaming ||
      (!live.deferred &&
        startup &&
        !health.hasMetadata &&
        now - live.createdAt < STARTUP_WINDOW_MS);
    if (!watched) {
      live.provenSince = undefined;
      return;
    }
    live.watchedSince ??= now;
    if (live.journey) {
      const observed = (live.observed ??= {
        samples: 0,
        speedSum: 0,
        maxPeers: 0,
        weakVerdicts: 0,
        streamSeen: false,
      });
      observed.samples++;
      observed.speedSum += health.downloadSpeed;
      observed.maxPeers = Math.max(observed.maxPeers, health.peers);
    }
    live.samples.push({ at: now, peers: health.peers, downloadSpeed: health.downloadSpeed });
    if (health.readFraction !== null) live.readFraction = health.readFraction;
    if (live.samples.length > SAMPLE_HISTORY) live.samples.shift();
    const blockedSince =
      health.blockedSince === null
        ? null
        : Math.max(health.blockedSince, live.networkRestoredAt ?? 0);
    const starvedSince = startup ? live.watchedSince : blockedSince;
    if (starvedSince === null) {
      live.healthySince ??= now;
      this.trackProvenPlay(live, health.lastDeliveryAt, now);
      if (live.hedge && now - live.healthySince >= HEDGE_RELEASE_MS) this.releaseHedge(live);
      return;
    }
    live.healthySince = undefined;
    live.provenSince = undefined;
    const verdict = assessSwarm({
      samples: live.samples,
      starvedForMs: now - starvedSince,
      requiredBytesPerSecond: this.requiredRate(live, health.fileLength),
      hedging: Boolean(live.hedge),
    });
    if (verdict !== 'healthy' && live.observed) live.observed.weakVerdicts++;
    if (verdict === 'failed' || (verdict === 'weak' && !live.hedge))
      live.journey?.event(verdict === 'failed' ? 'failover' : 'hedge', {
        status: verdict,
        reason: startup ? 'startup_starved' : 'stalled',
        sourceId: live.sourceId,
        data: {
          starvedForMs: now - starvedSince,
          peers: health.peers,
          downloadSpeed: health.downloadSpeed,
          requiredBytesPerSecond: Math.round(this.requiredRate(live, health.fileLength)),
          hasMetadata: health.hasMetadata,
        },
      });
    if (verdict === 'weak' && !live.hedge) this.startHedge(playbackId, live, health.readFraction);
    else if (verdict === 'failed' && this.sourceHealth) {
      // A failure is announced once while remembered: a session started on the source again (the
      // viewer chose it) would starve on, so it is moved here instead.
      const announced = this.sourceHealth.hasFailed(live.sourceId);
      this.sourceHealth.markFailed(live.sourceId);
      if (announced) this.failOver(live.sourceId);
    }
  }

  /**
   * Measure the unstarved stretch in elapsed time, up to the latest delivery, so a stalled reader
   * adds nothing and sparse samples or bursty reads do not slow the proof down.
   */
  private trackProvenPlay(live: LiveSession, lastDeliveryAt: number | null, now: number): void {
    if (lastDeliveryAt === null || now - lastDeliveryAt > PROVEN_PLAY_DELIVERY_MS) {
      live.provenSince = undefined;
      return;
    }
    live.provenSince ??= now;
    if (!live.provenRecorded && lastDeliveryAt - live.provenSince >= PROVEN_PLAY_MS)
      this.recordProvenPlay(live, now);
  }

  /**
   * Remember that the source streamed well, as a ranking boost for later selections. Best effort:
   * a failed write is logged and never reaches playback.
   */
  private recordProvenPlay(live: LiveSession, now: number): void {
    live.provenRecorded = true;
    if (!this.playedSources) return;
    Promise.resolve()
      .then(() => this.playedSources!.recordPlayed(live.sourceId, now))
      .catch(error =>
        logger.warn(
          'PlaybackSessionService',
          `Could not record source ${live.sourceId} as played`,
          error
        )
      );
  }

  private requiredRate(live: LiveSession, fileLength: number | null): number {
    if (!fileLength) return DEFAULT_REQUIRED_BYTES_PER_SECOND;
    return fileLength / (live.durationSeconds ?? DEFAULT_DURATION_SECONDS[live.playable.kind]);
  }

  /**
   * Warm the next-best source where the viewer is reading (`readFraction` of the file, 0 before
   * the first seek or read past the header) so a fail-over starts on warm data.
   */
  private startHedge(playbackId: string, live: LiveSession, readFraction: number | null): void {
    const downloads = this.downloads;
    if (!downloads) return;
    const hedge: NonNullable<LiveSession['hedge']> = { ownerKey: `hedge:${playbackId}` };
    live.hedge = hedge;
    void withJourney(live.journey, () =>
      this.preparation.prepare(live.playable, {
        through: 'warm',
        resolveOnly: true,
        avoidSourceIds: [live.sourceId],
        preferences: live.preferences,
        workClass: 'background',
        ownerKey: hedge.ownerKey,
      })
    )
      .then(async prepared => {
        if (!prepared.target || live.hedge !== hedge) return;
        await downloads.warmSource(
          prepared.target,
          downloads.getWarmupTargetBytes(),
          hedge.ownerKey,
          readFraction ?? 0
        );
        hedge.sourceId = prepared.target.source.id;
        logger.info(
          'PlaybackSessionService',
          `Source ${live.sourceId} is weak; warming source ${hedge.sourceId} as a backup`
        );
        // Released while it was starting: drop the claim it just made.
        if (live.hedge !== hedge) this.releaseClaim(hedge);
      })
      .catch(error =>
        logger.warn('PlaybackSessionService', `Backup for ${playbackId} could not start`, error)
      );
  }

  private releaseHedge(live: LiveSession): void {
    const hedge = live.hedge;
    live.hedge = undefined;
    if (hedge) this.releaseClaim(hedge);
  }

  private releaseClaim(hedge: NonNullable<LiveSession['hedge']>): void {
    if (hedge.sourceId === undefined) return;
    void this.downloads
      ?.releaseClaims(hedge.sourceId, hedge.ownerKey, 'warmup')
      .catch(error => logger.warn('PlaybackSessionService', 'Failed to release backup', error));
  }

  /** Whether one of the owner's live sessions plays the source. */
  private ownerPlays(sourceId: number, ownerKey: string): boolean {
    const now = Date.now();
    for (const live of this.liveSessions.values())
      if (
        live.expiresAt > now &&
        !live.retiring &&
        live.sourceId === sourceId &&
        this.watchOwnerKey(live.userId, live.playable) === ownerKey
      )
        return true;
    return false;
  }

  /**
   * Stop keeping a source this viewer was promoted to and no longer plays, so it does not take
   * room from the source played instead. Kept while another of their sessions still plays it.
   */
  private async releaseWatched(sourceId: number, ownerKey: string): Promise<boolean> {
    if (!this.downloads) return false;
    // An admission of theirs between its claim and its grant shares the claim too.
    if (this.ownerPlays(sourceId, ownerKey) || this.watchOnce?.ownerInFlight(sourceId, ownerKey))
      return false;
    try {
      await this.downloads.releaseClaims(sourceId, ownerKey, 'watched');
      return true;
    } catch (error) {
      logger.warn('PlaybackSessionService', `Failed to release source ${sourceId}`, error);
      return false;
    }
  }

  /**
   * A failed source will not recover quickly: move its viewers to a new session and source, and
   * stop keeping the failed source for them, so it stops downloading next to the replacement.
   */
  private failOver(sourceId: number): void {
    const now = Date.now();
    const released = new Set<string>();
    for (const [playbackId, live] of this.liveSessions) {
      if (live.sourceId !== sourceId) continue;
      // The backup's claim is kept: the new session most likely starts on it.
      this.liveSessions.delete(playbackId);
      // The session is gone before its viewer is told: its journey hears of the recreate here.
      const journey = live.journey;
      this.endJourneySession(playbackId, live, 'source_failed');
      const ownerKey = this.watchOwnerKey(live.userId, live.playable);
      if (!released.has(ownerKey)) {
        released.add(ownerKey);
        void this.downloads
          ?.releaseClaims(sourceId, ownerKey, 'watched')
          .catch(error =>
            logger.warn(
              'PlaybackSessionService',
              `Failed to release failed source ${sourceId}`,
              error
            )
          );
      }
      if (live.expiresAt <= now) continue;
      logger.warn('PlaybackSessionService', `Source ${sourceId} failed; recreating ${playbackId}`);
      journey?.event('recreate', { reason: 'source_failed', sourceId });
      for (const listener of this.deliveryListeners) {
        listener({
          userId: live.userId,
          sessionId: live.sessionId,
          playbackId,
          update: {
            type: 'recreate',
            reason: 'The source stopped delivering data.',
            sourceFailed: true,
          },
        });
      }
    }
  }

  /** Unexpired sessions: who watches which file of which source. */
  livePlaybacks(now = Date.now()): LivePlayback[] {
    const playbacks: LivePlayback[] = [];
    for (const [playbackId, live] of this.liveSessions)
      if (live.expiresAt > now)
        playbacks.push({
          playbackId,
          userId: live.userId,
          sessionId: live.sessionId,
          sourceId: live.sourceId,
          filePath: live.filePath,
          ...(live.transfer ? { transfer: live.transfer } : {}),
        });
    return playbacks;
  }

  /** Subscribe to the candidates tried while sessions are created; returns the unsubscribe. */
  onSourceAttempt(listener: (event: PlaybackSourceAttempt) => void): () => void {
    this.attemptListeners.add(listener);
    return () => this.attemptListeners.delete(listener);
  }

  /** Subscribe to the stages of streams being started; returns the unsubscribe function. */
  onStreamStage(listener: (event: PlaybackStreamStage) => void): () => void {
    this.stageListeners.add(listener);
    return () => this.stageListeners.delete(listener);
  }

  /**
   * A stream of the session was asked for (not its prefetch). A prepared next episode is watched
   * from now on, before its file is resolved: the wait for its file list is the viewer's, and
   * its startup counts from here.
   */
  noteStreamRequested(streamingKey: string): (() => void) | undefined {
    const keyHash = this.hash(streamingKey);
    for (const [playbackId, live] of this.liveSessions) {
      if (live.keyHash !== keyHash) continue;
      if (live.deferred) {
        live.deferred = false;
        live.createdAt = Date.now();
        // The next episode prepared ahead is played now: its journey starts here.
        const journey = this.journeys?.beginPlay(
          live.userId,
          live.playable,
          undefined,
          live.sessionId
        );
        if (journey) {
          live.journey = journey;
          journey.event('session', {
            status: 'created',
            reason: 'prepared_ahead',
            sourceId: live.sourceId,
          });
          journey.sessionCreated(playbackId, live.sourceId);
        }
      }
      const observed = live.journey
        ? (live.observed ??= {
            samples: 0,
            speedSum: 0,
            maxPeers: 0,
            weakVerdicts: 0,
            streamSeen: false,
          })
        : undefined;
      if (observed && !observed.streamSeen) {
        observed.streamSeen = true;
        live.journey!.streamOpened();
        live.journey!.event('stream', {
          status: 'opened',
          sourceId: live.sourceId,
          data: { sinceSessionMs: Date.now() - live.createdAt },
        });
      }
      if (!observed || observed.proven) return;
      // Only bytes from this grant count, including local files and remux segments.
      return () => {
        const journey = live.journey;
        if (!journey || observed.proven) return;
        const now = Date.now();
        if (observed.firstByteAt === undefined) {
          observed.firstByteAt = now;
          journey.firstByte(now);
          journey.event('stream', {
            status: 'first_byte',
            sourceId: live.sourceId,
            data: { waitedMs: now - live.createdAt },
          });
        }
        if (
          observed.lastByteAt === undefined ||
          now - observed.lastByteAt > PROVEN_PLAY_DELIVERY_MS
        )
          observed.deliveringSince = now;
        observed.lastByteAt = now;
        if (
          observed.deliveringSince !== undefined &&
          now - observed.deliveringSince >= PROVEN_PLAY_MS
        ) {
          observed.proven = true;
          journey.proven(live.sourceId);
          journey.event('proven', {
            sourceId: live.sourceId,
            data: { sinceSessionMs: now - live.createdAt },
          });
        }
      };
    }
  }

  /**
   * The file a session's stream resolved to: a session created before its file was known (a
   * season pack whose file list was still being fetched) learns it here.
   */
  noteStreamFile(streamingKey: string, filePath: string): void {
    const keyHash = this.hash(streamingKey);
    for (const live of this.liveSessions.values()) {
      if (live.keyHash !== keyHash) continue;
      live.filePath ??= filePath;
      return;
    }
  }

  /** Tell the viewer of the playback a streaming key belongs to where its stream is. */
  reportStreamStage(streamingKey: string, stage: AudioStreamStage): void {
    const keyHash = this.hash(streamingKey);
    for (const [playbackId, live] of this.liveSessions) {
      if (live.keyHash !== keyHash) continue;
      const event = { userId: live.userId, sessionId: live.sessionId, playbackId, stage };
      for (const listener of this.stageListeners) {
        try {
          listener(event);
        } catch (error) {
          logger.warn('PlaybackSessionService', 'Stream stage listener failed', error);
        }
      }
      return;
    }
  }

  /** Subscribe to background probe results; returns the unsubscribe function. */
  onDeliveryUpdate(listener: (event: PlaybackDeliveryUpdate) => void): () => void {
    this.deliveryListeners.add(listener);
    return () => this.deliveryListeners.delete(listener);
  }

  /**
   * The best source, after `avoid`, whose file is not known to need converted audio: probed and
   * playable as it is, or not probed yet. Only resolves files (no warming); `avoided` lists every
   * source ruled out, for the preparation that then plays the candidate. Null when none is found.
   */
  /**
   * Whether a file whose audio needs converting has a TV version this client plays, built or
   * being built: its source plays natively from it (now, or once built), so it is kept.
   */
  private async hasUsableRemux(
    target: PlaybackTarget | null | undefined,
    delivery: PlaybackDelivery | undefined,
    preferences: AudioPlaybackPreferences
  ): Promise<boolean> {
    if (!target || !preferences.playsRemux || !remuxReplaces(delivery)) return false;
    return (await this.remux?.usable(target, preferences).catch(() => false)) ?? false;
  }

  /**
   * Which conversion a delivery makes worth avoiding with another source: audio when the client
   * asks to avoid it, video when conversion is automatic (not `always`); null for neither.
   */
  private avoidedConversion(
    delivery: PlaybackDelivery | undefined,
    preferences: AudioPlaybackPreferences
  ): ConversionAvoided | null {
    if (delivery?.mode !== 'audio-transcode') return null;
    if (preferences.avoidAudioConversion) return 'any';
    return delivery.transcodeVideo &&
      this.audioPlaybackService?.videoConversionMode?.() !== 'always'
      ? 'video'
      : null;
  }

  private async conversionFreeCandidate(
    playable: PlayableRef,
    preferences: AudioPlaybackPreferences & PlaybackPreferences,
    avoid: readonly number[],
    workClass: 'background' | 'interactive',
    reference: ConversionReference
  ): Promise<{ sourceId: number; avoided: number[] } | null> {
    const found = await this.conversionFreeSearch(
      playable,
      preferences,
      avoid,
      workClass,
      reference
    );
    return found && 'sourceId' in found ? found : null;
  }

  /**
   * See `conversionFreeCandidate`; `incomplete` when the search could not finish (a lookup failed,
   * or the deadline passed), null when it finished without a source.
   */
  private async conversionFreeSearch(
    playable: PlayableRef,
    preferences: AudioPlaybackPreferences & PlaybackPreferences,
    avoid: readonly number[],
    workClass: 'background' | 'interactive',
    reference: ConversionReference
  ): Promise<ConversionFreeSearch> {
    const incomplete = { incomplete: true } as const;
    const avoided = [...avoid];
    try {
      const referenceSize = reference.target
        ? videoSize(await this.standInProbe(reference.target))
        : null;
      const deadline = Date.now() + STAND_IN_SEARCH_MS;
      const languages = viewerLanguages(preferences);
      for (let tries = 0; tries < MAX_CONVERSION_ALTERNATIVES; tries++) {
        const left = deadline - Date.now();
        if (left <= 0) return incomplete;
        // Bounded by the deadline too, should a lookup inside not heed the signal.
        const candidate = await beforeDeadline(
          this.preparation.prepare(playable, {
            through: 'warm',
            resolveOnly: true,
            avoidSourceIds: avoided,
            // Sources whose name already rules them out are not resolved at all.
            // The converted file's probed size, when known, is its quality ("1080p" at 704×480).
            acceptSource: source =>
              namedStandIn(source, reference.source, languages, referenceSize) &&
              (!reference.audioLanguage || likelyHasAudio(source, reference.audioLanguage)),
            // Ranked by what the client decodes: H.265 the server would convert is no stand-in.
            preferences: { ...preferences, decodesHevc: reference.decodesHevc },
            workClass,
            signal: AbortSignal.timeout(left),
          }),
          deadline
        ).catch(() => null);
        // The lookup failed or ran out of time; no source at all is a search that finished.
        if (!candidate) return incomplete;
        if (!candidate.source) return null;
        // Its file could not be resolved: the next source may still play as it is.
        if (!candidate.target) {
          avoided.push(candidate.source.id);
          continue;
        }
        // Compared by frame size, the candidate is probed first, unless that takes too long.
        let probe = await this.standInProbe(candidate.target);
        if (!probe && referenceSize)
          probe = await this.standInProbe(
            candidate.target,
            AbortSignal.timeout(Math.max(1, Math.min(STAND_IN_PROBE_MS, deadline - Date.now())))
          );
        // A file that cannot be delivered at all counts as needing conversion. Every lookup
        // waits only until the search's deadline: past it, the original source plays.
        const known = await beforeDeadline(
          this.audioPlaybackService?.knownDelivery(candidate.target, preferences),
          deadline
        ).catch(() => undefined);
        if (Date.now() >= deadline) return incomplete;
        const storage = await beforeDeadline(
          this.storage?.getStorageState(candidate.source.id),
          deadline
        ).catch(() => null);
        if (Date.now() >= deadline) return incomplete;
        const fits = standsIn({
          candidate: candidate.source,
          storage: storage ?? null,
          probed: known !== null,
          reference: reference.source,
          decodesHevc: reference.decodesHevc,
          viewerLanguages: languages,
          sizes: { candidate: videoSize(probe), reference: referenceSize },
        });
        if (
          fits &&
          (known === null ||
            known?.mode === 'direct' ||
            (reference.avoid === 'video' && !!known && !known.transcodeVideo) ||
            (await beforeDeadline(
              this.hasUsableRemux(candidate.target, known, preferences),
              deadline
            ).catch(() => false)))
        )
          return Date.now() < deadline ? { sourceId: candidate.source.id, avoided } : incomplete;
        avoided.push(candidate.source.id);
      }
    } catch (error) {
      logger.warn(
        'PlaybackSessionService',
        'Looking for a source without conversion failed',
        error
      );
      return incomplete;
    }
    return null;
  }

  /**
   * A file's probe for comparing stand-ins: the known one, or with `signal` a new probe; null
   * when unknown or when probing fails or takes too long.
   */
  private async standInProbe(
    target: PlaybackTarget,
    signal?: AbortSignal
  ): Promise<ProbeResult | null> {
    try {
      const playback = this.audioPlaybackService;
      if (!playback) return null;
      return signal ? await playback.probeFile(target, signal) : await playback.knownProbe(target);
    } catch {
      return null;
    }
  }

  /**
   * The playing file has no audio in the viewer's chosen language (its tracks name others): look
   * for a source that has it while the viewer watches, and offer it once found. A source the viewer
   * chose plays as chosen; files whose tracks are untagged may hold the language, and are kept.
   */
  private huntAudio(playbackId: string, delivery: PlaybackDelivery): void {
    const live = this.liveSessions.get(playbackId);
    const language = live?.preferences.audioLanguage;
    if (!this.audioHunt || !live || !language || live.chosenSource || live.retiring) return;
    const tracks = delivery.audioTracks ?? [];
    const playing = probedLanguages({
      streams: tracks.map(track => ({
        codec_type: 'audio',
        tags: { language: track.language ?? undefined, title: track.title ?? undefined },
      })),
    }).audio;
    if (audioVerdict(playing, language) !== 'lacks') return;
    const current = () => this.liveSessions.get(playbackId) === live && !live.retiring;
    void this.audioHunt
      .hunt({
        key: this.huntKey(live.playable, live.preferences, language),
        playable: live.playable,
        preferences: { ...live.preferences, audioLanguage: language },
        exclude: [live.sourceId],
        budget: PLAYING_HUNT,
        wanted: current,
      })
      .then(source => {
        if (!source || source.id === live.sourceId || !current()) return;
        for (const listener of this.deliveryListeners)
          listener({
            userId: live.userId,
            ...(live.sessionId ? { sessionId: live.sessionId } : {}),
            playbackId,
            update: { type: 'audio-found', sourceId: source.id, language },
          });
      });
  }

  /**
   * A playable prepared ahead (the next episode) whose file isn't known to have the viewer's
   * audio language: look for one that has it in the background. What is found is stored, so the
   * playable's next session (and its download) ranks that source first.
   */
  private async huntAudioAhead(
    playable: PlayableRef,
    target: PlaybackTarget | null,
    preferences: PlaybackPreferences
  ): Promise<void> {
    const language = preferences.audioLanguage;
    if (!this.audioHunt || !language || !target) return;
    // The prepared file's own probe decides: a season pack's languages (`audioLangProbed`) merge
    // every episode's, so another episode's track would hide this one lacking it
    const known = await this.audioPlaybackService?.knownProbe(target).catch(() => null);
    if (known && audioVerdict(probedLanguages(known).audio, language) === 'has') return;
    void this.audioHunt.hunt({
      key: this.huntKey(playable, preferences, language),
      playable,
      preferences: { ...preferences, audioLanguage: language },
      budget: PRELOAD_HUNT,
    });
  }

  /**
   * Hunts are shared by playable and language, and by what the hunt may pick: a session that
   * can't play H.265 must not be offered one found for a session that can.
   */
  private huntKey(playable: PlayableRef, preferences: PlaybackPreferences, language: string) {
    return `${this.playableKey(playable)}:${language}:${preferences.allowHevc ? 'hevc' : 'avc'}`;
  }

  private deliverWhenProbed(
    target: PlaybackTarget,
    preferences: AudioPlaybackPreferences,
    session: { userId: string; sessionId?: string; playbackId: string; streamingKey: string },
    attempt = 0
  ): void {
    const { streamingKey, ...address } = session;
    const emit = (update: PlaybackDeliveryUpdate['update']) => {
      for (const listener of this.deliveryListeners) listener({ ...address, update });
    };
    void this.audioPlaybackService
      ?.inspect(target, preferences)
      .then(async delivery => {
        const live = this.liveSessions.get(address.playbackId);
        if (live) live.durationSeconds = delivery.durationSeconds;
        const avoid = this.avoidedConversion(delivery, preferences);
        if (
          avoid &&
          live &&
          !live.chosenSource &&
          !(await this.hasUsableRemux(target, delivery, preferences))
        ) {
          // The new session prefers a source that plays as it is (see create); this one's probe
          // is now stored, so it is not picked again unless nothing else plays.
          const alternative = await this.conversionFreeCandidate(
            live.playable,
            live.preferences,
            [target.source.id],
            'background',
            {
              source: target.source,
              avoid,
              decodesHevc: live.preferences.decodesHevc ?? false,
              target,
            }
          );
          if (alternative && this.liveSessions.get(address.playbackId) === live) {
            const what = avoid === 'video' ? 'video' : 'audio';
            logger.info(
              'PlaybackSessionService',
              `Source ${target.source.id} needs ${what} conversion; moving ${address.playbackId} to source ${alternative.sourceId}`
            );
            live.retiring = true;
            emit({ type: 'recreate', reason: `The source needs ${what} conversion.` });
            return;
          }
        }
        if (remuxReplaces(delivery) && preferences.playsRemux && live) {
          const requested = await this.remux?.request(target, 'watching');
          const fits = !!requested && remuxFits(requested, preferences);
          // Ready from where the viewer resumes, as the new session checks it.
          const ready = requested && fits && (await this.remuxReadyFor(live, requested.status));
          // The session ended or was replaced while the remux was asked for: nothing to update.
          if (this.liveSessions.get(address.playbackId) !== live || live.expiresAt <= Date.now())
            return;
          if (ready) {
            emit({ type: 'recreate', reason: 'A TV version of this file is ready.' });
            return;
          }
          if (fits) live.awaitingRemux = true;
        }
        emit({ type: 'delivery', delivery, streamUrl: this.streamUrl(streamingKey, delivery) });
        this.huntAudio(address.playbackId, delivery);
        this.searchBetterVideo(address.playbackId, delivery);
        // A remux event heard before the session was waiting for it was dropped: ask again.
        if (live?.awaitingRemux) void this.recheckRemux(address.playbackId);
      })
      .catch(error => {
        if (error instanceof AudioConversionRequiredError) {
          logger.warn('PlaybackSessionService', `Source ${target.source.id}: ${error.message}`);
          emit({ type: 'recreate', reason: error.message });
          return;
        }
        // A source just switched to can fail its first reads: inspect again while it plays.
        const retryIn = INSPECTION_RETRY_DELAYS_MS[attempt];
        const live = this.liveSessions.get(address.playbackId);
        const permanent = error instanceof AudioPlaybackError && error.status === 422;
        if (!permanent && retryIn !== undefined && live && live.expiresAt > Date.now()) {
          logger.warn(
            'PlaybackSessionService',
            `Audio inspection failed; retrying in ${retryIn / 1000}s`,
            error
          );
          setTimeout(() => {
            if (this.liveSessions.get(address.playbackId) === live)
              this.deliverWhenProbed(target, preferences, session, attempt + 1);
          }, retryIn).unref();
          return;
        }
        logger.warn(
          'PlaybackSessionService',
          'Audio inspection failed; keeping direct delivery',
          error
        );
        // The client holds a direct-stream failure until the delivery is known: settle it. The
        // file is probed again in the background; the session hears of it then.
        if (live && this.liveSessions.get(address.playbackId) === live) {
          live.unprobed = { target, preferences, session };
          emit({ type: 'unprobed' });
        }
      });
  }

  private streamUrl(streamingKey: string, delivery?: PlaybackDelivery): string {
    const suffix =
      delivery?.mode === 'audio-transcode'
        ? '/audio'
        : delivery?.mode === 'remux'
          ? '/remux/index.m3u8'
          : '';
    return `/api/stream/${streamingKey}${suffix}`;
  }

  /**
   * A file's remux progressed: viewers converting its audio move to it with a new session once it
   * plays from where they are (their saved progress, which the new session resumes from too).
   */
  private remuxChanged(status: RemuxStatus): void {
    const now = Date.now();
    for (const [playbackId, live] of this.liveSessions) {
      if (!live.awaitingRemux || live.expiresAt <= now) continue;
      if (live.sourceId !== status.sourceId || live.filePath !== status.filePath) continue;
      this.checkRemux(playbackId, live, status);
    }
  }

  /** Check a waiting session's remux as it is now. */
  private async recheckRemux(playbackId: string): Promise<void> {
    const live = this.liveSessions.get(playbackId);
    if (!live?.awaitingRemux || !live.filePath) return;
    const status = await this.remux?.status(live.sourceId, live.filePath).catch(() => null);
    if (status && (status.state === 'running' || status.state === 'complete'))
      this.checkRemux(playbackId, live, status);
  }

  /** Events were lost (media-load reconnected): ask for the remux of every waiting session. */
  private async resyncRemuxes(): Promise<void> {
    const now = Date.now();
    for (const [playbackId, live] of this.liveSessions) {
      if (!live.awaitingRemux || live.expiresAt <= now) continue;
      await this.recheckRemux(playbackId);
    }
  }

  /**
   * Move a session to its remux if it plays from where the viewer is. One check at a time per
   * session: a status heard meanwhile (its completion, say) is checked once the current one ends.
   */
  private checkRemux(playbackId: string, live: LiveSession, status: RemuxStatus): void {
    if (this.checkingRemux.has(playbackId)) {
      this.nextRemuxStatus.set(playbackId, status);
      return;
    }
    this.checkingRemux.add(playbackId);
    void this.remuxReadyFor(live, status)
      .then(ready => {
        // Still the same, unexpired session: it may have been replaced or forgotten meanwhile.
        if (
          !ready ||
          !live.awaitingRemux ||
          this.liveSessions.get(playbackId) !== live ||
          live.expiresAt <= Date.now()
        )
          return;
        live.awaitingRemux = false;
        logger.info(
          'PlaybackSessionService',
          `TV remux of source ${status.sourceId} is ${status.state === 'complete' ? 'ready' : 'ahead of the viewer'}; recreating ${playbackId}`
        );
        for (const listener of this.deliveryListeners)
          listener({
            userId: live.userId,
            sessionId: live.sessionId,
            playbackId,
            update: { type: 'recreate', reason: 'A TV version of this file is ready.' },
          });
      })
      .catch(error => logger.debug('PlaybackSessionService', 'Could not check the TV remux', error))
      .finally(() => {
        this.checkingRemux.delete(playbackId);
        const next = this.nextRemuxStatus.get(playbackId);
        this.nextRemuxStatus.delete(playbackId);
        if (next && live.awaitingRemux && this.liveSessions.get(playbackId) === live)
          this.checkRemux(playbackId, live, next);
      });
  }

  private async remuxReadyFor(live: LiveSession, status: RemuxStatus): Promise<boolean> {
    if (status.state === 'complete') return true;
    const fraction = await findResumeFraction(this.progress, live.userId, live.playable);
    return remuxPlayable(status, (fraction ?? 0) * status.durationSeconds);
  }

  /**
   * Remember the source a viewer's next episode started downloading on (see `create`), and the
   * preferences the prefetch found it plays with without conversion (or with nothing better).
   */
  notePrefetched(
    userId: string,
    playableKey: string,
    sourceId: number,
    audioLanguage?: string,
    settledFor?: AudioPlaybackPreferences & PlaybackPreferences
  ): void {
    const now = Date.now();
    for (const [key, entry] of this.prefetchedSources)
      if (entry.expiresAt <= now) this.prefetchedSources.delete(key);
    this.prefetchedSources.set(`${userId}:${playableKey}`, {
      sourceId,
      expiresAt: now + this.ttlMs,
      ...(audioLanguage !== undefined ? { audioLanguage } : {}),
      ...(settledFor ? { settledFor } : {}),
    });
  }

  private prefetchedSource(
    userId: string,
    playable: PlayableRef,
    avoid: readonly number[],
    audioLanguage?: string
  ): PrefetchedSource | undefined {
    const entry = this.prefetchedSources.get(`${userId}:${this.playableKey(playable)}`);
    if (
      !entry ||
      entry.audioLanguage !== audioLanguage ||
      entry.expiresAt <= Date.now() ||
      avoid.includes(entry.sourceId)
    )
      return;
    return entry;
  }

  /**
   * For a file prepared ahead (the next episode), the source `create` would play instead to
   * avoid converting it; null when it plays as it is, its streams are unknown, or nothing stands
   * in; `incomplete` when the search could not finish, so it is made again (by the session, or a
   * later prefetch). Run while it downloads, so the session started on it skips that search.
   */
  async conversionFreeAhead(
    playable: PlayableRef,
    target: PlaybackTarget,
    preferences: AudioPlaybackPreferences & PlaybackPreferences
  ): Promise<ConversionFreeSearch> {
    if (!this.audioPlaybackService) return null;
    const delivery = await this.audioPlaybackService
      .knownDelivery(target, preferences)
      .catch(() => undefined);
    if (delivery === undefined) return { incomplete: true };
    const avoid = delivery && this.avoidedConversion(delivery, preferences);
    if (!avoid || (await this.hasUsableRemux(target, delivery, preferences))) return null;
    return this.conversionFreeSearch(playable, preferences, [target.source.id], 'background', {
      source: target.source,
      avoid,
      decodesHevc: preferences.decodesHevc === true,
      target,
    });
  }

  /**
   * The stream a viewer is watching under a streaming key (not a prepared next episode), with
   * what it plays and how, while it lives.
   */
  liveStream(streamingKey: string): LiveStream | null {
    const keyHash = this.hash(streamingKey);
    const now = Date.now();
    for (const [playbackId, live] of this.liveSessions) {
      if (live.keyHash !== keyHash || live.deferred || live.expiresAt <= now) continue;
      return {
        playbackId,
        userId: live.userId,
        ...(live.sessionId ? { sessionId: live.sessionId } : {}),
        playable: live.playable,
        preferences: live.preferences,
        sourceId: live.sourceId,
        ...(live.filePath !== undefined ? { filePath: live.filePath } : {}),
        ...(live.journey ? { journey: live.journey } : {}),
      };
    }
    return null;
  }

  /** The source a viewer's prepared (deferred) session of a playable was given, while it lives. */
  preparedSourceFor(userId: string, playable: PlayableRef): number | undefined {
    const key = this.playableKey(playable);
    const now = Date.now();
    let latest: LiveSession | undefined;
    for (const live of this.liveSessions.values())
      if (
        live.deferred &&
        live.userId === userId &&
        live.expiresAt > now &&
        this.playableKey(live.playable) === key &&
        (!latest || live.createdAt > latest.createdAt)
      )
        latest = live;
    return latest?.sourceId;
  }

  async verify(streamingKey: string): Promise<PlaybackGrant | null> {
    return this.grants.findActiveByHash(this.hash(streamingKey));
  }

  private hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  /** Owner of the `watched` claim that keeps a viewer's source downloading. */
  private watchOwnerKey(userId: string, playable: PlayableRef): string {
    return `user:${userId}:${this.playableKey(playable)}`;
  }

  private playableKey(playable: PlayableRef): string {
    if (playable.kind === 'movie') return `m:${playable.mediaId}`;
    return `e:${playable.showMediaId}:${playable.seasonNumber}:${playable.episodeNumber}`;
  }
}

/**
 * Whether a remux can be played instead of converting: the client decodes its codecs and, given a
 * start, it is built far enough past it.
 */
function remuxFits(
  request: RemuxRequest,
  preferences: AudioPlaybackPreferences,
  startSeconds?: number
): boolean {
  if (!codecsPlayable(remuxCodecs(request.plan, request.probe), preferences)) return false;
  return startSeconds === undefined || remuxPlayable(request.status, startSeconds);
}

/** The first video stream's frame size, from a probe. */
function videoSize(probe: ProbeResult | null | undefined): VideoSize | null {
  const video = probe?.streams?.find(stream => stream.codec_type === 'video');
  return video ? { width: video.width, height: video.height } : null;
}

/** Whether two resolved targets are the same file on the same source. */
function sameTarget(
  left: PlaybackTarget | null | undefined,
  right: PlaybackTarget | null | undefined
): boolean {
  if (left == null || right == null) return false;
  return left.source.id === right.source.id && left.filePath === right.filePath;
}

/** `promise`, or a rejection once `deadline` (a time) has passed. */
function beforeDeadline<T>(promise: Promise<T> | T, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Stand-in search deadline passed')),
      Math.max(0, deadline - Date.now())
    );
  });
  return Promise.race([Promise.resolve(promise), expired]).finally(() => clearTimeout(timer));
}

/** Run `run` over `items`, at most `limit` at a time, until all have finished. */
async function forEachConcurrently<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await run(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
