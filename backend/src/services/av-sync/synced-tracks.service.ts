import { logger } from '@logger';
import type { RemuxSyncedTrack, SyncMapPiece, SyncMeasurement } from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';
import type { SyncMap } from '@entities/sync-map.entity';
import type { SyncMapRepository } from '@repositories/sync-map.repository';
import type { ProbeResult } from '@services/playback/audio-playback.service';
import type { PlaybackTarget } from '@services/playback/playback-target';
import { probedLanguages, streamLanguageCode } from '@utils/stream-language.util';

import { pictureRank } from './picture';

/** A map is laid into a remux only from this confidence (the bridge's maps measured 1.00). */
export const MIN_SYNC_CONFIDENCE = 0.6;

export interface SyncedTracksDeps {
  maps: Pick<SyncMapRepository, 'forSource'>;
  probes: { find(sourceId: number, filePath: string): Promise<string | null> };
  /** Whether B's file is stored whole: a remux reading it waits until it is. */
  isFileComplete(sourceId: number, filePath: string): Promise<boolean>;
  /**
   * Whether B's source can be streamed while it downloads, for a live conversion: one that
   * hasn't failed here and has someone to download it from. Unset, B must be stored whole.
   */
  streamable?(source: ContentSource): boolean;
  /**
   * Whether media-load builds synced tracks into remuxes (1.6); an older one would drop them
   * silently. Live conversions run here and need no support.
   */
  supported(): boolean;
  /** A's source, for the offer's quality label. */
  sources?: { findById(sourceId: number): Promise<ContentSource | null> };
}

/** Switching a playing file (B) to a better picture (A) that carries B's language as a synced track. */
export interface DualSourceOffer {
  sourceId: number;
  filePath: string;
  /** The synced track's index in A's delivery (after A's own tracks). */
  audioTrackIndex: number;
  /** What the viewer would see and hear: quality labels (`4K`, `1080p`) and ISO 639-1 languages. */
  video: { quality: string | null; language: string | null };
  audio: { quality: string | null; language: string };
}

/**
 * A file's picture as viewers name it: from its probed frame (width first, so a widescreen 1080p
 * release at 1920×800 is 1080p), else the source's quality.
 */
export function qualityLabel(
  probe: ProbeResult | null,
  source: Pick<ContentSource, 'quality'> | null
): string | null {
  const video = probe?.streams?.find(stream => stream.codec_type === 'video');
  const frame = { width: video?.width ?? 0, height: video?.height ?? 0 };
  const rank = pictureRank(frame);
  if (rank >= 4) return '4K';
  if (rank === 3) return '1440p';
  if (rank === 2) return '1080p';
  if (rank === 1) return '720p';
  if (frame.height > 0) return `${frame.height}p`;
  return source?.quality ?? null;
}

const parsed = (stored: string | null): ProbeResult | null => {
  try {
    return stored ? (JSON.parse(stored) as ProbeResult) : null;
  } catch {
    return null;
  }
};

const samePieces = (one: SyncMapPiece[], two: SyncMapPiece[]) =>
  JSON.stringify(one) === JSON.stringify(two);

/**
 * The audio tracks other releases add to a file's remux: for each language the file lacks, the
 * most confident measured map onto it (accepted, not contradicted by the pictures), whose source
 * file is stored. A track the remux already has stays while its source is gone, so evicting B
 * never takes it away.
 */
export class SyncedTracksService {
  constructor(private readonly deps: SyncedTracksDeps) {}

  async forFile(
    target: Pick<PlaybackTarget, 'filePath'> & { source: { id: number } },
    probe: ProbeResult,
    built: readonly RemuxSyncedTrack[] = [],
    /** For a remux (built by media-load, 1.6 on), else for a live conversion (built here). */
    remux = true
  ): Promise<RemuxSyncedTrack[]> {
    if (remux && !this.deps.supported()) return [];
    try {
      const own = new Set(probedLanguages(probe).audio);
      const rows = (await this.deps.maps.forSource(target.source.id)).filter(
        row =>
          row.aSourceId === target.source.id &&
          row.aFilePath === target.filePath &&
          row.state === 'complete' &&
          row.rejected === null &&
          (row.confidence ?? 0) >= MIN_SYNC_CONFIDENCE &&
          !own.has(streamLanguageCode(row.language))
      );
      rows.sort((x, y) => (y.confidence ?? 0) - (x.confidence ?? 0));
      const chosen = new Map<string, RemuxSyncedTrack>();
      for (const row of rows) {
        const language = streamLanguageCode(row.language);
        if (chosen.has(language)) continue;
        const track = await this.trackOf(row, built, remux);
        if (track) chosen.set(language, track);
      }
      return [...chosen.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([, track]) => track);
    } catch (error) {
      logger.warn(
        'SyncedTracksService',
        `Synced tracks of source ${target.source.id} are unavailable: ${error instanceof Error ? error.message : String(error)}`
      );
      return [];
    }
  }

