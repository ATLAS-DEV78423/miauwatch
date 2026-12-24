import { Haystack, stretch } from './correlate';
import { ENVELOPE_RATE } from './onsets';
import { mapTime, type SyncPiece, type SyncResult, type VideoCheck } from './types';
import { shotChanges, videoEnvelope, type VideoFrame, type VideoSource } from './video';

const R = ENVELOPE_RATE;

export interface VideoCheckOptions {
  /** Seconds of A per window, windows per piece, and windows in all. */
  windowSeconds: number;
  perPiece: number;
  maxWindows: number;
  /** Seconds kept clear of each piece's ends. */
  edge: number;
  /** Seconds either side of where the map puts a window that B's pictures are searched. */
  reach: number;
  /** Shot changes a window of A needs to say anything. */
  minShots: number;
  /** Lowest correlation of a window's shot changes with B's. */
  minScore: number;
  /** Windows with shot changes needed for a verdict, and the share of them that must match. */
  minUsable: number;
  minShare: number;
  /** Seconds a cut may be moved to reach a shot change both videos show. */
  snapReach: number;
  /** Seconds two shot changes may differ and still be the same. */
  snapTolerance: number;
}

export const DEFAULT_VIDEO_CHECK: VideoCheckOptions = {
  windowSeconds: 20,
  perPiece: 6,
  maxWindows: 12,
  edge: 5,
  reach: 3,
  minShots: 3,
  minScore: 0.5,
  minUsable: 3,
  minShare: 0.5,
  snapReach: 15,
  snapTolerance: 0.08,
};

