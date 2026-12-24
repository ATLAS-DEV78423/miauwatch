/**
 * Maps a video's time to the bytes that hold it, from the container's own index: Matroska cues
 * or MP4 sample tables. Reads go through a reader that refuses bytes not verified yet, so an
 * index is only ever built from data already here.
 */

export interface ByteRange {
  start: number;
  /** Exclusive. */
  end: number;
}

/** Bytes an index needs that are not verified yet. */
export class MissingBytesError extends Error {
  constructor(readonly range: ByteRange) {
    super(`Bytes ${range.start}-${range.end} are not downloaded`);
  }
}

export interface VerifiedReader {
  length: number;
  /** @throws MissingBytesError when any of the bytes is not verified. */
  read(start: number, end: number): Promise<Buffer>;
}

export interface TimeIndex {
  duration: number;
  /** Memory it holds, about. */
  bytes: number;
  /** What is needed whatever the position: the header and the index itself. */
  header: ByteRange[];
  /** The bytes that play `[start, end]`, from the keyframe before `start`, every track included. */
  rangesFor(start: number, end: number): ByteRange[];
  /**
   * How far playback from `start` gets on the bytes `has` accepts; null when not even the
   * keyframe it starts on is there.
   */
  verifiedThrough(start: number, has: (range: ByteRange) => boolean): number | null;
}

/** Audio is written near its picture, not beside it: this much more is asked for past a cut. */
const INTERLEAVE_SECONDS = 2;
/** An index larger than this is not one (a 4-hour film's is a few MB). */
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
/** More cues than this are not a film's (a 4-hour one has some thousands). */
const MAX_POINTS = 500_000;

/** The last index whose value is at most `target`, in ascending values; -1 when none is. */
const lastAtMost = (count: number, valueAt: (index: number) => number, target: number): number => {
  let low = 0;
  let high = count - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (valueAt(middle) <= target) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
};

export const mergeRanges = (ranges: ByteRange[], gap = 0): ByteRange[] => {
  const merged: ByteRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && range.start <= last.end + gap) last.end = Math.max(last.end, range.end);
    else if (range.end > range.start) merged.push({ ...range });
  }
  return merged;
};

/** An index of keyframes in file order: everything between two of them is the time between. */
export function keyframeIndex(
  points: Array<{ time: number; offset: number }>,
  duration: number,
  length: number,
  header: ByteRange[],
  interleave = INTERLEAVE_SECONDS
): TimeIndex | null {
  const ascending = points.every(
    (point, index) =>
      index === 0 ||
      (point.time >= points[index - 1]!.time && point.offset >= points[index - 1]!.offset)
  );
  if (!points.length || points.length > MAX_POINTS || !ascending || !(duration > 0)) return null;
  // Several keyframes can share a cluster, which is needed whole for each of them
  const ends = new Float64Array(points.length);
  for (let index = points.length - 1; index >= 0; index--) {
    const next = points[index + 1];
    ends[index] = !next
      ? length
      : next.offset > points[index]!.offset
        ? next.offset
        : ends[index + 1]!;
  }
  const endOf = (index: number) => ends[index]!;
  const from = (start: number) =>
    Math.max(
      0,
      lastAtMost(points.length, index => points[index]!.time, start)
    );
  return {
    duration,
    // Two numbers in an object of its own, and its end
    bytes: points.length * 64,
    header,
    rangesFor(start, end) {
      const last = Math.max(
        from(start),
        lastAtMost(points.length, index => points[index]!.time, end + interleave)
      );
      return [{ start: points[from(start)]!.offset, end: endOf(last) }];
    },
    verifiedThrough(start, has) {
      let index = from(start);
      if (!has({ start: points[index]!.offset, end: endOf(index) })) return null;
      while (index + 1 < points.length) {
        const next = { start: points[index + 1]!.offset, end: endOf(index + 1) };
        if (!has(next)) return Math.max(0, points[index + 1]!.time - interleave);
        index++;
      }
      return duration;
    },
  };
}

