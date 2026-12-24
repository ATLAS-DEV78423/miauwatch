import { Haystack, stretch } from './correlate';
import { fitLines, KNOWN_RATES, leastSquares, type Line, orderedSegments } from './fit';
import { ENVELOPE_RATE } from './onsets';
import {
  type Anchor,
  MEASURE_VERSION,
  type Rejection,
  type SyncPiece,
  type SyncResult,
} from './types';

export interface MeasureOptions {
  /** Windows of A looked for in B in the first pass. */
  windows: number;
  windowSeconds: number;
  /** Share of A skipped at each end, where logos, dub cards and credits differ most. */
  edge: number;
  /** Lowest correlation a window's match needs to become an anchor. */
  minScore: number;
  /** How far a match must stand out from the best match elsewhere (score ratio). */
  minSharpness: number;
  /** Seconds an anchor may be off a line and still be on it. */
  tolerance: number;
  /** Most the durations may differ (seconds) after a known speed change. */
  maxDurationGap: number;
  /** Lowest confidence a map is offered at. */
  minConfidence: number;
}

export const DEFAULT_MEASURE: MeasureOptions = {
  windows: 16,
  windowSeconds: 45,
  edge: 0.03,
  minScore: 0.12,
  minSharpness: 1.25,
  tolerance: 0.15,
  maxDurationGap: 300,
  minConfidence: 0.3,
};

/**
 * For a map viewers reported out of sync: two and a half times the windows, shorter, so a cut or
 * a drift the default spacing stepped over has windows either side of it.
 */
export const DENSE_MEASURE: Partial<MeasureOptions> = { windows: 40, windowSeconds: 30 };

const R = ENVELOPE_RATE;
/** Score of a window that matched perfectly enough: matches above it count fully. */
const GOOD_SCORE = 0.35;
/** Frames either side of the predicted place searched when refining an anchor. */
const REFINE_FRAMES = 10;
/**
 * Cut boundaries are located twice: coarsely between the anchors either side, then finely around
 * the first answer. Each pass compares A with both pieces every `step` seconds over `window`.
 */
const COARSE = { window: 6, step: 0.25 };
const FINE = { window: 2, step: 0.1, reach: 4 };

/**
 * Measures where A's audio is in B's: the sync map from A's time to B's. Both inputs are onset
 * envelopes ({@link OnsetExtractor}). Windows of A are matched anywhere in B at each plausible
 * speed; the matches (anchors) are fitted with lines, which give the speed, the offset and any
 * cuts; each piece's offset is then refined, and each cut located to well under a second.
 */
export function measureAudio(
  a: Float32Array,
  b: Float32Array,
  options: Partial<MeasureOptions> = {}
): SyncResult {
  const opts = { ...DEFAULT_MEASURE, ...options };
  const durationA = a.length / R;
  const durationB = b.length / R;
  const rejected = (reason: Rejection, anchors: Anchor[] = [], windows = 0): SyncResult => ({
    pieces: [],
    confidence: 0,
    rejected: reason,
    method: 'audio-onsets',
    version: MEASURE_VERSION,
    windows,
    anchors,
    inliers: 0,
  });

  const rates = plausibleRates(durationA, durationB, opts);
  if (!rates.length) return rejected('duration');

  const { windowFrames, starts, midpoints, spacing } = windowLayout(a.length, opts);
  const maxNeedle = Math.ceil(windowFrames * Math.max(...rates)) + 2;
  if (windowFrames < R || b.length <= maxNeedle) return rejected('no-match');
  const haystack = new Haystack(b, maxNeedle);
  const findAnchor = anchorFinder(a, haystack, rates, windowFrames, opts);
  const anchors: Anchor[] = [];
  for (const start of starts) {
    const anchor = findAnchor(start);
    if (anchor) anchors.push(anchor);
  }

  /** The main line, and the segments it and the lines parallel to it make. */
  const fit = () => {
    const lines = fitLines(anchors, {
      tolerance: opts.tolerance,
      minAnchors: 3,
      minSegmentAnchors: 2,
    });
    return { main: lines[0], segments: orderedSegments(lines) };
  };
  let { main, segments } = fit();
  let windows = starts.length;
  // A cut, or a match that fits no line, may be a piece too short for the first pass to see
  // twice: look again between every pair of windows.
  const used = segments.reduce((n, line) => n + line.anchors.length, 0);
  if (
    segments.length &&
    (segments.length > 1 || used < anchors.length) &&
    spacing > windowFrames / 2
  ) {
    for (const start of midpoints) {
      const anchor = findAnchor(start);
      if (anchor) anchors.push(anchor);
    }
    windows += midpoints.length;
    anchors.sort((x, y) => x.tA - y.tA);
    ({ main, segments } = fit());
  }
  if (!main || !segments.length) return rejected('no-match', anchors, windows);

  // The other segments keep the main line's rate: two anchors alone would turn a frame's error
  // into a drift.
  const refinedMain = refineLine(main, a, haystack, windowFrames);
  const refined = segments.map(line =>
    line === main ? refinedMain : refineLine(line, a, haystack, windowFrames, refinedMain.rate)
  );
  const pieces = toPieces(refined, a, haystack, durationA, windowFrames / R);
  const inliers = refined.reduce((n, line) => n + line.anchors.length, 0);
  const meanScore = refined.flatMap(l => l.anchors).reduce((s, x) => s + x.score, 0) / inliers;
  const confidence = Math.min(1, inliers / windows) * Math.min(1, meanScore / GOOD_SCORE);
  return {
    pieces: confidence >= opts.minConfidence ? pieces : [],
    confidence,
    rejected: confidence >= opts.minConfidence ? null : 'low-confidence',
    method: 'audio-onsets',
    version: MEASURE_VERSION,
    windows,
    anchors,
    inliers,
  };
}

