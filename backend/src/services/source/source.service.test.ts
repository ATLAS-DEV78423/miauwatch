jest.mock('@database/database');
jest.mock('@repositories/movie.repository');
jest.mock('@repositories/content-source.repository');
jest.mock('@services/source/source-metadata-file.service');
jest.mock('@services/configuration/configuration.service');
jest.mock('@logger');
jest.mock('parse-torrent');

import {
  createMockContentSource,
  createMockMovie,
  createMockSourceMetadata,
} from '@__test-utils__/mocks/movie.mock';
import { configureFakerSeed } from '@__test-utils__/utils';
import { logger as mockLogger } from '@logger';
import type { SourceSearchItem } from '@miauwatch/service-contracts';
import parseTorrent from 'parse-torrent';

import { Database } from '@database/database';
import type { ContentSource } from '@entities/content-source.entity';
import { ErrorWithStatus } from '@errors/error-with-status.error';
import { ContentSourceRepository } from '@repositories/content-source.repository';
import { MovieRepository } from '@repositories/movie.repository';
import { ConfigurationService } from '@services/configuration/configuration.service';
import { ReleaseLanguageService } from '@services/source/release-language.service';
import { SourceService } from '@services/source/source.service';
import { SourceMetadataFileService } from '@services/source/source-metadata-file.service';

const createSourceServiceDependencies = () => ({
  backgroundJobs: {
    bulkBestEffort: jest.fn(),
    enqueueBestEffort: jest.fn(),
    enqueueBulk: jest.fn().mockResolvedValue(undefined),
  },
  notifications: {
    episodeAvailable: jest.fn().mockResolvedValue(undefined),
    movieQualityUpgrade: jest.fn().mockResolvedValue(undefined),
  },
  availability: { recordTorrentFile: jest.fn().mockResolvedValue(null) },
});
const sourceServiceDependencies = () => {
  const { backgroundJobs, notifications, availability } = createSourceServiceDependencies();
  return {
    backgroundJobs: backgroundJobs as never,
    notifications: notifications as never,
    availability: availability as never,
  };
};
const candidateItem = (source = createMockSourceMetadata()): SourceSearchItem => ({
  type: 'candidate',
  candidate: { ...source, uploadDate: source.uploadDate.toISOString() },
});
const summaryItem: SourceSearchItem = {
  type: 'summary',
  providersSearched: ['indexer-a'],
  providersFailed: [],
  providersSkipped: [],
  complete: true,
  retryAfter: '2026-12-01T00:00:00.000Z',
};

const setupTest = () => {
  const mockMovie = createMockMovie();
  const mockSource1 = createMockSourceMetadata();
  const mockSource2 = createMockSourceMetadata();
  const mockContentSource1 = createMockContentSource({ hash: mockSource1.hash });
  const mockContentSource2 = createMockContentSource({ hash: mockSource2.hash });
  const mockMovieRepository = new MovieRepository({} as never) as jest.Mocked<MovieRepository>;
  const mockContentSourceRepository = new ContentSourceRepository(
    {} as never
  ) as jest.Mocked<ContentSourceRepository>;
  const mockDatabase = new Database({} as never) as jest.Mocked<Database>;
  const mockConfigService = new ConfigurationService() as jest.Mocked<ConfigurationService>;
  mockConfigService.get.mockReturnValue(undefined as never);
  mockConfigService.getOrThrow.mockReturnValue(false as never);
  const mockPeers = { getStatus: jest.fn().mockReturnValue({ status: 'ready', vpn: 'protected' }) };
  const mockRequestService = { request: jest.fn() };
  const mockSourceMetadataFileService = new SourceMetadataFileService(
    {} as never,
    {} as never,
    mockConfigService
  ) as jest.Mocked<SourceMetadataFileService>;
  mockSourceMetadataFileService.getStats.mockResolvedValue({ broadcasters: 100, watchers: 10 });
  mockSourceMetadataFileService.getAvailableConcurrency.mockReturnValue(2);
  mockSourceMetadataFileService.getSourceMetadataFile.mockResolvedValue(null);
  const mockSourcesClient = {
    search: jest.fn().mockImplementation(async function* () {
      yield candidateItem(mockSource1);
      yield summaryItem;
    }),
    torrentFile: jest.fn().mockResolvedValue(null),
    isReady: jest.fn().mockReturnValue(true),
  };
  mockMovieRepository.findMoviesPendingSourceSearch.mockResolvedValue([mockMovie]);
  mockMovieRepository.findById.mockResolvedValue(mockMovie);
  mockMovieRepository.recordSourceSearch.mockResolvedValue(undefined);
  mockMovieRepository.markSourceSearchAttempt.mockResolvedValue(undefined);
  mockMovieRepository.updateMovieTrailerIfDoesntExists.mockResolvedValue(undefined);
  mockContentSourceRepository.findByMovieId.mockResolvedValue([
    mockContentSource1,
    mockContentSource2,
  ]);
  mockContentSourceRepository.upsertForMovie.mockResolvedValue([
    mockContentSource1,
    mockContentSource2,
  ]);
  mockContentSourceRepository.findSourceThatNeedsStatsUpdate.mockResolvedValue([]);
  mockContentSourceRepository.getNextSourcesToProcess.mockResolvedValue([]);
  mockDatabase.getMovieRepository.mockReturnValue(mockMovieRepository);
  mockDatabase.getContentSourceRepository.mockReturnValue(mockContentSourceRepository);
  Object.assign(mockDatabase, {
    getEpisodeSourceRepository: jest
      .fn()
      .mockReturnValue({ findByEpisodeId: jest.fn().mockResolvedValue([]) }),
  });
  const service = new SourceService({
    db: mockDatabase,
    peers: mockPeers,
    sourcesClient: mockSourcesClient as never,
    magnetService: mockSourceMetadataFileService,
    config: mockConfigService,
    ...sourceServiceDependencies(),
  });
  return {
    service,
    mockMovie,
    mockSource1,
    mockSource2,
    mockContentSource1,
    mockContentSource2,
    mockMovieRepository,
    mockContentSourceRepository,
    mockDatabase,
    mockConfigService,
    mockPeers,
    mockSourcesClient,
    mockRequestService,
    mockSourceMetadataFileService,
  };
};
const createServiceWithUnprotectedPeers = () => {
  const mocks = setupTest();
  mocks.mockPeers.getStatus.mockReturnValue({ status: 'ready', vpn: 'unprotected' });
  const service = new SourceService({
    db: mocks.mockDatabase,
    peers: mocks.mockPeers,
    sourcesClient: mocks.mockSourcesClient as never,
    magnetService: mocks.mockSourceMetadataFileService,
    config: mocks.mockConfigService,
    ...sourceServiceDependencies(),
  });
  return { ...mocks, service };
};
const createMockSourceForStats = (overrides: Partial<ContentSource> = {}) =>
  createMockContentSource({
    file: Buffer.from('mock file'),
    lastStatsCheck: new Date(Date.now() - 7 * 60 * 60_000),
    nextStatsCheckAt: new Date(Date.now() - 1000),
    ...overrides,
  });

