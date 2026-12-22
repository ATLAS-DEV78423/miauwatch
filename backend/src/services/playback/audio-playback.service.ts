import { type ChildProcess, spawn } from 'node:child_process';

import { logger } from '@logger';
import type { RemuxSyncedTrack } from '@miauwatch/service-contracts';
import { syncedFilter, syncedReadStart } from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';
import type { ConfigService } from '@mytypes/configuration';
import type { MediaProbeRepository } from '@repositories/media-probe.repository';
import type { SyncedTracksService } from '@services/av-sync/synced-tracks.service';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import { streamLanguageCode } from '@utils/stream-language.util';

import { FragmentedMp4Timeline } from './fragmented-mp4';
import type { PlaybackTarget } from './playback-target';
import { openSourceInput, PROBE_SIZE_BYTES } from './source-input';
import { collectStderr } from './stderr-tail';
import {
  ConversionBudget,
  conversionPlan,
  type ConvertedVideo,
  type VideoConversionMode,
  type VideoConversionPlan,
} from './video-conversion';

export interface PlaybackAudioTrack {
  index: number;
  language: string | null;
  title: string | null;
  codec: string | null;
  channels: number | null;
  isDefault: boolean;
  copyAudio?: boolean;
  canPlayDirect?: boolean;
  mimeType?: string;
  /** Laid into a remux from another release by a sync map (dual-source playback). */
  synced?: boolean;
  /** The release a synced track's audio comes from (its source id). */
  syncedFrom?: number;
}

export interface PlaybackDelivery {
  /** `remux`: the file's TV remux (HLS, audio the TV decodes), played natively. */
  mode: 'audio-transcode' | 'direct' | 'remux';
  transcodeVideo?: boolean;
  /** How the video is converted, with `transcodeVideo`. */
  videoConversion?: VideoConversionPlan;
  videoCodec?: 'h264' | 'hevc';
  audioCodec: string | null;
  durationSeconds: number;
  /** Start time from an explicit end-credits chapter tag, when one exists. */
  creditsStartSeconds?: number;
  /** Where a post-credits scene starts: the credits are skipped to it instead of ending. */
  creditsEndSeconds?: number;
  /** The opening (an "Intro"/"Opening"/"OP" chapter), which the player offers to skip. */
  introStartSeconds?: number;
  introEndSeconds?: number;
  mimeType: string;
  audioTracks?: PlaybackAudioTrack[];
  defaultAudioTrackIndex?: number;
  /** The source is MPEG-TS: it has no index, so a conversion starts a little early. */
  mpegTs?: boolean;
}

export interface AudioPlaybackPreferences {
  allowHevc?: boolean;
  supportedMseVideoCodecs?: Array<'h264' | 'hevc'>;
  nativeHevcContainers?: Array<'matroska' | 'mp4'>;
  audioLanguages?: string[];
  supportedAudioCodecs?: string[];
  supportedMseAudioCodecs?: string[];
  /**
   * Video codecs (ffprobe names) the client decodes natively; unset allows any (H.265 still
   * follows the HEVC preferences).
   */
  supportedVideoCodecs?: string[];
  nativeAudioTracks?: boolean;
  /** Look for another source before converting audio (see PlaybackSessionService). */
  avoidAudioConversion?: boolean;
  /** Plays a TV remux (HLS) instead of converted audio, once one is ready (see TvRemuxService). */
  playsRemux?: boolean;
  /** Plays an MPEG-TS file as it is (the TV's AVPlay); browsers can't. */
  nativeMpegTs?: boolean;
  /** Provider-supplied skip windows for this source; merged over chapter-derived ones. */
  externalSkip?: ExternalSkip;
}

/**
 * Where a converted stream is before its first media reaches the player: `downloading` while
 * FFmpeg waits for the file's bytes at the requested position, `converting` while they flow in
 * and are turned into the stream, `ready` once its first media is sent.
 */
export type AudioStreamStage = 'converting' | 'downloading' | 'ready';

/** How long a stream stays in a stage before the viewer is told about it. */
const STAGE_HOLD_MS = 400;

/**
 * Tells a starting stream's stages. FFmpeg makes a few quick reads (header, index, then the
 * position): a stage is told once it lasts, so a quick start does not flicker between them.
 * `ready` is told at once, and always, so the player drops a stage left by a cancelled start;
 * nothing is told after it, as later reads are ordinary playback.
 */
export function stageReporter(onStage: (stage: AudioStreamStage) => void, holdMs = STAGE_HOLD_MS) {
  let stopped = false;
  let told: AudioStreamStage | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  return {
    tell(stage: AudioStreamStage) {
      if (stopped) return;
      clearTimeout(timer);
      if (stage === 'ready') {
        stop();
        onStage(stage);
      } else if (stage !== told) {
        timer = setTimeout(() => {
          told = stage;
          onStage(stage);
        }, holdMs);
        timer.unref?.();
      }
    },
    stop,
  };
}

export class AudioPlaybackError extends Error {
  constructor(
    message: string,
    readonly status: 422 | 503 = 503,
    /** What FFmpeg reported, for the logs; never sent to the client. */
    readonly detail?: string
  ) {
    super(message);
  }
}

export class AudioConversionRequiredError extends AudioPlaybackError {
  constructor(message: string) {
    super(message, 422);
  }
}

export interface ProbeResult {
  format?: { duration?: string; format_name?: string };
  chapters?: Array<{ start_time?: string; tags?: { title?: string } }>;
  streams?: Array<{
    codec_type?: string;
    codec_name?: string;
    /** Video only: `High 10` and a 10-bit pixel format mark Hi10P H.264, which clients can't decode. */
    profile?: string;
    pix_fmt?: string;
    /** Video only: what a conversion's CPU cost is estimated from. */
    width?: number;
    height?: number;
    r_frame_rate?: string;
    avg_frame_rate?: string;
    extradata?: string;
    channels?: number;
    tags?: { language?: string; title?: string };
    disposition?: {
      default?: number;
      forced?: number;
      hearing_impaired?: number;
      comment?: number;
    };
  }>;
}

/** Chapter titles that mark end credits, including the anime ED. */
const CREDITS_CHAPTER =
  /^(?:(?:closing|end(?:ing)?)\s+credits|credits(?:\s+roll)?|ed\d*|ending(?:\s+(?:song|theme))?|outro)$/;
/** What may follow the credits without being part of the episode itself. */
const AFTER_CREDITS_CHAPTER =
  /^(?:(?:next\s+(?:episode\s+)?)?preview|next\s+time|eye\s*catch|logo|sponsors?|end\s*card)$/;

/** Chapter titles that mark the opening sequence, including the anime OP. */
const INTRO_CHAPTER =
  /^(?:intro|opening(?:\s+(?:song|theme|credits|titles))?|op\d*|title\s+sequence|main\s+titles)$/;
