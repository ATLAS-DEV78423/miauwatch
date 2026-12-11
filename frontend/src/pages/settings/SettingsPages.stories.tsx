import { useGetConfigQuery, useSaveServiceConfigMutation } from '@features/config/api/config.api';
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
import type { ConfigEntryView, ProviderView, StorageItemView } from '@miauwatch/backend';
import { storyImage } from '@shared/design-system/storyImage';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, mocked } from 'storybook/test';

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
    ...overrides,
  }) as StorageItemView;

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
