import type { TimeCoverage } from '@miauwatch/service-contracts';

import type { StorageService } from '../../storage/storage.service';
import type { EncryptedStorageLayout, Storage } from '../../storage/types';
import { isPieceInBitfield } from '../download.utils';
import { EncryptedFileReader } from '../encrypted-file-reader';
import type { EngineConfig } from '../engine-config';
import { startsOnKeyframe } from './hls-audio';
import { isFileStored } from './layout';
import {
  type ByteRange,
  keyframeIndex,
  mergeRanges,
  MissingBytesError,
  readTimeIndex,
  type TimeIndex,
} from './time-index';
import type { TorrentAttacher } from './torrent-attacher';
import type { SegmentTimeline } from './types';

const UNKNOWN: TimeCoverage = {
  verifiedThroughSeconds: null,
  covered: false,
  durationSeconds: null,
  ranges: [],
};
/** Indexes kept: a check is repeated every few seconds while a window fills. */
const INDEX_CACHE = 16;
/** Memory the kept indexes may take together; the newest stays whatever it takes. */
const INDEX_CACHE_BYTES = 128 * 1024 * 1024;
/** Read of an HLS segment to see what picture it opens on. */
const SEGMENT_HEAD_BYTES = 188 * 348;
/** How many segments back a keyframe is looked for before giving up. */
const MAX_KEYFRAME_SEGMENTS = 5;
/** Claims are made per range: ones this close are asked for together. */
const RANGE_GAP_BYTES = 4 * 1024 * 1024;
/** Asked for around a missing part of the index, so it doesn't arrive a header at a time. */
const INDEX_READ_BYTES = 1024 * 1024;

interface KnownIndex {
  index: TimeIndex | null;
  /** The segments of an HLS stream, and whether each looked at opens on a keyframe. */
  segments?: { timeline: SegmentTimeline; keyframes: Map<number, boolean> };
}

type StoredFile = { path: string; length: number; offset: number };

/** Answers how much playback time a source's verified pieces hold. It downloads nothing. */
export class TimeCoverageReader {
  /** By storage location and path: a removed source's next storage has another location. */
  private readonly indexes = new Map<string, KnownIndex>();

  constructor(
    private readonly storageService: StorageService,
    private readonly config: EngineConfig,
    private readonly torrents: TorrentAttacher
  ) {}

  /** Under the lock a reclaim takes, so none deletes pieces between looking and answering. */
  read(
    sourceId: number,
    filePath: string,
    start: { seconds: number } | { fraction: number },
    seconds: number
  ): Promise<TimeCoverage> {
    return this.storageService.withAdmissionLock(sourceId, () =>
      this.readLocked(sourceId, filePath, start, seconds)
    );
  }

  private async readLocked(
    sourceId: number,
    filePath: string,
    start: { seconds: number } | { fraction: number },
    seconds: number
  ): Promise<TimeCoverage> {
    const storage = await this.storageService.getStorageBySource(sourceId);
    const layout = storage?.encryptedLayout;
    const file = layout?.files.find(candidate => candidate.path === filePath);
    if (!storage || !layout || !file || !(file.length > 0) || !(seconds > 0)) return UNKNOWN;
    const has = this.verifiedBytes(
      storage,
      layout,
      file,
      isFileStored(storage, layout, filePath, await this.storageService.getFiles(sourceId))
    );
    let known: KnownIndex;
    try {
      known = await this.indexOf(storage, layout, file, has);
    } catch (error) {
      if (!(error instanceof MissingBytesError)) throw error;
      const range = error.range;
      return {
        ...UNKNOWN,
        ranges: [
          {
            start: Math.max(0, range.start),
            end: Math.min(file.length, Math.max(range.end, range.start + INDEX_READ_BYTES)),
          },
        ],
      };
    }
    const { index, segments } = known;
    if (!index) return UNKNOWN;
    const from = 'seconds' in start ? start.seconds : start.fraction * index.duration;
    if (!Number.isFinite(from) || from < 0 || from >= index.duration)
      return { ...UNKNOWN, durationSeconds: index.duration };
    const to = Math.min(index.duration, from + seconds);
    const decodesFrom =
      segments && !segments.timeline.independent
        ? await this.keyframeBefore(from, segments, storage, layout, file, has)
        : from;
    if (decodesFrom === null) return { ...UNKNOWN, durationSeconds: index.duration };
    const inFile = ({ start: first, end }: ByteRange) => ({
      start: Math.max(0, first),
      end: Math.min(file.length, end),
    });
    const ranges = mergeRanges([...index.header, ...index.rangesFor(decodesFrom, to)].map(inFile));
    const headerHere = index.header.every(range => has(inFile(range)));
    const through = headerHere ? index.verifiedThrough(decodesFrom, has) : null;
    return {
      verifiedThroughSeconds: through,
      covered: through !== null && through >= to && ranges.every(has),
      durationSeconds: index.duration,
      ranges: mergeRanges(ranges, RANGE_GAP_BYTES),
    };
  }