// ---- Matroska ----

const EBML = {
  header: 0x1a45dfa3,
  segment: 0x18538067,
  seekHead: 0x114d9b74,
  seek: 0x4dbb,
  seekId: 0x53ab,
  seekPosition: 0x53ac,
  info: 0x1549a966,
  timestampScale: 0x2ad7b1,
  duration: 0x4489,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackNumber: 0xd7,
  trackType: 0x83,
  cluster: 0x1f43b675,
  cues: 0x1c53bb6b,
  cuePoint: 0xbb,
  cueTime: 0xb3,
  cueTrackPositions: 0xb7,
  cueTrack: 0xf7,
  cueClusterPosition: 0xf1,
} as const;

interface Element {
  id: number;
  /** Where its content starts and ends, in the buffer or file it was read from. */
  start: number;
  end: number;
}

/** The element at `at`; null at a malformed or cut-off header. `end` is Infinity when unsized. */
function elementAt(data: Buffer, at: number): Element | null {
  const first = data[at];
  if (!first) return null;
  const idLength = Math.clz32(first) - 23;
  const sizeAt = at + idLength;
  const sizeFirst = data[sizeAt];
  if (idLength > 4 || !sizeFirst) return null;
  const sizeLength = Math.clz32(sizeFirst) - 23;
  const start = sizeAt + sizeLength;
  if (start > data.length) return null;
  let size = sizeFirst & (0xff >> sizeLength);
  let unknown = size === 0xff >> sizeLength;
  for (let index = 1; index < sizeLength; index++) {
    size = size * 256 + data[sizeAt + index]!;
    unknown &&= data[sizeAt + index] === 0xff;
  }
  return { id: data.readUIntBE(at, idLength), start, end: unknown ? Infinity : start + size };
}

function* children(data: Buffer, start = 0, end = data.length): Generator<Element> {
  for (let at = start; at < end; ) {
    const element = elementAt(data, at);
    if (!element || element.end > end) return;
    yield element;
    at = element.end;
  }
}

const unsigned = (data: Buffer, { start, end }: Element) => {
  let value = 0;
  for (let at = start; at < end; at++) value = value * 256 + data[at]!;
  return value;
};

const float = (data: Buffer, { start, end }: Element) =>
  end - start === 4 ? data.readFloatBE(start) : end - start === 8 ? data.readDoubleBE(start) : 0;

/** Longest header of an element: a 4-byte id and an 8-byte size. */
const ELEMENT_HEADER = 12;

