import type { StorageItem } from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';

import { type DownloadActivity, StorageCleanupService } from './storage-cleanup.service';

jest.mock('@logger');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-10T12:00:00Z');
const GRACE = 3 * DAY;
const daysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();

const item = (sourceId: number, overrides: Partial<StorageItem> = {}): StorageItem => ({
  sourceId,
  requestedFiles: [],
  allocatedBytes: 1000,
  reservedBytes: 0,
  downloaded: 10_000,
  activeStreams: 0,
  activity: 'local_only',
  videoComplete: true,
  torrentLoaded: false,
  seedEndsAt: null,
  lastActiveAt: daysAgo(10),
  claimKinds: [],
  ...overrides,
});

const source = (
  id: number,
  titles: { movies?: number[]; episodes?: number[] },
  overrides: Partial<ContentSource> = {}
) =>
  ({
    id,
    streamingScore: 0,
    lastPlayedOn: null,
    movies: (titles.movies ?? []).map(movieId => ({ movieId })),
    episodes: (titles.episodes ?? []).map(episodeId => ({ episodeId })),
    ...overrides,
  }) as unknown as ContentSource;

const service = (
  items: StorageItem[] = [],
  sources: ContentSource[] = [],
  config: Record<string, unknown> = {},
  activity: Partial<DownloadActivity> = {}
) => {
  const mediaLoadClient = {
    getInventory: jest.fn().mockResolvedValue({ items }),
    removeStorageWithResult: jest.fn().mockResolvedValue({ status: 'removed', bytes: 1000 }),
  };
  const contentSources = { findWithMedia: jest.fn().mockResolvedValue(sources) };
  const titleEngagement = {
    findLastPlayed: jest.fn().mockResolvedValue(activity.lastPlayed ?? new Map()),
    findWatchlisted: jest.fn().mockResolvedValue(activity.watchlisted ?? new Set()),
  };
  const grants = {
    findLatestBySource: jest.fn().mockResolvedValue(activity.lastGranted ?? new Map()),
  };
  return {
    mediaLoadClient,
    titleEngagement,
    grants,
    storage: new StorageCleanupService({
      contentSources,
      grants,
      titleEngagement,
      mediaLoadClient: mediaLoadClient as never,
      config: { get: (key: string) => config[key] } as never,
    }),
  };
};

