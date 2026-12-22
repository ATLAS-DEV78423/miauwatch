import { Quality, type VideoCodec } from '@miauwatch/source-metadata-extractor';
import { z } from 'zod';

import {
  type PlayableRef,
  playableRefSchema,
  preloadPreferencesSchema,
} from '@mytypes/playable.types';
import type { DualSourceOffer } from '@services/av-sync/synced-tracks.service';
import type { PlaybackDelivery } from '@services/playback/audio-playback.service';

export type {
  AudioSourceDto,
  AudioSourcesResponse,
  AudioSourceTrack,
} from '@services/playback/audio-sources.service';

/** A codec as ffprobe names it (`codec_name`): every platform reports its codecs this way. */
const codecNameSchema = z.string().regex(/^[a-z0-9_]{1,32}$/);

const supportedQualities = ['auto', ...Object.values(Quality)] as ['auto', ...Quality[]];

export const playbackPreferencesSchema = z
  .object({
    quality: z.enum(supportedQualities),
    ...preloadPreferencesSchema.shape,
    supportedMseVideoCodecs: z
      .array(z.enum(['h264', 'hevc']))
      .max(2)
      .optional(),
    nativeHevcContainers: z
      .array(z.enum(['mp4', 'matroska']))
      .max(2)
      .optional(),
    /** Audio codecs the client decodes natively, in ffprobe names. */
    supportedAudioCodecs: z.array(codecNameSchema).max(64).optional(),
    supportedMseAudioCodecs: z
      .array(z.enum(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'ac3', 'eac3', 'dts']))
      .max(8)
      .optional(),
    nativeAudioTracks: z.boolean().optional(),
    /** Prefer another source over converting this one's audio (a TV playing files natively). */
    avoidAudioConversion: z.boolean().optional(),
    playsRemux: z.boolean().optional(),
    /** Plays an MPEG-TS file as it is (the TV); browsers get it converted to MP4. */
    nativeMpegTs: z.boolean().optional(),
  })
  .strict();

export const createPlaybackSessionRequestSchema = z
  .object({
    playable: playableRefSchema,
    preferences: playbackPreferencesSchema,
    showSourceStats: z.boolean().optional(),
    /** The viewer may be offered a better picture with this audio, synced (their setting). */
    dualSourceOffer: z.boolean().optional(),
    previousPlaybackId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional(),
    deferDownload: z.boolean().optional(),
    prebufferKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .optional(),
    avoidSourceIds: z.array(z.number().int().positive()).max(50).optional(),
    sourceId: z.number().int().positive().optional(),
  })
  .strict();

export const audioSourcesRequestSchema = z
  .object({
    playable: playableRefSchema,
    /** What the client plays: each probed track then says whether it plays here. */
    preferences: playbackPreferencesSchema.optional(),
  })
  .strict();

export const audioSourcesSearchSchema = z
  .object({
    playable: playableRefSchema,
    /** ISO 639-1 */
    language: z.string().regex(/^[a-z]{2,3}$/),
    preferences: playbackPreferencesSchema.optional(),
  })
  .strict();

/** A combined track heard out of sync: the release its audio comes from, and its language. */
export const outOfSyncReportSchema = z
  .object({
    fromSourceId: z.number().int().positive(),
    /** ISO 639-1 or 639-2, as the track names it */
    language: z.string().regex(/^[a-z]{2,3}$/),
  })
  .strict();

/**
 * A better picture from another source that plays a session's audio, synced (realtime
 * `better-video`, for viewers whose setting asks for the search): the player switches to
 * `sourceId` on `audioTrackIndex`.
 */
export type BetterVideoOffer = DualSourceOffer;

export interface CreatePlaybackSessionRequest {
  playable: PlayableRef;
  preferences: z.infer<typeof playbackPreferencesSchema>;
  showSourceStats?: boolean;
  dualSourceOffer?: boolean;
  previousPlaybackId?: string;
  deferDownload?: boolean;
  prebufferKey?: string;
  /** Sources this player already failed to play, so selection moves on to another one. */
  avoidSourceIds?: number[];
  /** The source the viewer chose (one in another language); played while it is a candidate. */
  sourceId?: number;
}

export interface CreatePlaybackSessionResponse {
  playbackId: string;
  streamingKey: string;
  streamUrl: string;
  delivery?: PlaybackDelivery;
  /** The file is probed in the background; its delivery arrives as `playback-delivery`. */
  deliveryPending?: boolean;
  episodeMatchKind?: 'combined' | 'single';
  /** Which of the compatible sources this session plays ("source 2 of 4"). */
  sourceAttempt?: { position: number; total: number };
  source: {
    id: number;
    quality: Quality | '3D' | null;
    size: number;
    videoCodec: VideoCodec | null;
    broadcasters: number | null;
    watchers: number | null;
  };
  preparation: {
    state: 'cold' | 'warm' | 'warming';
    localStart?: 'complete' | 'opening';
    verifiedBytes: number;
    allocatedBytes: number;
  };
  expiresAt: string;
}

/** 404 from session creation: `exhausted` when every source found proved fake. */
export interface PlaybackUnavailableResponse {
  error: string;
  /** `insufficient_storage` (HTTP 507): sources exist, but none fits in storage. */
  reason: 'exhausted' | 'insufficient_storage' | 'not_found';
}