/** The known speed ratios that can turn A's duration into B's, within the allowed gap. */
export function plausibleRates(
  durationA: number,
  durationB: number,
  opts: Pick<MeasureOptions, 'maxDurationGap'>
): number[] {
  return KNOWN_RATES.filter(rate => Math.abs(durationB - rate * durationA) <= opts.maxDurationGap);
}

/**
 * Where the windows of A are, in envelope frames: the first pass (`starts`) and the second, between
 * them (`midpoints`), run when the first finds a cut or a stray match.
 */
export function windowLayout(
  lengthA: number,
  options: Partial<MeasureOptions> = {}
): { windowFrames: number; starts: number[]; midpoints: number[]; spacing: number } {
  const opts = { ...DEFAULT_MEASURE, ...options };
  const windowFrames = Math.round(Math.min(opts.windowSeconds, lengthA / R / 4) * R);
  const first = Math.round(opts.edge * lengthA);
  const last = Math.max(first, Math.round((1 - opts.edge) * lengthA) - windowFrames);
  const spacing = opts.windows > 1 ? (last - first) / (opts.windows - 1) : 0;
  const starts = Array.from({ length: opts.windows }, (_, i) => Math.round(first + spacing * i));
  const midpoints =
    spacing > windowFrames / 2
      ? starts.slice(1).map((start, i) => Math.round((starts[i] + start) / 2))
      : [];
  return { windowFrames, starts, midpoints, spacing };
}

/** Finds where a window of A starting at `start` (frames) is in B, at each of `rates`. */
function anchorFinder(
  a: Float32Array,
  haystack: Haystack,
  rates: number[],
  windowFrames: number,
  opts: MeasureOptions
): (start: number) => Anchor | null {
  return start => {
    const window = a.subarray(start, start + windowFrames);
    let best: { rate: number; lag: number; score: number; second: number; length: number } | null =
      null;
    for (const rate of rates) {
      const needle = stretch(window, rate);
      const match = haystack.search(needle, R);
      if (match && (!best || match.score > best.score))
        best = { ...match, rate, length: needle.length };
    }
    if (!best || best.score < opts.minScore) return null;
    const sharpness = best.second > 0 ? best.score / best.second : Infinity;
    if (sharpness < opts.minSharpness) return null;
    return {
      tA: (start + windowFrames / 2) / R,
      tB: (best.lag + best.length / 2) / R,
      score: best.score,
      sharpness,
      rate: best.rate,
    };
  };
}

/**
 * A rough line from a few windows of A (`starts`, frames): where B is, before deciding what else
 * to read. Needs three windows on it; null otherwise.
 */
export function locate(
  a: Float32Array,
  b: Float32Array,
  starts: number[],
  options: Partial<MeasureOptions> = {}
): Line | null {
  const opts = { ...DEFAULT_MEASURE, ...options };
  const rates = plausibleRates(a.length / R, b.length / R, opts);
  const { windowFrames } = windowLayout(a.length, opts);
  const maxNeedle = Math.ceil(windowFrames * Math.max(...rates, 1)) + 2;
  if (!rates.length || b.length <= maxNeedle) return null;
  const findAnchor = anchorFinder(a, new Haystack(b, maxNeedle), rates, windowFrames, opts);
  const anchors = starts.map(findAnchor).filter((x): x is Anchor => x !== null);
  const [line] = fitLines(anchors, {
    tolerance: opts.tolerance,
    minAnchors: 3,
    minSegmentAnchors: 2,
  });
  return line ?? null;
}

/**
 * Each anchor matched again at the line's own speed, near where the line puts it, then the line
 * refitted (at `rate` when given): anchors were found at the best of a few speeds, which can lean a
 * window's centre by a frame or two.
 */
