jest.mock('@database/database');
jest.mock('@repositories/movie.repository');
jest.mock('@repositories/content-source.repository');
jest.mock('@services/source/source-metadata-file.service');
jest.mock('@services/configuration/configuration.service');
jest.mock('@logger');
jest.mock('parse-torrent');

import { createMockContentSource, createMockMovie } from '@__test-utils__/mocks/movie.mock';
import type { SourceSearchItem } from '@miauwatch/service-contracts';

import { Database } from '@database/database';
import { ContentSourceRepository } from '@repositories/content-source.repository';
import { MovieRepository } from '@repositories/movie.repository';
import { ConfigurationService } from '@services/configuration/configuration.service';
import { SourceService } from '@services/source/source.service';
import { SourceMetadataFileService } from '@services/source/source-metadata-file.service';

const summaryItem: SourceSearchItem = {
  type: 'summary',
  providersSearched: ['indexer-a'],
  providersFailed: [],
  providersSkipped: [],
  complete: true,
  retryAfter: '2026-12-01T00:00:00.000Z',
};

const setup = (ceiling: string) => {
  const mockMovie = createMockMovie();
  const mockMovieRepository = new MovieRepository({} as never) as jest.Mocked<MovieRepository>;
  const mockContentSourceRepository = new ContentSourceRepository(
    {} as never
  ) as jest.Mocked<ContentSourceRepository>;
  const mockDatabase = new Database({} as never) as jest.Mocked<Database>;
  const mockConfigService = new ConfigurationService() as jest.Mocked<ConfigurationService>;
  mockConfigService.get.mockImplementation(((key: string) =>
    key === 'SOURCE_ALLOWED_TRANSPORTS' ? ceiling : undefined) as never);
  mockConfigService.getOrThrow.mockReturnValue(false as never);
  const mockPeers = { getStatus: jest.fn().mockReturnValue({ status: 'ready', vpn: 'protected' }) };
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
      yield summaryItem;
    }),
    torrentFile: jest.fn().mockResolvedValue(null),
    isReady: jest.fn().mockReturnValue(true),
  };
  mockMovieRepository.findById.mockResolvedValue(mockMovie);
  mockMovieRepository.recordSourceSearch.mockResolvedValue(undefined);
  mockMovieRepository.markSourceSearchAttempt.mockResolvedValue(undefined);
  mockMovieRepository.updateMovieTrailerIfDoesntExists.mockResolvedValue(undefined);
  mockContentSourceRepository.upsertForMovie.mockResolvedValue([]);
  mockDatabase.getMovieRepository.mockReturnValue(mockMovieRepository);
  mockDatabase.getContentSourceRepository.mockReturnValue(mockContentSourceRepository);
  const mockEpisodeSourceRepository = { findByEpisodeId: jest.fn().mockResolvedValue([]) };
  Object.assign(mockDatabase, {
    getEpisodeSourceRepository: jest.fn().mockReturnValue(mockEpisodeSourceRepository),
  });
  const providerStats = {
    planEpisode: jest.fn().mockResolvedValue({ preferProviders: [], exhaustive: false }),
    planMovie: jest.fn().mockResolvedValue({ preferProviders: [], exhaustive: false }),
    addSourceProviders: jest.fn().mockResolvedValue(undefined),
    addUnitSourceProviders: jest.fn().mockResolvedValue(undefined),
    recordEpisodeSearch: jest.fn().mockResolvedValue(undefined),
    recordMovieSearch: jest.fn().mockResolvedValue(undefined),
  };
  const service = new SourceService({
    db: mockDatabase,
    peers: mockPeers,
    sourcesClient: mockSourcesClient as never,
    magnetService: mockSourceMetadataFileService,
    config: mockConfigService,
    providerStats: providerStats as never,
    backgroundJobs: {
      bulkBestEffort: jest.fn(),
      enqueueBestEffort: jest.fn(),
      enqueueBulk: jest.fn().mockResolvedValue(undefined),
    } as never,
    notifications: {
      episodeAvailable: jest.fn().mockResolvedValue(undefined),
      movieQualityUpgrade: jest.fn().mockResolvedValue(undefined),
    } as never,
    availability: { recordTorrentFile: jest.fn().mockResolvedValue(null) } as never,
  });
  return {
    service,
    mockMovie,
    mockContentSourceRepository,
    mockSourcesClient,
    mockEpisodeSourceRepository,
  };
};

const movieArg = (movie: ReturnType<typeof createMockMovie>) => ({
  ...movie,
  contentDirectoriesSearched: [] as string[],
});

describe('server transport ceiling filtering of stored movie sources', () => {
  it('http-only ceiling: searches http instead of stopping at stored torrents', async () => {
    const { service, mockMovie, mockContentSourceRepository, mockSourcesClient } =
      setup('http-only');
    mockContentSourceRepository.findByMovieId.mockResolvedValue([
      createMockContentSource({ transport: 'torrent' }),
    ]);

    const sources = await service.getSourcesForMovieWithOnDemandSearch(movieArg(mockMovie), 5_000);

    expect(mockSourcesClient.search).toHaveBeenCalled();
    expect(mockSourcesClient.search.mock.calls[0][0].transport).toBe('http');
    expect(sources).toEqual([]);
  });

  it('torrent-only ceiling: searches torrents instead of stopping at stored http sources', async () => {
    const { service, mockMovie, mockContentSourceRepository, mockSourcesClient } =
      setup('torrent-only');
    mockContentSourceRepository.findByMovieId.mockResolvedValue([
      createMockContentSource({ transport: 'http' }),
    ]);

    const sources = await service.getSourcesForMovieWithOnDemandSearch(movieArg(mockMovie), 5_000);

    expect(mockSourcesClient.search).toHaveBeenCalled();
    expect(mockSourcesClient.search.mock.calls[0][0].transport).toBe('torrent');
    expect(sources).toEqual([]);
  });

  it('http-only ceiling: serves a stored http source without searching', async () => {
    const { service, mockMovie, mockContentSourceRepository, mockSourcesClient } =
      setup('http-only');
    const stored = createMockContentSource({ transport: 'http' });
    mockContentSourceRepository.findByMovieId.mockResolvedValue([stored]);

    const sources = await service.getSourcesForMovieWithOnDemandSearch(movieArg(mockMovie), 5_000);

    expect(sources).toEqual([stored]);
    expect(mockSourcesClient.search).not.toHaveBeenCalled();
  });

  it('http-only ceiling: stored episode associations offer http sources only', async () => {
    const { service, mockEpisodeSourceRepository } = setup('http-only');
    const torrent = { source: createMockContentSource({ transport: 'torrent' }) };
    const http = { source: createMockContentSource({ transport: 'http' }) };
    mockEpisodeSourceRepository.findByEpisodeId.mockResolvedValue([torrent, http]);

    expect(await service.getSourcesForEpisode(42)).toEqual([http]);
  });
});
