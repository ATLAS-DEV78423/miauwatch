import type {
  RealtimeMediaRef,
  RealtimePlaybackDelivery,
  RealtimePlaybackPieces,
  RealtimePlaybackStage,
  RealtimePlaybackTransfer,
  RealtimeSourceAvailability,
  RealtimeSourceMessage,
  RealtimeStatusMessage,
} from '@features/realtime/realtime.client';
import type {
  PlayableRef,
  PreloadPreparationSnapshot,
  PreloadPreparationSource,
} from '@miauwatch/backend';
import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

type PlaybackDeliveredUpdate = Extract<RealtimePlaybackDelivery['update'], { type: 'delivery' }>;
type PlaybackBetterVideo = Extract<
  RealtimePlaybackDelivery['update'],
  { type: 'better-video' }
>['offer'];
type PlaybackAudioFound = Omit<
  Extract<RealtimePlaybackDelivery['update'], { type: 'audio-found' }>,
  'type'
>;

interface RealtimeState {
  ready: boolean;
  preparationByMediaId: Record<number, PreloadPreparationSnapshot>;
  /** Latest background probe result per playback session. */
  playbackDeliveries: Record<
    string,
    Exclude<RealtimePlaybackDelivery['update'], { type: 'audio-found' | 'better-video' }>
  >;
  /** Latest delivery per playback session: a later `recreate` does not replace it. */
  playbackDelivered: Record<string, PlaybackDeliveredUpdate>;
  /** A source found with the viewer's audio language, per playback whose source lacks it. */
  playbackAudioFound: Record<string, PlaybackAudioFound>;
  /** A better picture with the playback's audio synced, offered once it became playable. */
  playbackBetterVideo: Record<string, PlaybackBetterVideo>;
  /** Downloaded stretches of each playback's file (thousandths), for the seek bar. */
  playbackPieces: Record<string, RealtimePlaybackPieces['ranges']>;
  /** How fast each playback's source downloads and uploads, while it does. */
  playbackTransfers: Record<string, RealtimePlaybackTransfer>;
  /** Where each playback's converted stream is while its player waits for it. */
  playbackStages: Record<string, RealtimePlaybackStage['stage']>;
  /** Pushed source availability per playable key, newer than any details response. */
  availabilityByPlayable: Record<string, RealtimeSourceAvailability>;
  /** The candidate a starting playback is trying, per playable key. */
  sourceAttempts: Record<string, { position: number; total: number }>;
  /**
   * Whether the server's media engine can reach peers (its VPN is up). While it can't, only what
   * is already downloaded plays, so a failing stream says nothing about its source. Null until
   * the server first reports it.
   */
  serverNetworkProtected: boolean | null;
}

const isTransfer = (value: RealtimePlaybackTransfer) =>
  [
    value.downloadSpeed,
    value.uploadSpeed,
    value.peers,
    value.seeders === undefined ? 0 : value.seeders,
    value.leechers === undefined ? 0 : value.leechers,
  ].every(number => typeof number === 'number' && Number.isFinite(number) && number >= 0);

const initialState: RealtimeState = {
  ready: false,
  preparationByMediaId: {},
  playbackDeliveries: {},
  playbackDelivered: {},
  playbackAudioFound: {},
  playbackBetterVideo: {},
  playbackPieces: {},
  playbackTransfers: {},
  playbackStages: {},
  availabilityByPlayable: {},
  sourceAttempts: {},
  serverNetworkProtected: null,
};

/** Same identity as the backend's playableKey(): `m:<id>` or `e:<show>:<season>:<episode>`. */
export function realtimePlayableKey(playable: RealtimeMediaRef | PlayableRef): string {
  if (playable.kind === 'episode')
    return `e:${playable.showMediaId}:${playable.seasonNumber}:${playable.episodeNumber}`;
  return `${playable.kind === 'movie' ? 'm' : 's'}:${playable.mediaId}`;
}

/** Structural equality for the small plain values of a preparation snapshot. */
function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftKeys = Object.keys(left).filter(
    key => (left as Record<string, unknown>)[key] !== undefined
  );
  const rightKeys = Object.keys(right).filter(
    key => (right as Record<string, unknown>)[key] !== undefined
  );
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(key =>
      sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])
    )
  );
}

function getPlayable(message: RealtimeStatusMessage): PlayableRef {
  return (message.type === 'warmup' ? message.playable : message.media) as PlayableRef;
}

