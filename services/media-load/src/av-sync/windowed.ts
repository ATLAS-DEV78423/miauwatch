import { type DecodeOptions, onsetEnvelopeOf, probeDuration } from './decode';
import { locate, measureAudio, type MeasureOptions, plausibleRates, windowLayout } from './measure';
import { ENVELOPE_RATE } from './onsets';
import { refineTrack, TRACK_REACH_SECONDS, TRACK_WINDOW_SECONDS, trackWindows } from './track';
import type { SyncPiece, SyncResult } from './types';

const R = ENVELOPE_RATE;

/** One audio track that can be decoded a stretch at a time. */
export interface TrackDecoder {
  /** Seconds. */
  duration: number;
  /** The onset envelope of `[start, start + duration)` (seconds), from `start`. */
  decode(start: number, duration: number): Promise<Float32Array>;
}

/** A track of a file read with FFmpeg, a stretch at a time. */
export async function ffmpegTrack(
  input: string,
  audioIndex: number,
  options: DecodeOptions = {}
): Promise<TrackDecoder> {
  return {
    duration: await probeDuration(input, options),
    decode: (start, duration) => onsetEnvelopeOf(input, audioIndex, options, { start, duration }),
  };
}

/** Seconds of decoding rounded out and joined: fewer, longer FFmpeg runs. */
const BLOCK_SECONDS = 1;
const JOIN_SECONDS = 5;

/**
 * A track's whole-length envelope with only some stretches decoded; the rest stays zero, which
 * matches nothing (a flat stretch has no correlation). The measuring code reads it as if it were
 * whole.
 */
export class SparseTrack {
  readonly values: Float32Array;
  private readonly covered: Uint8Array;
  /** Seconds decoded so far. */
  decodedSeconds = 0;

  constructor(private readonly decoder: TrackDecoder) {
    this.values = new Float32Array(Math.floor(decoder.duration * R));
    this.covered = new Uint8Array(Math.ceil(decoder.duration / BLOCK_SECONDS));
  }

  get duration(): number {
    return this.decoder.duration;
  }

  /** Decodes what `spans` (seconds) cover that isn't yet. Whether anything was decoded. */
  async ensure(spans: Array<[number, number]>): Promise<boolean> {
    const blocks = this.covered.length;
    const wanted = new Uint8Array(blocks);
    for (const [from, to] of spans) {
      const first = Math.max(0, Math.floor(from / BLOCK_SECONDS));
      const last = Math.min(blocks - 1, Math.ceil(to / BLOCK_SECONDS) - 1);
      for (let i = first; i <= last; i++) if (!this.covered[i]) wanted[i] = 1;
    }
    const runs: Array<[number, number]> = [];
    for (let i = 0; i < blocks; i++) {
      if (!wanted[i]) continue;
      const last = runs[runs.length - 1];
      if (last && i - last[1] <= JOIN_SECONDS / BLOCK_SECONDS) last[1] = i + 1;
      else runs.push([i, i + 1]);
    }
    for (const [first, end] of runs) {
      const start = first * BLOCK_SECONDS;
      const duration = Math.min(end * BLOCK_SECONDS, this.decoder.duration) - start;
      const envelope = await this.decoder.decode(start, duration);
      const offset = Math.round(start * R);
      this.values.set(envelope.subarray(0, Math.max(0, this.values.length - offset)), offset);
      this.covered.fill(1, first, end);
      this.decodedSeconds += duration;
    }
    return runs.length > 0;
  }
}

export interface WindowedOptions extends Partial<MeasureOptions> {
  /** Seconds either side of B's guessed place searched first, then if that finds nothing. */
  reaches?: number[];
  /** Seconds either side of where the line puts a window that B is decoded. */
  margin?: number;
}

/** Windows of A used to find B's rough place first. */
const LOCATE_WINDOWS = 5;
/** Rounds of reading more where the map needs it (stray windows, cuts). */
const MAX_ROUNDS = 3;