async function matroskaIndex(reader: VerifiedReader): Promise<TimeIndex | null> {
  const headerAt = async (at: number): Promise<Element | null> => {
    const data = await reader.read(at, Math.min(reader.length, at + ELEMENT_HEADER));
    const element = elementAt(data, 0);
    return element && { id: element.id, start: at + element.start, end: at + element.end };
  };
  const contentOf = (element: Element) => {
    if (element.end > reader.length || element.end - element.start > MAX_INDEX_BYTES) return null;
    return reader.read(element.start, element.end);
  };
  const ebml = await headerAt(0);
  if (ebml?.id !== EBML.header) return null;
  const segment = await headerAt(ebml.end);
  if (segment?.id !== EBML.segment) return null;

  let scale = 1_000_000;
  let ticks = 0;
  let video: number | null = null;
  let cues: Element | null = null;
  let headerEnd = segment.start;
  for (let at = segment.start; at < Math.min(segment.end, reader.length); ) {
    const element = await headerAt(at);
    if (!element) return null;
    if (element.id === EBML.cues) cues = element;
    if (element.id === EBML.cluster) break;
    if (element.id === EBML.seekHead || element.id === EBML.info || element.id === EBML.tracks) {
      const data = await contentOf(element);
      if (!data) return null;
      for (const child of children(data)) {
        if (child.id === EBML.timestampScale) scale = unsigned(data, child);
        else if (child.id === EBML.duration) ticks = float(data, child);
        else if (child.id === EBML.seek) {
          let id = 0;
          let position = -1;
          for (const field of children(data, child.start, child.end)) {
            if (field.id === EBML.seekId) id = unsigned(data, field);
            else if (field.id === EBML.seekPosition) position = unsigned(data, field);
          }
          if (id === EBML.cues && position >= 0 && !cues)
            cues = await headerAt(segment.start + position);
        } else if (child.id === EBML.trackEntry && video === null) {
          let number = 0;
          let type = 0;
          for (const field of children(data, child.start, child.end)) {
            if (field.id === EBML.trackNumber) number = unsigned(data, field);
            else if (field.id === EBML.trackType) type = unsigned(data, field);
          }
          if (type === 1) video = number;
        }
      }
    }
    if (!Number.isFinite(element.end)) return null;
    at = element.end;
    headerEnd = at;
  }
  if (!cues || cues.id !== EBML.cues || video === null || !(ticks > 0)) return null;
  const data = await contentOf(cues);
  if (!data) return null;
  const points: Array<{ time: number; offset: number }> = [];
  for (const point of children(data)) {
    if (point.id !== EBML.cuePoint) continue;
    let time = -1;
    let position = -1;
    for (const field of children(data, point.start, point.end)) {
      if (field.id === EBML.cueTime) time = unsigned(data, field);
      else if (field.id === EBML.cueTrackPositions) {
        let track = 0;
        let cluster = -1;
        for (const item of children(data, field.start, field.end)) {
          if (item.id === EBML.cueTrack) track = unsigned(data, item);
          else if (item.id === EBML.cueClusterPosition) cluster = unsigned(data, item);
        }
        // Subtitles have cues too: only the picture's are keyframes
        if (track === video) position = cluster;
      }
    }
    if (time >= 0 && position >= 0)
      points.push({ time: (time * scale) / 1e9, offset: segment.start + position });
  }
  return keyframeIndex(points, (ticks * scale) / 1e9, reader.length, [
    { start: 0, end: Math.max(headerEnd, segment.start) },
    { start: cues.start - ELEMENT_HEADER, end: cues.end },
  ]);
}

// ---- MP4 ----

interface Box {
  type: string;
  start: number;
  end: number;
}

function* boxes(data: Buffer, start = 0, end = data.length): Generator<Box> {
  for (let at = start; at + 8 <= end; ) {
    let size = data.readUInt32BE(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) return;
      size = Number(data.readBigUInt64BE(at + 8));
      header = 16;
    } else if (size === 0) size = end - at;
    if (size < header || at + size > end) return;
    yield { type: data.toString('latin1', at + 4, at + 8), start: at + header, end: at + size };
    at += size;
  }
}

const boxIn = (data: Buffer, parent: Box, ...path: string[]): Box | undefined => {
  let current: Box | undefined = parent;
  for (const type of path) {
    if (!current) return undefined;
    let found: Box | undefined;
    for (const box of boxes(data, current.start, current.end))
      if (box.type === type) {
        found = box;
        break;
      }
    current = found;
  }
  return current;
};

/** One track's samples, in decoding order. */
interface SampleTable {
  count: number;
  /**
   * The earliest a sample or any after it is presented, in seconds of the film: without that
   * sample, playback gets this far. Pictures are decoded in another order than they are shown.
   */
  times: Float64Array;
  /** When the track ends, in seconds of the film. */
  end: number;
  /** Samples up to the last one shown: an edit list can end the track before the rest. */
  shown: number;
  offsets: Float64Array;
  sizes: Uint32Array;
  /** Samples decoding can start on; null when it can on any. */
  keyframes: Uint32Array | null;
  /** When each of `keyframes` is presented. */
  keyframeTimes: Float64Array | null;
}