  /** Whether a byte range of the file is wholly in verified pieces. */
  private verifiedBytes(
    storage: Storage,
    layout: EncryptedStorageLayout,
    file: { offset: number },
    stored: boolean
  ): (range: ByteRange) => boolean {
    if (stored) return () => true;
    const bitfield = this.torrents.torrentAt(storage.location)?.bitfield;
    const hasPiece = (piece: number) =>
      bitfield?.get(piece) || isPieceInBitfield(storage.downloadedPieces, piece);
    return ({ start, end }) => {
      const last = Math.floor((file.offset + Math.max(start, end - 1)) / layout.pieceLength);
      for (
        let piece = Math.floor((file.offset + start) / layout.pieceLength);
        piece <= last;
        piece++
      )
        if (!hasPiece(piece)) return false;
      return true;
    };
  }

  /**
   * Where playback at `from` starts decoding in a stream that doesn't say its segments open on
   * keyframes: the last segment seen to, or one still to be looked at, which is what it needs
   * next. Null when none is near.
   */
  private async keyframeBefore(
    from: number,
    { timeline, keyframes }: NonNullable<KnownIndex['segments']>,
    storage: Storage,
    layout: EncryptedStorageLayout,
    file: StoredFile,
    has: (range: ByteRange) => boolean
  ): Promise<number | null> {
    const { points } = timeline;
    let segment = points.length - 1;
    while (segment > 0 && points[segment]!.time > from) segment--;
    const last = Math.max(0, segment - MAX_KEYFRAME_SEGMENTS);
    for (; segment > last; segment--) {
      let opens = keyframes.get(segment);
      if (opens === undefined) {
        const start = points[segment]!.offset;
        const end = Math.min(
          points[segment + 1]?.offset ?? file.length,
          start + SEGMENT_HEAD_BYTES
        );
        if (!has({ start, end })) return points[segment]!.time;
        opens = await this.reading(storage, layout, file, has, async read =>
          startsOnKeyframe(await read(start, end))
        );
        keyframes.set(segment, opens);
      }
      if (opens) return points[segment]!.time;
    }
    // Nothing comes before the first
    return segment === 0 ? points[0]!.time : null;
  }

  private async indexOf(
    storage: Storage,
    layout: EncryptedStorageLayout,
    file: StoredFile,
    has: (range: ByteRange) => boolean
  ): Promise<KnownIndex> {
    const key = JSON.stringify([storage.location, file.path]);
    const known = this.indexes.get(key);
    if (known) return known;
    const timeline = this.torrents.torrentAt(storage.location)?.timeline;
    let found: KnownIndex;
    if (timeline)
      found = {
        // A segment holds its own time, audio included
        index: keyframeIndex(timeline.points, timeline.duration, file.length, [], 0),
        segments: { timeline, keyframes: new Map() },
      };
    else {
      const index = await this.reading(storage, layout, file, has, read =>
        readTimeIndex({ length: file.length, read }, file.path)
      );
      found = { index };
      // An HLS source not attached now may bring its segments' times later
      if (!index && !/\.(mkv|webm|mp4|m4v|mov)$/i.test(file.path)) return found;
    }
    this.indexes.set(key, found);
    let bytes = 0;
    for (const { index } of this.indexes.values()) bytes += index?.bytes ?? 0;
    for (const [oldest, { index }] of this.indexes) {
      if (oldest === key || (this.indexes.size <= INDEX_CACHE && bytes <= INDEX_CACHE_BYTES)) break;
      this.indexes.delete(oldest);
      bytes -= index?.bytes ?? 0;
    }
    return found;
  }

  /** Runs `operation` with a reader of the file's verified bytes. */
  private async reading<T>(
    storage: Storage,
    layout: EncryptedStorageLayout,
    file: StoredFile,
    has: (range: ByteRange) => boolean,
    operation: (read: (start: number, end: number) => Promise<Buffer>) => Promise<T>
  ): Promise<T> {
    const reader = new EncryptedFileReader(
      storage.location,
      layout,
      file.path,
      this.config.getOrThrow('SOURCE_SECURITY_KEY')
    );
    let last: { index: number; piece: Buffer } | null = null;
    try {
      return await operation(async (start, end) => {
        // Damaged: no download would ever bring these bytes
        if (!(start >= 0 && start <= end && end <= file.length))
          throw new RangeError('The index points outside the file');
        if (!has({ start, end })) throw new MissingBytesError({ start, end });
        const parts: Buffer[] = [];
        for (let at = start; at < end; ) {
          const position = file.offset + at;
          const piece = Math.floor(position / layout.pieceLength);
          if (last?.index !== piece) last = { index: piece, piece: await reader.readPiece(piece) };
          const offset = position % layout.pieceLength;
          const part = last.piece.subarray(offset, offset + end - at);
          if (!part.length) throw new Error('Encrypted media ended before its index');
          parts.push(part);
          at += part.length;
        }
        return Buffer.concat(parts);
      });
    } finally {
      await reader.close().catch(() => undefined);
    }
  }
}
