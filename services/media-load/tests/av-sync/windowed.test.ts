import { describe, expect, it } from 'bun:test';

import { DENSE_MEASURE, measureAudio } from '../../src/av-sync/measure';
import { onsetEnvelope, PCM_RATE } from '../../src/av-sync/onsets';
import { mapTime, type SyncPiece } from '../../src/av-sync/types';
import { measureWindowed, SparseTrack, type TrackDecoder } from '../../src/av-sync/windowed';
import { dialogue, edit, effects, mix } from './synthetic';

const LENGTH = 1200;
const stem = effects(LENGTH, 41);
const original = mix(stem, dialogue(LENGTH, 42));
const dub = mix(stem, dialogue(LENGTH, 43));
const other = mix(effects(LENGTH + 200, 44), dialogue(LENGTH + 200, 45));

/** A track decoded from PCM in memory, a stretch at a time. */
const decoder = (pcm: Float32Array): TrackDecoder & { calls: number } => {
  const track = {
    calls: 0,
    duration: pcm.length / PCM_RATE,
    decode: async (start: number, duration: number) => {
      track.calls++;
      return onsetEnvelope(
        pcm.subarray(Math.round(start * PCM_RATE), Math.round((start + duration) * PCM_RATE))
      );
    },
  };
  return track;
};

const worst = (measured: SyncPiece[], truth: SyncPiece[], slack: number) => {
  const cuts = truth.flatMap(p => [p.aStart, p.aEnd]).filter(t => t > 0 && t < LENGTH);
  let error = 0;
  for (let t = 1; t < LENGTH - 1; t += 0.5) {
    if (cuts.some(cut => Math.abs(cut - t) < slack)) continue;
    const [want, got] = [mapTime(truth, t), mapTime(measured, t)];
    if (want === null && got === null) continue;
    if (want === null || got === null) return Infinity;
    error = Math.max(error, Math.abs(want - got));
  }
  return error;
};

async function run(
  source: Float32Array,
  truth: SyncPiece[],
  duration: number,
  dubbed?: Float32Array,
  options: Parameters<typeof measureWindowed>[3] = {}
) {
  const a = new SparseTrack(decoder(original));
  const b = new SparseTrack(decoder(edit(source, truth, duration, other)));
  const d = dubbed
    ? new SparseTrack(
        decoder(
          edit(
            dubbed,
            truth.map(p => ({ ...p, bStart: p.bStart + 0.03 })),
            duration,
            other
          )
        )
      )
    : null;
  const result = await measureWindowed(a, b, d, options);
  return { result, a, b, d };
}

describe('measureWindowed', () => {
  it('measures an offset and speed from a fraction of A', async () => {
    const rate = 24000 / 1001 / 25;
    const truth = [{ aStart: 0, aEnd: LENGTH, bStart: 47.3, rate }];
    // Fewer, shorter windows than a film's 16 of 45 s, so that 20 minutes isn't mostly windows.
    const { result, a } = await run(original, truth, LENGTH * rate + 60, undefined, {
      windows: 8,
      windowSeconds: 30,
      reaches: [45, 300],
    });
    expect(result.rejected).toBeNull();
    expect(result.pieces[0].rate).toBeCloseTo(rate, 12);
    expect(worst(result.pieces, truth, 1)).toBeLessThan(0.02);
    // B is read around five windows ±45 s to find it, which in 20 minutes is most of it.
    expect(a.decodedSeconds / a.duration).toBeLessThan(0.5);
  });

  it('gives the map a whole read gives, cuts included', async () => {
    const truth = [
      { aStart: 0, aEnd: 455, bStart: 4, rate: 1 },
      { aStart: 545, aEnd: LENGTH, bStart: 459, rate: 1 },
    ];
    const duration = LENGTH - 30;
    const { result } = await run(original, truth, duration);
    const whole = measureAudio(
      onsetEnvelope(original),
      onsetEnvelope(edit(original, truth, duration, other))
    );
    expect(result.pieces).toHaveLength(2);
    expect(worst(result.pieces, truth, 1)).toBeLessThan(0.02);
    expect(Math.abs(result.pieces[0].aEnd - whole.pieces[0].aEnd)).toBeLessThan(0.5);
  }, 30_000);

  it('measures the same map with dense windows, more of them', async () => {
    const truth = [
      { aStart: 0, aEnd: 455, bStart: 4, rate: 1 },
      { aStart: 545, aEnd: LENGTH, bStart: 459, rate: 1 },
    ];
    const { result } = await run(original, truth, LENGTH - 30, undefined, DENSE_MEASURE);
    expect(result.rejected).toBeNull();
    expect(result.windows).toBeGreaterThanOrEqual(DENSE_MEASURE.windows!);
    expect(result.pieces).toHaveLength(2);
    expect(worst(result.pieces, truth, 1)).toBeLessThan(0.02);
  }, 30_000);

  it('moves the map onto the dub, reading only around it', async () => {
    const truth = [{ aStart: 0, aEnd: LENGTH, bStart: -12, rate: 1 }];
    const { result, d } = await run(original, truth, LENGTH, dub);
    expect(Math.abs(result.track!.shift - 0.03)).toBeLessThan(0.01);
    expect(d!.decodedSeconds / d!.duration).toBeLessThan(0.75);
  });

  it('rejects another film', async () => {
    const a = new SparseTrack(decoder(original));
    const b = new SparseTrack(decoder(other.subarray(0, LENGTH * PCM_RATE)));
    const result = await measureWindowed(a, b, null);
    expect(result.rejected).not.toBeNull();
  });

  it('reads nothing when the durations cannot match', async () => {
    const short = decoder(original.subarray(0, (LENGTH / 3) * PCM_RATE));
    const a = decoder(original);
    const result = await measureWindowed(new SparseTrack(a), new SparseTrack(short), null);
    expect(result.rejected).toBe('duration');
    expect(a.calls + short.calls).toBe(0);
  });
});