function refineLine(
  line: Line,
  a: Float32Array,
  haystack: Haystack,
  windowFrames: number,
  rate = KNOWN_RATES.includes(line.rate) ? line.rate : undefined
): Line {
  const anchors = line.anchors.map(anchor => {
    const start = Math.round(anchor.tA * R - windowFrames / 2);
    const needle = stretch(a.subarray(start, start + windowFrames), line.rate);
    const predicted = (line.rate * anchor.tA + line.offset) * R - needle.length / 2;
    const match = haystack.searchNear(needle, predicted - REFINE_FRAMES, predicted + REFINE_FRAMES);
    return match ? { ...anchor, tB: (match.lag + needle.length / 2) / R } : anchor;
  });
  const fitted = leastSquares(anchors, rate);
  return { ...fitted, anchors };
}

/** How well A around `tA` matches B where `line` puts it: a short window, a frame's slack. */
function localScore(
  line: Line,
  a: Float32Array,
  haystack: Haystack,
  tA: number,
  window: number
): number {
  const half = Math.round((window / 2) * R);
  const start = Math.round(tA * R - half);
  if (start < 0 || start + 2 * half > a.length) return 0;
  const needle = stretch(a.subarray(start, start + 2 * half), line.rate);
  const predicted = (line.rate * (start / R) + line.offset) * R;
  return haystack.searchNear(needle, predicted - 1, predicted + 1)?.score ?? 0;
}

/**
 * Where, between `lo` and `hi` (seconds of A), A stops matching `one`: the end that best splits
 * the stretch into A matching `one`, then `gap` seconds matching nothing, then A matching `two`.
 * Windows are scored every `step` across the stretch, each centred on its time.
 */
function locateCut(
  one: Line,
  two: Line,
  a: Float32Array,
  haystack: Haystack,
  { lo, hi, gap }: { lo: number; hi: number; gap: number },
  { window, step }: { window: number; step: number }
): number {
  const steps = Math.max(0, Math.floor((hi - lo) / step));
  const times = Array.from({ length: steps + 1 }, (_, k) => lo + k * step);
  const before = times.map(t => localScore(one, a, haystack, t, window));
  const after = times.map(t => localScore(two, a, haystack, t, window));
  const prefix = [0];
  for (const s of before) prefix.push(prefix[prefix.length - 1] + s);
  const suffix = new Array<number>(times.length + 1).fill(0);
  for (let k = times.length - 1; k >= 0; k--) suffix[k] = suffix[k + 1] + after[k];
  // Only windows wholly on one side count for it: a window across the cut matches neither well.
  const half = window / 2;
  const upTo = (t: number) => {
    let k = 0;
    while (k < times.length && times[k] + half <= t + 1e-9) k++;
    return k;
  };
  const from = (t: number) => {
    let k = 0;
    while (k < times.length && times[k] - half < t - 1e-9) k++;
    return k;
  };
  let best = { score: -Infinity, end: (lo + hi - gap) / 2 };
  for (let end = lo; end + gap <= hi + 1e-9; end += step) {
    const score = prefix[upTo(end)] + suffix[from(end + gap)];
    if (score > best.score) best = { score, end };
  }
  return best.end;
}

/**
 * The map's pieces. Between two lines the cut is where A stops matching the first and starts
 * matching the second: B either skips ahead (B has extra footage, the pieces touch) or falls back
 * (B lacks footage A has, which becomes a gap as long as what B lacks).
 */
function toPieces(
  lines: Line[],
  a: Float32Array,
  haystack: Haystack,
  durationA: number,
  windowSeconds: number
): SyncPiece[] {
  const bounds: { end: number; next: number }[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    const [one, two] = [lines[i], lines[i + 1]];
    const gap = Math.max(0, (one.offset - two.offset) / one.rate);
    // A window matches the side most of it is on, so the cut can be up to half a window past
    // the last anchor of one piece or before the first of the next.
    const lo = Math.max(...one.anchors.map(x => x.tA)) - windowSeconds / 2;
    const hi = Math.min(...two.anchors.map(x => x.tA)) + windowSeconds / 2;
    const rough = locateCut(one, two, a, haystack, { lo, hi, gap }, COARSE);
    const end = locateCut(
      one,
      two,
      a,
      haystack,
      { lo: rough - FINE.reach, hi: rough + gap + FINE.reach, gap },
      FINE
    );
    bounds.push({ end, next: end + gap });
  }
  return lines.map((line, i) => {
    const aStart = i === 0 ? 0 : bounds[i - 1].next;
    const aEnd = i === lines.length - 1 ? durationA : bounds[i].end;
    return { aStart, aEnd, bStart: line.rate * aStart + line.offset, rate: line.rate };
  });
}
