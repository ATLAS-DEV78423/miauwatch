import { logger } from '@logger';
import type {
  SyncMeasurement,
  SyncPriority,
  SyncRequest,
  SyncStatus,
  TargetRef,
} from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';
import type { SyncMap } from '@entities/sync-map.entity';
import type { SyncMapRepository } from '@repositories/sync-map.repository';
import { syncKeyHash, syncRequestOf } from '@repositories/sync-map.repository';
import { qualityRank } from '@services/playback/source-filters';
import { streamLanguageCode } from '@utils/stream-language.util';

import { pictureRank } from './picture';
import { MIN_SYNC_CONFIDENCE } from './synced-tracks.service';

/** A pair whose measurement failed this many times is not measured again. */
export const MAX_ATTEMPTS = 3;
/** How long a caller waits on a measurement: a couple of minutes each, behind others queued. */
export const MEASURE_TIMEOUT_MS = 20 * 60 * 1000;

interface ProbeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  tags?: { language?: string; title?: string };
  disposition?: { comment?: number; default?: number };
}

/** What pairing reads of a probed file. */
export interface ProbedFile {
  /** Video frame in pixels; 0 when unknown. */
  width: number;
  height: number;
  /** Audio tracks by ordinal (`0:a:N`), commentary marked. */
  audio: Array<{ language: string; commentary: boolean }>;
}

const COMMENTARY = /commentary|commento|kommentar|commentaire|comentario/i;

export function probedFile(result: string | { streams?: ProbeStream[] }): ProbedFile | null {
  let parsed: { streams?: ProbeStream[] };
  try {
    parsed =
      typeof result === 'string' ? (JSON.parse(result) as { streams?: ProbeStream[] }) : result;
  } catch {
    return null;
  }
  const streams = parsed.streams ?? [];
  const video = streams.find(stream => stream.codec_type === 'video' && stream.height);
  return {
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    audio: streams
      .filter(stream => stream.codec_type === 'audio')
      .map(stream => ({
        language: streamLanguageCode(stream.tags?.language),
        commentary: stream.disposition?.comment === 1 || COMMENTARY.test(stream.tags?.title ?? ''),
      })),
  };
}

/** Whether A's picture is a resolution class above B's: from their frames, else their labels. */
export function betterPicture(
  a: { source: Pick<ContentSource, 'quality'>; file: ProbedFile },
  b: { source: Pick<ContentSource, 'quality'>; file: ProbedFile }
): boolean {
  const rankA = pictureRank(a.file);
  const rankB = pictureRank(b.file);
  if (rankA >= 0 && rankB >= 0) return rankA > rankB;
  return qualityRank(a.source) > qualityRank(b.source);
}

/** The first non-commentary audio track in this language, or -1. */
export const trackIn = (file: ProbedFile, language: string) =>
  file.audio.findIndex(track => !track.commentary && track.language === language);

export { qualityRank };

export interface Candidate {
  source: ContentSource;
  filePath: string;
  file: ProbedFile;
}

/**
 * The pair to measure for a file the viewer plays in `language` (B): the best-looking other
 * source (A) that lacks the language. A track in a language both carry (the bridge) lines the two
 * up best, and the map is then moved onto B's dub; without one, A's English (else first) track is
 * compared with the dub itself, whose music and effects are A's. Null when no source looks better,
 * or A has no tagged track.
 */
export function choosePair(
  b: Candidate,
  others: readonly Candidate[],
  language: string
): SyncRequest | null {
  const dubIndex = trackIn(b.file, language);
  if (dubIndex < 0) return null;
  const better = (a: Candidate) => betterPicture(a, b);
  const pairs = others
    .filter(a => a.source.id !== b.source.id && trackIn(a.file, language) < 0 && better(a))
    .flatMap(a => {
      const tracks = a.file.audio
        .map((track, index) => ({ ...track, index }))
        .filter(track => !track.commentary && track.language !== 'und');
      const bridge = tracks.find(track => trackIn(b.file, track.language) >= 0);
      if (bridge) return [{ a, aIndex: bridge.index, bIndex: trackIn(b.file, bridge.language) }];
      // No language in common: A's track straight against the dub
      const direct = tracks.find(track => track.language === 'en') ?? tracks[0];
      return direct ? [{ a, aIndex: direct.index, bIndex: dubIndex }] : [];
    })
    .sort(
      (x, y) =>
        y.a.file.width - x.a.file.width ||
        y.a.file.height - x.a.file.height ||
        qualityRank(y.a.source) - qualityRank(x.a.source) ||
        y.a.source.streamingScore - x.a.source.streamingScore
    );
  const best = pairs[0];
  if (!best) return null;
  return {
    a: {
      target: { sourceId: best.a.source.id, filePath: best.a.filePath, matchKind: 'movie' },
      audioIndex: best.aIndex,
    },
    b: {
      target: { sourceId: b.source.id, filePath: b.filePath, matchKind: 'movie' },
      audioIndex: best.bIndex,
      // The map moves onto the dub only when the bridge isn't the dub itself
      ...(best.bIndex !== dubIndex ? { dubIndex } : {}),
    },
    video: true,
  };
}