/** Longer "intros" are mislabelled episode content and are not offered for skipping. */
const MAX_INTRO_SECONDS = 5 * 60;
/** Provider-supplied intros longer than this are mislabelled content, not an opening. */
const MAX_EXTERNAL_INTRO_SECONDS = 600;

/** Provider-supplied skip windows (from an http source's resolved link), in seconds. */
export interface ExternalSkip {
  introStartSeconds?: number;
  introEndSeconds?: number;
  creditsStartSeconds?: number;
  creditsEndSeconds?: number;
}

type SkipFields = Pick<
  PlaybackDelivery,
  'creditsEndSeconds' | 'creditsStartSeconds' | 'introEndSeconds' | 'introStartSeconds'
>;

/**
 * Provider skip windows over chapter-derived ones, per pair: a valid external intro replaces
 * the chapter intro without touching credits, and vice versa. A pair that is invalid (negative,
 * non-finite, unordered, starting at or past the duration, or an intro over 600s) is dropped
 * whole, leaving the chapter pair standing. Ends are clamped to a known duration. Credits may
 * be start-only: only `creditsStartSeconds` is set, as for chapters without a resume point.
 */
export function mergeExternalSkip(
  chapter: SkipFields,
  external: ExternalSkip | undefined,
  durationSeconds: number
): SkipFields {
  const result = { ...chapter };
  if (!external) return result;
  const knownDuration =
    Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : undefined;
  const finite = (value: number | undefined): value is number =>
    value !== undefined && Number.isFinite(value);

  if (finite(external.introStartSeconds) && finite(external.introEndSeconds)) {
    const start = external.introStartSeconds;
    const end = knownDuration
      ? Math.min(external.introEndSeconds, knownDuration)
      : external.introEndSeconds;
    if (
      start >= 0 &&
      external.introEndSeconds > start &&
      external.introEndSeconds - start <= MAX_EXTERNAL_INTRO_SECONDS &&
      (!knownDuration || start < knownDuration) &&
      end > start
    ) {
      result.introStartSeconds = start;
      result.introEndSeconds = end;
    }
  }

  if (finite(external.creditsStartSeconds)) {
    const start = external.creditsStartSeconds;
    if (start >= 0 && (!knownDuration || start < knownDuration)) {
      if (external.creditsEndSeconds === undefined) {
        result.creditsStartSeconds = start;
        delete result.creditsEndSeconds;
      } else if (finite(external.creditsEndSeconds) && external.creditsEndSeconds > start) {
        const end = knownDuration
          ? Math.min(external.creditsEndSeconds, knownDuration)
          : external.creditsEndSeconds;
        if (end > start) {
          result.creditsStartSeconds = start;
          result.creditsEndSeconds = end;
        }
      }
    }
  }
  return result;
}

function chapterTitle(chapter: { tags?: { title?: string } }): string {
  return (chapter.tags?.title ?? '').trim().toLowerCase();
}

export interface CreditsChapters {
  start: number;
  /** Where the episode carries on after the credits (a post-credits scene); unset when it ends. */
  end?: number;
}

/**
 * End credits from chapter titles: the first credits chapter in the second half of the video.
 * When the episode goes on after them (anime often keeps a scene after the ED), `end` is where
 * it resumes; previews and end cards in between are skipped with the credits.
 */
export function explicitCredits(
  probe: Pick<ProbeResult, 'chapters'>,
  durationSeconds = 0
): CreditsChapters | undefined {
  const chapters = (probe.chapters ?? [])
    .map(chapter => ({ start: Number(chapter.start_time), title: chapterTitle(chapter) }))
    .filter(chapter => Number.isFinite(chapter.start) && chapter.start >= 0)
    .sort((left, right) => left.start - right.start);
  const index = chapters.findIndex(
    chapter =>
      CREDITS_CHAPTER.test(chapter.title) &&
      // Opening credits are never skipped.
      (!(durationSeconds > 0) || chapter.start >= durationSeconds / 2)
  );
  if (index === -1) return undefined;
  const resume = chapters
    .slice(index + 1)
    .find(
      chapter => !CREDITS_CHAPTER.test(chapter.title) && !AFTER_CREDITS_CHAPTER.test(chapter.title)
    );
  const start = chapters[index].start;
  return resume &&
    resume.start > start &&
    (!(durationSeconds > 0) || resume.start < durationSeconds)
    ? { start, end: resume.start }
    : { start };
}

/**
 * The opening from chapter titles: the first intro chapter in the first half of the video, up
 * to the next chapter that is not part of it.
 */
export function explicitIntro(
  probe: Pick<ProbeResult, 'chapters'>,
  durationSeconds = 0
): { start: number; end: number } | undefined {
  const chapters = (probe.chapters ?? [])
    .map(chapter => ({ start: Number(chapter.start_time), title: chapterTitle(chapter) }))
    .filter(chapter => Number.isFinite(chapter.start) && chapter.start >= 0)
    .sort((left, right) => left.start - right.start);
  const index = chapters.findIndex(
    chapter =>
      INTRO_CHAPTER.test(chapter.title) &&
      (!(durationSeconds > 0) || chapter.start < durationSeconds / 2)
  );
  if (index === -1) return undefined;
  const start = chapters[index].start;
  const end = chapters.slice(index + 1).find(chapter => !INTRO_CHAPTER.test(chapter.title))?.start;
  if (end === undefined || end <= start || end - start > MAX_INTRO_SECONDS) return undefined;
  if (durationSeconds > 0 && end >= durationSeconds) return undefined;
  return { start, end };
}

function chapterFields(probe: ProbeResult, durationSeconds: number): SkipFields {
  const credits = explicitCredits(probe, durationSeconds);
  const intro = explicitIntro(probe, durationSeconds);
  return {
    ...(credits ? { creditsStartSeconds: credits.start } : {}),
    ...(credits?.end !== undefined ? { creditsEndSeconds: credits.end } : {}),
    ...(intro ? { introStartSeconds: intro.start, introEndSeconds: intro.end } : {}),
  };
}

function isMpegTs(formatName: string | undefined): boolean {
  return (formatName ?? '').split(',').some(format => format.trim().toLowerCase() === 'mpegts');
}

/**
 * The profile, constraint and level bytes (hex) of an H.264 stream's \`avc1.\` codec string: from
 * its \`avcC\` header (MP4, Matroska), or from the sequence parameter set at the head of Annex B
 * extradata (MPEG-TS).
 */