describe('SourceService', () => {
  beforeAll(() => configureFakerSeed());
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  describe('search in a language', () => {
    it('asks every provider by the title in that language, without recording it as the title search', async () => {
      jest.useRealTimers();
      const mocks = setupTest();
      const titlesFor = jest.fn().mockResolvedValue(['Projektas „Hail Mary“']);
      const service = new SourceService({
        db: mocks.mockDatabase,
        peers: mocks.mockPeers,
        sourcesClient: mocks.mockSourcesClient as never,
        magnetService: mocks.mockSourceMetadataFileService,
        config: mocks.mockConfigService,
        searchTitles: { titlesFor },
        ...sourceServiceDependencies(),
      });
      mocks.mockMovieRepository.findById.mockResolvedValue({
        ...mocks.mockMovie,
        contentDirectoriesSearched: ['indexer-a'],
      });

      const sources = await service.searchMovieSourcesInLanguage(mocks.mockMovie.id, 'lt');

      expect(titlesFor).toHaveBeenCalledWith(
        'movie',
        mocks.mockMovie.mediaId,
        mocks.mockMovie.title,
        ['lt']
      );
      expect(mocks.mockSourcesClient.search).toHaveBeenCalledWith(
        expect.objectContaining({
          language: 'lt',
          skipProviders: [],
          media: expect.objectContaining({ localizedTitles: ['Projektas „Hail Mary“'] }),
        }),
        expect.anything()
      );
      expect(mocks.mockMovieRepository.recordSourceSearch).not.toHaveBeenCalled();
      expect(sources).toEqual([mocks.mockContentSource1, mocks.mockContentSource2]);
    });

    it('searches English as the exhaustive title search, from every provider', async () => {
      jest.useRealTimers();
      const { service, mockMovie, mockSourcesClient } = setupTest();
      await service.searchMovieSourcesInLanguage(mockMovie.id, 'en');
      const request = mockSourcesClient.search.mock.calls[0][0];
      expect(request.language).toBeUndefined();
      expect(request.skipProviders).toEqual([]);
      expect(request.exhaustive).toBe(true);
    });
  });

  describe('provider language stats', () => {
    const withStats = (plan: { preferProviders: string[]; exhaustive: boolean }) => {
      const mocks = setupTest();
      const providerStats = {
        planEpisode: jest.fn().mockResolvedValue(plan),
        planMovie: jest.fn().mockResolvedValue(plan),
        addSourceProviders: jest.fn().mockResolvedValue(undefined),
        addUnitSourceProviders: jest.fn().mockResolvedValue(undefined),
        recordEpisodeSearch: jest.fn().mockResolvedValue(undefined),
        recordMovieSearch: jest.fn().mockResolvedValue(undefined),
      };
      const service = new SourceService({
        db: mocks.mockDatabase,
        peers: mocks.mockPeers,
        sourcesClient: mocks.mockSourcesClient as never,
        magnetService: mocks.mockSourceMetadataFileService,
        config: mocks.mockConfigService,
        providerStats: providerStats as never,
        ...sourceServiceDependencies(),
      });
      mocks.mockSourcesClient.search.mockImplementation(async function* () {
        const item = candidateItem(mocks.mockSource1);
        if (item.type === 'candidate') item.candidate.providers = ['torrentio', 'nyaa'];
        yield item;
        yield { ...summaryItem, providersSearched: ['torrentio', 'nyaa'], category: 'anime' };
      });
      return { ...mocks, service, providerStats };
    };

    it("asks an episode's best providers first, and records what the search found", async () => {
      const { service, providerStats, mockSourcesClient, mockContentSourceRepository } = withStats({
        preferProviders: ['torrentio', 'nyaa'],
        exhaustive: false,
      });
      const stored = createMockContentSource({ id: 41 });
      mockContentSourceRepository.upsertByHash.mockResolvedValue(stored);

      await (
        service as never as { getTVReleases: (...args: unknown[]) => Promise<unknown> }
      ).getTVReleases({
        showImdbId: 'tt43691408',
        showTmdbId: 321518,
        seasonNumber: 1,
        episodeNumber: 18,
        catalogSeasonNumber: 2,
        catalogEpisodeNumber: 6,
        episodeId: 7,
        audioLanguage: 'en',
      });

      expect(providerStats.planEpisode).toHaveBeenCalledWith(321518, 'en');
      const request = mockSourcesClient.search.mock.calls[0][0];
      expect(request.preferProviders).toEqual(['torrentio', 'nyaa']);
      expect(request.exhaustive).toBeUndefined();
      expect(providerStats.addSourceProviders).toHaveBeenCalledWith(41, ['torrentio', 'nyaa']);
      expect(providerStats.addUnitSourceProviders).toHaveBeenCalledWith('e:7', 41, [
        'torrentio',
        'nyaa',
      ]);
      expect(providerStats.recordEpisodeSearch).toHaveBeenCalledWith({
        episodeId: 7,
        showTmdbId: 321518,
        seasonNumber: 2,
        episodeNumber: 6,
        providerIds: ['torrentio', 'nyaa'],
        category: 'anime',
      });
    });

    it('records the providers that answered when an episode search stops at its time limit', async () => {
      const {
        service,
        providerStats,
        mockSourcesClient,
        mockContentSourceRepository,
        mockSource1,
      } = withStats({ preferProviders: [], exhaustive: true });
      mockContentSourceRepository.upsertByHash.mockResolvedValue(
        createMockContentSource({ id: 41 })
      );
      const limit = new AbortController();
      const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(limit.signal);
      mockSourcesClient.search.mockImplementation(async function* () {
        const item = candidateItem(mockSource1);
        if (item.type === 'candidate') item.candidate.providers = ['nyaa'];
        yield item;
        // The slow providers are still searching when the limit comes: no summary.
        limit.abort(new DOMException('Timed out', 'TimeoutError'));
        throw limit.signal.reason;
      });

      try {
        await (
          service as never as { getTVReleases: (...args: unknown[]) => Promise<unknown> }
        ).getTVReleases({
          showImdbId: 'tt1',
          showTmdbId: 1,
          seasonNumber: 1,
          episodeNumber: 6,
          episodeId: 12,
        });
      } finally {
        timeout.mockRestore();
      }

      expect(providerStats.recordEpisodeSearch).toHaveBeenCalledWith(
        expect.objectContaining({ episodeId: 12, providerIds: ['nyaa'] })
      );
    });

    it("keeps an episode's credit inferred for the providers its search could not credit", async () => {
      const { service, providerStats, mockContentSourceRepository } = withStats({
        preferProviders: [],
        exhaustive: false,
      });
      mockContentSourceRepository.upsertByHash.mockResolvedValue(
        createMockContentSource({ id: 41 })
      );
      providerStats.addUnitSourceProviders.mockRejectedValue(new Error('database is locked'));

      await (
        service as never as { getTVReleases: (...args: unknown[]) => Promise<unknown> }
      ).getTVReleases({
        showImdbId: 'tt1',
        showTmdbId: 1,
        seasonNumber: 1,
        episodeNumber: 5,
        episodeId: 9,
      });

      expect(providerStats.recordEpisodeSearch).toHaveBeenCalledWith(
        expect.objectContaining({ episodeId: 9, unattributed: ['torrentio', 'nyaa'] })
      );
    });

    it("searches a show's first episode exhaustively, and a language search by its language", async () => {
      const { service, providerStats, mockSourcesClient, mockContentSourceRepository } = withStats({
        preferProviders: [],
        exhaustive: true,
      });
      mockContentSourceRepository.upsertByHash.mockResolvedValue(createMockContentSource());
      const getTVReleases = (
        service as never as {
          getTVReleases: (...args: unknown[]) => Promise<unknown>;
        }
      ).getTVReleases.bind(service);

      await getTVReleases({ showImdbId: 'tt1', showTmdbId: 1, seasonNumber: 1, episodeNumber: 1 });
      expect(mockSourcesClient.search.mock.calls[0][0]).toMatchObject({ exhaustive: true });
      expect(mockSourcesClient.search.mock.calls[0][0].preferProviders).toBeUndefined();

      await getTVReleases(
        {
          showImdbId: 'tt1',
          showTmdbId: 1,
          seasonNumber: 1,
          episodeNumber: 2,
          audioLanguage: 'en',
        },
        'it'
      );
      // The language asked for wins over the viewer's; a language search asks everyone anyway
      expect(providerStats.planEpisode).toHaveBeenLastCalledWith(1, 'it');
      const request = mockSourcesClient.search.mock.calls[1][0];
      expect(request.language).toBe('it');
      expect(request.exhaustive).toBeUndefined();
    });

    it("searches an episode again in another audio language's provider order", async () => {
      const { service, providerStats, mockSourcesClient, mockContentSourceRepository } = withStats({
        preferProviders: [],
        exhaustive: false,
      });
      mockContentSourceRepository.upsertByHash.mockResolvedValue(createMockContentSource());
      const getTVReleases = (
        service as never as {
          getTVReleases: (...args: unknown[]) => Promise<unknown>;
        }
      ).getTVReleases.bind(service);
      const episode = { showImdbId: 'tt1', showTmdbId: 1, seasonNumber: 1, episodeNumber: 4 };

      await getTVReleases({ ...episode, audioLanguage: 'en' });
      await getTVReleases({ ...episode, audioLanguage: 'en' });
      await getTVReleases({ ...episode, audioLanguage: 'it' });

      expect(mockSourcesClient.search).toHaveBeenCalledTimes(2);
      expect(providerStats.planEpisode.mock.calls).toEqual([
        [1, 'en'],
        [1, 'it'],
      ]);
    });

    it('searches an episode again when the server transport ceiling changes', async () => {
      const { service, mockSourcesClient, mockContentSourceRepository, mockConfigService } =
        withStats({
          preferProviders: [],
          exhaustive: false,
        });
      let ceiling = 'http-only';
      mockConfigService.get.mockImplementation(((key: string) =>
        key === 'SOURCE_ALLOWED_TRANSPORTS' ? ceiling : undefined) as never);
      mockContentSourceRepository.upsertByHash.mockResolvedValue(createMockContentSource());
      const getTVReleases = (
        service as never as {
          getTVReleases: (...args: unknown[]) => Promise<unknown>;
        }
      ).getTVReleases.bind(service);
      const episode = { showImdbId: 'tt1', showTmdbId: 1, seasonNumber: 1, episodeNumber: 4 };

      await getTVReleases({ ...episode });
      await getTVReleases({ ...episode });
      ceiling = 'torrent-only';
      await getTVReleases({ ...episode });

      expect(mockSourcesClient.search).toHaveBeenCalledTimes(2);
      expect(mockSourcesClient.search.mock.calls[0][0].transport).toBe('http');
      expect(mockSourcesClient.search.mock.calls[1][0].transport).toBe('torrent');
    });

    it("asks a movie's best providers first, and credits each stored source", async () => {
      const { service, providerStats, mockSourcesClient, mockContentSourceRepository, mockMovie } =
        withStats({ preferProviders: ['ilcorsaronero'], exhaustive: false });
      const stored = createMockContentSource({ id: 52, hash: '' });
      mockContentSourceRepository.findByMovieId.mockResolvedValue([]);
      mockContentSourceRepository.upsertForMovie.mockImplementation(async (_movieId, rows) =>
        rows.map(row => ({ ...stored, hash: row.hash }) as ContentSource)
      );

      await service.getSourcesForMovieWithOnDemandSearch(
        { ...mockMovie, contentDirectoriesSearched: [] },
        5_000,
        'it'
      );
      // Provider credit finishes in the background after the first batch is readable.
      await jest.advanceTimersByTimeAsync(0);

      expect(providerStats.planMovie).toHaveBeenCalledWith('it');
      expect(mockSourcesClient.search.mock.calls[0][0].audioLanguage).toBe('it');
      expect(mockSourcesClient.search.mock.calls[0][0].preferProviders).toEqual(['ilcorsaronero']);
      expect(providerStats.addSourceProviders).toHaveBeenCalledWith(52, ['torrentio', 'nyaa']);
      expect(providerStats.addUnitSourceProviders).toHaveBeenCalledWith(`m:${mockMovie.id}`, 52, [
        'torrentio',
        'nyaa',
      ]);
      expect(providerStats.recordMovieSearch).toHaveBeenCalledWith({
        movieId: mockMovie.id,
        providerIds: ['torrentio', 'nyaa'],
        category: 'anime',
      });
    });

    it('answers with the releases found so far after 20 s, and links the late ones after', async () => {
      jest.useFakeTimers();
      try {
        const { service, mockSourcesClient, mockContentSourceRepository, mockSource2 } = withStats({
          preferProviders: [],
          exhaustive: true,
        });
        const early = createMockContentSource({ id: 61 });
        const lateSource = createMockContentSource({ id: 62 });
        mockContentSourceRepository.upsertByHash
          .mockResolvedValueOnce(early)
          .mockResolvedValueOnce(lateSource);
        let finish!: () => void;
        const slowProvider = new Promise<void>(resolve => {
          finish = resolve;
        });
        mockSourcesClient.search.mockImplementation(async function* () {
          yield candidateItem();
          await slowProvider;
          yield candidateItem(mockSource2);
          yield summaryItem;
        });
        const late = jest.fn();

        const answer = (
          service as never as {
            getTVReleases: (...args: unknown[]) => Promise<Array<{ source: { id: number } }>>;
          }
        ).getTVReleases(
          { showImdbId: 'tt1', showTmdbId: 1, seasonNumber: 1, episodeNumber: 7 },
          undefined,
          late
        );
        await jest.advanceTimersByTimeAsync(20_000);
        expect((await answer).map(release => release.source.id)).toEqual([61]);
        expect(late).not.toHaveBeenCalled();

        finish();
        await jest.advanceTimersByTimeAsync(0);
        expect(late).toHaveBeenCalledTimes(1);
        expect(
          late.mock.calls[0][0].map((release: { source: { id: number } }) => release.source.id)
        ).toEqual([61, 62]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('links what a search found before failing after its caller stopped waiting', async () => {
      jest.useFakeTimers();
      try {
        const { service, mockSourcesClient, mockContentSourceRepository } = withStats({
          preferProviders: [],
          exhaustive: true,
        });
        mockContentSourceRepository.upsertByHash.mockResolvedValueOnce(
          createMockContentSource({ id: 61 })
        );
        let fail!: () => void;
        const brokenProvider = new Promise<void>((_resolve, reject) => {
          fail = () => reject(new Error('sources service went away'));
        });
        mockSourcesClient.search.mockImplementation(async function* () {
          yield candidateItem();
          await brokenProvider;
        });
        const late = jest.fn();

        const answer = (
          service as never as {
            getTVReleases: (...args: unknown[]) => Promise<Array<{ source: { id: number } }>>;
          }
        ).getTVReleases(
          { showImdbId: 'tt1', showTmdbId: 1, seasonNumber: 1, episodeNumber: 8 },
          undefined,
          late
        );
        await jest.advanceTimersByTimeAsync(20_000);
        expect((await answer).map(release => release.source.id)).toEqual([61]);

        fail();
        await jest.advanceTimersByTimeAsync(0);
        expect(late).toHaveBeenCalledTimes(1);
        expect(
          late.mock.calls[0][0].map((release: { source: { id: number } }) => release.source.id)
        ).toEqual([61]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('links nothing late once the service stops, even from a search that finished', async () => {
      jest.useFakeTimers();
      try {
        const { service, mockSourcesClient, mockContentSourceRepository } = withStats({
          preferProviders: [],
          exhaustive: true,
        });
        mockContentSourceRepository.upsertByHash.mockResolvedValue(
          createMockContentSource({ id: 61 })
        );
        let finish!: () => void;
        const slowProvider = new Promise<void>(resolve => (finish = resolve));
        mockSourcesClient.search.mockImplementation(async function* () {
          yield candidateItem();
          await slowProvider;
        });
        const late = jest.fn();

        const answer = (
          service as never as {
            getTVReleases: (...args: unknown[]) => Promise<unknown[]>;
          }
        ).getTVReleases(
          { showImdbId: 'tt1', showTmdbId: 1, seasonNumber: 1, episodeNumber: 9 },
          undefined,
          late
        );
        await jest.advanceTimersByTimeAsync(20_000);
        await answer;

        finish();
        service.stop();
        await jest.advanceTimersByTimeAsync(0);
        expect(late).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it("searches a movie in a joining caller's own audio language", async () => {
      const { service, providerStats, mockSourcesClient, mockContentSourceRepository, mockMovie } =
        withStats({ preferProviders: [], exhaustive: false });
      mockContentSourceRepository.findByMovieId.mockResolvedValue([]);
      mockContentSourceRepository.upsertForMovie.mockResolvedValue([]);
      let finish!: () => void;
      const slowProvider = new Promise<void>(resolve => (finish = resolve));
      mockSourcesClient.search.mockImplementation(async function* () {
        await slowProvider;
      });
      const movie = { ...mockMovie, contentDirectoriesSearched: [] };

      const italian = service.getSourcesForMovieWithOnDemandSearch(movie, 50, 'it');
      const english = service.getSourcesForMovieWithOnDemandSearch(movie, 50, 'en');
      const anyLanguage = service.getSourcesForMovieWithOnDemandSearch(movie, 50);
      const again = service.getSourcesForMovieWithOnDemandSearch(movie, 50, 'en');
      await jest.advanceTimersByTimeAsync(50);
      await Promise.all([italian, english, anyLanguage, again]);
      await jest.advanceTimersByTimeAsync(1_000);

      // One search per language; a caller with none joins the one under way.
      expect(providerStats.planMovie.mock.calls.map(call => call[0])).toEqual(['it', 'en']);
      expect(mockSourcesClient.search).toHaveBeenCalledTimes(2);
      finish();
    });

    it('searches as before when the stats cannot be read', async () => {
      const { service, providerStats, mockSourcesClient, mockContentSourceRepository } = withStats({
        preferProviders: [],
        exhaustive: false,
      });
      providerStats.planEpisode.mockRejectedValue(new Error('database is locked'));
      providerStats.addSourceProviders.mockRejectedValue(new Error('database is locked'));
      mockContentSourceRepository.upsertByHash.mockResolvedValue(createMockContentSource());

      const releases = await (
        service as never as { getTVReleases: (...args: unknown[]) => Promise<unknown[]> }
      ).getTVReleases({ showImdbId: 'tt1', showTmdbId: 1, seasonNumber: 1, episodeNumber: 3 });

      expect(releases).toHaveLength(1);
      const request = mockSourcesClient.search.mock.calls[0][0];
      expect(request.preferProviders).toBeUndefined();
      expect(request.exhaustive).toBeUndefined();
    });
  });

  it('judges an http source by its file name, and leaves one without it unjudged', async () => {
    const mocks = setupTest();
    const availability = { recordFiles: jest.fn().mockResolvedValue(true) };
    const service = new SourceService({
      db: mocks.mockDatabase,
      peers: mocks.mockPeers,
      sourcesClient: mocks.mockSourcesClient as never,
      magnetService: mocks.mockSourceMetadataFileService,
      config: mocks.mockConfigService,
      ...sourceServiceDependencies(),
      availability: availability as never,
    });
    const http = createMockContentSource({
      id: 31,
      transport: 'http',
      filename: 'Show S01E02.ts',
      url: 'sealed',
      size: 0,
      hasVideo: null,
      file: undefined,
    });
    mocks.mockContentSourceRepository.findById.mockResolvedValue(http);
    expect(await service.verifySource(31)).toBe(true);
    expect(availability.recordFiles).toHaveBeenCalledWith(31, [
      { path: 'Show S01E02.ts', length: 1 },
    ]);

    mocks.mockContentSourceRepository.findById.mockResolvedValue({ ...http, filename: undefined });
    expect(await service.verifySource(31)).toBeNull();
    expect(availability.recordFiles).toHaveBeenCalledTimes(1);
  });

  describe('episode availability', () => {
    const now = Date.parse('2026-10-19T12:00:00Z');

    it.each([undefined, null, '', 'unknown', '2026-10-18', '2026-10-19T12:00:00Z'])(
      'allows available or unknown air dates: %s',
      airDate => {
        const { service } = setupTest();
        expect(service.isEpisodeWithinLeakTolerance(airDate, now)).toBe(true);
      }
    );

    it('allows the configured boundary but rejects dates beyond it', () => {
      const { service, mockConfigService } = setupTest();
      mockConfigService.get.mockReturnValue((2 * 24 * 60 * 60 * 1000) as never);
      expect(service.isEpisodeWithinLeakTolerance('2026-10-21T12:00:00Z', now)).toBe(true);
      expect(service.isEpisodeWithinLeakTolerance('2026-10-21T12:00:00.001Z', now)).toBe(false);
    });

    it('skips episode source lookup before the availability window', async () => {
      const { service, mockDatabase } = setupTest();
      const findByEpisodeId = mockDatabase.getEpisodeSourceRepository().findByEpisodeId;
      expect(
        await service.getSourcesForEpisodeWithOnDemandSearch({
          episodeId: 1,
          showImdbId: 'tt1234567',
          seasonNumber: 1,
          episodeNumber: 1,
          airDate: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        })
      ).toEqual([]);
      expect(findByEpisodeId).not.toHaveBeenCalled();
    });
  });

  it('returns a cached movie immediately, sharing a background refresh per language and storing late results', async () => {
    const {
      service,
      mockMovie,
      mockSourcesClient,
      mockContentSourceRepository,
      mockMovieRepository,
    } = setupTest();
    const gate = Promise.withResolvers<void>();
    mockSourcesClient.search.mockImplementation(async function* () {
      await gate.promise;
      yield candidateItem();
      yield summaryItem;
    });
    const movie = { ...mockMovie, contentDirectoriesSearched: ['indexer-a'] };
    const lookup = (language: string) =>
      service.getSourcesForMovieWithOnDemandSearch(movie, 3000, language);
    expect(await lookup('it')).toHaveLength(2);
    await lookup('it');
    await lookup('fr');
    await jest.advanceTimersByTimeAsync(0);
    expect(mockSourcesClient.search.mock.calls.map(([r]) => r.audioLanguage)).toEqual(['it', 'fr']);
    expect(mockSourcesClient.search.mock.calls[0][0]).toMatchObject({ supplemental: true });
    expect(mockContentSourceRepository.upsertForMovie).not.toHaveBeenCalled();
    gate.resolve();
    await jest.advanceTimersByTimeAsync(0);
    expect(mockContentSourceRepository.upsertForMovie).toHaveBeenCalledTimes(2);
    expect(mockMovieRepository.recordSourceSearch).not.toHaveBeenCalled();
  });

  it('checks audio coverage for cached episodes without waiting for remote results or searching local-only requests', async () => {
    const { service, mockDatabase, mockSourcesClient, mockContentSource1 } = setupTest();
    const gate = Promise.withResolvers<void>();
    mockSourcesClient.search.mockImplementation(async function* () {
      await gate.promise;
      yield summaryItem;
    });
    const match = { source: mockContentSource1, matchKind: 'single', videoFilePath: 'episode.mkv' };
    (mockDatabase.getEpisodeSourceRepository().findByEpisodeId as jest.Mock).mockResolvedValue([
      match,
    ]);
    const episode = {
      episodeId: 77,
      showTmdbId: 23,
      showImdbId: 'tt1234567',
      seasonNumber: 1,
      episodeNumber: 3,
      audioLanguage: 'it',
    };
    await service.getSourcesForEpisodeWithOnDemandSearch({ ...episode, localOnly: true });
    expect(mockSourcesClient.search).not.toHaveBeenCalled();
    expect(await service.getSourcesForEpisodeWithOnDemandSearch(episode)).toEqual([match]);
    await service.getSourcesForEpisodeWithOnDemandSearch(episode);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockSourcesClient.search).toHaveBeenCalledTimes(1);
    expect(mockSourcesClient.search.mock.calls[0][0]).toMatchObject({
      audioLanguage: 'it',
      supplemental: true,
      episode: 3,
    });
    gate.resolve();
    await jest.advanceTimersByTimeAsync(0);
  });

  it('refreshes for preferred HTTP without requiring an audio choice and respects the transport ceiling', async () => {
    const { service, mockMovie, mockConfigService, mockSourcesClient } = setupTest();
    let ceiling = 'all';
    mockConfigService.get.mockImplementation(((key: string) =>
      key === 'SOURCE_PREFER_HTTP'
        ? true
        : key === 'SOURCE_ALLOWED_TRANSPORTS'
          ? ceiling
          : undefined) as never);
    await service.getSourcesForMovieWithOnDemandSearch({
      ...mockMovie,
      contentDirectoriesSearched: [],
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(mockSourcesClient.search.mock.calls[0][0]).toMatchObject({
      supplemental: true,
      preferHttp: true,
    });
    ceiling = 'torrent-only';
    expect(service.preferHttp()).toBe(false);
  });

  describe('admin transport ceiling', () => {
    const withCeiling = (ceiling: string) => {
      const mocks = setupTest();
      mocks.mockConfigService.get.mockImplementation(((key: string) =>
        key === 'SOURCE_ALLOWED_TRANSPORTS' ? ceiling : undefined) as never);
      return mocks;
    };
    const httpStored = () => createMockContentSource({ id: 71, transport: 'http' });
    const torrentStored = () => createMockContentSource({ id: 72 });

    it('http-only ceiling: the on-demand search asks http and stored torrents are not offered', async () => {
      const { service, mockMovie, mockSourcesClient, mockContentSourceRepository } =
        withCeiling('http-only');
      const httpSource = httpStored();
      const torrentSource = torrentStored();
      mockContentSourceRepository.findByMovieId
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValue([httpSource, torrentSource]);

      const sources = await service.getSourcesForMovieWithOnDemandSearch(
        { ...mockMovie, contentDirectoriesSearched: [] },
        5_000
      );

      expect(mockSourcesClient.search.mock.calls[0][0].transport).toBe('http');
      expect(sources).toEqual([httpSource]);
    });

    it('http-only ceiling: a background movie search asks http', async () => {
      const { service, mockSourcesClient } = withCeiling('http-only');

      await service.searchSourcesForMovies();

      expect(mockSourcesClient.search.mock.calls[0][0].transport).toBe('http');
      expect(mockSourcesClient.search.mock.calls[0][0].purpose).toBe('background');
    });

    it('torrent-only ceiling: searches and offers torrent only', async () => {
      const { service, mockMovie, mockSourcesClient, mockContentSourceRepository } =
        withCeiling('torrent-only');
      const httpSource = httpStored();
      const torrentSource = torrentStored();
      mockContentSourceRepository.findByMovieId
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValue([httpSource, torrentSource]);

      const sources = await service.getSourcesForMovieWithOnDemandSearch(
        { ...mockMovie, contentDirectoriesSearched: [] },
        5_000
      );

      expect(mockSourcesClient.search.mock.calls[0][0].transport).toBe('torrent');
      expect(sources).toEqual([torrentSource]);
    });

    it("ceiling 'all': both transports are offered and a background search asks for both", async () => {
      const { service, mockMovie, mockSourcesClient, mockContentSourceRepository } =
        withCeiling('all');
      const httpSource = httpStored();
      const torrentSource = torrentStored();
      mockContentSourceRepository.findByMovieId.mockResolvedValue([httpSource, torrentSource]);

      expect(await service.getSourcesForMovie(mockMovie.id)).toEqual([httpSource, torrentSource]);

      await service.searchSourcesForMovies();
      expect(mockSourcesClient.search.mock.calls[0][0].transport).toBeUndefined();
    });

    it('exposes the ceiling-effective transport from the server setting alone', () => {
      const httpOnly = withCeiling('http-only').service;
      expect(httpOnly.effectiveTransport()).toBe('http');

      const torrentOnly = withCeiling('torrent-only').service;
      expect(torrentOnly.effectiveTransport()).toBe('torrent');

      const unset = setupTest().service;
      expect(unset.effectiveTransport()).toBeUndefined();
      expect(withCeiling('all').service.effectiveTransport()).toBeUndefined();
    });

    it('http-only ceiling: an episode search asks http and stored torrent associations are not offered', async () => {
      const { service, mockSourcesClient, mockContentSourceRepository, mockDatabase } =
        withCeiling('http-only');
      const association = {
        episodeId: 5,
        sourceId: 11,
        matchKind: 'single',
        source: { id: 11, transport: 'torrent', broadcasters: 0, languages: [], hasVideo: true },
      };
      const episodeSources = mockDatabase.getEpisodeSourceRepository() as never as {
        findByEpisodeId: jest.Mock;
        associate: jest.Mock;
      };
      episodeSources.findByEpisodeId
        .mockResolvedValueOnce([association])
        .mockResolvedValue([association]);
      episodeSources.associate = jest.fn().mockResolvedValue(undefined);
      mockContentSourceRepository.upsertByHash.mockResolvedValue(
        createMockContentSource({ id: 11 })
      );

      const offered = await service.getSourcesForEpisodeWithOnDemandSearch({
        episodeId: 5,
        showImdbId: 'tt1234567',
        seasonNumber: 1,
        episodeNumber: 8,
        airDate: '2020-01-01',
      });

      expect(mockSourcesClient.search.mock.calls[0][0].transport).toBe('http');
      expect(offered).toEqual([]);
    });

    it('shares in-flight metadata between preload and Watch and releases it after completion', async () => {
      const { service, mockContentSourceRepository } = withCeiling('all');
      const known = { ...torrentStored(), file: Buffer.from('cached') };
      mockContentSourceRepository.findById.mockResolvedValue(known);
      const both = await Promise.all([
        service.processSourceMetadata(72),
        service.processSourceMetadata(72),
      ]);
      expect(both).toEqual([known, known]);
      expect(mockContentSourceRepository.findById).toHaveBeenCalledTimes(1);
      await service.processSourceMetadata(72);
      expect(mockContentSourceRepository.findById).toHaveBeenCalledTimes(2);
    });

    it('http-only ceiling: torrent stats scrapes and metadata fetches never run', async () => {
      const {
        service,
        mockContentSourceRepository,
        mockSourceMetadataFileService,
        mockSourcesClient,
      } = withCeiling('http-only');
      mockContentSourceRepository.findById.mockResolvedValue({
        ...torrentStored(),
        hasVideo: null,
        file: undefined,
        magnetLink: 'magnet:?xt=urn:btih:abc',
      });

      await service.processSourceStats(72);
      expect(mockSourceMetadataFileService.getStats).not.toHaveBeenCalled();

      await service.processSourceMetadata(72);
      expect(mockSourcesClient.torrentFile).not.toHaveBeenCalled();
      expect(mockSourceMetadataFileService.getSourceMetadataFile).not.toHaveBeenCalled();
    });

    it('http-only ceiling: a torrent source is not verified from peers, an http one still is by name', async () => {
      const mocks = withCeiling('http-only');
      const availability = { recordFiles: jest.fn().mockResolvedValue(true) };
      const service = new SourceService({
        db: mocks.mockDatabase,
        peers: mocks.mockPeers,
        sourcesClient: mocks.mockSourcesClient as never,
        magnetService: mocks.mockSourceMetadataFileService,
        config: mocks.mockConfigService,
        ...sourceServiceDependencies(),
        availability: availability as never,
      });
      mocks.mockContentSourceRepository.findById.mockResolvedValue({
        ...torrentStored(),
        hasVideo: null,
        file: undefined,
        magnetLink: 'magnet:?xt=urn:btih:abc',
      });
      expect(await service.verifySource(72)).toBeNull();
      expect(
        mocks.mockSourceMetadataFileService.getPlaybackTorrentMetadataFile
      ).not.toHaveBeenCalled();

      mocks.mockContentSourceRepository.findById.mockResolvedValue({
        ...httpStored(),
        filename: 'Show S01E02.ts',
        url: 'sealed',
        size: 0,
        hasVideo: null,
      });
      expect(await service.verifySource(71)).toBe(true);
      expect(availability.recordFiles).toHaveBeenCalledTimes(1);
    });

    it('http-only ceiling: metadata and stats jobs are not seeded', async () => {
      const { service, mockContentSourceRepository } = withCeiling('http-only');

      await service.seedSourceMetadataJobs();
      expect(mockContentSourceRepository.getNextSourcesToProcess).not.toHaveBeenCalled();

      await service.seedSourceStatsJobs();
      expect(mockContentSourceRepository.findSourceThatNeedsStatsUpdate).not.toHaveBeenCalled();
    });
  });

  describe('new episode notifications', () => {
    const setupEpisodeTest = (hasVideo: boolean | null) => {
      const mocks = setupTest();
      const association = {
        episodeId: 5,
        sourceId: 11,
        matchKind: 'single',
        source: { id: 11, hasVideo },
      };
      const episodeSources = {
        findByEpisodeId: jest.fn().mockResolvedValueOnce([]).mockResolvedValue([association]),
        associate: jest.fn(),
      };
      Object.assign(mocks.mockDatabase, {
        getEpisodeSourceRepository: jest.fn().mockReturnValue(episodeSources),
      });
      const notifications = { episodeAvailable: jest.fn() };
      const backgroundJobs = { bulkBestEffort: jest.fn(), enqueueBestEffort: jest.fn() };
      const service = new SourceService({
        db: mocks.mockDatabase,
        peers: mocks.mockPeers,
        sourcesClient: mocks.mockSourcesClient as never,
        magnetService: mocks.mockSourceMetadataFileService,
        config: mocks.mockConfigService,
        backgroundJobs: backgroundJobs as never,
        notifications: notifications as never,
        availability: createSourceServiceDependencies().availability as never,
      });
      const releases = jest.spyOn(service as never, 'getTVReleases').mockResolvedValue([
        {
          metadata: { season: 1, episode: 8, files: ['Show.S01E08.mkv'] },
          source: { id: 11, hasVideo },
        },
      ] as never);
      const search = (
        numbers: Partial<
          Parameters<SourceService['getSourcesForEpisodeWithOnDemandSearch']>[0]
        > = {}
      ) =>
        service.getSourcesForEpisodeWithOnDemandSearch({
          episodeId: 5,
          showMediaId: 9001,
          showTitle: 'Example Show',
          showImdbId: 'tt1234567',
          seasonNumber: 1,
          episodeNumber: 8,
          airDate: '2020-01-01',
          ...numbers,
        });
      return { search, notifications, backgroundJobs, releases, episodeSources, ...mocks };
    };

    it('reuses stored single-file matches that have a live swarm', async () => {
      const { search, releases, episodeSources } = setupEpisodeTest(true);
      episodeSources.findByEpisodeId.mockReset().mockResolvedValue([
        {
          episodeId: 5,
          sourceId: 11,
          matchKind: 'single',
          source: { id: 11, broadcasters: 40, languages: [] },
        },
      ]);

      await search();

      expect(releases).not.toHaveBeenCalled();
    });

    it('searches again once for matches stored before their languages were recorded', async () => {
      const { search, releases, episodeSources } = setupEpisodeTest(true);
      episodeSources.findByEpisodeId.mockReset().mockResolvedValue([
        {
          episodeId: 5,
          sourceId: 11,
          matchKind: 'single',
          source: { id: 11, broadcasters: 40, languages: null },
        },
      ]);

      await search();
      await search();

      expect(releases).toHaveBeenCalledTimes(1);
    });

    it('skips weak swarm discovery only while the local file can play', async () => {
      const { search, releases, episodeSources } = setupEpisodeTest(true);
      const match = {
        episodeId: 5,
        sourceId: 11,
        matchKind: 'single',
        source: { id: 11, broadcasters: 0 },
      };
      episodeSources.findByEpisodeId.mockReset().mockResolvedValue([match]);
      expect(await search({ locallyPlayable: async () => true })).toEqual([match]);
      expect(releases).not.toHaveBeenCalled();
      await search({ locallyPlayable: async () => false });
      expect(releases).toHaveBeenCalledTimes(1);
    });

    it('searches again when every stored match is weak, at most every six hours', async () => {
      const { search, releases, episodeSources } = setupEpisodeTest(true);
      episodeSources.findByEpisodeId
        .mockReset()
        .mockResolvedValue([
          { episodeId: 5, sourceId: 11, matchKind: 'single', source: { id: 11, broadcasters: 4 } },
        ]);

      await search();
      await search();
      expect(releases).toHaveBeenCalledTimes(1);

      jest.setSystemTime(Date.now() + 6 * 60 * 60_000 + 1);
      await search();
      expect(releases).toHaveBeenCalledTimes(2);
    });

    it('announces an episode once a source matched to it is verified', async () => {
      const { search, notifications, backgroundJobs } = setupEpisodeTest(true);

      await search();

      expect(notifications.episodeAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ showMediaId: 9001, seasonNumber: 1, episodeNumber: 8 })
      );
      expect(backgroundJobs.bulkBestEffort).not.toHaveBeenCalled();
    });

    it('searches and matches an anime numbered by AniList entry with TMDB numbering', async () => {
      const { search, notifications, releases, episodeSources } = setupEpisodeTest(true);

      await search({
        seasonNumber: 2,
        episodeNumber: 1,
        providerSeasonNumber: 1,
        providerEpisodeNumber: 8,
      });

      expect(releases).toHaveBeenCalledWith(
        expect.objectContaining({ seasonNumber: 1, episodeNumber: 8 }),
        undefined,
        expect.any(Function)
      );
      expect(episodeSources.associate).toHaveBeenCalledWith(5, 11, 'Show.S01E08.mkv', 'single');
      // The announcement uses the numbering the app shows.
      expect(notifications.episodeAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ seasonNumber: 2, episodeNumber: 1 })
      );
    });

    it('looks up the files of both candidate releases at the same time', async () => {
      const { search, releases, mockSourcesClient, mockContentSourceRepository } =
        setupEpisodeTest(true);
      releases.mockResolvedValue([
        { metadata: { season: 1, episode: 8 }, source: { id: 21, hash: 'a'.repeat(40) } },
        { metadata: { season: 1, episode: 8 }, source: { id: 22, hash: 'b'.repeat(40) } },
      ] as never);
      mockContentSourceRepository.findById.mockResolvedValue(null);
      // Each lookup only finishes once both have started: one after another would hang.
      let open!: () => void;
      const bothStarted = new Promise<void>(resolve => (open = resolve));
      mockSourcesClient.torrentFile.mockImplementation(async () => {
        if (mockSourcesClient.torrentFile.mock.calls.length === 2) open();
        await bothStarted;
        return null;
      });

      await search();

      expect(mockSourcesClient.torrentFile).toHaveBeenCalledTimes(2);
    });

    it('waits for verification instead of announcing an unverified match', async () => {
      const { search, notifications, backgroundJobs } = setupEpisodeTest(null);

      await search();

      expect(notifications.episodeAvailable).not.toHaveBeenCalled();
      expect(backgroundJobs.bulkBestEffort).toHaveBeenCalledWith([
        expect.objectContaining({ type: 'source.verify', payload: { sourceId: 11 } }),
      ]);
    });

    it('never announces an episode whose only match is fake', async () => {
      const { search, notifications, backgroundJobs } = setupEpisodeTest(false);

      await search();

      expect(notifications.episodeAvailable).not.toHaveBeenCalled();
      expect(backgroundJobs.bulkBestEffort).not.toHaveBeenCalled();
    });
  });

  it('saves streamed candidates and summary even while media-load is not behind a VPN', async () => {
    const {
      service,
      mockMovie,
      mockMovieRepository,
      mockContentSourceRepository,
      mockSourcesClient,
    } = createServiceWithUnprotectedPeers();
    await service.searchSourcesForMovies();
    expect(mockSourcesClient.search).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'background',
        media: expect.objectContaining({ tmdbId: mockMovie.mediaId }),
      }),
      expect.any(AbortSignal)
    );
    expect(mockContentSourceRepository.upsertForMovie).toHaveBeenCalledWith(
      mockMovie.id,
      expect.arrayContaining([expect.objectContaining({ source: 'indexer-a' })])
    );
    expect(mockMovieRepository.recordSourceSearch).toHaveBeenCalledWith(
      mockMovie.id,
      ['indexer-a'],
      summaryItem.retryAfter,
      true
    );
  });

  it('keeps failure backoff when the service is unavailable', async () => {
    const { service, mockMovie, mockMovieRepository, mockSourcesClient } = setupTest();
    mockSourcesClient.search.mockImplementation(() => {
      throw new Error('Service not configured');
    });
    await service.searchSourcesForMovies();
    expect(mockMovieRepository.markSourceSearchAttempt).toHaveBeenCalledWith(mockMovie.id);
  });

  it('honors the summary retry date without consulting legacy directory state', async () => {
    const { service, mockMovie, mockSourcesClient } = setupTest();
    expect(await service.processSourceDiscovery(mockMovie.id)).toEqual({
      complete: true,
      sourceCount: 0,
    });
    expect(mockSourcesClient.search).not.toHaveBeenCalled();
  });

  it('passes the catalog ID and release year to interactive movie searches', async () => {
    const { service, mockMovie, mockSourcesClient, mockContentSourceRepository } = setupTest();
    const movie = { ...mockMovie, id: 7, mediaId: 9001, releaseDate: '2020-05-01' };
    mockContentSourceRepository.findByMovieId.mockResolvedValue([]);

    await service.getSourcesForMovieWithOnDemandSearch(movie);

    expect(mockSourcesClient.search).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: 'interactive',
        media: expect.objectContaining({ tmdbId: 9001, releaseDate: '2020-05-01', year: 2020 }),
      }),
      expect.any(AbortSignal)
    );
  });

  it.each(
    (['rejected', 'missing', 'remote', 'stored'] as const).flatMap(outcome =>
      [true, false].map(vpnConnected => ({ outcome, vpnConnected }))
    )
  )(
    'resolves TV metadata safely with Sources=$outcome and VPN=$vpnConnected',
    async ({ outcome, vpnConnected }) => {
      const {
        service,
        mockContentSource1,
        mockDatabase,
        mockContentSourceRepository,
        mockSourcesClient,
        mockSourceMetadataFileService,
      } = vpnConnected ? setupTest() : createServiceWithUnprotectedPeers();
      const torrentFile = Buffer.from('TV pack metadata');
      const source = {
        ...mockContentSource1,
        file: outcome === 'stored' ? torrentFile : undefined,
        magnetLink: 'magnet:?xt=urn:btih:' + mockContentSource1.hash,
      };
      const episodeSources = mockDatabase.getEpisodeSourceRepository();
      const associate = jest.fn().mockResolvedValue(undefined);
      Object.assign(episodeSources, { associate });
      jest
        .spyOn(service as never, 'getTVReleases')
        .mockResolvedValue([{ metadata: { season: 1, files: [] }, source }] as never);
      mockContentSourceRepository.findById.mockResolvedValue(source);
      if (outcome === 'rejected') {
        mockSourcesClient.torrentFile.mockRejectedValue(new Error('Sources unavailable'));
      } else {
        mockSourcesClient.torrentFile.mockResolvedValue(outcome === 'remote' ? torrentFile : null);
      }
      mockSourceMetadataFileService.getPlaybackTorrentMetadataFile.mockResolvedValue(torrentFile);
      (parseTorrent as unknown as jest.Mock).mockResolvedValue({
        infoHash: source.hash,
        files: [{ path: 'Show.S01E08.mkv' }],
      });

      await service.getSourcesForEpisodeWithOnDemandSearch({
        episodeId: 5,
        showImdbId: 'tt1234567',
        seasonNumber: 1,
        episodeNumber: 8,
        airDate: '2020-01-01',
      });

      const needsPeers = outcome === 'rejected' || outcome === 'missing';
      if (needsPeers && !vpnConnected) {
        expect(associate).not.toHaveBeenCalled();
      } else {
        expect(associate).toHaveBeenCalledWith(5, source.id, 'Show.S01E08.mkv', 'single');
      }
      if (needsPeers && vpnConnected) {
        expect(mockSourceMetadataFileService.getPlaybackTorrentMetadataFile).toHaveBeenCalledWith(
          source.magnetLink,
          source.hash
        );
      } else {
        expect(mockSourceMetadataFileService.getPlaybackTorrentMetadataFile).not.toHaveBeenCalled();
      }
      if (outcome === 'stored') expect(mockSourcesClient.torrentFile).not.toHaveBeenCalled();
    }
  );

  const genericPack = ['Pack/Video 1.mkv', 'Pack/Video 2.mkv', 'Pack/notes.txt'];
  it.each([
    ['the episode the addon chose', 1, genericPack, ['Pack/Video 2.mkv', 'single'], 8],
    ['another episode', 1, genericPack, null, 7],
    ['a file that is not a video', 2, genericPack, null, 8],
    ['a file named for another episode', 1, ['Pack/Video 1.mkv', 'Pack/Show.S01E05.mkv'], null, 8],
    [
      'a file holding two episodes, as a combined match',
      1,
      ['Pack/Video 1.mkv', 'Pack/Show.S01E08-09.mkv'],
      ['Pack/Show.S01E08-09.mkv', 'combined'],
      8,
    ],
  ] as const)(
    "uses a stream addon's file index for %s when pack file names do not number episodes",
    async (_case, index, paths, expected, episode: number) => {
      const { service, mockContentSource1, mockDatabase, mockContentSourceRepository } =
        setupTest();
      const torrentFile = Buffer.from('generic pack');
      const source = { ...mockContentSource1, file: torrentFile };
      const associate = jest.fn().mockResolvedValue(undefined);
      Object.assign(mockDatabase.getEpisodeSourceRepository(), { associate });
      const streamFile = { season: 1, episode, index };
      jest
        .spyOn(service as never, 'getTVReleases')
        .mockResolvedValue([
          { metadata: { season: 1, batch: true, files: [], streamFile }, source },
        ] as never);
      mockContentSourceRepository.findById.mockResolvedValue(source);
      (parseTorrent as unknown as jest.Mock).mockResolvedValue({
        infoHash: source.hash,
        files: paths.map(path => ({ path })),
      });

      await service.getSourcesForEpisodeWithOnDemandSearch({
        episodeId: 5,
        showImdbId: 'tt1234567',
        seasonNumber: 1,
        episodeNumber: 8,
        airDate: '2020-01-01',
      });

      if (expected) expect(associate).toHaveBeenCalledWith(5, source.id, ...expected);
      else expect(associate).not.toHaveBeenCalled();
    }
  );

  it('returns existing sources immediately', async () => {
    const { service, mockMovie, mockContentSource1, mockContentSource2, mockSourcesClient } =
      setupTest();
    expect(await service.getSourcesForMovieWithOnDemandSearch(mockMovie)).toEqual([
      mockContentSource1,
      mockContentSource2,
    ]);
    expect(mockSourcesClient.search).not.toHaveBeenCalled();
  });

  it('returns the first persisted batch before the deadline and continues draining', async () => {
    const {
      service,
      mockMovie,
      mockSourcesClient,
      mockContentSourceRepository,
      mockMovieRepository,
    } = setupTest();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    mockContentSourceRepository.findByMovieId.mockResolvedValueOnce([]);
    mockSourcesClient.search.mockImplementation(async function* () {
      yield candidateItem();
      await blocked;
      yield summaryItem;
    });
    const result = service.getSourcesForMovieWithOnDemandSearch(mockMovie, 500);
    await jest.advanceTimersByTimeAsync(250);
    expect(await Promise.race([result, Promise.resolve(null)])).toHaveLength(2);
    expect(mockContentSourceRepository.upsertForMovie).toHaveBeenCalledTimes(1);
    expect(service.isOnDemandSearchPending(mockMovie.id)).toBe(true);
    release();
    await jest.advanceTimersByTimeAsync(1);
    expect(mockMovieRepository.recordSourceSearch).toHaveBeenCalledTimes(1);
    expect(service.isOnDemandSearchPending(mockMovie.id)).toBe(false);
  });

  it('waits for a later batch when the caller cannot use the first', async () => {
    const { service, mockMovie, mockSourcesClient, mockContentSourceRepository } = setupTest();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    mockContentSourceRepository.findByMovieId.mockResolvedValueOnce([]);
    mockSourcesClient.search.mockImplementation(async function* () {
      yield candidateItem();
      await blocked;
      yield candidateItem();
      await new Promise(() => undefined);
    });
    // Say the first batch holds only releases this client can't play
    const accept = jest.fn(() => mockContentSourceRepository.upsertForMovie.mock.calls.length > 1);
    let settled = false;
    const result = service
      .getSourcesForMovieWithOnDemandSearch(mockMovie, 2_000, undefined, accept)
      .finally(() => {
        settled = true;
      });
    await jest.advanceTimersByTimeAsync(300);
    expect(mockContentSourceRepository.upsertForMovie).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    release();
    await jest.advanceTimersByTimeAsync(300);
    expect(settled).toBe(true);
    expect(await result).toHaveLength(2);
  });

  it('wakes on the batches of a background search it joined', async () => {
    const { service, mockMovie, mockSourcesClient, mockContentSourceRepository } = setupTest();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => {
      release = resolve;
    });
    // The background search's own read, then the on-demand caller's
    mockContentSourceRepository.findByMovieId.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockSourcesClient.search.mockImplementation(async function* () {
      yield candidateItem();
      await blocked;
      yield candidateItem();
      await new Promise(() => undefined);
    });
    // Background discovery runs first; the on-demand call shares its run (same key)
    void (
      service as unknown as { searchSourcesForMovie(...args: unknown[]): Promise<unknown> }
    ).searchSourcesForMovie(mockMovie, false, 10);
    const accept = jest.fn(() => mockContentSourceRepository.upsertForMovie.mock.calls.length > 1);
    let settled = false;
    const result = service
      .getSourcesForMovieWithOnDemandSearch(mockMovie, 2_000, undefined, accept)
      .finally(() => {
        settled = true;
      });
    await jest.advanceTimersByTimeAsync(300);
    expect(settled).toBe(false);
    release();
    await jest.advanceTimersByTimeAsync(300);
    expect(settled).toBe(true);
    expect(mockSourcesClient.search).toHaveBeenCalledTimes(1);
    expect(await result).toHaveLength(2);
  });

  it('returns what it has at the deadline when no batch is accepted', async () => {
    const { service, mockMovie, mockSourcesClient, mockContentSourceRepository } = setupTest();
    mockContentSourceRepository.findByMovieId.mockResolvedValueOnce([]);
    mockSourcesClient.search.mockImplementation(async function* () {
      yield candidateItem();
      await new Promise(() => undefined);
    });
    let settled = false;
    const result = service
      .getSourcesForMovieWithOnDemandSearch(mockMovie, 500, undefined, () => false)
      .finally(() => {
        settled = true;
      });
    await jest.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(await result).toHaveLength(2);
  });

  it('verifies remote metadata identity before saving it', async () => {
    const { service, mockContentSource1, mockContentSourceRepository, mockSourcesClient } =
      setupTest();
    mockContentSourceRepository.findById.mockResolvedValue({
      ...mockContentSource1,
      file: undefined,
    });
    mockSourcesClient.torrentFile.mockResolvedValue(Buffer.from('untrusted file'));
    (parseTorrent as unknown as jest.Mock).mockResolvedValue({ infoHash: 'mismatched-hash' });
    await service.processSourceMetadata(mockContentSource1.id).catch(() => undefined);
    expect(mockContentSourceRepository.updateSourceFile).not.toHaveBeenCalled();
  });

  it('asks the sources service once for a missing file, unless peers can resolve it too', async () => {
    const {
      service,
      mockContentSource1,
      mockContentSourceRepository,
      mockSourcesClient,
      mockSourceMetadataFileService,
    } = setupTest();
    mockContentSourceRepository.findById.mockResolvedValue({
      ...mockContentSource1,
      file: undefined,
    });
    mockSourcesClient.torrentFile.mockResolvedValue(null);
    mockSourceMetadataFileService.resolvesBeyondSources.mockReturnValue(false);
    await service.processSourceMetadata(mockContentSource1.id).catch(() => undefined);
    expect(mockSourcesClient.torrentFile).toHaveBeenCalledTimes(1);
    expect(mockSourceMetadataFileService.getSourceMetadataFile).not.toHaveBeenCalled();

    mockSourceMetadataFileService.resolvesBeyondSources.mockReturnValue(true);
    await service.processSourceMetadata(mockContentSource1.id).catch(() => undefined);
    expect(mockSourceMetadataFileService.getSourceMetadataFile).toHaveBeenCalledTimes(1);
  });

  it('fetches a queued source file only for a source that keeps one', async () => {
    const { service, mockContentSource1, mockContentSourceRepository, mockConfigService } =
      setupTest();
    mockConfigService.get.mockImplementation(((key: string) =>
      key === 'SOURCE_FILES_ENGAGED' ? 3 : undefined) as never);
    mockContentSourceRepository.findById.mockResolvedValue({
      ...mockContentSource1,
      file: Buffer.from('stored file'),
    });
    mockContentSourceRepository.isAmongKeptFiles
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await service.processQueuedSourceMetadata(mockContentSource1.id);
    expect(mockContentSourceRepository.isAmongKeptFiles).toHaveBeenCalledWith(
      mockContentSource1.id,
      { engaged: 3, notStarted: 2, unlikely: 1, engagedTitles: [], notStartedTitles: [] }
    );
    expect(mockContentSourceRepository.findById).not.toHaveBeenCalled();

    await service.processQueuedSourceMetadata(mockContentSource1.id);
    expect(mockContentSourceRepository.findById).toHaveBeenCalledWith(mockContentSource1.id);
  });

  it('prunes surplus files and seeds metadata with the default files per title level', async () => {
    const { service, mockContentSourceRepository, mockDatabase } = setupTest();
    const levels = { engagedTitles: ['m:1'], notStartedTitles: ['e:2'] };
    const findTitleLevels = jest.mocked(
      mockDatabase.getTitleEngagementRepository().findTitleLevels
    );
    findTitleLevels.mockClear().mockResolvedValueOnce(levels);
    mockContentSourceRepository.dropSurplusFiles.mockResolvedValue(5);
    const quota = { engaged: 4, notStarted: 2, unlikely: 1, ...levels };

    expect(await service.pruneSourceFiles()).toBe(5);
    expect(mockContentSourceRepository.dropSurplusFiles).toHaveBeenCalledWith(quota, []);
    await service.seedSourceMetadataJobs();
    expect(mockContentSourceRepository.getNextSourcesToProcess).toHaveBeenCalledWith(2, quota);
    // The levels are read once and reused for a while.
    expect(findTitleLevels).toHaveBeenCalledTimes(1);
  });

  it("keeps the files of media-load's downloads when pruning", async () => {
    const mocks = setupTest();
    const service = new SourceService({
      db: mocks.mockDatabase,
      peers: mocks.mockPeers,
      sourcesClient: mocks.mockSourcesClient as never,
      magnetService: mocks.mockSourceMetadataFileService,
      config: mocks.mockConfigService,
      ...sourceServiceDependencies(),
      storage: { getInventory: jest.fn().mockResolvedValue({ items: [{ sourceId: 7 }] }) },
    });
    await service.pruneSourceFiles();
    expect(mocks.mockContentSourceRepository.dropSurplusFiles).toHaveBeenCalledWith(
      expect.anything(),
      [7]
    );
  });

  it('aborts a still-draining search only on service shutdown', async () => {
    const { service, mockSourcesClient } = setupTest();
    await service.searchSourcesForMovies();
    const signal = mockSourcesClient.search.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    service.stop();
    expect(signal.aborted).toBe(true);
  });
  describe('estimateMissingLanguages', () => {
    it('estimates stored sources from their release name and their title context', async () => {
      const mocks = setupTest();
      const movieSource = createMockContentSource({
        id: 1,
        magnetLink: 'magnet:?xt=urn:btih:a&dn=Movie.2026.MULTi.1080p.WEB',
        movies: [{ movie: { mediaId: 10 } }] as never,
      });
      const showSource = createMockContentSource({
        id: 2,
        magnetLink: 'magnet:?xt=urn:btih:b&dn=%5BAnoZu%5D%20Show%20S01E01%20Dual-Audio',
        episodes: [{ episode: { season: { tvShow: { mediaId: 20 } } } }] as never,
      });
      const unreachable = createMockContentSource({
        id: 3,
        movies: [{ movie: { mediaId: 30 } }] as never,
      });
      mocks.mockContentSourceRepository.findWithoutLanguageEstimate.mockResolvedValue([
        movieSource,
        showSource,
        unreachable,
      ]);
      mocks.mockContentSourceRepository.updateLanguageEstimate.mockResolvedValue(undefined);
      const contexts: Record<string, { anime: boolean; originalLanguage: string } | null> = {
        'movie:10': { anime: false, originalLanguage: 'ko' },
        'show:20': { anime: true, originalLanguage: 'ja' },
        'movie:30': null,
      };
      const releaseLanguages = new ReleaseLanguageService({} as never);
      jest
        .spyOn(releaseLanguages, 'tryContextFor')
        .mockImplementation(async (kind, mediaId) => contexts[`${kind}:${mediaId}`] ?? null);
      const service = new SourceService({
        db: mocks.mockDatabase,
        peers: mocks.mockPeers,
        sourcesClient: mocks.mockSourcesClient as never,
        magnetService: mocks.mockSourceMetadataFileService,
        config: mocks.mockConfigService,
        ...sourceServiceDependencies(),
        releaseLanguages,
      });

      expect(await service.estimateMissingLanguages(200, 0)).toEqual({ estimated: 2, lastId: 3 });
      expect(mocks.mockContentSourceRepository.findWithoutLanguageEstimate).toHaveBeenCalledWith(
        200,
        0
      );
      expect(mocks.mockContentSourceRepository.updateLanguageEstimate.mock.calls).toEqual([
        [1, { audioLangEstimate: ['ko', 'en'], subLangEstimate: [] }],
        [2, { audioLangEstimate: ['ja', 'en'], subLangEstimate: ['en'] }],
      ]);

      mocks.mockContentSourceRepository.findWithoutLanguageEstimate.mockResolvedValue([]);
      expect(await service.estimateMissingLanguages(200, 3)).toEqual({
        estimated: 0,
        lastId: null,
      });
    });

    it('starts a search without waiting for the title context, using it once it is had', async () => {
      const mocks = setupTest();
      const releaseLanguages = new ReleaseLanguageService({} as never);
      let give!: (context: { anime: boolean; originalLanguage: string }) => void;
      const slow = jest
        .spyOn(releaseLanguages, 'tryContextFor')
        .mockReturnValue(new Promise(resolve => (give = resolve)) as never);
      const service = new SourceService({
        db: mocks.mockDatabase,
        peers: mocks.mockPeers,
        sourcesClient: mocks.mockSourcesClient as never,
        magnetService: mocks.mockSourceMetadataFileService,
        config: mocks.mockConfigService,
        ...sourceServiceDependencies(),
        releaseLanguages,
      });
      const context = (
        service as unknown as {
          languageContextWhenReady(kind: 'movie', mediaId: number): () => unknown;
        }
      ).languageContextWhenReady('movie', 10);
      expect(context()).toBeNull();
      expect(slow).toHaveBeenCalledWith('movie', 10);
      give({ anime: false, originalLanguage: 'ko' });
      await Promise.resolve();
      expect(context()).toEqual({ anime: false, originalLanguage: 'ko' });
    });
  });

  describe('syncStatsForSources', () => {
    it('should update stats for sources that need updates', async () => {
      const { service, mockSource1, mockContentSourceRepository, mockSourceMetadataFileService } =
        setupTest();

      const newWatchers = mockSource1.watchers + 10;
      const newBroadcasters = mockSource1.broadcasters + 10;

      const sourceToUpdate = createMockSourceForStats({
        hash: mockSource1.hash,
      });
      mockContentSourceRepository.findSourceThatNeedsStatsUpdate.mockResolvedValueOnce([
        sourceToUpdate,
      ]);
      mockSourceMetadataFileService.getStats.mockResolvedValueOnce({
        broadcasters: newBroadcasters,
        watchers: newWatchers,
      });

      await service.syncStatsForSources();

      // It processes 5 sources at a time
      expect(mockContentSourceRepository.findSourceThatNeedsStatsUpdate).toHaveBeenCalledWith(5);

      // But we only return one source so it should be called only once
      expect(mockSourceMetadataFileService.getStats).toHaveBeenCalledTimes(1);
      expect(mockSourceMetadataFileService.getStats).toHaveBeenCalledWith(
        sourceToUpdate.hash,
        sourceToUpdate.magnetLink
      );

      // And it should update the stats for the source
      expect(mockContentSourceRepository.updateStats).toHaveBeenCalledWith(
        sourceToUpdate,
        newBroadcasters,
        newWatchers,
        expect.any(Date)
      );
    });

    it("asks the torrent file's trackers once its magnet link was cleared", async () => {
      const { service, mockSource1, mockContentSourceRepository, mockSourceMetadataFileService } =
        setupTest();
      const tracker = 'udp://own.example:6969/announce';
      (parseTorrent as unknown as jest.Mock).mockResolvedValueOnce({
        name: 'Release',
        announce: [tracker],
      });
      const stored = createMockSourceForStats({
        hash: mockSource1.hash,
        magnetLink: '',
        file: Buffer.from('torrent'),
      });
      mockContentSourceRepository.findSourceThatNeedsStatsUpdate.mockResolvedValueOnce([stored]);

      await service.syncStatsForSources();

      const [, magnet] = mockSourceMetadataFileService.getStats.mock.calls[0]!;
      expect(magnet).toContain(`tr=${encodeURIComponent(tracker)}`);
    });

    it('should update stats also for sources without file', async () => {
      const { service, mockSource1, mockSourceMetadataFileService, mockContentSourceRepository } =
        setupTest();

      const sourceWithoutFile = createMockSourceForStats({
        hash: mockSource1.hash,
        file: undefined,
      });
      const newWatchers = mockSource1.watchers + 10;
      const newBroadcasters = mockSource1.broadcasters + 10;

      mockContentSourceRepository.findSourceThatNeedsStatsUpdate.mockResolvedValueOnce([
        sourceWithoutFile,
      ]);
      mockSourceMetadataFileService.getStats.mockResolvedValueOnce({
        broadcasters: newBroadcasters,
        watchers: newWatchers,
      });

      await service.syncStatsForSources();

      // It can't getStats if there's no file to load
      expect(mockSourceMetadataFileService.getStats).toHaveBeenCalledTimes(1);
      expect(mockSourceMetadataFileService.getStats).toHaveBeenCalledWith(
        sourceWithoutFile.hash,
        sourceWithoutFile.magnetLink
      );

      // And it should update the stats for the source
      expect(mockContentSourceRepository.updateStats).toHaveBeenCalledWith(
        sourceWithoutFile,
        newBroadcasters,
        newWatchers,
        expect.any(Date)
      );
    });

    it('should handle magnet service errors gracefully', async () => {
      const { service, mockSource1, mockSourceMetadataFileService, mockContentSourceRepository } =
        setupTest();

      const sourceToUpdate = createMockSourceForStats({
        hash: mockSource1.hash,
      });
      mockContentSourceRepository.findSourceThatNeedsStatsUpdate.mockResolvedValueOnce([
        sourceToUpdate,
      ]);
      mockSourceMetadataFileService.getStats.mockRejectedValueOnce(new Error('Stats fetch failed'));

      await service.syncStatsForSources();

      // getStats was correctly called but it failed
      expect(mockSourceMetadataFileService.getStats).toHaveBeenCalledWith(
        sourceToUpdate.hash,
        sourceToUpdate.magnetLink
      );

      // So it should not update the stats for the source
      expect(mockContentSourceRepository.updateStats).not.toHaveBeenCalled();
    });

    it('should classify scrape timeouts as expected debug events', async () => {
      const { service, mockSource1, mockSourceMetadataFileService, mockContentSourceRepository } =
        setupTest();
      const sourceToUpdate = createMockSourceForStats({ hash: mockSource1.hash });
      mockContentSourceRepository.findSourceThatNeedsStatsUpdate.mockResolvedValueOnce([
        sourceToUpdate,
      ]);
      mockSourceMetadataFileService.getStats.mockRejectedValueOnce(
        new ErrorWithStatus('Scrape request timed out', 'scrape_timeout')
      );

      await service.syncStatsForSources();

      expect(mockLogger.debug).toHaveBeenCalledWith(
        'SourceService',
        `Stats scrape timed out for source ${sourceToUpdate.id} (quality: ${sourceToUpdate.quality})`
      );
      expect(mockLogger.error).not.toHaveBeenCalledWith(
        'SourceService',
        expect.stringContaining(`source ${sourceToUpdate.id}`),
        expect.anything()
      );
      expect(mockContentSourceRepository.updateStats).not.toHaveBeenCalled();
    });

    it('should skip when media-load is not behind a VPN', async () => {
      const { service, mockContentSourceRepository } = createServiceWithUnprotectedPeers();
      await service.syncStatsForSources();

      expect(mockContentSourceRepository.findSourceThatNeedsStatsUpdate).not.toHaveBeenCalled();
    });
  });
});
