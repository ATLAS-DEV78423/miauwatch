import { useGetConfigQuery, useSaveServiceConfigMutation } from '@features/config/api/config.api';
import {
  useGetJourneyQuery,
  useGetJourneysQuery,
  useGetJourneyStatsQuery,
  useGetSearchChartQuery,
  useGetSourceTransferChartQuery,
  useGetTransferChartQuery,
  useGetVpnChartQuery,
} from '@features/diagnostics/api/diagnostics.api';
import * as sourcesApi from '@features/sources/api/sources.api';
import {
  useGetProvidersQuery,
  useGetRepositoriesQuery,
  useLoadDefinitionsMutation,
} from '@features/sources/api/sources.api';
import {
  useGetDatabaseSpaceQuery,
  useGetStorageInventoryQuery,
  useRemoveBackupsMutation,
  useRemoveStorageMutation,
} from '@features/storage/api/storage.api';
import type {
  ConfigEntryView,
  ProviderView,
  SourceJourneySummaryDto,
  StorageItemView,
} from '@miauwatch/backend';
import { storyImage } from '@shared/design-system/storyImage';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, mocked } from 'storybook/test';

import DiagnosticsPage from './DiagnosticsPage';
import SourcesPage from './SourcesPage';
import StoragePage from './StoragePage';

import { mutationTrigger } from '@/__test-utils__/mutationTrigger';

const GiB = 1024 ** 3;

const provider = (
  id: string,
  name: string,
  priority: number,
  overrides: Partial<ProviderView> = {}
) =>
  ({
    id,
    name,
    description: null,
    kind: 'cardigann',
    repositoryId: 'builtin:miauwatch',
    version: null,
    enabled: true,
    priority,
    caps: { movie: [], tv: [], anime: [] },
    requiresFlareSolverr: false,
    settingsSchema: [{ name: 'dailyBudget', type: 'text', label: 'Daily request budget' }],
    settings: {},
    health: { state: 'ok', cooldownUntil: null, lastError: null, lastSuccessAt: null },
    usage: { today: 12, dailyBudget: 2000, perMinute: 60 },
    ...overrides,
  }) as unknown as ProviderView;

const PROVIDERS = [
  provider('movies-api', 'Movies API', 10, { description: 'Movies in small sizes' }),
  provider('shows-site', 'Shows Site', 20, {
    health: {
      state: 'cooldown',
      cooldownUntil: '2026-11-20T18:00:00Z',
      lastError: 'Rate limited (429)',
      lastSuccessAt: null,
    },
  } as Partial<ProviderView>),
  provider('my-jackett', 'My Jackett', 30, {
    kind: 'torznab',
    repositoryId: 'local:user',
    enabled: false,
    requiresFlareSolverr: true,
  } as Partial<ProviderView>),
];

const REPOSITORIES = [
  {
    id: 'builtin:miauwatch',
    url: 'builtin:miauwatch',
    name: 'Miauwatch',
    builtIn: true,
    lastFetchedAt: null,
    lastError: null,
    providerCount: 2,
  },
  {
    id: 'repo:1',
    url: 'https://repo.example/list.json',
    name: 'repo.example',
    builtIn: false,
    lastFetchedAt: '2026-11-01T10:00:00Z',
    lastError: null,
    providerCount: 1,
  },
];

const storageItem = (overrides: Partial<StorageItemView>) =>
  ({
    sourceId: 1,
    kind: 'movie',
    title: 'Example Film',
    subtitle: '2024',
    image: storyImage('#7a2a1e', '#e0a050'),
    remuxBytes: 0,
    fileName: 'Example.Film.2024.1080p.mkv',
    quality: '1080p',
    physicalBytes: 2.4 * GiB,
    reservedBytes: 2.6 * GiB,
    progressPercent: 100,
    videoComplete: true,
    activity: 'local_only',
    torrentLoaded: false,
    activeStreams: 0,
    seedEndsAt: null,
    transfer: null,
    ...overrides,
  }) as StorageItemView;