/** Samples of all tracks together: more are not a film's. Each takes `SAMPLE_BYTES` of memory. */
const MAX_SAMPLES = 5_000_000;
const SAMPLE_BYTES = 20;

/**
 * Where an edit list puts a track in the film: `shift` turns its own time into the film's, and
 * `end` is when it stops. Null for one that does more than delay and trim the track.
 */
function editOf(
  data: Buffer,
  track: Box,
  scale: number,
  movieScale: number
): { shift: number; end: number } | null {
  const elst = boxIn(data, track, 'edts', 'elst');
  if (!elst) return { shift: 0, end: Infinity };
  const wide = data[elst.start] === 1;
  const count = data.readUInt32BE(elst.start + 4);
  let delay = 0;
  for (let index = 0; index < count; index++) {
    const at = elst.start + 8 + index * (wide ? 20 : 12);
    const ticks = wide ? Number(data.readBigUInt64BE(at)) : data.readUInt32BE(at);
    const media = wide ? Number(data.readBigInt64BE(at + 8)) : data.readInt32BE(at + 4);
    if (!movieScale) return null;
    if (media === -1) {
      delay += ticks / movieScale;
      continue;
    }
    const rate = data.readInt32BE(at + (wide ? 16 : 8));
    if (media < 0 || rate !== 0x10000 || index !== count - 1) return null;
    return { shift: delay - media / scale, end: ticks ? delay + ticks / movieScale : Infinity };
  }
  return count ? null : { shift: 0, end: Infinity };
}