describe('StorageCleanupService duplicates', () => {
  const surplus = (items: StorageItem[], sources: ContentSource[]) =>
    service().storage.findSurplusCopies(items, sources, GRACE, NOW);

  it('keeps the copy played last and drops the others of the same movie', async () => {
    expect(
      surplus(
        [item(1), item(2), item(3, { videoComplete: false, activity: 'inactive' })],
        [
          source(1, { movies: [10] }, { lastPlayedOn: '2026-11-01', streamingScore: 900 }),
          source(2, { movies: [10] }, { lastPlayedOn: '2026-12-01', streamingScore: 100 }),
          source(3, { movies: [10] }),
        ]
      ).sort()
    ).toEqual([1, 3]);
  });

  it('keeps every copy of a title with none complete, and copies of other titles', () => {
    expect(
      surplus(
        [item(1, { videoComplete: false }), item(2, { videoComplete: false }), item(3), item(4)],
        [
          source(1, { movies: [10] }),
          source(2, { movies: [10] }),
          source(3, { movies: [11] }),
          source(4, { episodes: [20] }),
        ]
      )
    ).toEqual([]);
  });

  it('without plays, keeps the copy used last, then the best ranked', () => {
    expect(
      surplus(
        [item(1, { lastActiveAt: daysAgo(5) }), item(2, { lastActiveAt: daysAgo(4) })],
        [source(1, { movies: [10] }, { streamingScore: 900 }), source(2, { movies: [10] })]
      )
    ).toEqual([1]);
    expect(
      surplus(
        [item(1), item(2)],
        [source(1, { movies: [10] }, { streamingScore: 900 }), source(2, { movies: [10] })]
      )
    ).toEqual([2]);
  });

  it('a complete season pack does not stand in for its episodes', () => {
    // The pack was played last, but its complete video may be another episode's file.
    expect(
      surplus(
        [item(1), item(2)],
        [
          source(1, { episodes: [20, 21] }, { lastPlayedOn: '2026-12-09' }),
          source(2, { episodes: [20] }, { lastPlayedOn: '2026-12-01' }),
        ]
      )
    ).toEqual([]);
  });

  it("keeps a title's own complete copy over a pack played later", () => {
    expect(
      surplus(
        [item(1), item(2), item(3)],
        [
          source(1, { episodes: [20, 21] }, { lastPlayedOn: '2026-12-09' }),
          source(2, { episodes: [20] }, { lastPlayedOn: '2026-12-05' }),
          source(3, { episodes: [20] }, { lastPlayedOn: '2026-12-01' }),
        ]
      )
    ).toEqual([3]);
  });

  it('keeps a season pack that is the only copy of one of its episodes', () => {
    const items = [item(1), item(2), item(3)];
    // Source 1 holds episodes 20 and 21; 2 and 3 are single episodes, 21 only in source 1.
    const sources = [
      source(1, { episodes: [20, 21] }),
      source(2, { episodes: [20] }, { lastPlayedOn: '2026-12-09' }),
      source(3, { episodes: [22] }),
    ];
    expect(surplus(items, sources)).toEqual([]);
    // Once 21 has another copy played later, the pack is surplus.
    expect(
      surplus(
        [...items, item(4)],
        [...sources, source(4, { episodes: [21] }, { lastPlayedOn: '2026-12-09' })]
      )
    ).toEqual([1]);
  });

  it('waits for a surplus copy to sit unused, unclaimed and unplayed', () => {
    const sources = [
      source(1, { movies: [10] }),
      source(2, { movies: [10] }, { lastPlayedOn: '2026-12-01' }),
    ];
    const keeper = item(2);
    expect(surplus([item(1, { lastActiveAt: daysAgo(1) }), keeper], sources)).toEqual([]);
    expect(surplus([item(1, { activeStreams: 1 }), keeper], sources)).toEqual([]);
    expect(surplus([item(1, { claimKinds: ['prefetch'] }), keeper], sources)).toEqual([]);
    expect(surplus([item(1, { claimKinds: ['watched', 'warmup'] }), keeper], sources)).toEqual([]);
    // Someone watched it or wants it: the copy kept for the title serves them.
    expect(surplus([item(1, { claimKinds: ['watched', 'watchlist'] }), keeper], sources)).toEqual([
      1,
    ]);
    // A media-load too old to report claims or last use.
    expect(surplus([item(1, { lastActiveAt: undefined }), keeper], sources)).toEqual([]);
    expect(surplus([item(1, { claimKinds: undefined }), keeper], sources)).toEqual([]);
    expect(surplus([item(1, { lastActiveAt: null }), keeper], sources)).toEqual([1]);
  });

  it('never removes a download of no known title', () => {
    expect(surplus([item(1), item(2)], [source(2, { movies: [10] })])).toEqual([]);
  });

  it('removes the surplus copies after the configured grace', async () => {
    const items = [item(1, { lastActiveAt: daysAgo(2) }), item(2), item(3)];
    const sources = [
      source(1, { movies: [10] }),
      source(2, { movies: [10] }),
      source(3, { movies: [10] }, { lastPlayedOn: '2026-12-09' }),
    ];
    const { storage, mediaLoadClient } = service(items, sources, {
      DUPLICATE_DOWNLOAD_GRACE: DAY,
    });
    mediaLoadClient.removeStorageWithResult.mockImplementation(async (sourceId: number) =>
      sourceId === 1 ? { status: 'active_playback' } : { status: 'removed', bytes: 1000 }
    );

    expect((await storage.cleanup(NOW)).duplicates).toEqual({ removed: 1, bytes: 1000 });
    expect(mediaLoadClient.removeStorageWithResult.mock.calls.map(([id]) => id).sort()).toEqual([
      1, 2,
    ]);
  });
});

