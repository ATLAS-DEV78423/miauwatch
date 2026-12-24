import { nextPreloadSequence } from '@features/preload/lib/intent-client';
import type {
  BetterVideoOffer,
  CreatePlaybackSessionResponse,
  ProgressRequest,
  SearchClientMessage,
  SearchServerMessage,
} from '@miauwatch/backend';
import type { ArtworkUpdate, MediaRef } from '@miauwatch/service-contracts/catalog/v1';
import { getTvAccessToken } from '@shared/api/tv-auth';
import { API_URL, builtForTizen } from '@shared/config/constants';
import { z } from 'zod';

const artworkStatusSchema = z.enum(['pending', 'ready', 'failed']);
/** Shape check for pushed artwork updates (the realtime connection is an untrusted edge). */
const artworkUpdateSchema = z.object({
  mediaType: z.enum(['movie', 'tv']),
  mediaId: z.number().int().positive(),
  backdrop: z.string(),
  logo: z.string(),
  heroLogo: z.string(),
  artworkRevision: z.number().int().nonnegative(),
  cardLogoStatus: artworkStatusSchema,
  heroLogoStatus: artworkStatusSchema,
}) satisfies z.ZodType<ArtworkUpdate>;

/** The origin a pushed stream may come from: the backend's, resolved for relative API paths. */
function backendApiUrl(): URL | null {
  if (typeof window === 'undefined') return null;
  try {
    return new URL(API_URL, window.location.href);
  } catch {
    return null;
  }
}

const backendStreamUrlSchema = z.string().refine(value => {
  const api = backendApiUrl();
  if (!api) return false;
  try {
    const url = new URL(value, api);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === api.origin;
  } catch {
    return false;
  }
});

const playbackTrackSchema = z.object({
  index: z.number().int(),
  language: z.string().nullable(),
  title: z.string().nullable(),
  codec: z.string().nullable(),
  channels: z.number().nullable(),
  isDefault: z.boolean(),
  copyAudio: z.boolean().optional(),
  canPlayDirect: z.boolean().optional(),
  mimeType: z.string().optional(),
  synced: z.boolean().optional(),
  syncedFrom: z.number().int().optional(),
});

const playbackDeliveryDetailsSchema = z.object({
  mode: z.enum(['audio-transcode', 'direct', 'remux']),
  transcodeVideo: z.boolean().optional(),
  videoCodec: z.enum(['h264', 'hevc']).optional(),
  audioCodec: z.string().nullable(),
  durationSeconds: z.number().finite().nonnegative(),
  creditsStartSeconds: z.number().optional(),
  creditsEndSeconds: z.number().optional(),
  introStartSeconds: z.number().optional(),
  introEndSeconds: z.number().optional(),
  mimeType: z.string(),
  audioTracks: z.array(playbackTrackSchema).optional(),
  defaultAudioTrackIndex: z.number().int().optional(),
}) satisfies z.ZodType<NonNullable<CreatePlaybackSessionResponse['delivery']>>;

const betterVideoOfferSchema = z.object({
  sourceId: z.number().int(),
  filePath: z.string(),
  audioTrackIndex: z.number().int(),
  video: z.object({ quality: z.string().nullable(), language: z.string().nullable() }),
  audio: z.object({ quality: z.string().nullable(), language: z.string() }),
}) satisfies z.ZodType<BetterVideoOffer>;

const playbackDeliveryFrameSchema = z.object({
  type: z.literal('playback-delivery'),
  playbackId: z.string().min(1),
  update: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('delivery'),
      delivery: playbackDeliveryDetailsSchema,
      streamUrl: backendStreamUrlSchema,
    }),
    z.object({
      type: z.literal('recreate'),
      reason: z.string(),
      sourceFailed: z.boolean().optional(),
    }),
    z.object({ type: z.literal('unprobed') }),
    z.object({
      type: z.literal('audio-found'),
      sourceId: z.number().int(),
      language: z.string().min(1),
    }),
    z.object({ type: z.literal('better-video'), offer: betterVideoOfferSchema }),
  ]),
});

const searchResultSchema = z.object({
  _type: z.enum(['movie', 'tvshow']),
  mediaId: z.number().int(),
  title: z.string(),
  overview: z.string(),
  poster: z.string(),
  backdrop: z.string(),
  releaseDate: z.string(),
  rating: z.number(),
});

const searchDetailSchema = z.object({
  _type: z.enum(['movie', 'tvshow']),
  mediaId: z.number().int(),
  runtime: z.number().optional(),
  seasonCount: z.number().optional(),
  logo: z.string().optional(),
});

