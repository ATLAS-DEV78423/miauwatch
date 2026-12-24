import { Haystack, stretch } from './correlate';
import { ENVELOPE_RATE } from './onsets';
import type { SyncPiece, SyncResult, TrackShift } from './types';

const R = ENVELOPE_RATE;
const WINDOW_SECONDS = 20;
const STEP_SECONDS = 45;
/** Seconds kept clear of each piece's ends, where the cut may not be exact. */
const MARGIN_SECONDS = 3;
/** How far from the map a window is looked for: a track's delay is well under this. */
const REACH_SECONDS = 0.5;
const MAX_WINDOWS = 30;
/** Lowest correlation a window needs to count. */
const MIN_SCORE = 0.12;
/** Matches a shift needs; with fewer, the map stays where the bridge put it. */
const MIN_MATCHED = 5;

export interface TrackWindow {
  /** Where the window starts in A, seconds; it lasts {@link TRACK_WINDOW_SECONDS}. */
  start: number;
  aStart: number;
  bStart: number;
  rate: number;
}

export const TRACK_WINDOW_SECONDS = WINDOW_SECONDS;
export const TRACK_REACH_SECONDS = REACH_SECONDS;

/** The windows {@link refineTrack} compares: every 45 s inside each piece, 30 at most. */
export function trackWindows(pieces: SyncPiece[]): TrackWindow[] {
  const starts: TrackWindow[] = [];
  for (const piece of pieces) {
    for (
      let t = piece.aStart + MARGIN_SECONDS;
      t + WINDOW_SECONDS + MARGIN_SECONDS <= piece.aEnd;
      t += STEP_SECONDS
    )
      starts.push({ start: t, aStart: piece.aStart, bStart: piece.bStart, rate: piece.rate });
  }
  const every = Math.max(1, Math.ceil(starts.length / MAX_WINDOWS));
  return starts.filter((_, i) => i % every === 0);
}

const median = (values: number[]) => {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * Moves a map measured on one of B's tracks (the bridge: B's original-language track, which
 * matches A sharply) onto another track of B (the dub). Tracks of one release are not exactly in
 * step: dubs measured 18–53 ms behind their release's original track, enough to see on lips. So
 * short windows of A are looked for in the dub only near where the map puts them, and the median
 * difference shifts every piece. The dub is a constant delay of its track, so one shift for the
 * whole map.
 */
export function refineTrack(a: Float32Array, track: Float32Array, result: SyncResult): SyncResult {
  if (!result.pieces.length) return result;
  const windowFrames = WINDOW_SECONDS * R;
  const maxRate = Math.max(...result.pieces.map(p => p.rate));
  const maxNeedle = Math.ceil(windowFrames * maxRate) + 2;
  if (track.length <= maxNeedle) return result;
  const haystack = new Haystack(track, maxNeedle);

  const chosen = trackWindows(result.pieces);

  const deltas: number[] = [];
  for (const { start, bStart, aStart, rate } of chosen) {
    const from = Math.round(start * R);
    if (from + windowFrames > a.length) continue;
    const needle = stretch(a.subarray(from, from + windowFrames), rate);
    const predicted = (bStart + (start - aStart) * rate) * R;
    const reach = REACH_SECONDS * R;
    const match = haystack.searchNear(needle, predicted - reach, predicted + reach);
    // A peak at the edge of the range is not a peak.
    if (!match || match.score < MIN_SCORE || Math.abs(match.lag - predicted) >= reach - 1) continue;
    deltas.push((match.lag - predicted) / R);
  }

  const shift = deltas.length >= MIN_MATCHED ? median(deltas) : 0;
  const info: TrackShift = {
    shift,
    windows: chosen.length,
    matched: deltas.length,
    spread: deltas.length ? median(deltas.map(d => Math.abs(d - shift))) : 0,
  };
  return {
    ...result,
    pieces: result.pieces.map(piece => ({ ...piece, bStart: piece.bStart + shift })),
    track: info,
  };
}
