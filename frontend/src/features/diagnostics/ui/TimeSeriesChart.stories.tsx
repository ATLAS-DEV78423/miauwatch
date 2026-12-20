import { speedAxisText, speedText } from '@features/player/lib/source-stats';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fireEvent, within } from 'storybook/test';

import { SERIES_COLORS } from './chartPalette';
import { TimeSeriesChart, type TimeSeriesChartProps } from './TimeSeriesChart';

const START = Date.UTC(2026, 11, 18, 12);
const FIVE_MINUTES = 5 * 60 * 1000;
const HOUR = 12 * FIVE_MINUTES;
const times = Array.from({ length: 288 }, (_, index) => START + index * FIVE_MINUTES);
/** A smooth, repeatable curve: no random data, so screenshots stay the same. */
const wave = (index: number, period: number, phase = 0) =>
  Math.max(0, Math.sin((index / period) * Math.PI * 2 + phase));

const tick = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
const full = new Intl.DateTimeFormat('en', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'UTC',
});
const timeFormats = {
  formatTick: (at: number) => tick.format(at),
  formatTime: (at: number) => full.format(at),
};

const meta = {
  title: 'Features/Diagnostics/TimeSeriesChart',
  tags: ['autodocs'],
  component: TimeSeriesChart,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'A chart over time for the diagnostics pages, in SVG: stacked areas for a whole split into parts, or lines side by side. Series take the data-viz palette in its fixed order (validated on the app surface); text stays in the text tokens. A crosshair follows the pointer or the arrow keys and its tooltip lists every series, value first; a hidden table carries every value for assistive technology. Nothing recorded shows `emptyText` instead of a flat plot.',
      },
    },
  },
  args: {
    title: 'Download speed',
    description: 'Every download, from torrent peers and over direct HTTP (web seeds).',
    times,
    stacked: true,
    formatValue: (value: number) => speedText(value, 'en'),
    formatAxis: (value: number, top: number) => speedAxisText(value, top, 'en'),
    scale: 'binary',
    ...timeFormats,
    series: [
      {
        id: 'torrent',
        label: 'Torrent',
        color: SERIES_COLORS[0],
        values: times.map((_, index) => Math.round(wave(index, 96) * 6_000_000)),
      },
      {
        id: 'http',
        label: 'Direct HTTP',
        color: SERIES_COLORS[1],
        values: times.map((_, index) => Math.round(wave(index, 60, 1) * 1_500_000)),
      },
    ],
  },
} satisfies Meta<typeof TimeSeriesChart>;

export default meta;
type Story = StoryObj<typeof TimeSeriesChart>;

/** Download speed split by where it came from, stacked. */
export const StackedSpeeds: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const plot = canvas.getByLabelText('Download speed');
    plot.focus();
    await fireEvent.keyDown(plot, { key: 'ArrowRight' });
    // The tooltip lists both series at the last point
    await expect(canvas.getAllByText('Direct HTTP').length).toBeGreaterThan(1);
  },
};

const PROVIDERS = ['1337x', 'EZTV', 'Knaben', 'Nyaa', 'The Pirate Bay', 'Torrentio', 'YTS'];

/** Searches stacked by provider, the eighth slot holding every other provider. */
export const ByProvider: Story = {
  args: {
    title: 'Searches by source',
    description: 'Searches that reached each source.',
    times: times.filter((_, index) => index % 12 === 0),
    scale: 'integer',
    formatValue: (value: number) => String(value),
    series: [
      ...PROVIDERS.map((name, slot) => ({
        id: name,
        label: name,
        color: SERIES_COLORS[slot]!,
        values: Array.from({ length: 24 }, (_, index) =>
          Math.round(wave(index, 12, slot) * (8 - slot))
        ),
      })),
      {
        id: 'other',
        label: 'Other',
        color: SERIES_COLORS[7],
        values: Array.from({ length: 24 }, (_, index) => index % 3),
      },
    ],
  },
};

/** One provider's searches, answered and failed ones as lines (not parts of a whole). */
export const Lines: Story = {
  args: {
    title: 'Searches in the last 7 days',
    description: 'Searches that reached YTS, and how many it answered and how many failed.',
    stacked: false,
    times: times.filter((_, index) => index % 12 === 0),
    scale: 'integer',
    formatValue: (value: number) => String(value),
    series: [
      {
        id: 'searches',
        label: 'Searches',
        color: SERIES_COLORS[0],
        values: Array.from({ length: 24 }, (_, index) => 4 + (index % 5)),
      },
      {
        id: 'succeeded',
        label: 'Successful',
        color: SERIES_COLORS[1],
        values: Array.from({ length: 24 }, (_, index) => 3 + (index % 4)),
      },
      {
        id: 'failed',
        label: 'Errored',
        color: SERIES_COLORS[2],
        values: Array.from({ length: 24 }, (_, index) => (index % 6 === 0 ? 2 : 0)),
      },
    ],
  },
};

/** A percentage with gaps where nothing was recorded: one series, so no legend. */
export const UptimeWithGaps: Story = {
  args: {
    title: 'VPN connection',
    description: 'The share of each period the VPN connection was up.',
    stacked: false,
    maxValue: 100,
    times: Array.from({ length: 24 }, (_, index) => START + index * HOUR),
    scale: 'decimal',
    formatValue: (value: number) => `${value}%`,
    series: [
      {
        id: 'uptime',
        label: 'Uptime',
        color: SERIES_COLORS[0],
        values: Array.from({ length: 24 }, (_, index) =>
          index >= 8 && index < 11 ? null : index === 15 ? 62.5 : 100
        ),
      },
    ],
  },
};

/** Nothing recorded in the period. */
export const Empty: Story = {
  args: {
    emptyText: 'Nothing recorded in this period.',
    series: (meta.args.series as TimeSeriesChartProps['series']).map(entry => ({
      ...entry,
      values: times.map(() => 0),
    })),
  },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText('Nothing recorded in this period.')
    ).toBeInTheDocument();
  },
};