const searchGenreSchema = z.object({ key: z.string(), name: z.string() });

const searchRecentSchema = z.object({
  kind: z.enum(['genre', 'query']),
  query: z.string(),
  label: z.string(),
  searchedAt: z.string(),
});

const searchErrorSchema = z
  .object({
    success: z.literal(false),
    status: z.number(),
    code: z.string(),
    error: z.string(),
    message: z.string(),
    errorId: z.string(),
  })
  // Optional explanations are rendered as-is; keep them rather than strip them.
  .passthrough();

const searchServerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('search-results'),
    requestId: z.number(),
    page: z.number(),
    totalPages: z.number(),
    totalResults: z.number(),
    results: z.array(searchResultSchema),
  }),
  z.object({
    type: z.literal('search-details'),
    requestId: z.number(),
    items: z.array(searchDetailSchema),
  }),
  z.object({
    type: z.literal('search-error'),
    requestId: z.number(),
    message: z.enum(['rate-limited', 'search-failed']),
    error: searchErrorSchema.optional(),
  }),
  z.object({
    type: z.literal('search-genres'),
    items: z.array(searchGenreSchema),
    language: z.string().optional(),
  }),
  z.object({
    type: z.literal('search-recents'),
    items: z.array(searchRecentSchema),
    language: z.string().optional(),
  }),
]) satisfies z.ZodType<SearchServerMessage>;

const MAP_COALESCE_MS = 50;
const ARTWORK_BATCH_SIZE = 50;
const MAX_ARTWORK_SUBSCRIPTIONS = 5_000;

/**
 * A player diagnostic logged by the backend: a stall-watchdog playhead move (to diagnose jumpy
 * playback), or a stream the player rejected (`media-error`, at `from`, with what it said).
 */
export interface PlayerEventMessage {
  playbackId?: string;
  kind: 'gap-jump' | 'stall-seek' | 'frozen-seek' | 'media-error';
  from: number;
  to: number;
  buffered: Array<[number, number]>;
  decodedFrames?: number;
  detail?: string;
}

export type RealtimeMediaRef =
  | { kind: 'movie'; mediaId: number }
  | { kind: 'show'; mediaId: number }
  | { kind: 'episode'; showMediaId: number; seasonNumber: number; episodeNumber: number };

export type RealtimeStatusMessage =
  | {
      type: 'source-status';
      mediaId: number;
      media: RealtimeMediaRef;
      status: string;
      sourceId: number | null;
      quality: string | null;
      source: string | null;
      focusSequence: number;
    }
  | {
      type: 'warmup';
      mediaId: number;
      media: RealtimeMediaRef;
      playable: RealtimeMediaRef;
      status: string;
      loaded: number | null;
      verifiedBytes: number | null;
      targetBytes: number | null;
      statusDescription: string;
      focusSequence: number;
    };

export type RealtimeSourceAvailability = 'available' | 'pending' | 'unavailable';

/**
 * Source news for a movie or episode: which candidate a starting playback is trying, or
 * whether any real source is left (`unavailable` once every one proved fake).
 */
export type RealtimeSourceMessage =
  | {
      type: 'source-attempt';
      playable: RealtimeMediaRef;
      position: number;
      total: number;
    }
  | {
      type: 'source-availability';
      playable: RealtimeMediaRef;
      mediaId: number;
      availability: RealtimeSourceAvailability;
    };

/** A playback's background probe result: switch delivery, or start a new session. */
export interface RealtimePlaybackDelivery {
  type: 'playback-delivery';
  playbackId: string;
  update:
    | {
        type: 'delivery';
        delivery: NonNullable<CreatePlaybackSessionResponse['delivery']>;
        streamUrl: string;
      }
    /** `sourceFailed`: the session's source stopped delivering data; don't ask for it again. */
    | { type: 'recreate'; reason: string; sourceFailed?: boolean }
    /** The probe gave up: the direct stream stands. */
    | { type: 'unprobed' }
    /** Another source has audio in the viewer's language, which this one lacks. */
    | { type: 'audio-found'; sourceId: number; language: string }
    /** A better picture with this audio synced became playable while the session plays. */
    | { type: 'better-video'; offer: BetterVideoOffer };
}

/** Downloaded stretches of a playback's file, `[start, end)` in thousandths of the file. */
export interface RealtimePlaybackPieces {
  type: 'playback-pieces';
  playbackId: string;
  ranges: Array<[number, number]>;
  /** How fast the playback's source moves data (bytes per second, 5-second averages). */
  transfer?: RealtimePlaybackTransfer;
}