export interface SyncPairingDeps {
  maps: Pick<
    SyncMapRepository,
    'complete' | 'failed' | 'find' | 'forSource' | 'pending' | 'reported' | 'requested'
  >;
  sources: { findById(sourceId: number): Promise<ContentSource | null> };
  mediaLoad: {
    requestSync(
      a: ContentSource,
      b: ContentSource,
      request: SyncRequest,
      priority: SyncPriority
    ): Promise<SyncStatus>;
    onSyncChanged(listener: (status: SyncStatus) => void, onResync?: () => void): () => void;
  };
  /** A map good enough to play was stored, or one was withdrawn: A's remux takes or drops its track. */
  onMapsChanged?: (a: TargetRef) => Promise<void> | void;
  now?: () => number;
}

/** What a measurement came to for whoever waits on it. */
export type SyncOutcome = 'failed' | 'playable' | 'rejected';

/** Whether a stored map's result is good enough to play. */
export const playableMap = (result: {
  rejected: string | null;
  confidence: number;
  video?: { verdict: string };
}) =>
  !result.rejected &&
  result.confidence >= MIN_SYNC_CONFIDENCE &&
  result.video?.verdict !== 'disagrees';

/**
 * Whether a stored row plays: its own columns decide (a viewer's `reported` rejection lives
 * only there), with the video verdict read from the stored result.
 */
export function playableRow(row: Pick<SyncMap, 'confidence' | 'rejected' | 'result'>): boolean {
  let video: { verdict: string } | undefined;
  try {
    video = row.result ? (JSON.parse(row.result) as SyncMeasurement).video : undefined;
  } catch {
    return false;
  }
  return playableMap({ rejected: row.rejected, confidence: row.confidence ?? 0, video });
}

/**
 * Measures pairs of a movie's files (a better picture from one source, the viewer's language
 * from another) through media-load, and stores the maps it reports.
 */
export class SyncPairingService {
  private readonly now: () => number;
  private unsubscribe: (() => void) | null = null;
  /** Who waits on a measurement, by its key hash. */
  private readonly waiting = new Map<string, Array<(outcome: SyncOutcome) => void>>();