const CHART_NOW = Date.UTC(2026, 11, 10, 12);
const HOUR = 60 * 60 * 1000;
/** A smooth, repeatable curve for chart stories: no random data. */
const wave = (index: number, period: number, phase = 0) =>
  Math.max(0, Math.sin((index / period) * Math.PI * 2 + phase));
const hours = (count: number) =>
  Array.from({ length: count }, (_, index) => CHART_NOW - (count - 1 - index) * HOUR);

/** The diagnostics chart queries, answered with a day of made-up activity. */
function mockCharts() {
  const day = hours(25);
  mocked(useGetTransferChartQuery).mockReturnValue({
    data: {
      from: day[0],
      bucketMs: HOUR,
      points: day.map((at, index) => ({
        at,
        torrentDownload: Math.round(wave(index, 12) * 4_000_000),
        httpDownload: Math.round(wave(index, 8, 1) * 900_000),
        torrentUpload: Math.round(wave(index, 10, 2) * 600_000),
        httpUpload: 0,
      })),
    },
    isLoading: false,
  } as never);
  mocked(useGetVpnChartQuery).mockReturnValue({
    data: {
      from: day[0],
      bucketMs: HOUR,
      inUse: true,
      uptimePercent: 98.6,
      points: day.map((at, index) => ({
        at,
        uptimePercent: index === 6 ? 75 : index === 7 ? null : 100,
      })),
    },
    isLoading: false,
  } as never);
  const names = ['Movies API', 'Shows Site', 'My Jackett'];
  mocked(useGetSearchChartQuery).mockReturnValue({
    data: {
      from: day[0],
      bucketMs: HOUR,
      providers: names.map((name, slot) => ({
        id: PROVIDERS[slot]!.id,
        name,
        searches: 40 - slot * 10,
        succeeded: 35 - slot * 10,
        failed: slot,
      })),
      points: day.map((at, index) => ({
        at,
        providers: Object.fromEntries(
          names.map((_, slot) => {
            const searches = Math.round(wave(index, 6, slot) * (4 - slot));
            const failed = index % 7 === slot ? Math.min(1, searches) : 0;
            return [PROVIDERS[slot]!.id, { searches, succeeded: searches - failed, failed }];
          })
        ),
      })),
    },
    isLoading: false,
  } as never);
  // The torrent picker's downloads (the Storage story answers with its own)
  mocked(useGetStorageInventoryQuery).mockReturnValue({
    data: {
      summary: { databases: [] },
      items: [
        storageItem({ sourceId: 2, title: 'Coyote Canyon', torrentLoaded: true }),
        storageItem({ sourceId: 3, title: 'Example Film' }),
      ],
    },
    isLoading: false,
  } as never);
  const minutes = Array.from({ length: 240 }, (_, index) => CHART_NOW - (239 - index) * 360_000);
  mocked(useGetSourceTransferChartQuery).mockReturnValue({
    data: {
      sourceId: 2,
      from: minutes[0],
      bucketMs: 360_000,
      points: minutes.map((at, index) => ({
        at,
        torrentDownload: Math.round(wave(index, 80) * 3_000_000),
        httpDownload: Math.round(wave(index, 40, 1) * 500_000),
        upload: Math.round(wave(index, 60, 2) * 400_000),
        seeders: Math.round(wave(index, 120) * 30) / 2,
        leechers: Math.round(wave(index, 90, 1) * 16) / 2,
      })),
    },
    isLoading: false,
  } as never);
}

/** Storybook resets module mocks before each story: every mutation gets its value again. */
function mockSourceMutations() {
  const mutations = [
    sourcesApi.useUpdateProviderMutation,
    sourcesApi.useReorderProvidersMutation,
    sourcesApi.useTestProviderMutation,
    sourcesApi.useSyncDefinitionsMutation,
    sourcesApi.useAddCardigannProviderMutation,
    sourcesApi.useAddTorznabProviderMutation,
    sourcesApi.useAddStremioProviderMutation,
    sourcesApi.useRemoveProviderMutation,
    sourcesApi.useAddRepositoryMutation,
    sourcesApi.useRefreshRepositoryMutation,
    sourcesApi.useRemoveRepositoryMutation,
  ];
  for (const hook of mutations)
    mocked(hook).mockReturnValue([mutationTrigger(), { isLoading: false }] as never);
  mocked(sourcesApi.useTestProviderMutation).mockReturnValue([
    mutationTrigger({ success: true, message: 'Connected: the source answered a test search.' }),
    { isLoading: false },
  ] as never);
}

