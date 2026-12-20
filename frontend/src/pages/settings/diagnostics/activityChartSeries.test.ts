import { SERIES_COLORS } from '@features/diagnostics/ui/chartPalette';
import type { ProviderSearchChartDto } from '@miauwatch/backend';
import { describe, expect, it } from 'vitest';

import { providerSeries } from './activityChartSeries';

const chart = (names: string[]): ProviderSearchChartDto => ({
  from: 0,
  bucketMs: 1,
  // Busiest first, as the server sends them
  providers: names.map((name, index) => ({
    id: name.toLowerCase(),
    name,
    searches: 100 - index,
    succeeded: 0,
    failed: 0,
  })),
  points: [
    {
      at: 0,
      providers: Object.fromEntries(
        names.map(name => [name.toLowerCase(), { searches: 2, succeeded: 1, failed: 1 }])
      ),
    },
  ],
});

describe('providerSeries', () => {
  it("colors providers by name, so a busier one doesn't repaint the others", () => {
    const series = providerSeries(chart(['Zeta', 'Alpha']), 'searches', 'Other');
    expect(series.map(entry => [entry.label, entry.color])).toEqual([
      ['Alpha', SERIES_COLORS[0]],
      ['Zeta', SERIES_COLORS[1]],
    ]);
    expect(series[0]!.values).toEqual([2]);
  });

  it('folds providers past the palette into Other, in the last slot', () => {
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
    const series = providerSeries(chart(names), 'failed', 'Other');
    expect(series).toHaveLength(SERIES_COLORS.length);
    expect(series.at(-1)).toMatchObject({ label: 'Other', color: SERIES_COLORS[7], values: [2] });
    expect(series.map(entry => entry.label)).not.toContain('H');
  });
});
