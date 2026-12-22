import { fft } from './fft';

/** Sample rate the audio is decoded at for measuring (mono). */
export const PCM_RATE = 8000;
/** Onset envelope values per second: one per 10 ms hop. */
export const ENVELOPE_RATE = 100;

const FRAME = 256;
const HOP = PCM_RATE / ENVELOPE_RATE;
const BANDS = 16;
const LOW_HZ = 100;
const HIGH_HZ = 3800;
/**
 * Energy is compressed with `log(1 + E / FLOOR)`: changes in quiet passages (codec noise, room
 * tone) count far less than the same ratio in audible sound.
 */
const FLOOR = 0.01;

const mel = (hz: number) => 2595 * Math.log10(1 + hz / 700);
const hzOf = (m: number) => 700 * (10 ** (m / 2595) - 1);

/** Triangular mel filters over the FFT bins: `[band][bin]`. */
function filterbank(): Float64Array[] {
  const bins = FRAME / 2 + 1;
  const edges: number[] = [];
  for (let i = 0; i < BANDS + 2; i++)
    edges.push(hzOf(mel(LOW_HZ) + ((mel(HIGH_HZ) - mel(LOW_HZ)) * i) / (BANDS + 1)));
  return Array.from({ length: BANDS }, (_, band) => {
    const [low, centre, high] = [edges[band], edges[band + 1], edges[band + 2]];
    const weights = new Float64Array(bins);
    for (let bin = 0; bin < bins; bin++) {
      const hz = (bin * PCM_RATE) / FRAME;
      if (hz > low && hz < high)
        weights[bin] = hz <= centre ? (hz - low) / (centre - low) : (high - hz) / (high - centre);
    }
    return weights;
  });
}

const FILTERS = filterbank();
const WINDOW = Float64Array.from(
  { length: FRAME },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME)
);

/**
 * Turns mono PCM at {@link PCM_RATE} into an onset envelope at {@link ENVELOPE_RATE}: per 10 ms,
 * how much the energy rose across 16 mel bands (falls count as nothing). It says *when* things
 * happen (hits, notes, cuts in the sound), not what they sound like, so it survives a different
 * encode, a PAL pitch shift (every frequency moves a few percent; the timing doesn't) and, outside
 * dialogue, a different language mixed over the same music and effects.
 *
 * Fed in chunks of any size, so a whole film never has to be held as PCM.
 */
export class OnsetExtractor {
  private buffer = new Float32Array(0);
  private previous: Float64Array | null = null;
  private values = new Float32Array(1 << 16);
  private length = 0;
  private readonly re = new Float64Array(FRAME);
  private readonly im = new Float64Array(FRAME);
  private readonly bands = new Float64Array(BANDS);

  push(samples: Float32Array): void {
    const buffer = new Float32Array(this.buffer.length + samples.length);
    buffer.set(this.buffer);
    buffer.set(samples, this.buffer.length);
    let position = 0;
    for (; position + FRAME <= buffer.length; position += HOP) this.frame(buffer, position);
    this.buffer = buffer.slice(position);
  }

  /** The envelope so far; frame `k` starts at sample `k × 80` (`k / 100` s). */
  finish(): Float32Array {
    return this.values.slice(0, this.length);
  }

  private frame(buffer: Float32Array, start: number): void {
    const { re, im, bands } = this;
    for (let i = 0; i < FRAME; i++) {
      re[i] = buffer[start + i] * WINDOW[i];
      im[i] = 0;
    }
    fft(re, im);
    let onset = 0;
    for (let band = 0; band < BANDS; band++) {
      const weights = FILTERS[band];
      let energy = 0;
      for (let bin = 0; bin < weights.length; bin++) {
        const w = weights[bin];
        if (w) energy += w * (re[bin] * re[bin] + im[bin] * im[bin]);
      }
      const level = Math.log1p(energy / FLOOR);
      if (this.previous) onset += Math.max(0, level - this.previous[band]);
      bands[band] = level;
    }
    this.previous ??= new Float64Array(BANDS);
    this.previous.set(bands);
    this.append(onset);
  }

  private append(value: number): void {
    if (this.length === this.values.length) {
      const grown = new Float32Array(this.values.length * 2);
      grown.set(this.values);
      this.values = grown;
    }
    this.values[this.length++] = value;
  }
}

/** The onset envelope of PCM already in memory. */
export function onsetEnvelope(pcm: Float32Array): Float32Array {
  const extractor = new OnsetExtractor();
  extractor.push(pcm);
  return extractor.finish();
}