/** `budget` is what the tracks may still hold together. */
function sampleTable(
  data: Buffer,
  track: Box,
  movieScale: number,
  budget: { samples: number }
): SampleTable | null {
  const media = boxIn(data, track, 'mdia');
  const mdhd = media && boxIn(data, media, 'mdhd');
  const stbl = media && boxIn(data, media, 'minf', 'stbl');
  if (!mdhd || !stbl) return null;
  const scale = data.readUInt32BE(mdhd.start + (data[mdhd.start] === 1 ? 20 : 12));
  const [stsz, stts, stsc, stss] = ['stsz', 'stts', 'stsc', 'stss'].map(type =>
    boxIn(data, stbl, type)
  );
  const stco = boxIn(data, stbl, 'stco');
  const chunks = stco ?? boxIn(data, stbl, 'co64');
  if (!scale || !stsz || !stts || !stsc || !chunks) return null;
  const count = data.readUInt32BE(stsz.start + 8);
  if (!count || count > budget.samples) return null;
  budget.samples -= count;
  const edit = editOf(data, track, scale, movieScale);
  if (!edit) return null;

  const fixed = data.readUInt32BE(stsz.start + 4);
  const sizes = new Uint32Array(count);
  if (fixed) sizes.fill(fixed);
  else for (let i = 0; i < count; i++) sizes[i] = data.readUInt32BE(stsz.start + 12 + i * 4);

  // First from each sample's decoding to its presentation, then when it is presented
  const times = new Float64Array(count);
  let sample = 0;
  const ctts = boxIn(data, stbl, 'ctts');
  if (ctts) {
    const shifts = data.readUInt32BE(ctts.start + 4);
    for (let run = 0; run < shifts && sample < count; run++) {
      const length = data.readUInt32BE(ctts.start + 8 + run * 8);
      // Unsigned in version 0 by the standard, but written signed there too
      const shift = data.readInt32BE(ctts.start + 12 + run * 8);
      for (let i = 0; i < length && sample < count; i++) times[sample++] = shift;
    }
  }
  sample = 0;
  let ticks = 0;
  let end = 0;
  const runs = data.readUInt32BE(stts.start + 4);
  for (let run = 0; run < runs; run++) {
    const length = data.readUInt32BE(stts.start + 8 + run * 8);
    const delta = data.readUInt32BE(stts.start + 12 + run * 8);
    for (let i = 0; i < length && sample < count; i++) {
      const time = (times[sample]! + ticks) / scale + edit.shift;
      times[sample++] = time;
      // The last one decoded need not be the last one shown
      end = Math.max(end, time + delta / scale);
      ticks += delta;
    }
  }
  if (sample !== count) return null;
  end = Math.min(end, edit.end);

  const offsets = new Float64Array(count);
  const chunkCount = data.readUInt32BE(chunks.start + 4);
  const groups = data.readUInt32BE(stsc.start + 4);
  sample = 0;
  for (let group = 0; group < groups; group++) {
    const at = stsc.start + 8 + group * 12;
    const first = data.readUInt32BE(at) - 1;
    const perChunk = data.readUInt32BE(at + 4);
    const next = group + 1 < groups ? data.readUInt32BE(at + 12) - 1 : chunkCount;
    for (let chunk = first; chunk < next && chunk < chunkCount && sample < count; chunk++) {
      let offset = stco
        ? data.readUInt32BE(chunks.start + 8 + chunk * 4)
        : Number(data.readBigUInt64BE(chunks.start + 8 + chunk * 8));
      for (let i = 0; i < perChunk && sample < count; i++) {
        offsets[sample] = offset;
        offset += sizes[sample++]!;
      }
    }
  }
  if (sample !== count) return null;

  let keyframes: Uint32Array | null = null;
  let keyframeTimes: Float64Array | null = null;
  if (stss) {
    const entries = data.readUInt32BE(stss.start + 4);
    if (!entries || entries > Math.min(count, (stss.end - stss.start - 8) / 4)) return null;
    keyframes = new Uint32Array(entries);
    keyframeTimes = new Float64Array(entries);
    for (let i = 0; i < entries; i++) {
      const keyframe = data.readUInt32BE(stss.start + 8 + i * 4) - 1;
      if (keyframe < 0 || keyframe >= count) return null;
      keyframes[i] = keyframe;
      keyframeTimes[i] = times[keyframe]!;
    }
  }
  for (let i = count - 2; i >= 0; i--) times[i] = Math.min(times[i]!, times[i + 1]!);
  // `times` ascends now: from the first at the cut on, nothing is shown before it
  let shown = count;
  while (shown > 0 && times[shown - 1]! >= edit.end) shown--;
  return { count, times, end, shown, offsets, sizes, keyframes, keyframeTimes };
}

const handlerOf = (data: Buffer, track: Box): string => {
  const hdlr = boxIn(data, track, 'mdia', 'hdlr');
  return hdlr ? data.toString('latin1', hdlr.start + 8, hdlr.start + 12) : '';
};