export const realtimeSlice = createSlice({
  name: 'realtime',
  initialState,
  reducers: {
    connectionChanged(state, action: PayloadAction<boolean>) {
      state.ready = action.payload;
    },
    statusReceived(state, action: PayloadAction<RealtimeStatusMessage>) {
      const message = action.payload;
      const playable = getPlayable(message);
      const base = state.preparationByMediaId[message.mediaId] ?? {
        playable,
        state: 'checking' as const,
        source: null,
        warmup: { state: 'not_requested' as const },
      };
      let next: PreloadPreparationSnapshot;
      if (message.type === 'source-status') {
        next = {
          ...base,
          playable,
          state: message.status as PreloadPreparationSnapshot['state'],
          source: message.sourceId
            ? {
                id: message.sourceId,
                quality: message.quality as PreloadPreparationSource['quality'],
                sourceType: message.source as PreloadPreparationSource['sourceType'],
              }
            : null,
        };
      } else {
        next = {
          ...base,
          playable,
          warmup: {
            state: message.status as PreloadPreparationSnapshot['warmup']['state'],
            progress: message.loaded ?? undefined,
            verifiedBytes: message.verifiedBytes ?? undefined,
            targetBytes: message.targetBytes ?? undefined,
          },
        };
      }
      // The backend repeats unchanged statuses; storing a copy would re-render the hero.
      const current = state.preparationByMediaId[message.mediaId];
      if (current && sameValue(current, next)) return;
      state.preparationByMediaId[message.mediaId] = next;
    },
    sourceReceived(state, action: PayloadAction<RealtimeSourceMessage>) {
      const message = action.payload;
      const key = realtimePlayableKey(message.playable);
      if (message.type === 'source-attempt') {
        state.sourceAttempts[key] = { position: message.position, total: message.total };
      } else {
        state.availabilityByPlayable[key] = message.availability;
      }
    },
    /** Drop pushed availability so fresh details responses decide again. */
    availabilityCleared(state) {
      state.availabilityByPlayable = {};
    },
    sourceAttemptCleared(state, action: PayloadAction<PlayableRef>) {
      delete state.sourceAttempts[realtimePlayableKey(action.payload)];
    },
    playbackDeliveryReceived(state, action: PayloadAction<RealtimePlaybackDelivery>) {
      const { playbackId, update } = action.payload;
      // An offer, not the probe's result: the delivery the session has stands.
      if (update.type === 'audio-found') {
        state.playbackAudioFound[playbackId] = {
          sourceId: update.sourceId,
          language: update.language,
        };
        return;
      }
      if (update.type === 'better-video') {
        (state.playbackBetterVideo ??= {})[playbackId] = update.offer;
        return;
      }
      state.playbackDeliveries[playbackId] = update;
      if (update.type === 'delivery') state.playbackDelivered[playbackId] = update;
    },
    playbackPiecesReceived(state, action: PayloadAction<RealtimePlaybackPieces>) {
      state.playbackPieces[action.payload.playbackId] = action.payload.ranges;
      const { transfer } = action.payload;
      if (transfer && isTransfer(transfer))
        state.playbackTransfers[action.payload.playbackId] = transfer;
      else delete state.playbackTransfers[action.payload.playbackId];
    },
    playbackStageReceived(state, action: PayloadAction<RealtimePlaybackStage>) {
      state.playbackStages[action.payload.playbackId] = action.payload.stage;
    },
    serverNetworkChanged(state, action: PayloadAction<boolean>) {
      state.serverNetworkProtected = action.payload;
    },
    /**
     * A new session starts over, except for the server's connection: it is the same for every
     * user, so the last status the server confirmed stays until the new connection reports it.
     */
    resetRealtimeState(state) {
      return { ...initialState, serverNetworkProtected: state.serverNetworkProtected };
    },
  },
});

export const realtimeActions = realtimeSlice.actions;

export const selectRealtimeReady = (state: { realtime: RealtimeState }) => state.realtime.ready;

/** Whether the server can reach peers; assumed so until it reports (only for showing it). */
export const selectServerNetworkProtected = (state: { realtime: RealtimeState }) =>
  state.realtime?.serverNetworkProtected ?? true;

/** What the server last reported about reaching peers; null before it has said. */
export const selectServerNetworkStatus = (state: { realtime: RealtimeState }) =>
  state.realtime?.serverNetworkProtected ?? null;

export const selectPreparationByMediaId =
  (mediaId: number | undefined) => (state: { realtime: RealtimeState }) =>
    mediaId === undefined ? null : (state.realtime.preparationByMediaId[mediaId] ?? null);

export const selectPlaybackDelivery =
  (playbackId: string | undefined) => (state: { realtime: RealtimeState }) =>
    playbackId === undefined ? null : (state.realtime.playbackDeliveries[playbackId] ?? null);

export const selectPlaybackDelivered =
  (playbackId: string | undefined) => (state: { realtime: RealtimeState }) =>
    playbackId === undefined ? null : (state.realtime.playbackDelivered[playbackId] ?? null);

export const selectPlaybackAudioFound =
  (playbackId: string | undefined) => (state: { realtime: RealtimeState }) =>
    playbackId === undefined ? null : (state.realtime.playbackAudioFound?.[playbackId] ?? null);

export const selectPlaybackBetterVideo =
  (playbackId: string | undefined) => (state: { realtime: RealtimeState }) =>
    playbackId === undefined ? null : (state.realtime.playbackBetterVideo?.[playbackId] ?? null);

export const selectPlaybackPieces =
  (playbackId: string | undefined) => (state: { realtime: RealtimeState }) =>
    playbackId === undefined ? null : (state.realtime.playbackPieces[playbackId] ?? null);

export const selectPlaybackTransfer =
  (playbackId: string | undefined) => (state: { realtime: RealtimeState }) =>
    playbackId === undefined ? null : (state.realtime.playbackTransfers?.[playbackId] ?? null);

export const selectPlaybackStage =
  (playbackId: string | undefined) => (state: { realtime: RealtimeState }) =>
    playbackId === undefined ? null : (state.realtime.playbackStages?.[playbackId] ?? null);

export const selectSourceAvailability =
  (playable: RealtimeMediaRef | PlayableRef | null | undefined) =>
  (state: { realtime: RealtimeState }) =>
    playable
      ? (state.realtime?.availabilityByPlayable?.[realtimePlayableKey(playable)] ?? null)
      : null;

export const selectSourceAttempt =
  (playable: PlayableRef | null | undefined) => (state: { realtime: RealtimeState }) =>
    playable ? (state.realtime?.sourceAttempts?.[realtimePlayableKey(playable)] ?? null) : null;

const NO_AVAILABILITY: Record<string, RealtimeSourceAvailability> = {};

export const selectPushedAvailability = (state: { realtime: RealtimeState }) =>
  state.realtime?.availabilityByPlayable ?? NO_AVAILABILITY;
