jest.mock('@logger', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { configureFakerSeed } from '@__test-utils__/utils';

import type { SourceJourney } from '@entities/source-journey.entity';
import { SourceJourneyRecorder } from '@services/diagnostics/source-journey.recorder';
import { PlaybackTargetService } from '@services/playback/playback-target.service';

import { registerBackgroundJobHandlers } from '../background-job.handlers';
import type { BackgroundJobWorker } from '../background-job.worker';

type StoredHandler = { run: (payload: unknown) => Promise<void> };

const setupTest = () => {
  const handlers = new Map<string, StoredHandler>();
  const worker = {
    register: (type: string, handler: StoredHandler) => handlers.set(type, handler),
  } as unknown as BackgroundJobWorker;
  const episodeSource = {
    source: { id: 45, streamingScore: 90 },
    videoFilePath: 'Show.S01E08.mkv',
    matchKind: 'single',
  };
  const listService = {
    getLocalTVWatchlistOwners: jest.fn().mockResolvedValue(['user-1']),
    hasAnyTVWatchlistInterest: jest.fn().mockResolvedValue(true),
    createRefreshPlan: jest.fn(),
    activateRefreshGeneration: jest.fn().mockResolvedValue(undefined),
  };
  const backgroundJobs = { enqueueBulk: jest.fn(), addFanIn: jest.fn() };
  const mediaService = {
    getMovieByMediaId: jest.fn((mediaId: number) => Promise.resolve({ local: { id: mediaId } })),
    getTVShowByMediaId: jest.fn().mockResolvedValue({
      local: { name: 'Show', imdbId: 'tt1234567' },
      detail: { seasons: [{ seasonNumber: 1 }] },
    }),
    getSeason: jest.fn().mockResolvedValue({
      episodes: Array.from({ length: 8 }, (_, index) => ({
        id: 101 + index,
        episodeNumber: index + 1,
        airDate: '2020-01-01',
      })),
    }),
  };
  const progressService = {
    findEpisodeProgressForShow: jest.fn().mockResolvedValue([
      {
        userId: 'user-1',
        playableKey: 'e:9001:1:7',
        state: 'completed',
        updatedAt: new Date(),
      },
    ]),
  };
  const sourceService = {
    canRunPeerJobs: jest.fn().mockResolvedValue(true),
    canRunSourceJobs: jest.fn().mockResolvedValue(true),
    processSourceDiscovery: jest.fn().mockResolvedValue(undefined),
    requestMovieVerification: jest.fn(),
    requestSourceVerification: jest.fn(),
    getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([episodeSource]),
    isEpisodeWithinLeakTolerance: jest.fn(
      (airDate: string | null, now: number) => !airDate || Date.parse(airDate) <= now
    ),
  };
  const downloadService = {
    isFileComplete: jest.fn().mockResolvedValue(false),
    predownload: jest.fn().mockResolvedValue(true),
    resolveLayout: jest
      .fn()
      .mockResolvedValue({ files: [{ path: 'Show.S01E08.mkv', length: 1_000_000 }] }),
  };
  const playbackTargets = new PlaybackTargetService(
    { getContentSourceRepository: () => ({}), getEpisodeSourceRepository: () => ({}) } as never,
    downloadService as never,
    { markFailed: jest.fn() },
    { recordFiles: jest.fn().mockResolvedValue(true) }
  );

  const notificationService = {
    requestedPlayableKeys: jest.fn().mockResolvedValue([]),
  };
  const journeyRows: SourceJourney[] = [];
  const journeys = new SourceJourneyRecorder({
    save: async rows => {
      journeyRows.push(...rows);
    },
    latestPreparations: async () => [],
  });

  registerBackgroundJobHandlers({
    backgroundJobs: backgroundJobs as never,
    cacheService: {} as never,
    securityCleanup: jest.fn(),
    listService: listService as never,
    listClient: { isReady: () => true } as never,
    magnetService: { getAvailableConcurrency: () => 1 } as never,
    mediaService: mediaService as never,
    sourceService: sourceService as never,
    mediaLoadClient: downloadService as never,
    progressService: progressService as never,
    playbackTargets,
    watchOnceCleanup: { cleanup: jest.fn() } as never,
    notificationService,
    storageCleanup: { cleanup: jest.fn() },
    worker,
    journeys,
  });

  return {
    backgroundJobs,
    handlers,
    listService,
    mediaService,
    progressService,
    sourceService,
    downloadService,
    notificationService,
    episodeSource,
    journeys,
    /** The journeys written, each as last saved. */
    savedJourneys: async () => {
      await journeys.flush();
      return [...new Map(journeyRows.map(row => [row.id, row])).values()];
    },
  };
};

describe('list refresh', () => {
  const plan = (providerItems: number) => ({
    generation: '1797010294000-aaaaaaaa',
    listId: 3,
    pageCount: 2,
    pageSize: 50,
    listRank: 0,
    providerItems,
  });

  const runPlan = (handlers: Map<string, { run: (payload: unknown) => Promise<void> }>) =>
    handlers
      .get('list.refresh.plan')!
      .run({ slug: 'trakt-trending', maxPages: 2, subjectId: 'public' });

  it("empties the list from the plan's own read when the provider listed nothing", async () => {
    const { backgroundJobs, handlers, listService } = setupTest();
    listService.createRefreshPlan.mockResolvedValueOnce(plan(0));
    await runPlan(handlers);

    // No staging: it would read the pages again, and might find titles to lose
    expect(backgroundJobs.addFanIn).not.toHaveBeenCalled();
    expect(listService.activateRefreshGeneration).toHaveBeenCalledWith(
      3,
      '1797010294000-aaaaaaaa',
      true
    );
  });

  it('never lets staged pages empty the list', async () => {
    const { backgroundJobs, handlers, listService } = setupTest();
    listService.createRefreshPlan.mockResolvedValueOnce(plan(120));
    await runPlan(handlers);
    const [, activate] = backgroundJobs.addFanIn.mock.calls.at(-1)!;
    await handlers.get('list.generation.activate')!.run(activate.payload);

    expect(listService.activateRefreshGeneration).toHaveBeenCalledWith(3, '1797010294000-aaaaaaaa');
  });
});

describe('availability check', () => {
  it('checks every key when one fails, then rethrows the first error', async () => {
    const { handlers, notificationService, sourceService } = setupTest();
    notificationService.requestedPlayableKeys.mockResolvedValueOnce(['m:1', 'm:2', 'm:3']);
    const failure = new Error('discovery failed');
    sourceService.processSourceDiscovery
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(new Error('second failure'));

    await expect(handlers.get('availability.check')!.run({})).rejects.toBe(failure);

    expect(sourceService.processSourceDiscovery.mock.calls).toEqual([[1], [2], [3]]);
    expect(sourceService.requestMovieVerification).toHaveBeenCalledWith(3);
  });
});

describe('watchlist TV acquisition', () => {
  beforeAll(() => configureFakerSeed());
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-10-12T00:00:00Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('does not search or download while backend peer jobs are blocked', async () => {
    const { handlers, sourceService, downloadService } = setupTest();
    sourceService.canRunPeerJobs.mockResolvedValue(false);

    await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

    expect(sourceService.getSourcesForEpisodeWithOnDemandSearch).not.toHaveBeenCalled();
    expect(downloadService.resolveLayout).not.toHaveBeenCalled();
    expect(downloadService.predownload).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'stops before target resolution if VPN disconnects during discovery (complete=%s)',
    async complete => {
      const { handlers, sourceService, downloadService, episodeSource } = setupTest();
      downloadService.isFileComplete.mockResolvedValue(complete);
      sourceService.getSourcesForEpisodeWithOnDemandSearch.mockImplementation(async () => {
        sourceService.canRunPeerJobs.mockResolvedValue(false);
        return [episodeSource];
      });

      await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

      expect(downloadService.resolveLayout).not.toHaveBeenCalled();
      expect(downloadService.predownload).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    'stops before predownload if VPN disconnects during target resolution (complete=%s)',
    async complete => {
      const { handlers, sourceService, downloadService } = setupTest();
      downloadService.isFileComplete.mockResolvedValue(complete);
      downloadService.resolveLayout.mockImplementation(async () => {
        sourceService.canRunPeerJobs.mockResolvedValue(false);
        return { files: [{ path: 'Show.S01E08.mkv', length: 1_000_000 }] };
      });

      await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

      expect(downloadService.resolveLayout).toHaveBeenCalled();
      expect(downloadService.predownload).not.toHaveBeenCalled();
    }
  );

  it('records a skipped run against the show, once while it keeps being skipped', async () => {
    const { handlers, sourceService, savedJourneys } = setupTest();
    sourceService.canRunPeerJobs.mockResolvedValue(false);

    await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });
    await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

    const saved = await savedJourneys();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      kind: 'watchlist',
      playable: 's:9001',
      userId: null,
      status: 'skipped',
      outcomeReason: 'peers_unavailable',
    });
  });

  it("records an episode's download as a journey of the episode", async () => {
    const { handlers, savedJourneys } = setupTest();

    await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

    expect(await savedJourneys()).toEqual([
      expect.objectContaining({
        kind: 'watchlist',
        playable: 'e:9001:1:8',
        label: 'Show S01E08',
        status: 'ready',
        outcomeReason: 'downloading',
        finalSourceId: 45,
        sourcesActivated: 1,
      }),
    ]);
  });

  it('starts at the episode after the latest watched episode', async () => {
    const { handlers, sourceService, downloadService, episodeSource } = setupTest();
    const acquisition = handlers.get('watchlist.tv.acquire');
    expect(acquisition).toBeDefined();

    await acquisition!.run({ showMediaId: 9001 });

    expect(sourceService.getSourcesForEpisodeWithOnDemandSearch).toHaveBeenCalledTimes(1);
    expect(sourceService.getSourcesForEpisodeWithOnDemandSearch).toHaveBeenCalledWith(
      expect.objectContaining({ episodeId: 108, seasonNumber: 1, episodeNumber: 8 })
    );
    expect(downloadService.predownload).toHaveBeenCalledWith(
      { source: episodeSource.source, filePath: 'Show.S01E08.mkv', matchKind: 'single' },
      { kind: 'watchlist', ownerKey: 'watchlist:tv:9001' }
    );
  });

  it('renews the watchlist claim for a completed match and moves on', async () => {
    const { handlers, downloadService, sourceService, episodeSource } = setupTest();
    downloadService.isFileComplete.mockResolvedValueOnce(true);

    await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

    expect(downloadService.predownload).toHaveBeenCalledWith(
      { source: episodeSource.source, filePath: 'Show.S01E08.mkv', matchKind: 'single' },
      { kind: 'watchlist', ownerKey: 'watchlist:tv:9001' }
    );
    // Only episode 8 exists after the watched one, so the loop ends after renewing it.
    expect(sourceService.getSourcesForEpisodeWithOnDemandSearch).toHaveBeenCalledTimes(1);
  });

  it.each(['playing', 'paused'] as const)(
    'retries the latest episode when its progress is %s',
    async state => {
      const { handlers, progressService, sourceService } = setupTest();
      progressService.findEpisodeProgressForShow.mockResolvedValueOnce([
        {
          userId: 'user-1',
          playableKey: 'e:9001:1:7',
          state,
          updatedAt: new Date(),
        },
      ]);

      await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

      expect(sourceService.getSourcesForEpisodeWithOnDemandSearch).toHaveBeenCalledWith(
        expect.objectContaining({ episodeId: 107, seasonNumber: 1, episodeNumber: 7 })
      );
    }
  );

  it('searches an unaired next episode once it is within the leak tolerance window', async () => {
    const { handlers, mediaService, sourceService } = setupTest();
    const episodes = Array.from({ length: 8 }, (_, index) => ({
      id: 101 + index,
      episodeNumber: index + 1,
      airDate: index === 7 ? '2026-10-13' : '2020-01-01',
    }));
    mediaService.getSeason.mockResolvedValue({ episodes });
    sourceService.isEpisodeWithinLeakTolerance.mockImplementation(
      (airDate: string | null, now: number) =>
        !airDate || Date.parse(airDate) <= now + 2 * 86_400_000
    );

    await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

    expect(sourceService.isEpisodeWithinLeakTolerance).toHaveBeenCalledWith(
      '2026-10-13',
      expect.any(Number)
    );
    expect(sourceService.getSourcesForEpisodeWithOnDemandSearch).toHaveBeenCalledWith(
      expect.objectContaining({ episodeId: 108, episodeNumber: 8 })
    );
  });

  it('stops before an unaired episode outside the leak tolerance window', async () => {
    const { handlers, mediaService, sourceService } = setupTest();
    mediaService.getSeason.mockResolvedValue({
      episodes: Array.from({ length: 8 }, (_, index) => ({
        id: 101 + index,
        episodeNumber: index + 1,
        airDate: index === 7 ? '2026-11-30' : '2020-01-01',
      })),
    });

    await handlers.get('watchlist.tv.acquire')!.run({ showMediaId: 9001 });

    expect(sourceService.getSourcesForEpisodeWithOnDemandSearch).not.toHaveBeenCalled();
  });
});
