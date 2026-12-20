/** Scales and shapes for the diagnostics charts: plain functions, so they are tested alone. */

export interface ChartSeries {
  id: string;
  label: string;
  color: string;
  /** One value per point of the chart's time axis; null where nothing was recorded. */
  values: Array<number | null>;
}

/** The smallest "round" number (1, 2, 2.5 or 5 times a power of ten) at or above `value`. */
export function niceCeiling(value: number): number {
  if (!(value > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) if (value <= step * power) return step * power;
  return 10 * power;
}

/**
 * Evenly spaced ticks from 0 to a round maximum holding `max`, `count` steps (fewer for small
 * counts). `scale` picks the steps: `binary` rounds in powers of 1024 (KB/s, MB/s), the units bytes
 * are read in; `integer` keeps whole steps (counts of things).
 */
export function valueTicks(
  max: number,
  count = 4,
  scale: 'binary' | 'decimal' | 'integer' = 'decimal'
): number[] {
  if (scale === 'integer' && max <= count) {
    const top = Math.max(1, Math.ceil(max));
    return Array.from({ length: top + 1 }, (_, index) => index);
  }
  const raw = max / count;
  // Steps in the unit of the top value, so every tick reads in one unit (0.5, 1, 1.5 MB/s)
  const unit =
    scale === 'binary' && max >= 1 ? 1024 ** Math.floor(Math.log(max) / Math.log(1024)) : 1;
  const nice = niceCeiling(raw / unit) * unit;
  const step = scale === 'integer' ? Math.ceil(nice) : nice;
  return Array.from({ length: count + 1 }, (_, index) => index * step);
}

/**
 * Each series' top when stacked on the ones before it (null stays null: nothing recorded there).
 * Unstacked, the values as they are.
 */
export function stackTops(series: ChartSeries[], stacked: boolean): Array<Array<number | null>> {
  if (!stacked) return series.map(entry => entry.values);
  const tops: Array<Array<number | null>> = [];
  series.forEach((entry, index) => {
    tops.push(
      entry.values.map((value, point) => {
        if (value === null) return null;
        const below = index ? (tops[index - 1]![point] ?? 0) : 0;
        return below + value;
      })
    );
  });
  return tops;
}

/**
 * The line along a stacked series' top, left out where the series is 0 on both sides: there it
 * would only cover the line of the series under it.
 */
export function visibleTop(
  own: Array<number | null>,
  top: Array<number | null>
): Array<number | null> {
  return top.map((value, index) =>
    (own[index - 1] ?? 0) + (own[index] ?? 0) + (own[index + 1] ?? 0) === 0 ? null : value
  );
}

/** The highest point a chart draws: the top series when stacked, else the highest value. */
export function chartMax(tops: Array<Array<number | null>>): number {
  let max = 0;
  for (const values of tops)
    for (const value of values) if (value !== null && value > max) max = value;
  return max;
}

/** The indexes of about `count` points, spread evenly and always the first and the last. */
export function spreadIndexes(length: number, count: number): number[] {
  if (length <= 0) return [];
  if (length <= count) return Array.from({ length }, (_, index) => index);
  const step = (length - 1) / (count - 1);
  return Array.from({ length: count }, (_, index) => Math.round(index * step));
}

/**
 * An SVG path through the points, broken where a value is null; `y` and `x` map a point to pixels.
 */
export function linePath(
  values: Array<number | null>,
  x: (index: number) => number,
  y: (value: number) => number
): string {
  let path = '';
  let drawing = false;
  values.forEach((value, index) => {
    if (value === null) {
      drawing = false;
      return;
    }
    path += `${drawing ? 'L' : 'M'}${x(index).toFixed(1)},${y(value).toFixed(1)}`;
    drawing = true;
  });
  return path;
}

/**
 * The band between a series' top and the one under it (the baseline for the first), as closed
 * SVG paths, one per stretch without nulls.
 */
export function bandPath(
  top: Array<number | null>,
  bottom: Array<number | null> | null,
  x: (index: number) => number,
  y: (value: number) => number
): string {
  let path = '';
  let run: number[] = [];
  const close = () => {
    if (!run.length) return;
    const upper = run.map(index => `${x(index).toFixed(1)},${y(top[index]!).toFixed(1)}`);
    const lower = [...run]
      .reverse()
      .map(index => `${x(index).toFixed(1)},${y(bottom?.[index] ?? 0).toFixed(1)}`);
    path += `M${upper.join('L')}L${lower.join('L')}Z`;
    run = [];
  };
  top.forEach((value, index) => {
    if (value === null) close();
    else run.push(index);
  });
  close();
  return path;
}

/** The point nearest to a pixel `offset` along a plot `width` wide holding `length` points. */
export function nearestIndex(offset: number, width: number, length: number): number {
  if (length <= 1 || width <= 0) return 0;
  const index = Math.round((offset / width) * (length - 1));
  return Math.min(length - 1, Math.max(0, index));
}