describe('StorageCleanupService abandoned', () => {
  const ABANDONED = 14 * DAY;
  /** Stored and last used 20 days ago. */
  const idle = (sourceId: number, overrides: Partial<StorageItem> = {}) =>
    item(sourceId, { lastActiveAt: daysAgo(20), ...overrides });
  const activity = (
    lastPlayed: Record<string, number> = {},
    lastGranted: Record<number, number> = {},
    watchlisted: string[] = []
  ): DownloadActivity => ({
    lastPlayed: new Map(Object.entries(lastPlayed).map(([key, days]) => [key, NOW - days * DAY])),
    lastGranted: new Map(
      Object.entries(lastGranted).map(([key, days]) => [Number(key), NOW - days * DAY])
    ),
    watchlisted: new Set(watchlisted),
  });
  const abandoned = (items: StorageItem[], sources: ContentSource[], with_ = activity()) =>
    service().storage.findAbandoned(items, sources, with_, ABANDONED, NOW);

  it('removes downloads nobody played or used for the configured time', () => {
    const sources = [source(1, { movies: [10] }), source(2, { episodes: [20, 21] })];
    expect(
      abandoned([idle(1, { lastActiveAt: daysAgo(20) }), idle(2, { lastActiveAt: null })], sources)
    ).toEqual([1, 2]);
  });

  it('keeps a download used, played or granted recently', () => {
    const sources = [source(1, { movies: [10] })];
    expect(abandoned([idle(1, { lastActiveAt: daysAgo(13) })], sources)).toEqual([]);
    expect(
      abandoned(
        [idle(1, { lastActiveAt: daysAgo(20) })],
        [source(1, { movies: [10] }, { lastPlayedOn: '2026-11-26' })]
      )
    ).toEqual([]);
    expect(abandoned([idle(1)], sources, activity({}, { 1: 13 }))).toEqual([]);
    expect(abandoned([idle(1)], sources, activity({ 'm:10': 13 }))).toEqual([]);
    expect(abandoned([idle(1)], sources, activity({ 'm:10': 15 }, { 1: 15 }))).toEqual([1]);
  });

  it('keeps a download of a title on a watchlist, though no copy holds the watchlist claim', () => {
    const sources = [source(1, { episodes: [20, 21] })];
    expect(abandoned([idle(1)], sources, activity({}, {}, ['e:21']))).toEqual([]);
  });

  it('keeps a season pack while one of its episodes is played', () => {
    expect(
      abandoned([idle(1)], [source(1, { episodes: [20, 21] })], activity({ 'e:21': 2 }))
    ).toEqual([]);
  });

  it('keeps watchlisted, claimed and streaming downloads; a past watch does not keep one', () => {
    const sources = [source(1, { movies: [10] })];
    expect(abandoned([idle(1, { claimKinds: ['watched'] })], sources)).toEqual([1]);
    expect(abandoned([idle(1, { claimKinds: ['watched', 'watchlist'] })], sources)).toEqual([]);
    expect(abandoned([idle(1, { claimKinds: ['prefetch'] })], sources)).toEqual([]);
    expect(abandoned([idle(1, { activeStreams: 1 })], sources)).toEqual([]);
    expect(abandoned([idle(1, { claimKinds: undefined })], sources)).toEqual([]);
    expect(abandoned([idle(1, { lastActiveAt: undefined })], sources)).toEqual([]);
    // A download of no known title.
    expect(abandoned([idle(2)], sources)).toEqual([]);
  });

  it('removes abandoned downloads after the duplicates, once each', async () => {
    const items = [idle(1), idle(2), idle(3, { lastActiveAt: daysAgo(1) })];
    // 1 and 2 copy movie 10; 2 was played last, so 1 is a duplicate. 2 is then abandoned too.
    const sources = [
      source(1, { movies: [10] }),
      source(2, { movies: [10] }, { lastPlayedOn: '2026-11-01' }),
      source(3, { movies: [11] }),
    ];
    const { storage, mediaLoadClient, titleEngagement, grants } = service(items, sources, {
      DOWNLOAD_ABANDONED_AFTER: 30 * DAY,
    });
    expect(await storage.cleanup(NOW)).toEqual({
      duplicates: { removed: 1, bytes: 1000 },
      abandoned: { removed: 0, bytes: 0 },
    });
    expect(titleEngagement.findLastPlayed).toHaveBeenCalledWith(['m:10', 'm:11']);
    expect(grants.findLatestBySource).toHaveBeenCalledWith([1, 2, 3]);

    mediaLoadClient.removeStorageWithResult.mockClear();
    const { storage: defaults, mediaLoadClient: client } = service(items, sources);
    expect((await defaults.cleanup(NOW)).abandoned).toEqual({ removed: 1, bytes: 1000 });
    // Media-load checks the claims and the last use again as it removes: the inventory may be
    // old by then.
    expect(client.removeStorageWithResult.mock.calls).toEqual([
      [1, { allowClaims: ['watched', 'watchlist'], unusedSince: daysAgo(3) }],
      [2, { allowClaims: ['watched'], unusedSince: daysAgo(14) }],
    ]);
  });
});
