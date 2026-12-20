import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { TimeSeriesChart, type TimeSeriesChartProps } from './TimeSeriesChart';

const AT = [Date.UTC(2026, 11, 16, 9), Date.UTC(2026, 11, 16, 10), Date.UTC(2026, 11, 16, 11)];

const props: TimeSeriesChartProps = {
  title: 'Download speed',
  description: 'Every download.',
  times: AT,
  stacked: true,
  series: [
    { id: 'torrent', label: 'Torrent', color: '#338CED', values: [1, 2, 3] },
    { id: 'http', label: 'Direct HTTP', color: '#E76624', values: [0, 1, null] },
  ],
  formatValue: value => `${value} B/s`,
  formatTime: at => `at ${new Date(at).getUTCHours()}h`,
  formatTick: at => `${new Date(at).getUTCHours()}h`,
  emptyText: 'Nothing recorded.',
};

afterEach(cleanup);

describe('TimeSeriesChart', () => {
  it('names the chart by its title, with a legend and the axis', () => {
    render(<TimeSeriesChart {...props} />);
    const figure = screen.getByRole('figure', { name: 'Download speed' });
    expect(within(figure).getByText('Every download.')).toBeInTheDocument();
    expect(within(figure).getAllByText('Torrent').length).toBeGreaterThan(0);
    expect(within(figure).getByText('9h')).toBeInTheDocument();
  });

  it('has no legend for one series: the title says what it is', () => {
    const { container } = render(<TimeSeriesChart {...props} series={[props.series[0]!]} />);
    expect(container.querySelector('ul')).toBeNull();
  });

  it('holds every value in a table, gaps as dashes', () => {
    render(<TimeSeriesChart {...props} />);
    const table = screen.getByRole('table', { name: 'Download speed' });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(4);
    expect(
      within(rows[3]!)
        .getAllByRole('cell')
        .map(cell => cell.textContent)
    ).toEqual(['3 B/s', '—']);
  });

  it('lists every series at the time the arrow keys pick, value first', () => {
    const { container } = render(<TimeSeriesChart {...props} />);
    const plot = screen.getByLabelText('Download speed', { selector: 'div' });
    fireEvent.keyDown(plot, { key: 'ArrowRight' });
    const tooltip = container.querySelector('[role="presentation"]')!;
    expect(tooltip.textContent).toContain('at 11h');
    expect(tooltip.textContent).toContain('3 B/s');
    fireEvent.keyDown(plot, { key: 'ArrowLeft' });
    expect(container.querySelector('[role="presentation"]')!.textContent).toContain('at 10h');
    fireEvent.blur(plot);
    expect(container.querySelector('[role="presentation"]')).toBeNull();
  });

  it('says nothing was recorded instead of drawing a flat line', () => {
    render(
      <TimeSeriesChart
        {...props}
        series={props.series.map(entry => ({ ...entry, values: [0, 0, null] }))}
      />
    );
    expect(screen.getByText('Nothing recorded.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
