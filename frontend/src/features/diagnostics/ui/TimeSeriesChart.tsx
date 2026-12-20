import { Text } from '@shared/design-system';
import { visuallyHidden } from '@shared/design-system/a11y.css';
import { color } from '@shared/design-system/tokens';
import { type KeyboardEvent, type PointerEvent, useEffect, useId, useRef, useState } from 'react';

import {
  bandPath,
  chartMax,
  type ChartSeries,
  linePath,
  nearestIndex,
  spreadIndexes,
  stackTops,
  valueTicks,
  visibleTop,
} from '../lib/chart-math';
import * as styles from './timeSeriesChart.css';

export type { ChartSeries } from '../lib/chart-math';

export interface TimeSeriesChartProps {
  title: string;
  description?: string;
  /** The time of each point, epoch milliseconds, oldest first. */
  times: number[];
  series: ChartSeries[];
  /** Areas stacked on each other (parts of a whole), or lines side by side. */
  stacked?: boolean;
  formatValue: (value: number) => string;
  /** An axis tick, given the axis' top (to read every tick in one unit); `formatValue` without. */
  formatAxis?: (value: number, top: number) => string;
  /** A point's time in the tooltip and the table. */
  formatTime: (at: number) => string;
  /** A time under the axis: shorter than `formatTime`. */
  formatTick: (at: number) => string;
  /** The axis' top, when the values have one (100 for a percentage). */
  maxValue?: number;
  /**
   * How the axis steps round: `binary` in powers of 1024 (bytes: KB/s, MB/s), `integer` to whole
   * steps (counts of things).
   */
  scale?: 'binary' | 'decimal' | 'integer';
  /** Shown instead of the plot when no point has a value above 0. */
  emptyText?: string;
  height?: number;
}

const DEFAULT_WIDTH = 640;
const AXIS_LEFT = 64;
const AXIS_BOTTOM = 24;
const PAD_TOP = 8;
const PAD_RIGHT = 8;
const LINE = 2;