export function avcCodecBytes(extradata: string | undefined): string | undefined {
  const hex = extradata
    ?.split('\n')
    .map(line => line.match(/^[\da-f]{8}:\s+((?:[\da-f]{2,4} ?)+)/i)?.[1] ?? '')
    .join('')
    .replace(/\s/g, '')
    .toLowerCase();
  if (!hex) return undefined;
  if (hex.startsWith('01')) return hex.length >= 8 ? hex.slice(2, 8) : undefined;
  // Annex B: a start code, then a NAL unit of type 7 (SPS): its next three bytes.
  for (let index = hex.indexOf('000001'); index >= 0; index = hex.indexOf('000001', index + 2)) {
    if (index % 2) continue;
    const header = Number.parseInt(hex.slice(index + 6, index + 8), 16);
    if ((header & 0x1f) === 7 && hex.length >= index + 14) return hex.slice(index + 8, index + 14);
  }
  return undefined;
}

function nativeHevcContainer(formatName: string | undefined): 'matroska' | 'mp4' | undefined {
  const formats = new Set((formatName ?? '').split(',').map(format => format.trim().toLowerCase()));
  if (['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'].some(format => formats.has(format))) {
    return 'mp4';
  }
  if (formats.has('matroska')) return 'matroska';
  return undefined;
}