export interface RealtimePlaybackTransfer {
  seeders?: number;
  leechers?: number;
  downloadSpeed: number;
  uploadSpeed: number;
  peers: number;
}

/**
 * Where a playback's converted stream is while its player waits for it: `downloading` the file's
 * bytes at the requested position, `converting` them, or `ready` with its first media sent.
 */
export interface RealtimePlaybackStage {
  type: 'playback-stage';
  playbackId: string;
  stage: 'downloading' | 'converting' | 'ready';
}

/**
 * Whether the server's media engine can reach peers. While it can't (its VPN is down), only
 * what is already downloaded plays.
 */
export interface RealtimeServerNetwork {
  type: 'server-network';
  protected: boolean;
}

export interface RealtimeFocus {
  type: 'focus';
  preferences?: import('@features/preload/api/preload.api').PreloadPreferences;
  subtitleLanguage?: string;
  clientSequence: number;
  navigationRevision: number;
  view: 'browse' | 'details' | 'player';
  media: RealtimeMediaRef | null;
}

export interface RealtimeMap {
  type: 'map';
  clientSequence: number;
  navigationRevision: number;
  center: [number, number] | null;
  mediaIds: Array<Array<RealtimeMediaRef | null>>;
  visible?: Array<[number, number]>;
}

function socketUrl(): string {
  const url = new URL(API_URL, window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = url.pathname.replace(/\/+$/, '');
  url.pathname =
    basePath === '/api' || basePath.endsWith('/api')
      ? `${basePath}/realtime`
      : `${basePath}/api/realtime`;
  url.search = '';
  return url.toString();
}

/** One reconnecting socket per authenticated browser tab. Playback progress also uses this channel. */
export class RealtimeClient {
  private socket: WebSocket | null = null;
  private stopped = false;
  private retryTimer: number | null = null;
  private retryMs = 500;
  private visible = true;
  private ready = false;
  private latestFocus: RealtimeFocus | null = null;
  private latestMap: RealtimeMap | null = null;
  private heartbeatTimer: number | null = null;
  private mapTimer: number | null = null;
  private artworkRefs = new Map<string, MediaRef>();
  private sentArtworkRefs = new Map<string, MediaRef>();
  /** Search messages waiting for the socket, at most one per message type. */
  private pendingSearch = new Map<SearchClientMessage['type'], SearchClientMessage>();
  /** The search to replay after a reconnect, since its answer may have been lost. */
  private latestSearch: Extract<SearchClientMessage, { type: 'search' }> | null = null;

  constructor(
    private readonly session: string,
    private readonly clientId: string,
    private readonly onStatus: (message: RealtimeStatusMessage) => void,
    private readonly onConnectionChange?: (ready: boolean) => void,
    private readonly onArtworkUpdate?: (update: ArtworkUpdate) => void,
    private readonly onPlaybackDelivery?: (message: RealtimePlaybackDelivery) => void,
    private readonly onSearch?: (message: SearchServerMessage) => void,
    private readonly onSource?: (message: RealtimeSourceMessage) => void,
    private readonly onPlaybackPieces?: (message: RealtimePlaybackPieces) => void,
    private readonly onPlaybackStage?: (message: RealtimePlaybackStage) => void,
    private readonly onServerNetwork?: (message: RealtimeServerNetwork) => void
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
    this.heartbeatTimer = window.setInterval(() => this.heartbeat(), 5_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer);
    if (this.mapTimer !== null) window.clearTimeout(this.mapTimer);
    this.retryTimer = null;
    this.heartbeatTimer = null;
    this.mapTimer = null;
    this.ready = false;
    this.onConnectionChange?.(false);
    this.socket?.close(1000, 'Client stopped');
    this.socket = null;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) {
      // A hidden tab releases its lease. Give the resumed interest fresh
      // sequence numbers so the gateway accepts it as a new lease.
      if (this.latestFocus) {
        this.latestFocus = { ...this.latestFocus, clientSequence: nextPreloadSequence() };
      }
      if (this.latestMap) {
        this.latestMap = { ...this.latestMap, clientSequence: nextPreloadSequence() };
      }
      this.sendLatest();
      this.syncArtworkRefs();
      this.heartbeat();
    } else {
      this.heartbeat();
    }
  }

  publishFocus(input: Omit<RealtimeFocus, 'type' | 'clientSequence'>): void {
    this.latestFocus = {
      type: 'focus',
      clientSequence: nextPreloadSequence(),
      ...input,
    };
    this.sendFocus();
  }

  publishMap(input: Omit<RealtimeMap, 'type' | 'clientSequence'>): void {
    this.latestMap = {
      type: 'map',
      clientSequence: nextPreloadSequence(),
      ...input,
    };
    if (this.mapTimer === null) {
      this.mapTimer = window.setTimeout(() => {
        this.mapTimer = null;
        this.sendMap();
      }, MAP_COALESCE_MS);
    }
  }

  /** Replace the media identities retained by loaded list and detail caches. */
  setArtworkSubscriptions(refs: MediaRef[]): void {
    const next = new Map<string, MediaRef>();
    for (const ref of refs.slice(0, MAX_ARTWORK_SUBSCRIPTIONS)) {
      next.set(`${ref.mediaType}:${ref.mediaId}`, ref);
    }
    this.artworkRefs = next;
    this.syncArtworkRefs();
  }

  /** Send a search request; messages sent while disconnected go out once the socket is ready. */
  sendSearch(message: SearchClientMessage): void {
    // Replays must not record the search as a recent again.
    if (message.type === 'search') this.latestSearch = { ...message, commit: false };
    if (this.ready && this.socket) {
      this.socket.send(JSON.stringify(message));
      return;
    }
    this.pendingSearch.set(message.type, message);
  }

  /** Report a player diagnostic for the backend log; dropped while disconnected. */
  publishPlayerEvent(event: PlayerEventMessage): void {
    if (!this.ready || !this.socket) return;
    try {
      this.socket.send(JSON.stringify({ type: 'player-event', ...event }));
    } catch {
      // Diagnostics are best effort.
    }
  }

  /** Send durable playback progress through the authenticated socket when it is available. */
  publishProgress(progress: ProgressRequest): boolean {
    if (!this.ready || !this.socket || !this.visible) return false;
    try {
      this.socket.send(
        JSON.stringify({
          type: 'progress',
          clientSequence: nextPreloadSequence(),
          ...progress,
        })
      );
      return true;
    } catch {
      return false;
    }
  }

  private connect(): void {
    if (this.stopped || this.socket) return;
    // jsdom and older embedded clients may not expose WebSocket. HTTP intent
    // remains the fallback in that case.
    if (typeof WebSocket === 'undefined') return;
    const socket = new WebSocket(socketUrl());
    this.socket = socket;
    this.sentArtworkRefs.clear();
    socket.onopen = () => {
      this.retryMs = 500;
      socket.send(
        JSON.stringify({
          type: 'authenticate',
          session: this.session,
          clientId: this.clientId,
          // The TV app has no cookies for the backend, so it sends its access token here
          accessToken: builtForTizen ? getTvAccessToken(this.session) : undefined,
        })
      );
    };
    socket.onmessage = event => {
      let message: unknown;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (
        isStatusMessage(message) &&
        (!this.latestFocus || message.focusSequence >= this.latestFocus.clientSequence)
      )
        this.onStatus(message);
      if (isArtworkUpdate(message)) this.onArtworkUpdate?.(message);
      const delivery = parsePlaybackDelivery(message);
      if (delivery) this.onPlaybackDelivery?.(delivery);
      if (isPlaybackPieces(message)) this.onPlaybackPieces?.(message);
      if (isPlaybackStage(message)) this.onPlaybackStage?.(message);
      if (isServerNetwork(message)) this.onServerNetwork?.(message);
      const search = parseSearchMessage(message);
      if (search) this.onSearch?.(search);
      if (isSourceMessage(message)) this.onSource?.(message);
      if (isReady(message)) {
        this.ready = true;
        this.onConnectionChange?.(true);
        this.refreshLatestSequences();
        this.sendLatest();
        this.syncArtworkRefs();
        this.flushSearch();
      }
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      this.onConnectionChange?.(false);
      if (!this.stopped) this.scheduleRetry();
    };
    socket.onerror = () => socket.close();
  }

  private flushSearch(): void {
    if (this.latestSearch && !this.pendingSearch.has('search'))
      this.pendingSearch.set('search', this.latestSearch);
    const pending = [...this.pendingSearch.values()];
    this.pendingSearch.clear();
    for (const message of pending) this.socket?.send(JSON.stringify(message));
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = window.setTimeout(
      () => {
        this.retryTimer = null;
        this.connect();
      },
      this.retryMs + Math.floor(Math.random() * 250)
    );
    this.retryMs = Math.min(8_000, this.retryMs * 2);
  }

  private sendLatest(): void {
    if (!this.ready || !this.socket || !this.visible) return;
    if (this.mapTimer !== null) {
      window.clearTimeout(this.mapTimer);
      this.mapTimer = null;
    }
    this.sendFocus();
    this.sendMap();
  }

  private sendFocus(): void {
    if (!this.ready || !this.socket || !this.visible || !this.latestFocus) return;
    this.socket.send(JSON.stringify(this.latestFocus));
  }

  private sendMap(): void {
    if (!this.ready || !this.socket || !this.visible || !this.latestMap) return;
    this.socket.send(JSON.stringify(this.latestMap));
  }

  private syncArtworkRefs(): void {
    const removed = [...this.sentArtworkRefs]
      .filter(([key]) => !this.artworkRefs.has(key))
      .map(([, ref]) => ref);
    const added = [...this.artworkRefs]
      .filter(([key]) => !this.sentArtworkRefs.has(key))
      .map(([, ref]) => ref);
    this.sendArtworkRefs('artwork-unsubscribe', removed);
    this.sendArtworkRefs('artwork-subscribe', added);
  }

  private sendArtworkRefs(
    type: 'artwork-subscribe' | 'artwork-unsubscribe',
    refs: MediaRef[]
  ): void {
    if (!this.ready || !this.socket || !this.visible) return;
    for (let offset = 0; offset < refs.length; offset += ARTWORK_BATCH_SIZE) {
      const items = refs.slice(offset, offset + ARTWORK_BATCH_SIZE);
      this.socket.send(JSON.stringify({ type, items }));
      for (const ref of items) {
        const key = `${ref.mediaType}:${ref.mediaId}`;
        if (type === 'artwork-subscribe') this.sentArtworkRefs.set(key, ref);
        else this.sentArtworkRefs.delete(key);
      }
    }
  }

  private refreshLatestSequences(): void {
    if (this.latestFocus) {
      this.latestFocus = { ...this.latestFocus, clientSequence: nextPreloadSequence() };
    }
    if (this.latestMap) {
      this.latestMap = { ...this.latestMap, clientSequence: nextPreloadSequence() };
    }
  }

  private heartbeat(): void {
    if (!this.ready || !this.socket) return;
    this.socket.send(
      JSON.stringify({
        type: 'interest-heartbeat',
        clientSequence: nextPreloadSequence(),
        visible: this.visible,
      })
    );
  }
}

