import { describe, expect, it } from 'vitest';

import {
  bandPath,
  chartMax,
  linePath,
  nearestIndex,
  niceCeiling,
  spreadIndexes,
  stackTops,
  valueTicks,
  visibleTop,
} from './chart-math';

const series = (id: string, values: Array<number | null>) => ({
  id,
  label: id,
  color: '#000',
  values,
});

describe('chart math', () => {
  it('rounds the axis up to 1, 2, 2.5 or 5 times a power of ten', () => {
    expect([0, 0.7, 3, 7, 23, 260].map(niceCeiling)).toEqual([1, 1, 5, 10, 25, 500]);
  });

  it('steps a speed axis in one binary unit, and a count axis in whole steps', () => {
    expect(valueTicks(7)).toEqual([0, 2, 4, 6, 8]);
    expect(valueTicks(90)).toEqual([0, 25, 50, 75, 100]);
    const MB = 1024 ** 2;
    expect(valueTicks(3.5 * MB, 4, 'binary')).toEqual([0, 1, 2, 3, 4].map(step => step * MB));
    expect(valueTicks(1, 4, 'integer')).toEqual([0, 1]);
    expect(valueTicks(0.4, 4, 'integer')).toEqual([0, 1]);
    expect(valueTicks(9, 4, 'integer')).toEqual([0, 3, 6, 9, 12]);
  });

  it('stacks each series on the ones before it, keeping gaps', () => {
    const tops = stackTops([series('a', [1, 2, null]), series('b', [3, 0, 1])], true);
    expect(tops).toEqual([
      [1, 2, null],
      [4, 2, 1],
    ]);
    expect(chartMax(tops)).toBe(4);
    expect(stackTops([series('a', [1])], false)).toEqual([[1]]);
  });

  it("drops a stacked line where its series is 0 around a point, so it doesn't cover the one under it", () => {
    expect(visibleTop([0, 0, 0, 2, 0], [5, 5, 5, 7, 5])).toEqual([null, null, 5, 7, 5]);
  });

  it('draws lines and bands broken at gaps', () => {
    const x = (index: number) => index * 10;
    const y = (value: number) => 100 - value;
    expect(linePath([1, 2, null, 4], x, y)).toBe('M0.0,99.0L10.0,98.0M30.0,96.0');
    expect(bandPath([2, null, 3], [1, null, 1], x, y)).toBe(
      'M0.0,98.0L0.0,99.0ZM20.0,97.0L20.0,99.0Z'
    );
  });

  it('spreads axis labels evenly from the first point to the last', () => {
    expect(spreadIndexes(0, 5)).toEqual([]);
    expect(spreadIndexes(3, 5)).toEqual([0, 1, 2]);
    expect(spreadIndexes(289, 5)).toEqual([0, 72, 144, 216, 288]);
  });

  it('finds the point nearest the pointer, clamped to the plot', () => {
    expect(nearestIndex(49, 100, 3)).toBe(1);
    expect(nearestIndex(-20, 100, 3)).toBe(0);
    expect(nearestIndex(500, 100, 3)).toBe(2);
    expect(nearestIndex(10, 100, 1)).toBe(0);
  });
});
