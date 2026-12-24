import type { Anchor } from './types';

/** Common speed ratios between releases: 23.976 ↔ 24 ↔ 25 fps, both ways. */
const BASE_RATES = [1001 / 1000, 25 / 24, (25 * 1001) / 24000];
export const KNOWN_RATES = [1, ...BASE_RATES, ...BASE_RATES.map(rate => 1 / rate)];

/** A fitted rate this close (relative) to a known one is taken as exactly that. */
const SNAP = 0.0003;
/** Fitted rates outside this range are not two releases of one film. */
const MIN_RATE = 0.9;
const MAX_RATE = 1.1;

/** `tB = rate × tA + offset` for its anchors. */
export interface Line {
  rate: number;
  offset: number;
  anchors: Anchor[];
}

export interface FitOptions {
  /** Seconds an anchor may be off a line and still be on it. */
  tolerance: number;
  /** Anchors the main line needs. */
  minAnchors: number;
  /** Anchors each further (parallel) line needs. */
  minSegmentAnchors: number;
}

export function snapRate(rate: number): number {
  const known = KNOWN_RATES.find(k => Math.abs(rate / k - 1) <= SNAP);
  return known ?? rate;
}

const residual = (anchor: Anchor, rate: number, offset: number) =>
  Math.abs(anchor.tB - (rate * anchor.tA + offset));

const weight = (anchors: Anchor[]) => anchors.reduce((sum, a) => sum + a.score, 0);

function onLine(anchors: Anchor[], rate: number, offset: number, tolerance: number): Anchor[] {
  return anchors.filter(anchor => residual(anchor, rate, offset) <= tolerance);
}

/** Least squares through `anchors`, with the rate snapped to a known ratio when close. */
export function leastSquares(
  anchors: Anchor[],
  fixedRate?: number
): { rate: number; offset: number } {
  const n = anchors.length;
  const meanA = anchors.reduce((s, a) => s + a.tA, 0) / n;
  const meanB = anchors.reduce((s, a) => s + a.tB, 0) / n;
  let rate = fixedRate;
  if (rate === undefined) {
    let num = 0;
    let den = 0;
    for (const a of anchors) {
      num += (a.tA - meanA) * (a.tB - meanB);
      den += (a.tA - meanA) ** 2;
    }
    rate = den > 0 ? snapRate(num / den) : 1;
  }
  return { rate, offset: meanB - rate * meanA };
}

/** Grows a hypothesis into a line: its inliers, refitted twice. */
function settle(
  anchors: Anchor[],
  rate: number,
  offset: number,
  options: FitOptions,
  fixedRate?: number
): Line {
  let line = { rate, offset, anchors: onLine(anchors, rate, offset, options.tolerance) };
  for (let round = 0; round < 2 && line.anchors.length >= 2; round++) {
    const fitted = leastSquares(line.anchors, fixedRate);
    line = { ...fitted, anchors: onLine(anchors, fitted.rate, fitted.offset, options.tolerance) };
  }
  return line;
}

const better = (a: Line, b: Line | null) =>
  !b ||
  a.anchors.length > b.anchors.length ||
  (a.anchors.length === b.anchors.length && weight(a.anchors) > weight(b.anchors));

/**
 * The lines through the anchors. The first is the main one, found from every pair of anchors (and
 * every anchor at each known rate): exhaustive, so deterministic, and cheap for a few dozen
 * anchors. Further lines are parallel to it (same rate, another offset): the pieces either side of
 * a cut. Anchors on no line are dropped as wrong matches.
 */
export function fitLines(anchors: Anchor[], options: FitOptions): Line[] {
  let main: Line | null = null;
  const consider = (rate: number, offset: number) => {
    if (rate < MIN_RATE || rate > MAX_RATE) return;
    const inliers = onLine(anchors, rate, offset, options.tolerance);
    if (inliers.length < Math.max(2, main ? main.anchors.length : 0)) return;
    const line = settle(anchors, rate, offset, options);
    if (better(line, main)) main = line;
  };
  for (let i = 0; i < anchors.length; i++) {
    for (const rate of KNOWN_RATES) consider(rate, anchors[i].tB - rate * anchors[i].tA);
    for (let j = i + 1; j < anchors.length; j++) {
      const span = anchors[j].tA - anchors[i].tA;
      if (Math.abs(span) < 1) continue;
      const rate = (anchors[j].tB - anchors[i].tB) / span;
      consider(rate, anchors[i].tB - rate * anchors[i].tA);
    }
  }
  const found = main as Line | null;
  if (!found || found.anchors.length < options.minAnchors) return [];
  const lines = [found];
  let rest = anchors.filter(a => !found.anchors.includes(a));
  for (;;) {
    let next: Line | null = null;
    for (const anchor of rest) {
      const line = settle(
        rest,
        found.rate,
        anchor.tB - found.rate * anchor.tA,
        options,
        found.rate
      );
      if (better(line, next)) next = line;
    }
    if (!next || next.anchors.length < options.minSegmentAnchors) break;
    const taken = next.anchors;
    lines.push(next);
    rest = rest.filter(a => !taken.includes(a));
  }
  return lines;
}

/**
 * The lines that can be pieces of one map: each covers a stretch of A no other line covers. When
 * two overlap (a repeated scene, a recap, a wrong match), the one with more anchors wins. Sorted by
 * where they are in A.
 */
export function orderedSegments(lines: Line[]): Line[] {
  const kept: Line[] = [];
  const span = (line: Line) => {
    const times = line.anchors.map(a => a.tA);
    return [Math.min(...times), Math.max(...times)] as const;
  };
  for (const line of lines) {
    const [from, to] = span(line);
    if (
      kept.every(other => {
        const [f, t] = span(other);
        return to < f || from > t;
      })
    )
      kept.push(line);
  }
  return kept.sort((a, b) => span(a)[0] - span(b)[0]);
}