function isReady(value: unknown): value is { type: 'ready' } {
  return (
    typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'ready'
  );
}

function isStatusMessage(value: unknown): value is RealtimeStatusMessage {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return type === 'source-status' || type === 'warmup';
}

function isSourceMessage(value: unknown): value is RealtimeSourceMessage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const playable = candidate['playable'] as { kind?: unknown } | undefined;
  if (playable?.kind !== 'movie' && playable?.kind !== 'episode') return false;
  if (candidate['type'] === 'source-attempt')
    return typeof candidate['position'] === 'number' && typeof candidate['total'] === 'number';
  return (
    candidate['type'] === 'source-availability' &&
    (candidate['availability'] === 'available' ||
      candidate['availability'] === 'pending' ||
      candidate['availability'] === 'unavailable')
  );
}

/** Only fully validated frames reach the player; a bad stream URL is dropped like a bad shape. */
function parsePlaybackDelivery(value: unknown): RealtimePlaybackDelivery | null {
  const result = playbackDeliveryFrameSchema.safeParse(value);
  return result.success ? result.data : null;
}

function isPlaybackPieces(value: unknown): value is RealtimePlaybackPieces {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RealtimePlaybackPieces>;
  return (
    candidate.type === 'playback-pieces' &&
    typeof candidate.playbackId === 'string' &&
    Array.isArray(candidate.ranges) &&
    candidate.ranges.every(
      range =>
        Array.isArray(range) &&
        range.length === 2 &&
        typeof range[0] === 'number' &&
        typeof range[1] === 'number'
    )
  );
}

function isServerNetwork(value: unknown): value is RealtimeServerNetwork {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RealtimeServerNetwork>;
  return candidate.type === 'server-network' && typeof candidate.protected === 'boolean';
}

const PLAYBACK_STAGES = new Set<unknown>(['downloading', 'converting', 'ready']);

function isPlaybackStage(value: unknown): value is RealtimePlaybackStage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<RealtimePlaybackStage>;
  return (
    candidate.type === 'playback-stage' &&
    typeof candidate.playbackId === 'string' &&
    PLAYBACK_STAGES.has(candidate.stage)
  );
}

/** Search replies are dispatched only when every field the UI reads is present and typed. */
function parseSearchMessage(value: unknown): SearchServerMessage | null {
  const result = searchServerMessageSchema.safeParse(value);
  return result.success ? result.data : null;
}

function isArtworkUpdate(value: unknown): value is ArtworkUpdate {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate['type'] !== 'artwork-update') return false;
  return artworkUpdateSchema.safeParse(candidate).success;
}