/** The plot's width in pixels, following its container (a fixed width where it can't be read). */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const measure = () => {
      const measured = element.getBoundingClientRect().width;
      if (measured > 0) setWidth(Math.round(measured));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/**
 * A chart over time, drawn in SVG: stacked areas (a whole split into parts) or lines. A crosshair
 * follows the pointer (or the arrow keys) and its tooltip lists every series at that time; the
 * legend names the series, and a table (read by assistive technology) holds every value.
 */
export function TimeSeriesChart({
  title,
  description,
  times,
  series,
  stacked = false,
  formatValue,
  formatAxis,
  formatTime,
  formatTick,
  maxValue,
  emptyText,
  scale = 'decimal',
  height = 200,
}: TimeSeriesChartProps) {
  const [ref, width] = useWidth();
  const [active, setActive] = useState<number | null>(null);
  const titleId = useId();
  const tops = stackTops(series, stacked);
  const highest = chartMax(tops);
  const ticks = valueTicks(maxValue ?? highest, 4, scale);
  const top = maxValue ?? ticks[ticks.length - 1]!;
  const plotWidth = Math.max(1, width - AXIS_LEFT - PAD_RIGHT);
  const plotHeight = Math.max(1, height - AXIS_BOTTOM - PAD_TOP);
  const x = (index: number) =>
    AXIS_LEFT + (times.length > 1 ? (index / (times.length - 1)) * plotWidth : plotWidth / 2);
  const y = (value: number) => PAD_TOP + plotHeight - (Math.min(value, top) / top) * plotHeight;
  const empty = highest <= 0;

  const pick = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setActive(nearestIndex(event.clientX - box.left - AXIS_LEFT, plotWidth, times.length));
  };
  const step = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const last = times.length - 1;
    setActive(current =>
      current === null
        ? last
        : Math.min(last, Math.max(0, current + (event.key === 'ArrowLeft' ? -1 : 1)))
    );
  };

  return (
    <figure className={styles.figure} aria-labelledby={titleId}>
      <figcaption className={styles.header}>
        <Text variant="label" id={titleId}>
          {title}
        </Text>
        {description && (
          <Text variant="caption" tone="secondary">
            {description}
          </Text>
        )}
      </figcaption>
      {series.length > 1 && (
        <ul className={styles.legend} aria-hidden="true">
          {series.map(entry => (
            <li key={entry.id}>
              <span
                className={stacked ? styles.swatch : styles.lineKey}
                style={{ background: entry.color }}
              />
              <Text as="span" variant="caption" tone="secondary">
                {entry.label}
              </Text>
            </li>
          ))}
        </ul>
      )}
      {empty && emptyText ? (
        <div className={styles.empty} style={{ height }}>
          <Text tone="secondary">{emptyText}</Text>
        </div>
      ) : (
        <div
          ref={ref}
          className={styles.plot}
          tabIndex={0}
          aria-label={title}
          onKeyDown={step}
          onBlur={() => setActive(null)}
        >
          <svg
            width={width}
            height={height}
            aria-hidden="true"
            onPointerMove={pick}
            onPointerLeave={() => setActive(null)}
          >
            {ticks.map(tick => (
              <g key={tick}>
                <line
                  x1={AXIS_LEFT}
                  x2={AXIS_LEFT + plotWidth}
                  y1={y(tick)}
                  y2={y(tick)}
                  stroke={tick === 0 ? color.borderControl : color.borderSubtle}
                  strokeWidth={1}
                  shapeRendering="crispEdges"
                />
                <text
                  className={styles.tickLabel}
                  x={AXIS_LEFT - 8}
                  y={y(tick)}
                  dy="0.35em"
                  textAnchor="end"
                >
                  {formatAxis ? formatAxis(tick, top) : formatValue(tick)}
                </text>
              </g>
            ))}
            {spreadIndexes(times.length, Math.max(2, Math.floor(plotWidth / 120))).map(index => (
              <text
                key={index}
                className={styles.tickLabel}
                x={x(index)}
                y={height - 4}
                textAnchor={index === 0 ? 'start' : index === times.length - 1 ? 'end' : 'middle'}
              >
                {formatTick(times[index]!)}
              </text>
            ))}
            {stacked &&
              series.map((entry, index) => (
                <path
                  key={`band:${entry.id}`}
                  d={bandPath(tops[index]!, index ? tops[index - 1]! : null, x, y)}
                  fill={entry.color}
                  fillOpacity={0.1}
                />
              ))}
            {series.map((entry, index) => (
              <path
                key={`line:${entry.id}`}
                d={linePath(
                  stacked && index ? visibleTop(entry.values, tops[index]!) : tops[index]!,
                  x,
                  y
                )}
                fill="none"
                stroke={entry.color}
                strokeWidth={LINE}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))}
            {active !== null && (
              <g>
                <line
                  x1={x(active)}
                  x2={x(active)}
                  y1={PAD_TOP}
                  y2={PAD_TOP + plotHeight}
                  stroke={color.textSecondary}
                  strokeWidth={1}
                />
                {series.map((entry, index) => {
                  const value = tops[index]![active];
                  return value === null || value === undefined ? null : (
                    <circle
                      key={entry.id}
                      cx={x(active)}
                      cy={y(value)}
                      r={4}
                      fill={entry.color}
                      stroke={color.surface}
                      strokeWidth={2}
                    />
                  );
                })}
              </g>
            )}
          </svg>
          {active !== null && (
            <Tooltip
              left={x(active)}
              width={width}
              time={formatTime(times[active]!)}
              rows={[...series].reverse().map(entry => ({
                id: entry.id,
                label: entry.label,
                color: entry.color,
                value: entry.values[active] ?? null,
              }))}
              formatValue={formatValue}
            />
          )}
          <DataTable
            title={title}
            times={times}
            series={series}
            formatValue={formatValue}
            formatTime={formatTime}
          />
        </div>
      )}
    </figure>
  );
}

/** Every series at the crosshair's time, the top one first, value before name. */
function Tooltip({
  left,
  width,
  time,
  rows,
  formatValue,
}: {
  left: number;
  width: number;
  time: string;
  rows: Array<{ id: string; label: string; color: string; value: number | null }>;
  formatValue: (value: number) => string;
}) {
  // Beside the crosshair, on the side with room
  const flip = left > width / 2;
  return (
    <div
      className={styles.tooltip}
      role="presentation"
      style={{
        transform: `translate(${flip ? `calc(${left - 12}px - 100%)` : `${left + 12}px`}, 0)`,
      }}
    >
      <Text as="div" variant="caption" tone="secondary">
        {time}
      </Text>
      {rows.map(row => (
        <div key={row.id} className={styles.tooltipRow}>
          <span className={styles.lineKey} style={{ background: row.color }} />
          <strong>{row.value === null ? '—' : formatValue(row.value)}</strong>
          <span>{row.label}</span>
        </div>
      ))}
    </div>
  );
}

/** The chart's values, for assistive technology: every point, every series. */
function DataTable({
  title,
  times,
  series,
  formatValue,
  formatTime,
}: Pick<TimeSeriesChartProps, 'title' | 'times' | 'series' | 'formatValue' | 'formatTime'>) {
  return (
    <table className={visuallyHidden}>
      <caption>{title}</caption>
      <thead>
        <tr>
          <th scope="col" />
          {series.map(entry => (
            <th key={entry.id} scope="col">
              {entry.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {times.map((at, index) => (
          <tr key={at}>
            <th scope="row">{formatTime(at)}</th>
            {series.map(entry => {
              const value = entry.values[index];
              return (
                <td key={entry.id}>
                  {value === null || value === undefined ? '—' : formatValue(value)}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