  constructor(private readonly deps: SyncPairingDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Listens for results and asks again for what was pending before a restart. */
  start(): void {
    this.unsubscribe = this.deps.mediaLoad.onSyncChanged(
      status => void this.record(status),
      () => void this.resume()
    );
    void this.resume();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * The map from `a` onto `b` for `request`: a stored result when there is one (a failure only
   * once it is out of attempts), else measured now, ahead of background work. Resolves once
   * media-load reports it; `failed` when that fails or takes longer than `timeoutMs`.
   */
  async measure(
    a: ContentSource,
    b: ContentSource,
    request: SyncRequest,
    language: string,
    timeoutMs = MEASURE_TIMEOUT_MS
  ): Promise<SyncOutcome> {
    const keyHash = syncKeyHash(request);
    const row = await this.deps.maps.find(keyHash);
    if (row?.state === 'complete') return playableRow(row) ? 'playable' : 'rejected';
    if (row?.state === 'failed' && row.attempts >= MAX_ATTEMPTS) return 'failed';
    const outcome = new Promise<SyncOutcome>(resolve => {
      const timer = setTimeout(() => settle('failed'), timeoutMs);
      timer.unref?.();
      const settle = (value: SyncOutcome) => {
        clearTimeout(timer);
        const list = this.waiting.get(keyHash);
        const rest = list?.filter(item => item !== settle);
        if (rest?.length) this.waiting.set(keyHash, rest);
        else this.waiting.delete(keyHash);
        resolve(value);
      };
      this.waiting.set(keyHash, [...(this.waiting.get(keyHash) ?? []), settle]);
    });
    try {
      if (row?.state !== 'pending')
        await this.deps.maps.requested(request, language, new Date(this.now()));
      // A reported pair waits on its dense measurement: ask for that one, not a normal one
      const ask = row?.dense ? { ...request, dense: true } : request;
      const status = await this.deps.mediaLoad.requestSync(a, b, ask, 'next');
      // Already finished in media-load (asked before): stored now, which settles the wait
      if (status.state === 'complete' || status.state === 'failed') await this.record(status);
    } catch (error) {
      logger.warn(
        'SyncPairingService',
        `Measuring source ${a.id} against ${b.id} failed: ${error instanceof Error ? error.message : String(error)}`
      );
      this.settle(keyHash, 'failed');
    }
    return outcome;
  }

  private settle(keyHash: string, outcome: SyncOutcome): void {
    for (const settle of this.waiting.get(keyHash) ?? []) settle(outcome);
  }

  /**
   * A viewer heard A's combined track from `fromSourceId` in `language` out of sync. The map
   * playing it (the most confident one) is measured again with dense windows; one that already
   * was is rejected. Either way it stops playing until a new map is stored.
   */
  async report(
    a: TargetRef,
    fromSourceId: number,
    language: string
  ): Promise<'rejected' | 'remeasuring' | null> {
    const code = streamLanguageCode(language);
    const row = (await this.deps.maps.forSource(a.sourceId))
      .filter(
        item =>
          item.aSourceId === a.sourceId &&
          item.aFilePath === a.filePath &&
          item.bSourceId === fromSourceId &&
          item.state === 'complete' &&
          item.rejected === null &&
          streamLanguageCode(item.language) === code
      )
      .sort((x, y) => (y.confidence ?? 0) - (x.confidence ?? 0))[0];
    if (!row) return null;
    const [aSource, bSource] = await Promise.all([
      this.deps.sources.findById(row.aSourceId),
      this.deps.sources.findById(row.bSourceId),
    ]);
    const remeasure = !row.dense && !!aSource && !!bSource;
    await this.deps.maps.reported(row, remeasure, new Date(this.now()));
    logger.info(
      'SyncPairingService',
      `Map ${row.id} reported out of sync: ${remeasure ? 'measuring again' : 'rejected'}`
    );
    if (remeasure)
      await this.deps.mediaLoad
        .requestSync(aSource, bSource, { ...syncRequestOf(row), dense: true }, 'next')
        // Already measured in media-load: no event will follow, so it is stored now
        .then(status => this.record(status))
        .catch(error =>
          logger.warn(
            'SyncPairingService',
            `Measuring map ${row.id} again failed: ${error instanceof Error ? error.message : String(error)}`
          )
        );
    await this.deps.onMapsChanged?.({
      sourceId: row.aSourceId,
      filePath: row.aFilePath,
      matchKind: 'movie',
    });
    return remeasure ? 'remeasuring' : 'rejected';
  }

  private async record(status: SyncStatus): Promise<void> {
    if (status.state !== 'complete' && status.state !== 'failed') return;
    const keyHash = syncKeyHash(status.request);
    const dense = !!status.request.dense;
    try {
      if (status.state === 'complete' && status.result) {
        const landed = await this.deps.maps.complete(
          keyHash,
          status.result,
          dense,
          new Date(this.now())
        );
        if (!landed) return await this.settleFromRow(keyHash);
        const playable = playableMap(status.result);
        if (playable) await this.deps.onMapsChanged?.(status.request.a.target);
        this.settle(keyHash, playable ? 'playable' : 'rejected');
      } else {
        const landed = await this.deps.maps.failed(keyHash, status.error ?? 'failed', dense);
        if (!landed) return await this.settleFromRow(keyHash);
        this.settle(keyHash, 'failed');
      }
    } catch (error) {
      this.settle(keyHash, 'failed');
      logger.warn(
        'SyncPairingService',
        `Storing a measurement failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * A result the row wasn't waiting on (stale, or not the dense one it asked for): whoever
   * waits gets the row's own state, or keeps waiting while it is still pending.
   */
  private async settleFromRow(keyHash: string): Promise<void> {
    if (!this.waiting.has(keyHash)) return;
    const row = await this.deps.maps.find(keyHash);
    if (row?.state === 'pending') return;
    if (row?.state === 'complete') this.settle(keyHash, playableRow(row) ? 'playable' : 'rejected');
    else this.settle(keyHash, 'failed');
  }

  /** Asks media-load again for every pending row; it answers known keys with their status. */
  private async resume(): Promise<void> {
    try {
      for (const row of await this.deps.maps.pending()) {
        const [a, b] = await Promise.all([
          this.deps.sources.findById(row.aSourceId),
          this.deps.sources.findById(row.bSourceId),
        ]);
        if (!a || !b) continue;
        const status = await this.deps.mediaLoad
          .requestSync(a, b, syncRequestOf(row), 'background')
          .catch(() => null);
        // Already finished (an event missed while away): store it now
        if (status) await this.record(status);
      }
    } catch (error) {
      logger.warn(
        'SyncPairingService',
        `Resuming measurements failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
}