const meta = {
  title: 'Settings/Service settings',
  component: SourcesPage,
  args: { onDismiss: fn() },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof SourcesPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The sources in search order: a switch, Test and options each; Advanced setup collapsed. */
export const Sources: Story = {
  beforeEach: () => {
    mockSourceMutations();
    mockCharts();
    mocked(useGetProvidersQuery).mockReturnValue({
      data: PROVIDERS,
      isLoading: false,
      refetch: fn(),
    } as never);
    mocked(useGetRepositoriesQuery).mockReturnValue({ data: REPOSITORIES } as never);
    mocked(useLoadDefinitionsMutation).mockReturnValue([
      fn(() => ({
        unwrap: () =>
          Promise.resolve({
            entries: [],
            total: 0,
            sync: {
              lastSyncAt: null,
              syncing: false,
              total: 0,
              ready: 0,
              failed: 0,
              intervalMinutes: 60,
              sources: [],
            },
          }),
      })),
    ] as never);
  },
};

/** Downloads using disk space, with what each one is doing and Free space. */
const storageSetting = (
  key: string,
  value: string,
  description: string,
  extra: Partial<ConfigEntryView> = {}
): ConfigEntryView => ({
  key,
  value,
  description,
  isSecret: false,
  serviceGroup: 'MEDIA_LOAD',
  serviceDescription: 'Torrent engine: downloads, encrypted storage and tracker scrapes.',
  required: false,
  hasValue: true,
  inputType: 'text',
  ...extra,
});

const STORAGE_SETTINGS: ConfigEntryView[] = [
  storageSetting(
    'STORAGE_THRESHOLD',
    '50GB',
    'Maximum disk space available to downloaded content. When reached, the oldest content is removed to stay within this limit.'
  ),
  storageSetting(
    'STORAGE_PLAYBACK_RESERVE',
    '10GB',
    'Storage kept available for on-demand playback; background downloads must leave this amount free.'
  ),
  storageSetting(
    'CONTENT_SEED_DURATION_SECONDS',
    '3600',
    'How many seconds to seed after the main video is fully downloaded. Set to 0 to stop seeding immediately.',
    { inputType: 'number', required: true }
  ),
  storageSetting(
    'DUPLICATE_DOWNLOAD_GRACE',
    '3d',
    'How long a second download of a title waits unused before it is deleted.',
    { inputType: 'time', timeUnits: ['h', 'd'], serviceGroup: 'SOURCE', advanced: true }
  ),
  storageSetting(
    'DOWNLOAD_ABANDONED_AFTER',
    '14d',
    'How long a download waits, with nobody playing any of its titles, before it is deleted.',
    { inputType: 'time', timeUnits: ['h', 'd'], serviceGroup: 'SOURCE', advanced: true }
  ),
  storageSetting(
    'WATCH_ONCE_ABANDONED_HOURS',
    '48',
    'Hours without a new grant or progress update before watch-once media is reclaimed.',
    { inputType: 'number', serviceGroup: 'SOURCE', advanced: true }
  ),
  storageSetting(
    'SOURCE_FILES_ENGAGED',
    '4',
    'How many sources keep their torrent file for titles someone is watching.',
    { inputType: 'number', serviceGroup: 'SOURCE', advanced: true }
  ),
  storageSetting(
    'SOURCE_FILES_NOT_STARTED',
    '2',
    'How many sources keep their torrent file for titles nobody started.',
    { inputType: 'number', serviceGroup: 'SOURCE', advanced: true }
  ),
  storageSetting(
    'SOURCE_FILES_UNLIKELY',
    '1',
    'How many sources keep their torrent file for every other title.',
    { inputType: 'number', serviceGroup: 'SOURCE', advanced: true }
  ),
  storageSetting(
    'DOWNLOAD_PATH',
    '/data/downloads',
    'Directory for storing downloaded and encrypted media files (must be writable)',
    { advanced: true }
  ),
  storageSetting(
    'DOWNLOAD_PATH_EXCLUSIVE',
    'true',
    'Miauwatch owns the download directory: anything in it that is not one of its downloads is deleted when the service starts.',
    {
      advanced: true,
      inputType: 'boolean',
      booleanStateDescriptions: {
        true: 'Unknown files in the download directory are deleted',
        false: 'Unknown files in the download directory are kept',
      },
    }
  ),
  storageSetting(
    'STORAGE_PAD_FILE_SIZES',
    'true',
    'Pad downloaded files on disk to a rounded size, so their exact sizes cannot be matched to known torrents.',
    {
      advanced: true,
      inputType: 'boolean',
      booleanStateDescriptions: { true: 'File sizes padded', false: 'Exact file sizes' },
    }
  ),
];

export const Storage: Story = {
  beforeEach: () => {
    mockCharts();
    mocked(useGetConfigQuery).mockReturnValue({
      data: STORAGE_SETTINGS,
      isLoading: false,
    } as never);
    mocked(useSaveServiceConfigMutation).mockReturnValue([
      mutationTrigger({ success: true, services: [] }),
      { isLoading: false },
    ] as never);
    mocked(useRemoveStorageMutation).mockReturnValue([
      mutationTrigger(),
      { isLoading: false },
    ] as never);
    mocked(useGetDatabaseSpaceQuery).mockReturnValue({
      data: {
        fileBytes: 0.94 * GiB,
        freeBytes: 0,
        tables: [
          {
            name: 'content_source',
            rows: 204_310,
            bytes: 0.62 * GiB,
            unusedBytes: 0.04 * GiB,
            indexBytes: 0.03 * GiB,
            indexes: [{ name: 'sqlite_autoindex_content_source_1', bytes: 0.03 * GiB }],
          },
          {
            name: 'audit_logs',
            rows: 412_008,
            bytes: 0.15 * GiB,
            unusedBytes: 0.02 * GiB,
            indexBytes: 0.02 * GiB,
            indexes: [
              { name: 'sqlite_autoindex_audit_logs_1', bytes: 0.01 * GiB },
              { name: 'IDX_audit_logs_createdAt', bytes: 0.01 * GiB },
            ],
          },
          {
            name: 'movie',
            rows: 2_014,
            bytes: 0.0015 * GiB,
            unusedBytes: 0.0003 * GiB,
            indexBytes: 0,
            indexes: [],
          },
        ],
      },
      isLoading: false,
      isFetching: false,
      refetch: fn(),
    } as never);
    mocked(useRemoveBackupsMutation).mockReturnValue([
      mutationTrigger({ success: true, files: 1, bytes: 7.4 * GiB }),
      { isLoading: false },
    ] as never);
    mocked(useGetStorageInventoryQuery).mockReturnValue({
      data: {
        summary: {
          physicalBytes: 18.3 * GiB,
          storageBudgetBytes: 50 * GiB,
          reservedBytes: 20.1 * GiB,
          chargedBytes: 21 * GiB,
          filesystem: { totalBytes: 120 * GiB, freeBytes: 52 * GiB },
          databases: [
            { kind: 'server', bytes: 1.3 * GiB, files: 1 },
            { kind: 'backups', bytes: 7.4 * GiB, files: 1 },
            { kind: 'media-load', bytes: 0.03 * GiB, files: 1 },
          ],
        },
        items: [
          storageItem({
            physicalBytes: 10.1 * GiB,
            reservedBytes: 10.1 * GiB,
            activity: 'inactive',
          }),
          storageItem({
            sourceId: 2,
            title: 'Coyote Canyon',
            image: storyImage('#b8482a', '#2a1a40'),
            physicalBytes: 5.3 * GiB,
            reservedBytes: 5.3 * GiB,
            remuxBytes: 1.4 * GiB,
            activity: 'available_offline',
            torrentLoaded: true,
            seedEndsAt: '2026-11-21T18:00:00Z',
            transfer: {
              downloadSpeed: 0,
              httpDownloadSpeed: 0,
              uploadSpeed: 312_000,
              seeders: 2,
              leechers: 5,
            },
          }),
          storageItem({
            sourceId: 3,
            kind: 'episode',
            title: 'A Show',
            subtitle: 'S01E02 · The Second One',
            image: storyImage('#1e4a7a', '#50c0e0'),
            fileName: 'A.Show.S01E02.720p.mkv',
            quality: '720p',
            physicalBytes: 1.9 * GiB,
            reservedBytes: 3.7 * GiB,
            progressPercent: 51,
            videoComplete: false,
            activity: 'active',
            torrentLoaded: true,
            activeStreams: 1,
            transfer: {
              downloadSpeed: 4_200_000,
              httpDownloadSpeed: 800_000,
              uploadSpeed: 96_000,
              seeders: 14,
              leechers: 3,
            },
          }),
          storageItem({
            sourceId: 4,
            kind: 'anime',
            title: 'An Anime',
            subtitle: 'Season 1 · 12 episodes',
            image: null,
            fileName: null,
            quality: '1080p',
            physicalBytes: 999 * 1024 ** 2,
            reservedBytes: 999 * 1024 ** 2,
            activity: 'local_only',
          }),
        ],
      },
      isLoading: false,
      isFetching: false,
      refetch: fn(),
    } as never);
  },
  render: args => <StoragePage {...args} />,
};

const journey = (overrides: Partial<SourceJourneySummaryDto>): SourceJourneySummaryDto => ({
  id: 'b8d1f1c2-0d55-4c3c-9a77-3d0e8d8f2a01',
  kind: 'play',
  playable: 'm:603',
  label: 'Coyote Canyon',
  userId: 'u1',
  userName: 'Ada',
  status: 'proven',
  outcomeReason: null,
  startedAt: '2026-12-16T20:14:00.000Z',
  endedAt: null,
  toSessionMs: 2_400,
  toStreamMs: 2_900,
  toFirstByteMs: 4_100,
  toProvenMs: 184_200,
  sessions: 1,
  sourcesActivated: 1,
  finalSourceId: 7,
  preparedById: null,
  preparation: null,
  traceId: null,
  ...overrides,
});

const PRELOAD = journey({
  id: 'b8d1f1c2-0d55-4c3c-9a77-3d0e8d8f2a04',
  kind: 'preload',
  label: 'A Show S01E02',
  status: 'ready',
  outcomeReason: 'warming',
  startedAt: '2026-12-16T20:11:00.000Z',
  endedAt: '2026-12-16T20:11:09.000Z',
  toSessionMs: null,
  toStreamMs: null,
  toFirstByteMs: null,
  toProvenMs: null,
  sessions: 0,
  finalSourceId: 9,
});

const JOURNEYS = [
  journey({
    id: 'b8d1f1c2-0d55-4c3c-9a77-3d0e8d8f2a02',
    label: 'A Show S01E02',
    status: 'proven',
    toSessionMs: 3_100,
    toFirstByteMs: 48_600,
    toProvenMs: 231_000,
    sessions: 2,
    sourcesActivated: 2,
    finalSourceId: 12,
    preparedById: PRELOAD.id,
    preparation: 'miss',
  }),
  PRELOAD,
  journey({ preparation: 'none' }),
  journey({
    id: 'b8d1f1c2-0d55-4c3c-9a77-3d0e8d8f2a05',
    kind: 'watchlist',
    label: 'Another Show S02E01',
    userId: null,
    userName: null,
    status: 'skipped',
    outcomeReason: 'peers_unavailable',
    toSessionMs: null,
    toStreamMs: null,
    toFirstByteMs: null,
    toProvenMs: null,
    sessions: 0,
    sourcesActivated: 0,
    finalSourceId: null,
  }),
  journey({
    id: 'b8d1f1c2-0d55-4c3c-9a77-3d0e8d8f2a03',
    label: 'An Anime S01E07',
    status: 'failed',
    outcomeReason: 'exhausted',
    toSessionMs: null,
    toStreamMs: null,
    toFirstByteMs: null,
    toProvenMs: null,
    sessions: 0,
    sourcesActivated: 3,
    finalSourceId: null,
  }),
];

export const Diagnostics: Story = {
  beforeEach: () => {
    mockCharts();
    mocked(useSaveServiceConfigMutation).mockReturnValue([
      fn(async () => ({ data: { success: true } })),
      { isLoading: false },
    ] as never);
    mocked(useGetJourneyStatsQuery).mockReturnValue({
      data: {
        collecting: true,
        since: '2026-12-09T20:00:00.000Z',
        journeys: 42,
        byStatus: { proven: 31, playing: 2, failed: 4, abandoned: 5 },
        optimal: 24,
        proven: 31,
        sourcesActivated: { '1': 29, '2': 9, '3+': 4 },
        toSessionMs: { count: 38, p50: 2_600, p90: 14_200 },
        toStreamMs: { count: 37, p50: 3_100, p90: 15_000 },
        toFirstByteMs: { count: 35, p50: 5_400, p90: 41_000 },
        preparation: { hit: 14, miss: 5, none: 23 },
        preparations: [
          { kind: 'next_episode', status: 'ready', count: 6 },
          { kind: 'next_episode', status: 'failed', count: 1 },
          { kind: 'preload', status: 'ready', count: 18 },
          { kind: 'preload', status: 'abandoned', count: 7 },
          { kind: 'watchlist', status: 'skipped', count: 3 },
        ],
        providers: [
          {
            provider: 'yts',
            searches: 38,
            searched: 36,
            failed: 2,
            skipped: 0,
            notNeeded: 3,
            answered: 30,
            releases: 214,
            durationMs: { count: 36, p50: 1_300, p90: 3_900 },
            firstReleaseMs: { count: 30, p50: 1_100, p90: 3_200 },
            picked: 22,
            played: 21,
            proven: 18,
            failedOver: 3,
          },
          {
            provider: 'tpb',
            searches: 24,
            searched: 19,
            failed: 1,
            skipped: 4,
            notNeeded: 17,
            answered: 15,
            releases: 96,
            durationMs: { count: 19, p50: 4_800, p90: 11_000 },
            firstReleaseMs: { count: 15, p50: 5_200, p90: 12_400 },
            picked: 9,
            played: 8,
            proven: 5,
            failedOver: 4,
          },
        ],
        reasons: [
          { type: 'selection', reason: 'rank', count: 51 },
          { type: 'lookup', reason: 'existing', count: 30 },
          { type: 'failover', reason: 'startup_starved', count: 9 },
          { type: 'activation', reason: 'file_unresolved', count: 4 },
          { type: 'admission', reason: 'download_timeout', count: 2 },
        ],
      },
      isLoading: false,
    } as never);
    mocked(useGetJourneysQuery).mockReturnValue({
      data: { journeys: JOURNEYS, nextBefore: null },
      isLoading: false,
      refetch: fn(),
    } as never);
    mocked(useGetJourneyQuery).mockReturnValue({
      data: {
        journey: JOURNEYS[0],
        related: [PRELOAD, JOURNEYS[2]],
        events: [
          {
            seq: 1,
            type: 'session',
            status: 'created',
            reason: 'warm',
            sourceId: 7,
            atMs: 0,
            durationMs: 3_100,
            data: { stages: { profile: 4, prepare: 2_300, admit: 2_310, grant: 3_050 } },
          },
          {
            seq: 2,
            type: 'lookup',
            status: 'complete',
            reason: 'search_finished',
            sourceId: null,
            atMs: 40,
            durationMs: 1_900,
            data: { existing: 0, search: 'started', returned: 6, waitedMs: 1_900 },
          },
          {
            seq: 3,
            type: 'search',
            status: 'complete',
            reason: 'partial',
            sourceId: null,
            atMs: 60,
            durationMs: 6_400,
            data: {
              candidates: 9,
              providers: {
                'movies-api': { candidates: 6, firstMs: 820 },
                'shows-site': { candidates: 3, firstMs: 2_400 },
              },
              providersFailed: ['my-jackett'],
              providerTimings: {
                'movies-api': {
                  outcome: 'searched',
                  startMs: 40,
                  durationMs: 1_300,
                  queries: 2,
                  cached: 1,
                  releases: 6,
                },
                'shows-site': {
                  outcome: 'searched',
                  startMs: 40,
                  durationMs: 2_900,
                  queries: 1,
                  cached: 0,
                  releases: 3,
                },
                'my-jackett': {
                  outcome: 'failed',
                  reason: 'error',
                  startMs: 1_540,
                  durationMs: 4_800,
                  queries: 1,
                  cached: 0,
                  releases: 0,
                  error: 'Request timed out',
                },
                'anime-tracker': { outcome: 'not_needed' },
              },
            },
          },
          {
            seq: 4,
            type: 'selection',
            status: 'warm',
            reason: 'rank',
            sourceId: 7,
            atMs: 1_960,
            durationMs: 0,
            data: {
              pickedRank: 1,
              total: 6,
              candidates: [
                {
                  id: 7,
                  rank: 1,
                  excluded: null,
                  provider: 'movies-api',
                  quality: '1080p',
                  codec: 'x264',
                  size: 1.4 * GiB,
                  seeders: 4,
                  score: 71,
                },
                {
                  id: 12,
                  rank: 2,
                  excluded: null,
                  provider: 'shows-site',
                  quality: '1080p',
                  codec: 'x265',
                  size: 0.9 * GiB,
                  seeders: 220,
                  score: 64,
                },
                {
                  id: 15,
                  rank: null,
                  excluded: 'codec',
                  provider: 'movies-api',
                  quality: '2160p',
                  codec: 'AV1',
                  size: 3.1 * GiB,
                  seeders: 80,
                  score: 80,
                },
              ],
            },
          },
          {
            seq: 5,
            type: 'activation',
            status: 'warming',
            reason: 'warming',
            sourceId: 7,
            atMs: 1_970,
            durationMs: 1_000,
            data: { verifiedBytes: 0, targetBytes: 8 * 1024 ** 2 },
          },
          {
            seq: 6,
            type: 'failover',
            status: 'failed',
            reason: 'startup_starved',
            sourceId: 7,
            atMs: 33_000,
            durationMs: 0,
            data: {
              starvedForMs: 30_000,
              peers: 1,
              downloadSpeed: 12_000,
              requiredBytesPerSecond: 520_000,
            },
          },
          {
            seq: 7,
            type: 'recreate',
            status: null,
            reason: 'source_failed',
            sourceId: 7,
            atMs: 33_010,
            durationMs: 0,
            data: null,
          },
          {
            seq: 8,
            type: 'selection',
            status: 'warm',
            reason: 'rank',
            sourceId: 12,
            atMs: 34_200,
            durationMs: 0,
            data: { pickedRank: 1, total: 5, avoided: [7], candidates: [] },
          },
          {
            seq: 9,
            type: 'stream',
            status: 'first_byte',
            reason: null,
            sourceId: 12,
            atMs: 48_600,
            durationMs: 0,
            data: { waitedMs: 11_000, peers: 31 },
          },
          {
            seq: 9,
            type: 'preparation',
            status: 'miss',
            reason: 'different_source',
            sourceId: 12,
            atMs: 3_100,
            durationMs: 0,
            data: {
              preparedBy: 'b8d1f1c2-0d55-4c3c-9a77-3d0e8d8f2a04',
              kind: 'preload',
              preparationStatus: 'ready',
              preparedSourceId: 9,
              aheadMs: 180_000,
            },
          },
          {
            seq: 10,
            type: 'proven',
            status: null,
            reason: null,
            sourceId: 12,
            atMs: 231_000,
            durationMs: 0,
            data: { sinceSessionMs: 196_000 },
          },
        ],
      },
      isLoading: false,
      refetch: fn(),
    } as never);
  },
  render: args => <DiagnosticsPage {...args} />,
};