  /**
   * The better picture a playing file's language can move to: the most confident map onto this
   * file (B) in `language` whose source (A) lists it as a synced track. Null when there is none.
   */
  async offerFor(
    b: PlaybackTarget,
    language: string | undefined,
    /** Only a map from this file: the one a search checked for the viewer. */
    a?: { sourceId: number; filePath: string }
  ): Promise<DualSourceOffer | null> {
    const code = streamLanguageCode(language);
    if (code === 'und' || b.matchKind !== 'movie') return null;
    try {
      const rows = (await this.deps.maps.forSource(b.source.id))
        .filter(
          row =>
            row.bSourceId === b.source.id &&
            row.bFilePath === b.filePath &&
            (!a || (row.aSourceId === a.sourceId && row.aFilePath === a.filePath)) &&
            row.state === 'complete' &&
            row.rejected === null &&
            (row.confidence ?? 0) >= MIN_SYNC_CONFIDENCE &&
            streamLanguageCode(row.language) === code
        )
        .sort((x, y) => (y.confidence ?? 0) - (x.confidence ?? 0));
      for (const row of rows) {
        const a = { source: { id: row.aSourceId }, filePath: row.aFilePath };
        const probe = parsed(await this.deps.probes.find(row.aSourceId, row.aFilePath));
        if (!probe) continue;
        const tracks = await this.forFile(a, probe, [], false);
        const position = tracks.findIndex(
          track =>
            track.source.sourceId === b.source.id &&
            track.source.filePath === b.filePath &&
            // B can bring several languages: each is a track of its own
            streamLanguageCode(track.language ?? undefined) === code
        );
        if (position < 0) continue;
        const own = (probe.streams ?? []).filter(stream => stream.codec_type === 'audio');
        const source = (await this.deps.sources?.findById(row.aSourceId)) ?? null;
        const bProbe = parsed(await this.deps.probes.find(b.source.id, b.filePath));
        return {
          sourceId: row.aSourceId,
          filePath: row.aFilePath,
          audioTrackIndex: own.length + position,
          video: {
            quality: qualityLabel(probe, source),
            language: probedLanguages(probe).audio.find(item => item !== 'und') ?? null,
          },
          audio: { quality: qualityLabel(bProbe, b.source), language: code },
        };
      }
    } catch (error) {
      logger.warn(
        'SyncedTracksService',
        `No dual-source offer for source ${b.source.id}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return null;
  }

  /**
   * The track a map lays in, or null when B can't be read for it. A remux is built in one pass,
   * so it reads B only once B is stored whole; a live conversion reads B as it plays, fetching
   * what isn't stored yet, so a B whose source streams will do.
   */
  private async trackOf(
    row: SyncMap,
    built: readonly RemuxSyncedTrack[],
    remux: boolean
  ): Promise<RemuxSyncedTrack | null> {
    let measurement: SyncMeasurement;
    try {
      measurement = JSON.parse(row.result ?? '') as SyncMeasurement;
    } catch {
      return null;
    }
    if (!measurement.pieces?.length || measurement.video?.verdict === 'disagrees') return null;
    const audioIndex = row.bDub ?? row.bAudio;
    const stored = await this.deps.probes.find(row.bSourceId, row.bFilePath).catch(() => null);
    const stream = stored
      ? ((JSON.parse(stored) as ProbeResult).streams ?? []).filter(
          item => item.codec_type === 'audio'
        )[audioIndex]
      : undefined;
    const track: RemuxSyncedTrack = {
      source: { sourceId: row.bSourceId, filePath: row.bFilePath, matchKind: 'movie' },
      audioIndex,
      pieces: measurement.pieces,
      channels: stream?.channels ?? null,
      language: stream?.tags?.language ?? row.language,
      title: stream?.tags?.title ?? null,
    };
    const already = built.find(
      item =>
        item.source.sourceId === track.source.sourceId &&
        item.source.filePath === track.source.filePath &&
        item.audioIndex === audioIndex &&
        samePieces(item.pieces, track.pieces)
    );
    if (already) return already;
    const complete = await this.deps
      .isFileComplete(row.bSourceId, row.bFilePath)
      .catch(() => false);
    if (complete) return track;
    if (remux || !this.deps.streamable || !this.deps.sources) return null;
    const source = await this.deps.sources.findById(row.bSourceId).catch(() => null);
    return source && this.deps.streamable(source) ? track : null;
  }
}