/** RFC 6381 codec parameter from the HEVCDecoderConfigurationRecord header. */
function hevcCodec(extradata: string | undefined): string | undefined {
  const hex = extradata?.match(/00000000:\s+([\da-f ]+)/i)?.[1].replace(/\s/g, '');
  if (!hex || hex.length < 26 || !hex.startsWith('01')) return undefined;
  const header = Buffer.from(hex, 'hex');
  const profile = `${['', 'A', 'B', 'C'][header[1] >> 6]}${header[1] & 31}`;
  let compatibility = header.readUInt32BE(2);
  let reversed = 0;
  for (let bit = 0; bit < 32; bit++) {
    reversed = (reversed * 2 + (compatibility & 1)) >>> 0;
    compatibility >>>= 1;
  }
  const constraints = [...header.subarray(6, 12)];
  while (constraints.at(-1) === 0) constraints.pop();
  return `hvc1.${profile}.${reversed.toString(16).toUpperCase()}.${header[1] & 32 ? 'H' : 'L'}${header[12]}${constraints.map(byte => `.${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('')}`;
}

/**
 * Whether video the client cannot decode may be converted: `true` always, `false` never, or a
 * function giving the plan for a video, null when the CPU has no room for it now.
 */
export type VideoConversionPolicy =
  | boolean
  | ((video: ConvertedVideo) => VideoConversionPlan | null);

/**
 * Whether the file plays here in `language`: false when it needs a conversion this server can't
 * make; undefined when its metadata can't tell (no usable duration, say).
 */
export function playsLanguage(
  probe: ProbeResult,
  preferences: AudioPlaybackPreferences,
  language: string,
  canConvert: boolean
): boolean | undefined {
  try {
    deliveryFromProbe(
      probe,
      { ...preferences, audioLanguages: [language, ...(preferences.audioLanguages ?? [])] },
      canConvert
    );
    return true;
  } catch (error) {
    return error instanceof AudioConversionRequiredError ? false : undefined;
  }
}

/** Inspect actual streams and expose selectable audio tracks without changing video. */
export function deliveryFromProbe(
  probe: ProbeResult,
  preferences: AudioPlaybackPreferences = {},
  conversion: VideoConversionPolicy = false
): PlaybackDelivery {
  const convertHevc = conversion !== false;
  const video = probe.streams?.find(stream => stream.codec_type === 'video');
  const audioTracks: PlaybackAudioTrack[] = (probe.streams ?? [])
    .filter(stream => stream.codec_type === 'audio')
    .map((stream, index) => ({
      index,
      language: stream.tags?.language ?? null,
      title: stream.tags?.title ?? null,
      codec: stream.codec_name ?? null,
      channels: stream.channels ?? null,
      isDefault: stream.disposition?.default === 1,
    }));
  let defaultAudioTrackIndex = audioTracks.find(track => track.isDefault)?.index ?? 0;
  const normalizeLanguage = (language: string) => {
    try {
      return new Intl.Locale(language.replace(/_/g, '-')).language;
    } catch {
      return language;
    }
  };
  for (const language of preferences.audioLanguages ?? []) {
    const wanted = normalizeLanguage(language);
    const match = audioTracks.find(
      track => track.language && normalizeLanguage(track.language) === wanted
    );
    if (match) {
      defaultAudioTrackIndex = match.index;
      break;
    }
  }
  let audio = audioTracks[defaultAudioTrackIndex];
  const durationSeconds = Number(probe.format?.duration);
  if (!video || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new AudioPlaybackError('The selected source has no usable video duration.', 422);
  }
  const skipFields = mergeExternalSkip(
    chapterFields(probe, durationSeconds),
    preferences.externalSkip,
    durationSeconds
  );
  const supported = preferences.supportedAudioCodecs ?? ['aac', 'mp3', 'opus', 'vorbis', 'flac'];
  if (audio && !supported.includes(audio.codec ?? '') && preferences.nativeAudioTracks) {
    // A player that switches tracks itself plays a decodable track (e.g. the AC-3 beside a
    // TrueHD default) as it is, preferably in the same language, instead of converting audio.
    const playable = audioTracks.filter(track => supported.includes(track.codec ?? ''));
    const replacement =
      playable.find(
        track =>
          !!audio.language &&
          !!track.language &&
          normalizeLanguage(track.language) === normalizeLanguage(audio.language)
      ) ?? (audio.language ? undefined : playable[0]);
    if (replacement) {
      defaultAudioTrackIndex = replacement.index;
      audio = replacement;
    }
  }
  let audioCodec = audio?.codec ?? null;
  let compatible = !audio || supported.includes(audioCodec ?? '');
  // Hi10P (10-bit H.264, common in anime fansubs): no TV or browser decoder plays it, so it is
  // converted like H.265 or not played at all.
  const highBitDepthAvc =
    video.codec_name === 'h264' &&
    (/1[0-6](?:le|be)$/.test(video.pix_fmt ?? '') ||
      /^High (?:10|4:2:2|4:4:4)/i.test(video.profile ?? ''));
  const avc = avcCodecBytes(video.extradata);
  const usableAvc = video.codec_name === 'h264' && !highBitDepthAvc && !!avc;
  const hevc = video.codec_name === 'hevc' ? hevcCodec(video.extradata) : undefined;
  const copyHevc = !!hevc && preferences.supportedMseVideoCodecs?.includes('hevc');
  const nativeContainer = nativeHevcContainer(probe.format?.format_name);
  // MPEG-TS (an HLS source's segments): only clients saying so play it as a file; browsers get
  // the video copied into fragmented MP4.
  const playableContainer = !isMpegTs(probe.format?.format_name) || !!preferences.nativeMpegTs;
  const nativeVideo =
    !highBitDepthAvc &&
    (preferences.supportedVideoCodecs === undefined ||
      preferences.supportedVideoCodecs.includes(video.codec_name ?? '')) &&
    (video.codec_name !== 'hevc' ||
      (preferences.nativeHevcContainers === undefined
        ? preferences.allowHevc !== false
        : nativeContainer !== undefined &&
          preferences.nativeHevcContainers.includes(nativeContainer)));
  let videoCodec = usableAvc ? `avc1.${avc}` : copyHevc ? hevc : undefined;
  const wantsTranscode =
    (highBitDepthAvc && convertHevc) ||
    (video.codec_name === 'hevc' &&
      convertHevc &&
      !copyHevc &&
      (!nativeVideo ||
        !playableContainer ||
        !compatible ||
        (defaultAudioTrackIndex !== (audioTracks.find(track => track.isDefault)?.index ?? 0) &&
          !preferences.nativeAudioTracks)));
  const videoConversion = !wantsTranscode
    ? undefined
    : typeof conversion === 'function'
      ? (conversion(video) ?? undefined)
      : conversionPlan(video);
  const transcodeVideo = !!videoConversion;
  if (wantsTranscode && !videoConversion)
    throw new AudioConversionRequiredError(
      'The server has no CPU to spare to convert this video right now.'
    );
  if (transcodeVideo) videoCodec = 'avc1.640029';
  const containerDefault = audioTracks.find(track => track.isDefault)?.index ?? 0;
  const selectionRequiresConversion =
    defaultAudioTrackIndex !== containerDefault && !preferences.nativeAudioTracks;
  if (compatible && selectionRequiresConversion && !videoCodec && !transcodeVideo) {
    // Without a usable AVC header keep the container's default track playable.
    defaultAudioTrackIndex = containerDefault;
    audio = audioTracks[defaultAudioTrackIndex];
    audioCodec = audio?.codec ?? null;
    compatible = !audio || supported.includes(audioCodec ?? '');
  }
  const direct =
    playableContainer &&
    nativeVideo &&
    !transcodeVideo &&
    compatible &&
    (!selectionRequiresConversion || !videoCodec);
  const audioCodecs: Record<string, string> = {
    aac: 'mp4a.40.2',
    mp3: 'mp4a.69',
    ac3: 'ac-3',
    eac3: 'ec-3',
    opus: 'opus',
    flac: 'flac',
  };
  for (const track of audioTracks) {
    track.canPlayDirect = supported.includes(track.codec ?? '');
    track.copyAudio =
      (preferences.supportedMseAudioCodecs ?? supported).includes(track.codec ?? '') &&
      !!audioCodecs[track.codec ?? ''];
    track.mimeType = videoCodec
      ? `video/mp4; codecs="${videoCodec}, ${track.copyAudio ? audioCodecs[track.codec!] : 'mp4a.40.2'}"`
      : undefined;
  }
  if (direct)
    return {
      mode: 'direct',
      videoCodec: video.codec_name === 'hevc' ? 'hevc' : 'h264',
      audioCodec,
      durationSeconds,
      ...skipFields,
      mimeType: '',
      audioTracks,
      defaultAudioTrackIndex,
    };
  if ((!nativeVideo || (!playableContainer && !videoCodec)) && !copyHevc && !transcodeVideo)
    throw new AudioConversionRequiredError(
      video.codec_name === 'hevc'
        ? 'This client cannot decode H.265 and video conversion is disabled.'
        : highBitDepthAvc
          ? 'This client cannot decode 10-bit H.264 and video conversion is disabled.'
          : `This client cannot decode ${video.codec_name ?? 'this'} video.`
    );
  if (video.codec_name !== 'h264' && !copyHevc && !transcodeVideo) {
    throw new AudioConversionRequiredError('Audio conversion requires an H.264 video source.');
  }
  if (!videoCodec) {
    throw new AudioConversionRequiredError(
      'The selected source has no usable H.264 configuration.'
    );
  }
  return {
    mode: 'audio-transcode',
    transcodeVideo,
    ...(videoConversion ? { videoConversion } : {}),
    videoCodec: transcodeVideo ? 'h264' : video.codec_name === 'hevc' ? 'hevc' : 'h264',
    audioCodec,
    audioTracks,
    defaultAudioTrackIndex,
    durationSeconds,
    ...skipFields,
    mimeType: audio?.mimeType ?? `video/mp4; codecs="${videoCodec}, mp4a.40.2"`,
    ...(isMpegTs(probe.format?.format_name) ? { mpegTs: true } : {}),
  };
}

/**
 * How far before the requested time a conversion of an MPEG-TS source starts. Without an index,
 * FFmpeg finds the time by bisecting the file and starts at the next keyframe, which can be after
 * it; the player needs the first frame at the time or before.
 */
export const MPEG_TS_SEEK_LEAD_SECONDS = 8;

/** How far before the seek point a synced track starts: the video starts at the keyframe before. */
export const SYNCED_LEAD_SECONDS = 10;

/** A track another release adds to a file's playback, and where its file is read from. */
export interface SyncedPlayback {
  tracks: Pick<SyncedTracksService, 'forFile'>;
  sources: { findById(sourceId: number): Promise<ContentSource | null> };
}

/** Where FFmpeg is asked to start, for a playback that starts at `startSeconds`. */
export function conversionSeekSeconds(startSeconds: number, mpegTs = false): number {
  return mpegTs ? Math.max(0, startSeconds - MPEG_TS_SEEK_LEAD_SECONDS) : startSeconds;
}

export function audioConversionArgs(
  input: string,
  startSeconds: number,
  audioTrackIndex = 0,
  copyAudio = false,
  videoMode: 'copy' | 'hevc' | 'transcode' = 'copy',
  conversion: Pick<VideoConversionPlan, 'frameRate' | 'maxHeight' | 'threads'> = {
    maxHeight: 1080,
    threads: 1,
  },
  /** The copied track's codec, when `copyAudio`. */
  audioCodec?: string | null,
  /**
   * Play another release's track instead of the file's own (`audioTrackIndex` is then unused):
   * B read from `input`, laid onto this file's timeline by the map, as AAC.
   */
  synced?: {
    input: string;
    track: Pick<RemuxSyncedTrack, 'audioIndex' | 'channels' | 'pieces'>;
    durationSeconds: number;
  }
): string[] {
  const maxWidth = conversion.maxHeight === 1080 ? 1920 : 1280;
  // The track starts a little before the seek point, so it covers the keyframe the video starts at
  const syncedFrom = Math.max(0, startSeconds - SYNCED_LEAD_SECONDS);
  const syncedRead = synced && syncedReadStart(synced.track, synced.durationSeconds, syncedFrom);
  const audioInput = synced
    ? [
        ...(syncedRead !== null && syncedRead !== undefined
          ? ['-ss', String(syncedRead), '-i', synced.input]
          : []),
        '-filter_complex',
        syncedFilter(synced.track, 1, synced.durationSeconds, 'synced', syncedFrom),
      ]
    : [];
  return [
    '-nostdin',
    '-v',
    'error',
    '-rw_timeout',
    '60000000',
    '-protocol_whitelist',
    'http,tcp',
    '-format_whitelist',
    'matroska,webm,mov,avi,asf,flv,ogg,mp3,mpegts',
    '-ss',
    String(startSeconds),
    '-noaccurate_seek',
    '-copyts',
    '-start_at_zero',
    '-i',
    input,
    ...audioInput,
    '-map',
    '0:v:0',
    '-map',
    synced ? '[synced]' : `0:a:${audioTrackIndex}`,
    '-c:v',
    ...(videoMode === 'transcode'
      ? [
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-pix_fmt',
          'yuv420p',
          '-vf',
          `scale=w=min(${maxWidth}\\,iw):h=min(${conversion.maxHeight}\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2`,
          // Only a faster source is slowed: forcing 30 fps would duplicate a film's frames.
          ...(conversion.frameRate ? ['-r', String(conversion.frameRate)] : []),
          '-profile:v',
          'high',
          '-level:v',
          '4.1',
          '-g',
          '60',
        ]
      : videoMode === 'hevc'
        ? ['copy', '-tag:v', 'hvc1']
        : // Blu-ray H.264 repeats its PPS with a different initial QP; Chrome's macOS hardware
          // decoder fails on the change a few seconds in. The filter makes them all identical.
          ['copy', '-bsf:v', 'h264_redundant_pps']),
    '-c:a',
    ...(copyAudio && !synced ? ['copy'] : ['aac', '-ac', '2', '-b:a', '192k']),
    // MPEG-TS carries AAC in ADTS frames, which a fragmented MP4 refuses: FFmpeg only converts
    // them on its own for a plain MP4. AAC that is already raw (Matroska, MP4) passes unchanged.
    ...(copyAudio && !synced && audioCodec === 'aac' ? ['-bsf:a', 'aac_adtstoasc'] : []),
    // The synced track runs to the end of the file; the filter graph runs on the same thread
    ...(synced ? ['-filter_complex_threads', '1'] : []),
    '-threads',
    String(videoMode === 'transcode' ? conversion.threads : 1),
    '-avoid_negative_ts',
    'disabled',
    // delay_moov preserves the original clock; empty_moov would reset every seek to zero.
    '-movflags',
    'delay_moov+frag_keyframe+default_base_moof',
    '-f',
    'mp4',
    'pipe:1',
  ];
}

interface ConversionJob {
  controller: AbortController;
  done: Promise<void>;
}

/**
 * When a failed probe is tried again in the background (it reads only the file's header, which
 * may not be downloaded yet): 6 attempts in all, the first one included.
 */
export const PROBE_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 30 * 60_000];

interface ProbeFailure {
  target: PlaybackTarget;
  /** Attempts so far. */
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Bounded, disk-free audio conversion over the existing decrypted torrent range reader. */
/** How long a file's probe is kept in memory. */
const PROBE_CACHE_MS = 15 * 60_000;

export class AudioPlaybackService {
  private readonly probes = new Map<
    string,
    { expires: number; value: Promise<ProbeResult>; result?: ProbeResult }
  >();
  private readonly jobs = new Map<string, ConversionJob>();
  private readonly processes = new Set<ChildProcess>();
  /** Files whose probe failed, by `sourceId:filePath`, while they are tried again. */
  private readonly probeFailures = new Map<string, ProbeFailure>();
  /** `probeFile` probes in flight, shared by callers that can't cancel theirs. */
  private readonly pendingProbeFiles = new Map<string, Promise<ProbeResult>>();
  private readonly probedListeners = new Set<(target: PlaybackTarget) => void>();
  private closed = false;

  constructor(
    private readonly mediaLoad: MediaLoadClientService,
    private readonly config?: ConfigService,
    private readonly store?: Pick<MediaProbeRepository, 'find' | 'save'>,
    private readonly budget = new ConversionBudget(),
    /** Tracks other releases add (dual-source playback); none without it. */
    private readonly synced?: SyncedPlayback
  ) {}

  /**
   * The delivery with the tracks other releases add after the file's own, each played by
   * converting (B laid onto this file's timeline as AAC): listed only when this file's video
   * plays through Media Source Extensions. A remux lists its own.
   */
  private async withSynced(
    target: PlaybackTarget,
    probe: ProbeResult,
    delivery: PlaybackDelivery
  ): Promise<PlaybackDelivery> {
    if (!this.synced || delivery.mode === 'remux') return delivery;
    const own = delivery.audioTracks ?? [];
    const video = own.find(track => track.mimeType)?.mimeType?.match(/codecs="([^,"]+)/)?.[1];
    if (!video) return delivery;
    const tracks = await this.synced.tracks.forFile(target, probe, [], false).catch(() => []);
    if (!tracks.length) return delivery;
    return {
      ...delivery,
      audioTracks: [
        ...own,
        ...tracks.map((track, index) => ({
          index: own.length + index,
          language: track.language,
          title: track.title,
          codec: 'aac',
          channels: 2,
          isDefault: false,
          canPlayDirect: false,
          copyAudio: false,
          mimeType: `video/mp4; codecs="${video}, mp4a.40.2"`,
          synced: true,
          syncedFrom: track.source.sourceId,
        })),
      ],
    };
  }

  /**
   * The synced track a delivery listed as `listed`, with B's source; null when it is gone. Found
   * by its source and language: its place moves when another one is withdrawn meanwhile.
   */
  private async syncedTrackOf(
    target: PlaybackTarget,
    listed: PlaybackAudioTrack
  ): Promise<{ track: RemuxSyncedTrack; source: ContentSource } | null> {
    const probe = await this.knownProbe(target);
    if (!this.synced || !probe) return null;
    const track = (await this.synced.tracks.forFile(target, probe, [], false)).find(
      item =>
        item.source.sourceId === listed.syncedFrom &&
        streamLanguageCode(item.language ?? undefined) ===
          streamLanguageCode(listed.language ?? undefined)
    );
    const source = track && (await this.synced.sources.findById(track.source.sourceId));
    return track && source ? { track, source } : null;
  }

  /** `VIDEO_CONVERSION`; unset, the older `CONVERT_H265_TO_H264=true` means `always`. */
  videoConversionMode(): VideoConversionMode {
    const mode = this.config?.get('VIDEO_CONVERSION');
    if (mode === 'always' || mode === 'auto' || mode === 'never') return mode;
    return this.config?.get('CONVERT_H265_TO_H264') === true ? 'always' : 'auto';
  }

  /** Whether video may be converted at all (in `auto`, when the CPU has room). */
  canConvertHevc(): boolean {
    return this.videoConversionMode() !== 'never';
  }

  /** The conversion policy now; `replacing` is the viewer whose conversion a new one replaces. */
  private conversionPolicy(replacing?: string): VideoConversionPolicy {
    const mode = this.videoConversionMode();
    if (mode === 'never') return false;
    if (mode === 'always') return true;
    return video => this.budget.plan(video, replacing);
  }

  async inspect(
    target: PlaybackTarget,
    preferences: AudioPlaybackPreferences = {},
    speculative = false,
    signal?: AbortSignal,
    /** The viewer whose running conversion this one would replace (a seek). */
    replacing?: string
  ): Promise<PlaybackDelivery> {
    signal?.throwIfAborted();
    if (this.closed) throw new AudioPlaybackError('Audio playback is shutting down.');
    const cacheKey = `${target.source.id}:${target.filePath}`;
    const cached = this.probes.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      const probe = await cached.value;
      return this.withSynced(
        target,
        probe,
        deliveryFromProbe(probe, preferences, this.conversionPolicy(replacing))
      );
    }
    if (this.probes.size >= 64) {
      for (const [id, entry] of this.probes)
        if (entry.expires <= Date.now()) this.probes.delete(id);
      if (this.probes.size >= 64) this.probes.delete(this.probes.keys().next().value!);
    }
    const value = this.storedOrProbe(target, speculative, signal)
      .then(result => {
        const entry = this.probes.get(cacheKey);
        if (entry?.value === value) entry.result = result;
        return result;
      })
      .catch(error => {
        if (this.probes.get(cacheKey)?.value === value) this.probes.delete(cacheKey);
        throw error;
      });
    this.probes.set(cacheKey, { expires: Date.now() + PROBE_CACHE_MS, value });
    const cancelCache = () => {
      if (this.probes.get(cacheKey)?.value === value) this.probes.delete(cacheKey);
    };
    signal?.addEventListener('abort', cancelCache, { once: true });
    try {
      const probe = await value;
      return await this.withSynced(
        target,
        probe,
        deliveryFromProbe(probe, preferences, this.conversionPolicy(replacing))
      );
    } finally {
      signal?.removeEventListener('abort', cancelCache);
    }
  }

  /**
   * Delivery from a probe that already finished, in memory or stored, without starting one.
   * Null means the file's streams are still unknown.
   */
  async knownDelivery(
    target: PlaybackTarget,
    preferences: AudioPlaybackPreferences = {}
  ): Promise<PlaybackDelivery | null> {
    const cached = this.probes.get(`${target.source.id}:${target.filePath}`);
    let result = cached && cached.expires > Date.now() ? cached.result : undefined;
    if (!result) {
      const stored = await this.store?.find(target.source.id, target.filePath).catch(() => null);
      if (stored) result = JSON.parse(stored) as ProbeResult;
    }
    return result
      ? this.withSynced(
          target,
          result,
          deliveryFromProbe(result, preferences, this.conversionPolicy())
        )
      : null;
  }

  /** The streams of a file whose probe already finished, in memory or stored; null when unknown. */
  async knownProbe(target: PlaybackTarget): Promise<ProbeResult | null> {
    const cached = this.probes.get(`${target.source.id}:${target.filePath}`);
    if (cached && cached.expires > Date.now() && cached.result) return cached.result;
    const stored = await this.store?.find(target.source.id, target.filePath).catch(() => null);
    return stored ? (JSON.parse(stored) as ProbeResult) : null;
  }

  /** A file's streams, probed (and stored) when unknown; reads count as speculative. */
  async probeFile(target: PlaybackTarget, signal?: AbortSignal): Promise<ProbeResult> {
    const known = await this.knownProbe(target);
    if (known) return known;
    // A caller's signal would cancel the probe for everyone sharing it: those probe alone.
    if (signal) return this.storedOrProbe(target, true, signal);
    const key = `${target.source.id}:${target.filePath}`;
    const pending = this.pendingProbeFiles.get(key);
    if (pending) return pending;
    const probe = this.storedOrProbe(target, true).finally(() => {
      if (this.pendingProbeFiles.get(key) === probe) this.pendingProbeFiles.delete(key);
    });
    this.pendingProbeFiles.set(key, probe);
    return probe;
  }

  /** Probe the bytes again for the watch-once gate; never reads or writes a cached/stored probe. */
  async probeFresh(target: PlaybackTarget, signal?: AbortSignal): Promise<ProbeResult> {
    return this.probe(target, true, signal);
  }

  /**
   * Hear of files whose probe failed and then succeeded in the background, so sessions that play
   * them unprobed can be given their delivery.
   */
  onProbed(listener: (target: PlaybackTarget) => void): () => void {
    this.probedListeners.add(listener);
    return () => this.probedListeners.delete(listener);
  }

  /** A torrent file never changes, so a stored probe is reused instead of reading it again. */
  private async storedOrProbe(
    target: PlaybackTarget,
    speculative: boolean,
    signal?: AbortSignal
  ): Promise<ProbeResult> {
    const stored = await this.store?.find(target.source.id, target.filePath).catch(() => null);
    if (stored) return JSON.parse(stored) as ProbeResult;
    let result: ProbeResult;
    try {
      result = await this.probe(target, speculative, signal);
    } catch (error) {
      if (!signal?.aborted && !this.closed) this.probeFailed(target);
      throw error;
    }
    // Kept in memory first: storing is best effort, and listeners read the probe right away.
    this.probes.set(`${target.source.id}:${target.filePath}`, {
      expires: Date.now() + PROBE_CACHE_MS,
      value: Promise.resolve(result),
      result,
    });
    await this.store
      ?.save(target.source.id, target.filePath, JSON.stringify(result))
      .catch(error => logger.warn('AudioPlaybackService', 'Failed to store media probe', error));
    this.probeSucceeded(target);
    return result;
  }

  /** Try a failed probe again later, unless a retry is already waiting. */
  private probeFailed(target: PlaybackTarget): void {
    const key = `${target.source.id}:${target.filePath}`;
    const failure = this.probeFailures.get(key) ?? { target, attempts: 0 };
    if (failure.timer) return;
    failure.attempts++;
    const delay = PROBE_RETRY_DELAYS_MS[failure.attempts - 1];
    if (delay === undefined) {
      this.probeFailures.delete(key);
      logger.warn(
        'AudioPlaybackService',
        `Source ${target.source.id}: probing failed ${failure.attempts} times; giving up until it plays again`
      );
      return;
    }
    failure.timer = setTimeout(() => {
      failure.timer = undefined;
      if (this.closed) return;
      // A failure schedules the next attempt (probeFailed); a success tells the listeners.
      void this.storedOrProbe(failure.target, true).catch(() => undefined);
    }, delay);
    failure.timer.unref?.();
    this.probeFailures.set(key, failure);
  }

  private probeSucceeded(target: PlaybackTarget): void {
    const key = `${target.source.id}:${target.filePath}`;
    const failure = this.probeFailures.get(key);
    if (!failure) return;
    clearTimeout(failure.timer);
    this.probeFailures.delete(key);
    logger.info(
      'AudioPlaybackService',
      `Source ${target.source.id}: probed after ${failure.attempts} failed attempts`
    );
    for (const listener of this.probedListeners) listener(target);
  }

  private async probe(
    target: PlaybackTarget,
    speculative = false,
    signal?: AbortSignal
  ): Promise<ProbeResult> {
    logger.debug('AudioPlaybackService', 'Inspecting source audio', {
      sourceId: target.source.id,
      speculative,
    });
    const input = await openSourceInput(this.mediaLoad, target, speculative);
    try {
      const result = (await this.runProbe(
        input.url,
        [
          '-show_streams',
          '-show_format',
          '-show_entries',
          'stream=codec_type,codec_name,profile,pix_fmt,width,height,r_frame_rate,avg_frame_rate,channels:stream_tags=language,title:stream_disposition=default,forced,hearing_impaired,comment:chapter=start_time:chapter_tags=title:format=duration,format_name',
        ],
        signal,
        input.close
      )) as ProbeResult;
      // Only the video header is dumped: fonts attached to anime releases are streams too, and
      // dumping their data would run to megabytes.
      const video = result.streams?.find(stream => stream.codec_type === 'video');
      if (video) {
        const data = (await this.runProbe(
          input.url,
          ['-select_streams', 'v:0', '-show_data', '-show_entries', 'stream=extradata'],
          signal,
          input.close
        )) as ProbeResult;
        const extradata = data.streams?.[0]?.extradata;
        if (extradata) video.extradata = extradata;
      }
      return result;
    } finally {
      await input.close();
    }
  }

  private async runProbe(
    url: string,
    args: string[],
    signal: AbortSignal | undefined,
    closeInput: () => Promise<void>
  ): Promise<unknown> {
    signal?.throwIfAborted();
    if (this.closed || this.processes.size >= 4)
      throw new AudioPlaybackError('Audio preparation is busy. Retry shortly.');
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-rw_timeout',
        '30000000',
        '-protocol_whitelist',
        'http,tcp',
        '-format_whitelist',
        'matroska,webm,mov,avi,asf,flv,ogg,mp3,mpegts',
        // Container headers carry everything inspected; the 5 MB default waits on extra pieces.
        '-probesize',
        String(PROBE_SIZE_BYTES),
        ...args,
        '-of',
        'json',
        url,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    this.processes.add(child);
    const cancel = () => {
      this.processes.delete(child);
      child.kill('SIGKILL');
      void closeInput();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let body = '';
    let failure: string | undefined;
    child.stdout.on('data', chunk => {
      body += chunk.toString();
      if (body.length > 1024 * 1024) {
        failure = 'ffprobe output is too large';
        child.kill('SIGKILL');
      }
    });
    const stderr = collectStderr(child.stderr);
    const timeout = setTimeout(() => {
      failure = 'ffprobe timed out';
      child.kill('SIGKILL');
    }, 45_000);
    timeout.unref();
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', () =>
          reject(new AudioPlaybackError('FFmpeg is unavailable. Install FFmpeg on the backend.'))
        );
        child.once('close', code =>
          code === 0 && !failure
            ? resolve()
            : reject(
                new AudioPlaybackError(
                  'The source audio could not be inspected. Retry playback.',
                  503,
                  failure ?? (stderr() || `ffprobe exited with ${code}`)
                )
              )
        );
      });
      return JSON.parse(body);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      this.processes.delete(child);
    }
  }

  async stream(
    target: PlaybackTarget,
    owner: string,
    startSeconds: number,
    expiresAt: Date,
    signal: AbortSignal,
    audioTrackIndex?: number,
    copyAudio = false,
    transcodeVideo = false,
    onStage?: (stage: AudioStreamStage) => void
  ): Promise<Response> {
    const stages = onStage ? stageReporter(onStage) : undefined;
    if (transcodeVideo && !this.canConvertHevc())
      throw new AudioPlaybackError('Video conversion is disabled.', 422);
    // Reinspect the source; query parameters cannot enable conversion against server policy.
    const delivery = await this.inspect(
      target,
      {
        supportedAudioCodecs: ['aac', 'mp3', 'ac3', 'eac3', 'opus', 'flac', 'vorbis'],
        nativeAudioTracks: true,
        allowHevc: !transcodeVideo,
        supportedMseVideoCodecs: transcodeVideo ? ['h264'] : ['h264', 'hevc'],
      },
      false,
      undefined,
      owner
    );
    if (
      !Number.isFinite(startSeconds) ||
      startSeconds < 0 ||
      startSeconds >= delivery.durationSeconds
    ) {
      throw new AudioPlaybackError(
        'The requested playback position is outside the selected video.',
        422
      );
    }
    const selectedAudioTrack = audioTrackIndex ?? delivery.defaultAudioTrackIndex ?? 0;
    if (
      !Number.isInteger(selectedAudioTrack) ||
      !delivery.audioTracks?.some(track => track.index === selectedAudioTrack)
    ) {
      throw new AudioPlaybackError('The requested audio track is unavailable.', 422);
    }
    const selected = delivery.audioTracks?.find(track => track.index === selectedAudioTrack);
    if (!selected?.mimeType)
      throw new AudioPlaybackError('The selected source cannot be remuxed for playback.', 422);
    // Another release's track: its file is read beside this one
    const synced = selected.synced ? await this.syncedTrackOf(target, selected) : null;
    if (selected.synced && !synced)
      throw new AudioPlaybackError('The requested audio track is unavailable.', 422);
    const previous = this.jobs.get(owner);
    previous?.controller.abort();
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });
    const job = { controller, done };
    this.jobs.set(owner, job);
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    let input: Awaited<ReturnType<typeof openSourceInput>> | undefined;
    let syncedInput: Awaited<ReturnType<typeof openSourceInput>> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let timeline: FragmentedMp4Timeline | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let killTimeout: ReturnType<typeof setTimeout> | undefined;
    let preparationTimeout: ReturnType<typeof setTimeout> | undefined;
    let cleaning: Promise<void> | undefined;
    let releaseCpu: (() => void) | undefined;
    const cleanup = (): Promise<void> =>
      (cleaning ??= (async () => {
        signal.removeEventListener('abort', abort);
        releaseCpu?.();
        stages?.stop();
        if (expiry) clearTimeout(expiry);
        if (preparationTimeout) clearTimeout(preparationTimeout);
        timeline?.destroy();
        if (child && child.exitCode === null && child.signalCode === null) {
          const stopped = new Promise<void>(resolve => child!.once('close', () => resolve()));
          child.kill('SIGTERM');
          killTimeout = setTimeout(() => child?.kill('SIGKILL'), 2000);
          killTimeout.unref();
          // Wake blocked pipe/network I/O instead of waiting for the input timeout.
          child.stdout?.destroy();
          await input?.close();
          await syncedInput?.close();
          await stopped;
        }
        if (killTimeout) clearTimeout(killTimeout);
        if (child) this.processes.delete(child);
        await input?.close();
        await syncedInput?.close();
        if (this.jobs.get(owner) === job) this.jobs.delete(owner);
        resolveDone();
      })());
    try {
      await previous?.done;
      if (controller.signal.aborted)
        throw new AudioPlaybackError('Audio preparation was cancelled.');
      if (this.closed || this.jobs.size > 2 || this.processes.size >= 4) {
        throw new AudioPlaybackError('Audio conversion is busy. Retry shortly.');
      }
      input = await openSourceInput(
        this.mediaLoad,
        { ...target, durationSeconds: delivery.durationSeconds },
        false,
        stages && (state => stages.tell(state === 'waiting' ? 'downloading' : 'converting'))
      );
      if (synced)
        syncedInput = await openSourceInput(this.mediaLoad, {
          source: synced.source,
          filePath: synced.track.source.filePath,
          matchKind: synced.track.source.matchKind,
        });
      if (controller.signal.aborted)
        throw new AudioPlaybackError('Audio preparation was cancelled.');
      // The conversion is planned again from the probed video and counted in one step (no await
      // between), so two streams starting at once can't both take the same spare CPU; a plan that
      // no longer fits at 1080p may still fit at 720p.
      let conversion = delivery.videoConversion;
      if (conversion && this.videoConversionMode() === 'auto') {
        const video = (await this.knownProbe(target))?.streams?.find(
          stream => stream.codec_type === 'video'
        );
        // A seek may have replaced this job meanwhile: nothing is reserved or started for it.
        if (controller.signal.aborted)
          throw new AudioPlaybackError('Audio preparation was cancelled.');
        const plan = video ? this.budget.plan(video, owner) : null;
        if (!plan)
          throw new AudioConversionRequiredError(
            'The server has no CPU to spare to convert this video right now.'
          );
        conversion = plan;
      }
      if (conversion) releaseCpu = this.budget.reserve(owner, conversion.cores);
      const spawnStartedAt = performance.now();
      child = spawn(
        'ffmpeg',
        audioConversionArgs(
          input.url,
          conversionSeekSeconds(startSeconds, delivery.mpegTs),
          selectedAudioTrack,
          copyAudio,
          delivery.transcodeVideo ? 'transcode' : delivery.videoCodec === 'hevc' ? 'hevc' : 'copy',
          conversion,
          selected.codec,
          synced && syncedInput
            ? {
                input: syncedInput.url,
                track: synced.track,
                durationSeconds: delivery.durationSeconds,
              }
            : undefined
        ),
        {
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      this.processes.add(child);
      child.stderr!.resume();
      controller.signal.addEventListener(
        'abort',
        () => {
          void cleanup();
        },
        { once: true }
      );
      expiry = setTimeout(abort, Math.max(1, expiresAt.getTime() - Date.now()));
      expiry.unref();
      const running = child;
      const exited = new Promise<number | null>(resolve =>
        running.once('close', code => resolve(code))
      );
      // Do not send a 200 response until the muxer has produced a usable output header.
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(
            new AudioPlaybackError(
              'Audio conversion timed out waiting for source data. Retry playback.'
            )
          );
          abort();
        }, 45_000);
        const finish = (error?: Error) => {
          clearTimeout(timeout);
          running.stdout!.removeListener('readable', readable);
          running.removeListener('error', failed);
          running.removeListener('close', closed);
          controller.signal.removeEventListener('abort', cancelled);
          if (error) reject(error);
          else resolve();
        };
        const readable = () => {
          logger.debug('AudioPlaybackService', 'FFmpeg produced its first output', {
            sourceId: target.source.id,
            elapsedMs: Math.round(performance.now() - spawnStartedAt),
            copyAudio,
            transcodeVideo: delivery.transcodeVideo === true,
          });
          finish();
        };
        const failed = () =>
          finish(new AudioPlaybackError('FFmpeg is unavailable. Install FFmpeg on the backend.'));
        const closed = () =>
          finish(
            new AudioPlaybackError('The source audio could not be converted. Retry playback.')
          );
        const cancelled = () => finish(new AudioPlaybackError('Audio preparation was cancelled.'));
        running.stdout!.once('readable', readable);
        running.once('error', failed);
        running.once('close', closed);
        controller.signal.addEventListener('abort', cancelled, { once: true });
      });
      timeline = new FragmentedMp4Timeline();
      preparationTimeout = setTimeout(abort, 45_000);
      preparationTimeout.unref();
      // Consume errors even if initialization fails before the response is returned.
      timeline.on('error', () => abort());
      running.stdout!.pipe(timeline);
      const timestampOffset = await timeline.initialized;
      clearTimeout(preparationTimeout);
      const iterator = timeline[Symbol.asyncIterator]();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(output) {
          try {
            const next = await iterator.next();
            if (cancelled) return;
            if (next.done) {
              const code = await exited;
              if (code !== 0 || controller.signal.aborted)
                throw new Error('Audio conversion stopped before completion.');
              output.close();
              await cleanup();
            } else output.enqueue(next.value);
          } catch (error) {
            if (!cancelled) output.error(error);
            await cleanup();
          }
        },
        async cancel() {
          cancelled = true;
          abort();
          await cleanup();
          await iterator.return?.().catch(() => undefined);
        },
      });
      stages?.tell('ready');
      return new Response(body, {
        headers: {
          'Content-Type': 'video/mp4',
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Playback-Timestamp-Offset': String(timestampOffset),
          'Access-Control-Expose-Headers': 'X-Playback-Timestamp-Offset',
        },
      });
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.jobs.values()) job.controller.abort();
    for (const child of this.processes) child.kill('SIGKILL');
    for (const failure of this.probeFailures.values()) clearTimeout(failure.timer);
    this.probeFailures.clear();
    await Promise.all([...this.jobs.values()].map(job => job.done));
    this.probes.clear();
  }
}
