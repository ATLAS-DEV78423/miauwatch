import { describe, expect, it } from 'bun:test';

import { measureAudio } from '../../src/av-sync/measure';
import { onsetEnvelope } from '../../src/av-sync/onsets';
import { refineTrack } from '../../src/av-sync/track';
import { mapTime, type SyncPiece } from '../../src/av-sync/types';
import { dialogue, edit, effects, mix } from './synthetic';

const MINUTES = 10;
const LENGTH = MINUTES * 60;

/** One film: shared music and effects, and dialogue in two languages. */
const stem = effects(LENGTH, 1);
const original = mix(stem, dialogue(LENGTH, 2));
const dub = mix(stem, dialogue(LENGTH, 3));
/** Other material: logos, extra scenes, another film. */
const other = mix(effects(LENGTH + 120, 11), dialogue(LENGTH + 120, 12));

const envelopeA = onsetEnvelope(original);

function measure(source: Float32Array, pieces: SyncPiece[], duration: number) {
  const b = edit(source, pieces, duration, other);
  return measureAudio(envelopeA, onsetEnvelope(b));
}

/**
 * The measured map agrees with the edit within 20 ms everywhere both have B audio, except within
 * `slack` seconds of a cut, where either side may be right.
 */
function expectMatches(measured: SyncPiece[], truth: SyncPiece[], slack = 1) {
  const cuts = truth.flatMap(p => [p.aStart, p.aEnd]).filter(t => t > 0 && t < LENGTH);
  for (let t = 1; t < LENGTH - 1; t += 0.5) {
    const want = mapTime(truth, t);
    const got = mapTime(measured, t);
    const nearCut = cuts.some(cut => Math.abs(cut - t) < slack);
    if (nearCut) continue;
    if (want === null) {
      expect({ t, got }).toEqual({ t, got: null });
      continue;
    }
    expect(got).not.toBeNull();
    expect(Math.abs((got as number) - want)).toBeLessThan(0.02);
  }
}