async function mp4Index(reader: VerifiedReader): Promise<TimeIndex | null> {
  let moov: ByteRange | null = null;
  let headerSize = 8;
  /** What a player reads to find the index: the boxes before the media, and its header. */
  let opening = 0;
  for (let at = 0; at + 8 <= reader.length; ) {
    const head = await reader.read(at, Math.min(reader.length, at + 16));
    let size = head.readUInt32BE(0);
    headerSize = 8;
    if (size === 1) {
      if (head.length < 16) return null;
      size = Number(head.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size === 0) size = reader.length - at;
    if (size < headerSize || at + size > reader.length) return null;
    if (head.toString('latin1', 4, 8) === 'moov') {
      moov = { start: at, end: at + size };
      break;
    }
    if (!opening && head.toString('latin1', 4, 8) === 'mdat') opening = at + headerSize;
    at += size;
  }
  if (!moov || moov.end - moov.start > MAX_INDEX_BYTES) return null;
  const data = await reader.read(moov.start, moov.end);
  const root: Box = { type: 'moov', start: headerSize, end: data.length };
  // Fragmented: the samples are described along the file, not here
  if (boxIn(data, root, 'mvex')) return null;
  const mvhd = boxIn(data, root, 'mvhd');
  const movieScale = mvhd ? data.readUInt32BE(mvhd.start + (data[mvhd.start] === 1 ? 20 : 12)) : 0;
  const budget = { samples: MAX_SAMPLES };
  let video: SampleTable | null = null;
  const audio: SampleTable[] = [];
  for (const track of boxes(data, root.start, root.end)) {
    if (track.type !== 'trak') continue;
    const handler = handlerOf(data, track);
    if (handler !== 'vide' && handler !== 'soun') continue;
    const table = sampleTable(data, track, movieScale, budget);
    if (!table) return null;
    if (handler === 'soun') audio.push(table);
    // A cover image is a video track too: the picture is the longest one
    else if (!video || table.count > video.count) video = table;
  }
  if (!video || !(video.end > 0)) return null;
  const picture = video;
  const tables = [picture, ...audio];
  const sampleAt = (table: SampleTable, time: number) =>
    Math.max(
      0,
      lastAtMost(table.shown, index => table.times[index]!, time)
    );
  /** The sample playback at `start` decodes from, and when it is shown. */
  const keyframeAt = (start: number): { sample: number; time: number } => {
    const { keyframes, keyframeTimes } = picture;
    if (!keyframes || !keyframeTimes) {
      const sample = sampleAt(picture, start);
      return { sample, time: picture.times[sample]! };
    }
    const index = Math.max(
      0,
      lastAtMost(keyframes.length, item => keyframeTimes[item]!, start)
    );
    return { sample: keyframes[index]!, time: keyframeTimes[index]! };
  };
  /** The first sample a track needs; `shown`, so none, once it has ended. */
  const firstOf = (table: SampleTable, keyframe: { sample: number; time: number }) => {
    if (table === picture) return keyframe.sample;
    return keyframe.time < table.end ? sampleAt(table, keyframe.time) : table.shown;
  };
  const rangeOf = (table: SampleTable, sample: number): ByteRange => ({
    start: table.offsets[sample]!,
    end: table.offsets[sample]! + table.sizes[sample]!,
  });
  return {
    duration: picture.end,
    bytes: tables.reduce((total, table) => total + table.count * SAMPLE_BYTES, 0),
    header: [{ start: 0, end: opening || moov.start }, moov],
    rangesFor(start, end) {
      const keyframe = keyframeAt(start);
      const ranges: ByteRange[] = [];
      for (const table of tables) {
        const last = sampleAt(table, end + INTERLEAVE_SECONDS);
        for (let sample = firstOf(table, keyframe); sample <= last; sample++)
          ranges.push(rangeOf(table, sample));
      }
      return mergeRanges(ranges);
    },
    verifiedThrough(start, has) {
      const keyframe = keyframeAt(start);
      let through = Infinity;
      for (const table of tables) {
        const first = firstOf(table, keyframe);
        let sample = first;
        while (sample < table.shown && has(rangeOf(table, sample))) sample++;
        if (table === picture && sample === first) return null;
        // A track that ends before the picture has nothing more to wait for
        if (sample < table.shown) through = Math.min(through, table.times[sample]!);
      }
      return Math.max(0, Math.min(through, picture.end));
    },
  };
}

/**
 * The file's index, or null when it has none this can use (no cues, a fragmented MP4, another
 * container, damaged data).
 * @throws MissingBytesError while part of it is not verified.
 */
export async function readTimeIndex(
  reader: VerifiedReader,
  filePath: string
): Promise<TimeIndex | null> {
  try {
    if (/\.(mkv|webm)$/i.test(filePath)) return await matroskaIndex(reader);
    if (/\.(mp4|m4v|mov)$/i.test(filePath)) return await mp4Index(reader);
    return null;
  } catch (error) {
    // Offsets and counts come from the file: ones that point outside their table are damage
    if (error instanceof RangeError) return null;
    throw error;
  }
}
