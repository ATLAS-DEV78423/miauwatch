import { describe, expect, it } from 'bun:test';

import { Haystack, stretch } from '../../src/av-sync/correlate';
import { fft } from '../../src/av-sync/fft';
import { fitLines, KNOWN_RATES, orderedSegments, snapRate } from '../../src/av-sync/fit';
import { type Anchor, mapTime } from '../../src/av-sync/types';
import { random } from './synthetic';

describe('fft', () => {
  it('matches a direct DFT and inverts', () => {
    const rand = random(1);
    const n = 64;
    const re = Float64Array.from({ length: n }, () => rand() - 0.5);
    const im = Float64Array.from({ length: n }, () => rand() - 0.5);
    const [r0, i0] = [re.slice(), im.slice()];
    fft(re, im);
    for (const k of [0, 1, 17, 63]) {
      let sr = 0;
      let si = 0;
      for (let t = 0; t < n; t++) {
        const angle = (-2 * Math.PI * k * t) / n;
        sr += r0[t] * Math.cos(angle) - i0[t] * Math.sin(angle);
        si += r0[t] * Math.sin(angle) + i0[t] * Math.cos(angle);
      }
      expect(re[k]).toBeCloseTo(sr, 9);
      expect(im[k]).toBeCloseTo(si, 9);
    }
    fft(re, im, true);
    re.forEach((v, i) => expect(v).toBeCloseTo(r0[i], 12));
  });

  it('refuses sizes that are not a power of two', () => {
    expect(() => fft(new Float64Array(6), new Float64Array(6))).toThrow('power of two');
  });
});

describe('Haystack', () => {
  const rand = random(2);
  const values = Float32Array.from({ length: 5000 }, () => rand() ** 4);

  it('finds a needle where it was cut from, with a sharp peak', () => {
    const haystack = new Haystack(values, 600);
    const match = haystack.search(values.slice(3210, 3710), 100);
    expect(Math.abs(match!.lag - 3210)).toBeLessThan(0.01);
    expect(match!.score).toBeCloseTo(1, 6);
    expect(match!.second).toBeLessThan(0.3);
  });

  it('agrees with the direct search', () => {
    const haystack = new Haystack(values, 600);
    const needle = Float32Array.from({ length: 400 }, () => rand());
    const fast = haystack.search(needle, 0)!;
    const direct = haystack.searchNear(needle, 0, values.length)!;
    expect(fast.lag).toBeCloseTo(direct.lag, 6);
    expect(fast.score).toBeCloseTo(direct.score, 6);
  });

  it('finds nothing in a flat needle', () => {
    expect(new Haystack(values, 600).search(new Float32Array(100).fill(1), 10)).toBeNull();
  });
});

describe('stretch', () => {
  it('resamples by the rate', () => {
    expect(Array.from(stretch(Float32Array.from([0, 2, 4]), 2))).toEqual([0, 1, 2, 3, 4, 4]);
    const same = Float32Array.from([1, 2]);
    expect(stretch(same, 1)).toBe(same);
  });
});

const anchor = (tA: number, tB: number, score = 0.5): Anchor => ({
  tA,
  tB,
  score,
  sharpness: 3,
  rate: 1,
});
const options = { tolerance: 0.15, minAnchors: 3, minSegmentAnchors: 2 };

describe('fitLines', () => {
  it('snaps a rate close to a known one', () => {
    expect(snapRate(1.04169)).toBe(25 / 24);
    expect(snapRate(1.02)).toBe(1.02);
    expect(KNOWN_RATES).toContain(24 / 25);
  });

  it('fits through wrong matches', () => {
    const rate = 25 / 24;
    const anchors = [100, 400, 700, 1000, 1300].map(t => anchor(t, rate * t + 3));
    anchors.push(anchor(550, 20), anchor(850, 4000));
    const [line, ...rest] = fitLines(anchors, options);
    expect(line.rate).toBe(rate);
    expect(line.offset).toBeCloseTo(3, 9);
    expect(line.anchors).toHaveLength(5);
    expect(rest).toEqual([]);
  });

  it('finds a parallel line after a cut, and drops overlapping ones', () => {
    const anchors = [
      ...[100, 300, 500, 700].map(t => anchor(t, t + 2)),
      ...[900, 1100, 1300].map(t => anchor(t, t - 38)),
      // A recap: two anchors repeating earlier footage, inside the first piece's span.
      anchor(400, 1500),
      anchor(450, 1550),
    ];
    const segments = orderedSegments(fitLines(anchors, options));
    expect(segments.map(s => Math.round(s.offset))).toEqual([2, -38]);
  });

  it('needs enough anchors for the main line', () => {
    expect(fitLines([anchor(10, 12), anchor(500, 502)], options)).toEqual([]);
  });
});

describe('mapTime', () => {
  it('maps inside pieces and nothing in a gap', () => {
    const pieces = [
      { aStart: 0, aEnd: 10, bStart: 2, rate: 1 },
      { aStart: 15, aEnd: 30, bStart: 12, rate: 0.5 },
    ];
    expect(mapTime(pieces, 5)).toBe(7);
    expect(mapTime(pieces, 12)).toBeNull();
    expect(mapTime(pieces, 20)).toBe(14.5);
    expect(mapTime(pieces, 30)).toBeNull();
  });
});