describe('measureAudio', () => {
  it('finds an offset', () => {
    const truth = [{ aStart: 0, aEnd: LENGTH, bStart: 12.34, rate: 1 }];
    const result = measure(original, truth, LENGTH + 20);
    expect(result.rejected).toBeNull();
    expect(result.pieces).toHaveLength(1);
    expect(result.pieces[0].rate).toBe(1);
    expectMatches(result.pieces, truth);
  });

  it('finds a negative offset through a dub', () => {
    const truth = [{ aStart: 0, aEnd: LENGTH, bStart: -7.5, rate: 1 }];
    const result = measure(dub, truth, LENGTH);
    expect(result.rejected).toBeNull();
    expectMatches(result.pieces, truth);
  });

  it('finds a PAL speed-up (23.976 → 25 fps, pitch raised) through a dub', () => {
    const rate = 24000 / 1001 / 25;
    const truth = [{ aStart: 0, aEnd: LENGTH, bStart: 3.21, rate }];
    const result = measure(dub, truth, LENGTH * rate + 10);
    expect(result.rejected).toBeNull();
    expect(result.pieces[0].rate).toBeCloseTo(rate, 12);
    expectMatches(result.pieces, truth);
  });

  it('finds 24 → 23.976 fps', () => {
    const rate = 1001 / 1000;
    const truth = [{ aStart: 0, aEnd: LENGTH, bStart: 0.4, rate }];
    const result = measure(original, truth, LENGTH * rate + 5);
    expect(result.pieces[0].rate).toBeCloseTo(rate, 12);
    expectMatches(result.pieces, truth);
  });

  const lacking = [
    { aStart: 0, aEnd: 300, bStart: 5, rate: 1 },
    { aStart: 340, aEnd: LENGTH, bStart: 305, rate: 1 },
  ];
  const adding = [
    { aStart: 0, aEnd: 360, bStart: 2, rate: 1 },
    { aStart: 360, aEnd: LENGTH, bStart: 392, rate: 1 },
  ];

  it('finds a scene B lacks to within a second', () => {
    const result = measure(original, lacking, LENGTH - 30);
    expect(result.rejected).toBeNull();
    expect(result.pieces).toHaveLength(2);
    expect(Math.abs(result.pieces[0].aEnd - 300)).toBeLessThan(1);
    expect(Math.abs(result.pieces[1].aStart - 340)).toBeLessThan(1);
    expectMatches(result.pieces, lacking);
  });

  it('keeps every piece at one rate when it is no known ratio', () => {
    const rate = 1.0005;
    const truth = [
      { aStart: 0, aEnd: 420, bStart: 2, rate },
      { aStart: 420, aEnd: LENGTH, bStart: 32 + 420 * rate, rate },
    ];
    const result = measure(original, truth, LENGTH + 40);
    expect(result.pieces).toHaveLength(2);
    expect(Math.abs(result.pieces[0].rate - rate)).toBeLessThan(0.0002);
    expect(result.pieces[1].rate).toBe(result.pieces[0].rate);
  });

  it('finds a scene B adds to within a second', () => {
    const result = measure(original, adding, LENGTH + 40);
    expect(result.pieces).toHaveLength(2);
    expect(Math.abs(result.pieces[0].aEnd - 360)).toBeLessThan(1);
    expectMatches(result.pieces, adding);
  });

  // Through a dub alone, a cut's place is only roughly known: what is left to match there
  // (music, effects) can be too sparse for a few seconds of A. The pieces either side are right;
  // video (shot changes) is what places the cut.
  for (const [scene, truth, duration] of [
    ['B lacks', lacking, LENGTH - 30],
    ['B adds', adding, LENGTH + 40],
  ] as const)
    it(`finds the pieces either side of a scene ${scene} through a dub`, () => {
      const result = measure(dub, truth, duration);
      expect(result.rejected).toBeNull();
      expect(result.pieces).toHaveLength(2);
      expectMatches(result.pieces, truth, 20);
    });

  it('rejects another film', () => {
    const result = measureAudio(envelopeA, onsetEnvelope(other.subarray(0, LENGTH * 8000)));
    expect(result.rejected).not.toBeNull();
    expect(result.pieces).toEqual([]);
  });

  it('rejects another episode sharing the intro', () => {
    const episode = mix(effects(LENGTH, 21), dialogue(LENGTH, 22));
    episode.set(original.subarray(0, 60 * 8000));
    const result = measureAudio(envelopeA, onsetEnvelope(episode));
    expect(result.rejected).not.toBeNull();
  });

  it('rejects without decoding when the durations cannot match', () => {
    const result = measureAudio(envelopeA, envelopeA.subarray(0, envelopeA.length / 3));
    expect(result.rejected).toBe('duration');
  });
});

describe('refineTrack', () => {
  // A dual-audio B whose dub is muxed 35 ms behind its original track.
  const DELAY = 0.035;
  for (const [name, rate] of [
    ['at the same speed', 1],
    ['after a PAL speed-up', 24000 / 1001 / 25],
  ] as const) {
    it(`moves the bridge's map onto a delayed dub ${name}`, () => {
      const truth = [{ aStart: 0, aEnd: LENGTH, bStart: 6.5, rate }];
      const duration = LENGTH * rate + 10;
      const bridge = onsetEnvelope(edit(original, truth, duration, other));
      const delayed = truth.map(p => ({ ...p, bStart: p.bStart + DELAY }));
      const track = onsetEnvelope(edit(dub, delayed, duration, other));

      const measured = measureAudio(envelopeA, bridge);
      expectMatches(measured.pieces, truth);
      const moved = refineTrack(envelopeA, track, measured);
      expect(moved.track!.matched).toBeGreaterThanOrEqual(5);
      expect(Math.abs(moved.track!.shift - DELAY)).toBeLessThan(0.01);
      expectMatches(moved.pieces, delayed);
    });
  }

  it('leaves the map alone when the track does not match', () => {
    const truth = [{ aStart: 0, aEnd: LENGTH, bStart: 2, rate: 1 }];
    const measured = measureAudio(envelopeA, onsetEnvelope(edit(original, truth, LENGTH, other)));
    const moved = refineTrack(envelopeA, onsetEnvelope(other.subarray(0, LENGTH * 8000)), measured);
    expect(moved.track!.shift).toBe(0);
    expect(moved.pieces).toEqual(measured.pieces);
  });
});
