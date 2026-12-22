import { fft, nextPowerOfTwo } from './fft';

export interface Match {
  /** Where the needle starts in the haystack, in frames, with sub-frame precision. */
  lag: number;
  /** Normalized cross-correlation at `lag`, −1 to 1. */
  score: number;
  /** The best score more than `guard` frames away from `lag` (0 when there is none). */
  second: number;
}

/** Below this standard deviation a stretch is treated as flat: nothing to correlate. */
const FLAT = 1e-9;

/** Sub-frame position of a peak from its neighbours (parabola through three points). */
function refinePeak(before: number, peak: number, after: number): number {
  const curvature = before - 2 * peak + after;
  if (curvature >= 0) return 0;
  return Math.max(-0.5, Math.min(0.5, (0.5 * (before - after)) / curvature));
}

/**
 * A long series (B's envelope) prepared for many normalized cross-correlation searches: its FFT
 * is computed once, and its running sums give each position's mean and spread.
 */
export class Haystack {
  private readonly size: number;
  private readonly spectrumRe: Float64Array;
  private readonly spectrumIm: Float64Array;
  private readonly sums: Float64Array;
  private readonly squares: Float64Array;
  private readonly re: Float64Array;
  private readonly im: Float64Array;

  constructor(
    readonly values: Float32Array,
    readonly maxNeedle: number
  ) {
    this.size = nextPowerOfTwo(values.length + maxNeedle);
    this.spectrumRe = new Float64Array(this.size);
    this.spectrumIm = new Float64Array(this.size);
    this.spectrumRe.set(values);
    fft(this.spectrumRe, this.spectrumIm);
    this.sums = new Float64Array(values.length + 1);
    this.squares = new Float64Array(values.length + 1);
    for (let i = 0; i < values.length; i++) {
      this.sums[i + 1] = this.sums[i] + values[i];
      this.squares[i + 1] = this.squares[i] + values[i] * values[i];
    }
    this.re = new Float64Array(this.size);
    this.im = new Float64Array(this.size);
  }

  /** Spread of `values[lag, lag + length)`. */
  private spread(lag: number, length: number): number {
    const mean = (this.sums[lag + length] - this.sums[lag]) / length;
    const variance = (this.squares[lag + length] - this.squares[lag]) / length - mean * mean;
    return variance > 0 ? Math.sqrt(variance) : 0;
  }

  /**
   * Where `needle` fits best anywhere in the haystack. Null when the needle is flat or longer
   * than the haystack.
   */
  search(needle: Float32Array, guard: number): Match | null {
    const length = needle.length;
    const lags = this.values.length - length + 1;
    if (length > this.maxNeedle)
      throw new Error('Needle longer than the haystack was prepared for');
    if (lags < 1) return null;
    const centred = centre(needle);
    if (!centred) return null;
    const { re, im, size, spectrumRe, spectrumIm } = this;
    re.fill(0);
    im.fill(0);
    re.set(centred.values);
    fft(re, im);
    // conj(N) · H: the correlation of the needle with the haystack at every lag.
    for (let k = 0; k < size; k++) {
      const r = re[k] * spectrumRe[k] + im[k] * spectrumIm[k];
      const i = re[k] * spectrumIm[k] - im[k] * spectrumRe[k];
      re[k] = r;
      im[k] = i;
    }
    fft(re, im, true);
    const scores = new Float64Array(lags);
    for (let lag = 0; lag < lags; lag++) {
      const spread = this.spread(lag, length);
      scores[lag] = spread > FLAT ? re[lag] / (length * centred.spread * spread) : 0;
    }
    return bestOf(scores, 0, guard);
  }

  /**
   * The best fit with the needle starting between `from` and `to` (frames, clamped to the
   * haystack), computed directly: for short needles and narrow ranges.
   */
  searchNear(needle: Float32Array, from: number, to: number, guard = 0): Match | null {
    const length = needle.length;
    const first = Math.max(0, Math.floor(from));
    const last = Math.min(this.values.length - length, Math.ceil(to));
    if (last < first) return null;
    const centred = centre(needle);
    if (!centred) return null;
    const scores = new Float64Array(last - first + 1);
    for (let lag = first; lag <= last; lag++) {
      const spread = this.spread(lag, length);
      if (spread <= FLAT) continue;
      let sum = 0;
      for (let i = 0; i < length; i++) sum += centred.values[i] * this.values[lag + i];
      scores[lag - first] = sum / (length * centred.spread * spread);
    }
    return bestOf(scores, first, guard);
  }
}

function centre(values: Float32Array): { values: Float64Array; spread: number } | null {
  let mean = 0;
  for (const v of values) mean += v;
  mean /= values.length;
  const centred = new Float64Array(values.length);
  let variance = 0;
  for (let i = 0; i < values.length; i++) {
    centred[i] = values[i] - mean;
    variance += centred[i] * centred[i];
  }
  const spread = Math.sqrt(variance / values.length);
  return spread > FLAT ? { values: centred, spread } : null;
}

function bestOf(scores: Float64Array, offset: number, guard: number): Match {
  let best = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[best]) best = i;
  let second = 0;
  for (let i = 0; i < scores.length; i++)
    if (Math.abs(i - best) > guard && scores[i] > second) second = scores[i];
  const shift =
    best > 0 && best < scores.length - 1
      ? refinePeak(scores[best - 1], scores[best], scores[best + 1])
      : 0;
  return { lag: offset + best + shift, score: scores[best], second };
}

/**
 * `values` stretched by `rate` (linear interpolation): what a stretch of A looks like on B's
 * clock when B runs `rate` times as long.
 */
export function stretch(values: Float32Array, rate: number): Float32Array {
  if (rate === 1) return values;
  const length = Math.max(1, Math.round(values.length * rate));
  const out = new Float32Array(length);
  for (let j = 0; j < length; j++) {
    const x = j / rate;
    const i = Math.floor(x);
    const t = x - i;
    out[j] =
      i + 1 < values.length ? values[i] * (1 - t) + values[i + 1] * t : values[values.length - 1];
  }
  return out;
}
