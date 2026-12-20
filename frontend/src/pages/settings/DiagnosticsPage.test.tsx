import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  journeyArgs: [] as unknown[],
  collecting: true,
  saves: [] as unknown[],
  vpnInUse: true,
  chartArgs: [] as unknown[],
}));

/** Two hours of activity for the charts. */
const HOUR = 60 * 60 * 1000;
const AT = [Date.UTC(2026, 11, 16, 9), Date.UTC(2026, 11, 16, 10)];

vi.mock('@features/storage/api/storage.api', () => ({
  useGetStorageInventoryQuery: () => ({
    data: {
      summary: {},
      items: [
        { sourceId: 4, kind: 'movie', title: 'Idle Film', subtitle: null, torrentLoaded: false },
        { sourceId: 9, kind: 'movie', title: 'Busy Film', subtitle: null, torrentLoaded: true },
      ],
    },
  }),
}));

vi.mock('@features/config/api/config.api', () => ({
  useSaveServiceConfigMutation: () => [
    async (request: unknown) => {
      api.saves.push(request);
      return { data: { success: true } };
    },
    { isLoading: false },
  ],
}));

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion');
  return { ...actual, motion: { ...actual.motion, main: 'main' } };
});

const summary = {
  id: '6f1c0c55-62ba-4a2f-9c57-02bba3d1c0a1',
  kind: 'play',
  playable: 'm:603',
  label: 'Example Film',
  userId: 'u1',
  userName: 'Ada',
  status: 'proven',
  outcomeReason: null,
  startedAt: '2026-12-16T10:00:00.000Z',
  endedAt: null,
  toSessionMs: 2_400,
  toStreamMs: 2_900,
  toFirstByteMs: 6_100,
  toProvenMs: 186_000,
  sessions: 2,
  sourcesActivated: 2,
  finalSourceId: 9,
  preparedById: '6f1c0c55-62ba-4a2f-9c57-02bba3d1c0a2',
  preparation: 'hit',
  traceId: null,
};

const preload = {
  ...summary,
  id: '6f1c0c55-62ba-4a2f-9c57-02bba3d1c0a2',
  kind: 'preload',
  status: 'ready',
  outcomeReason: 'warming',
  toSessionMs: null,
  toStreamMs: null,
  toFirstByteMs: null,
  toProvenMs: null,
  sessions: 0,
  sourcesActivated: 1,
  preparedById: null,
  preparation: null,
};

vi.mock('@features/diagnostics/api/diagnostics.api', () => ({
  useGetJourneyStatsQuery: () => ({
    data: {
      collecting: api.collecting,
      since: '2026-12-09T10:00:00.000Z',
      journeys: 4,
      byStatus: { proven: 3, failed: 1 },
      optimal: 2,
      proven: 3,
      sourcesActivated: { '1': 2, '2': 1, '3+': 1 },
      toSessionMs: { count: 3, p50: 2_400, p90: 9_000 },
      toStreamMs: { count: 3, p50: 2_900, p90: 9_500 },
      toFirstByteMs: { count: 0, p50: null, p90: null },
      preparation: { hit: 1, miss: 1, none: 2 },
      preparations: [
        { kind: 'preload', status: 'ready', count: 5 },
        { kind: 'preload', status: 'abandoned', count: 2 },
      ],
      providers: [
        {
          provider: 'yts',
          searches: 4,
          searched: 3,
          failed: 1,
          skipped: 0,
          notNeeded: 2,
          answered: 3,
          releases: 21,
          durationMs: { count: 3, p50: 1_400, p90: 2_000 },
          firstReleaseMs: { count: 3, p50: 900, p90: 1_500 },
          picked: 3,
          played: 3,
          proven: 2,
          failedOver: 1,
        },
      ],
      reasons: [{ type: 'failover', reason: 'startup_starved', count: 3 }],
    },
    isLoading: false,
    refetch: async () => undefined,
  }),
  useGetJourneysQuery: (args: unknown) => {
    api.journeyArgs.push(args);
    return { data: { journeys: [summary], nextBefore: null }, isLoading: false, refetch: vi.fn() };
  },
  useGetTransferChartQuery: () => ({
    data: {
      from: AT[0],
      bucketMs: HOUR,
      points: AT.map(at => ({
        at,
        torrentDownload: 2_000_000,
        httpDownload: 500_000,
        torrentUpload: 100_000,
        httpUpload: 0,
      })),
    },
    isLoading: false,
  }),
  useGetVpnChartQuery: () => ({
    data: {
      from: AT[0],
      bucketMs: HOUR,
      inUse: api.vpnInUse,
      uptimePercent: api.vpnInUse ? 87.5 : null,
      points: AT.map(at => ({ at, uptimePercent: api.vpnInUse ? 87.5 : null })),
    },
    isLoading: false,
  }),
  useGetSearchChartQuery: (args: unknown) => {
    api.chartArgs.push(args);
    return {
      data: {
        from: AT[0],
        bucketMs: HOUR,
        providers: [{ id: 'yts', name: 'YTS', searches: 3, succeeded: 2, failed: 1 }],
        points: AT.map(at => ({
          at,
          providers: { yts: { searches: 1, succeeded: 1, failed: 0 } },
        })),
      },
      isLoading: false,
    };
  },
  useGetSourceTransferChartQuery: (args: unknown) => {
    api.chartArgs.push(args);
    return {
      data: {
        sourceId: 9,
        from: AT[0],
        bucketMs: HOUR,
        points: AT.map(at => ({
          at,
          torrentDownload: 0,
          httpDownload: 0,
          upload: 0,
          seeders: 3,
          leechers: 1,
        })),
      },
      isLoading: false,
    };
  },
  useGetJourneyQuery: () => ({
    data: {
      journey: summary,
      related: [preload],
      events: [
        {
          seq: 1,
          type: 'selection',
          status: 'warm',
          reason: 'rank',
          sourceId: 7,
          atMs: 300,
          durationMs: 0,
          data: {
            pickedRank: 1,
            candidates: [
              { id: 7, rank: 1, excluded: null, provider: 'yts', quality: '1080p', size: 2e9 },
              { id: 8, rank: null, excluded: 'codec', provider: 'tpb', quality: '2160p' },
            ],
          },
        },
        {
          seq: 2,
          type: 'failover',
          status: 'failed',
          reason: 'startup_starved',
          sourceId: 7,
          atMs: 40_000,
          durationMs: 0,
          data: { starvedForMs: 30_000, peers: 0 },
        },
      ],
    },
    isLoading: false,
    refetch: vi.fn(),
  }),
}));