const median = (values: number[]) => {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Where each window of A starts: evenly inside each piece, clear of its ends. */
function windowStarts(pieces: SyncPiece[], opts: VideoCheckOptions): number[] {
  const starts: number[] = [];
  for (const piece of pieces) {
    const from = piece.aStart + opts.edge;
    const to = piece.aEnd - opts.edge - opts.windowSeconds;
    if (to < from) continue;
    const count = Math.min(opts.perPiece, Math.floor((to - from) / opts.windowSeconds) + 1);
    for (let i = 0; i < count; i++)
      starts.push(count > 1 ? from + ((to - from) * i) / (count - 1) : from);
  }
  const every = Math.max(1, Math.ceil(starts.length / opts.maxWindows));
  return starts.filter((_, i) => i % every === 0);
}

/**
 * Checks an audio map against the pictures: windows of A's video are looked for in B's video
 * near where the map puts them, by when their shots change. Shot changes don't depend on
 * language, so this catches an audio map that is wrong (music shared by two episodes, a match
 * through a weak dub) and a B that is cut differently. It also measures B's own audio-to-video
 * delay (`skew`), and moves each cut between pieces onto the shot change both videos show there:
 * releases are edited at shot changes, and audio alone can place a cut seconds off through a dub.
 */
export async function checkWithVideo(
  result: SyncResult,
  a: VideoSource,
  b: VideoSource,
  options: Partial<VideoCheckOptions> = {}
): Promise<SyncResult> {
  if (!result.pieces.length) return result;
  const opts = { ...DEFAULT_VIDEO_CHECK, ...options };
  const starts = windowStarts(result.pieces, opts);

  const deltas: number[] = [];
  let usable = 0;
  for (const start of starts) {
    const piece = result.pieces.find(p => start >= p.aStart && start < p.aEnd)!;
    const framesA = await a.frames(start, opts.windowSeconds);
    if (shotChanges(framesA).length < opts.minShots) continue;
    usable++;
    const bFrom = mapTime(result.pieces, start)! - opts.reach;
    const bLength = opts.windowSeconds * piece.rate + 2 * opts.reach;
    const framesB = await b.frames(bFrom, bLength);
    const needle = stretch(videoEnvelope(framesA, start, opts.windowSeconds), piece.rate);
    const envelopeB = videoEnvelope(framesB, bFrom, bLength);
    if (envelopeB.length <= needle.length) continue;
    const match = new Haystack(envelopeB, needle.length).searchNear(
      needle,
      0,
      envelopeB.length - needle.length
    );
    const lastLag = envelopeB.length - needle.length;
    if (!match || match.score < opts.minScore || match.lag < 1 || match.lag > lastLag - 1) continue;
    deltas.push(match.lag / R - opts.reach);
  }

  const skew = deltas.length ? median(deltas) : 0;
  const agreeing = deltas.filter(d => Math.abs(d - skew) <= opts.snapTolerance);
  const verdict: VideoCheck['verdict'] =
    usable < opts.minUsable
      ? 'unconfirmed'
      : agreeing.length >= Math.max(opts.minUsable, opts.minShare * usable)
        ? 'agrees'
        : 'disagrees';

  const { pieces, ambiguous } =
    verdict === 'disagrees'
      ? { pieces: result.pieces, ambiguous: 0 }
      : await snapCuts(result.pieces, a, b, skew, opts);
  const cutsSnapped = pieces.filter((p, i) => p.aStart !== result.pieces[i].aStart).length;
  const video: VideoCheck = {
    verdict,
    windows: starts.length,
    usable,
    matched: deltas.length,
    skew,
    spread: deltas.length ? median(deltas.map(d => Math.abs(d - skew))) : 0,
    cutsSnapped,
    cutsAmbiguous: ambiguous,
  };
  return verdict === 'disagrees'
    ? { ...result, pieces: [], rejected: 'video-disagrees', video }
    : { ...result, pieces, video };
}

/** Frames over several stretches, each decoded once (overlapping stretches merged). */
async function framesOver(
  source: VideoSource,
  spans: Array<[number, number]>
): Promise<VideoFrame[]> {
  const sorted = spans.map(([s, e]) => [Math.max(0, s), e]).sort((x, y) => x[0] - y[0]);
  const merged: number[][] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  const frames: VideoFrame[] = [];
  for (const [s, e] of merged) frames.push(...(await source.frames(s, e - s)));
  return frames;
}

/** Seconds either side of a candidate cut whose shot changes must line up on each piece. */
const SIDE_SECONDS = 10;

/**
 * Each cut between pieces moved onto the shot changes that mark it. Piece one ends at `e` and
 * piece two starts at `e + gap` (gap: A's footage B lacks). Releases are edited at shot changes,
 * so a candidate `e` is a shot change of A (with another at `e + gap`) where B also changes shot
 * on both pieces' lines. Each piece only holds on its own side of the true cut, so a candidate
 * also needs every shot change of A in the 10 s before `e` on piece one's line in B, and every one
 * in the 10 s after `e + gap` on piece two's. The one nearest the audio's estimate wins; without
 * one, the cut stays where the audio put it. Shot timing cannot tell the true cut from one a few
 * seconds away when no shot changes between them: such cuts are counted as ambiguous.
 */
async function snapCuts(
  pieces: SyncPiece[],
  a: VideoSource,
  b: VideoSource,
  skew: number,
  opts: VideoCheckOptions
): Promise<{ pieces: SyncPiece[]; ambiguous: number }> {
  const out = pieces.map(p => ({ ...p }));
  let ambiguous = 0;
  const near = (times: number[], t: number) =>
    times.some(x => Math.abs(x - t) <= opts.snapTolerance);
  for (let i = 0; i + 1 < out.length; i++) {
    const [one, two] = [out[i], out[i + 1]];
    const rate = one.rate;
    const offsetOne = one.bStart - rate * one.aStart;
    const offsetTwo = two.bStart - rate * two.aStart;
    const gap = two.aStart - one.aEnd;
    const estimate = one.aEnd;
    const reach = opts.snapReach;
    const span = reach + SIDE_SECONDS;
    // B's pictures sit `skew` from its audio, which the pieces map to.
    const inB = (offset: number, t: number) => rate * t + offset + skew;
    const cutsA = shotChanges(
      await framesOver(a, [
        [estimate - span, estimate + reach + 1],
        [estimate + gap - reach - 1, estimate + gap + span],
      ])
    );
    const cutsB = shotChanges(
      await framesOver(b, [
        [inB(offsetOne, estimate - span) - 1, inB(offsetOne, estimate + reach) + 1],
        [inB(offsetTwo, estimate + gap - reach) - 1, inB(offsetTwo, estimate + gap + span) + 1],
      ])
    );
    const lined = (times: number[], offset: number) =>
      times.every(t => near(cutsB, inB(offset, t)));
    const candidates = cutsA.filter(e => {
      if (Math.abs(e - estimate) > reach) return false;
      // A short piece keeps its other end: the cut stays inside the two it joins.
      if (e <= one.aStart || e + gap >= two.aEnd) return false;
      if (gap > 0 && !near(cutsA, e + gap)) return false;
      if (!near(cutsB, inB(offsetOne, e)) || !near(cutsB, inB(offsetTwo, e + gap))) return false;
      const before = cutsA.filter(t => t < e - opts.snapTolerance && t >= e - SIDE_SECONDS);
      const after = cutsA.filter(
        t => t > e + gap + opts.snapTolerance && t <= e + gap + SIDE_SECONDS
      );
      return lined(before, offsetOne) && lined(after, offsetTwo);
    });
    if (candidates.length > 1) ambiguous++;
    const best = candidates.sort((x, y) => Math.abs(x - estimate) - Math.abs(y - estimate))[0];
    if (best === undefined) continue;
    one.aEnd = best;
    two.aStart = best + gap;
    two.bStart = rate * two.aStart + offsetTwo;
  }
  return { pieces: out, ambiguous };
}