/**
 * {@link measureAudio} and {@link refineTrack} on what they need only: a few windows of A are
 * located in B (±2 min, then ±5 min, around the same moment), then all windows of A are decoded,
 * with B only around where that line puts them. A window that finds nothing there is searched
 * wider, in case a cut moved B, and around each cut both files are decoded for its placement.
 * A file still downloading then has only those pieces fetched.
 */
export async function measureWindowed(
  a: SparseTrack,
  b: SparseTrack,
  dub: SparseTrack | null,
  options: WindowedOptions = {}
): Promise<SyncResult> {
  const reaches = options.reaches ?? [120, 300];
  const margin = options.margin ?? 15;
  const rates = plausibleRates(a.duration, b.duration, {
    maxDurationGap: options.maxDurationGap ?? 300,
  });
  // Rejected on durations: nothing to read.
  if (!rates.length) return measureAudio(a.values, b.values, options);

  const layout = windowLayout(a.values.length, options);
  const length = layout.windowFrames / R;
  const span = (start: number): [number, number] => [start / R, start / R + length];
  const count = Math.min(LOCATE_WINDOWS, layout.starts.length);
  const probes = Array.from(
    { length: count },
    (_, i) => layout.starts[Math.floor(((i + 0.5) * layout.starts.length) / count)]
  );

  await a.ensure(probes.map(span));
  let line = null;
  for (const reach of reaches) {
    await b.ensure(
      probes.flatMap(start =>
        rates.map((rate): [number, number] => [
          (start / R) * rate - reach,
          (start / R + length) * rate + reach,
        ])
      )
    );
    line = locate(a.values, b.values, probes, options);
    if (line) break;
  }
  if (!line) return measureAudio(a.values, b.values, options);
  const found = line;
  const inB = (t: number, reach: number): [number, number] => [
    found.rate * t + found.offset - reach,
    found.rate * (t + length) + found.offset + reach,
  ];

  await a.ensure(layout.starts.map(span));
  await b.ensure(layout.starts.map(start => inB(start / R, margin)));
  let result = measureAudio(a.values, b.values, options);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    // The second pass ran (a cut, or a stray window): its windows need reading too.
    const tried =
      result.windows > layout.starts.length
        ? [...layout.starts, ...layout.midpoints]
        : layout.starts;
    const anchored = (start: number) =>
      result.anchors.some(x => Math.abs(x.tA - (start / R + length / 2)) < 0.5);
    const strays = tried.filter(start => !anchored(start));
    const cuts = cutSpans(result.pieces, length, margin);
    const moreA = await a.ensure([...tried.map(span), ...cuts.a]);
    const moreB = await b.ensure([
      ...tried.map(start => inB(start / R, margin)),
      ...strays.map(start => inB(start / R, reaches[reaches.length - 1])),
      ...cuts.b,
    ]);
    if (!moreA && !moreB) break;
    result = measureAudio(a.values, b.values, options);
  }

  if (dub && result.pieces.length) {
    const windows = trackWindows(result.pieces);
    await a.ensure(windows.map(w => [w.start, w.start + TRACK_WINDOW_SECONDS]));
    await dub.ensure(
      windows.map(w => {
        const at = w.bStart + (w.start - w.aStart) * w.rate;
        return [
          at - TRACK_REACH_SECONDS - 1,
          at + TRACK_WINDOW_SECONDS * w.rate + 1 + TRACK_REACH_SECONDS,
        ];
      })
    );
    result = refineTrack(a.values, dub.values, result);
  }
  return result;
}

/** What placing each cut reads: A around it, and B on both sides' lines. */
function cutSpans(
  pieces: SyncPiece[],
  length: number,
  margin: number
): { a: Array<[number, number]>; b: Array<[number, number]> } {
  const a: Array<[number, number]> = [];
  const b: Array<[number, number]> = [];
  for (let i = 0; i + 1 < pieces.length; i++) {
    const [one, two] = [pieces[i], pieces[i + 1]];
    const from = one.aEnd - length - margin;
    const to = two.aStart + length + margin;
    a.push([from, to]);
    for (const piece of [one, two])
      b.push([
        piece.bStart + (from - piece.aStart) * piece.rate - margin,
        piece.bStart + (to - piece.aStart) * piece.rate + margin,
      ]);
  }
  return { a, b };
}