import DiagnosticsPage from './DiagnosticsPage';

afterEach(() => {
  cleanup();
  api.journeyArgs = [];
  api.collecting = true;
  api.saves = [];
  api.vpnInUse = true;
  api.chartArgs = [];
});

describe('DiagnosticsPage', () => {
  it('charts transfers by torrent and direct HTTP, the VPN uptime and searches by source', () => {
    render(<DiagnosticsPage onDismiss={() => undefined} />);

    expect(screen.getByText('VPN uptime')).toBeInTheDocument();
    expect(screen.getAllByText('87.5%').length).toBeGreaterThan(0);
    expect(screen.getByRole('figure', { name: 'Download speed' })).toBeInTheDocument();
    expect(screen.getByRole('figure', { name: 'Upload speed' })).toBeInTheDocument();
    expect(screen.getAllByText('Direct HTTP').length).toBeGreaterThan(0);
    for (const title of ['Searches by source', 'Successful searches', 'Errored searches'])
      expect(screen.getByRole('figure', { name: title })).toBeInTheDocument();
    expect(api.chartArgs).toContainEqual({ days: 7 });
  });

  it('charts the peers of the torrent picked, loaded torrents first', () => {
    render(<DiagnosticsPage onDismiss={() => undefined} />);

    expect(
      screen.getByRole('figure', { name: 'Connected seeders and leechers' })
    ).toBeInTheDocument();
    expect(api.chartArgs).toContainEqual({ sourceId: 9, hours: 24 });
  });

  it('leaves the VPN out when none is in use', () => {
    api.vpnInUse = false;
    render(<DiagnosticsPage onDismiss={() => undefined} />);

    expect(screen.queryByText('VPN uptime')).not.toBeInTheDocument();
    expect(screen.queryByText('VPN connection')).not.toBeInTheDocument();
  });

  it('shows how often a Watch played on its first source, and the journeys', () => {
    render(<DiagnosticsPage onDismiss={() => undefined} />);

    expect(screen.getByText('Played on the first source')).toBeInTheDocument();
    expect(screen.getByText('50% (2)')).toBeInTheDocument();
    expect(screen.getByText('1: 2 · 2: 1 · 3+: 1')).toBeInTheDocument();
    expect(screen.getByText(/Source failed: startup starved/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Example Film/ })).toBeInTheDocument();
    expect(
      screen.getByText(/2 sources · 2 sessions · played the source prepared ahead/)
    ).toBeInTheDocument();
  });

  it('shows how often a Watch played what was prepared ahead, and how preparations ended', () => {
    render(<DiagnosticsPage onDismiss={() => undefined} />);

    expect(screen.getByText('Played what was prepared ahead')).toBeInTheDocument();
    expect(screen.getByText('25% (1)')).toBeInTheDocument();
    expect(screen.getByText('1 on another source · 2 unprepared')).toBeInTheDocument();
    expect(screen.getByText('Preload: Ready 5 · Abandoned 2')).toBeInTheDocument();
  });

  it("shows each provider's searches and how the sources picked from it played", () => {
    render(<DiagnosticsPage onDismiss={() => undefined} />);

    const table = screen.getByRole('table', { name: 'Providers' });
    expect(table).toHaveTextContent('yts');
    expect(table).toHaveTextContent('1.4 s');
    expect(table).toHaveTextContent('2 of 3');
  });

  it('turns collection on from the page, saving the server setting', async () => {
    api.collecting = false;
    render(<DiagnosticsPage onDismiss={() => undefined} />);

    const toggle = screen.getByRole('switch', { name: /Collect diagnostics/ });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/Nothing new is recorded/)).toBeInTheDocument();
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(api.saves).toEqual([
        { service: 'DOWNLOAD', entries: [{ key: 'COLLECT_DIAGNOSTICS', value: 'true' }] },
      ])
    );
  });

  it('links a Watch to the preparation that got its source ready', () => {
    render(<DiagnosticsPage onDismiss={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: /Example Film/ }));

    const prepared = screen.getByText('Prepared it').closest('button')!;
    expect(prepared).toHaveTextContent('Preload');
    expect(prepared).toHaveTextContent('Outcome: warming');
  });

  it("opens a journey's timeline, with the candidates a source was picked from", () => {
    render(<DiagnosticsPage onDismiss={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: /Example Film/ }));

    expect(screen.getByRole('heading', { name: 'Timeline' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Source chosen · warm · rank/ }));
    const table = screen.getByRole('table', { name: 'Candidates' });
    expect(table).toHaveTextContent('yts');
    expect(table).toHaveTextContent('picked');
    expect(table).toHaveTextContent('codec');
    expect(
      screen.getByRole('button', { name: /Source failed · failed · startup starved/ })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All journeys' }));
    expect(screen.getByText('Played on the first source')).toBeInTheDocument();
  });
});
