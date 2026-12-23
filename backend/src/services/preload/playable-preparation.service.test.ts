// A test torrent file is its file list as JSON
jest.mock('parse-torrent', () =>
  jest.fn(async (file: Buffer) => ({ files: JSON.parse(file.toString()), pieceLength: 1024 ** 2 }))
);

import { Language, Quality, Source, VideoCodec } from '@miauwatch/source-metadata-extractor';

import type { PlayableRef } from '@mytypes/playable.types';
import { SourceHealthService } from '@services/source/source-health.service';

import { PlayablePreparationService } from './playable-preparation.service';

/** Movies play their main video; tests only need a stable path per source. */
const movieTargets = {
  forMovie: jest.fn(async (_movieId: number, source: unknown) => ({
    source,
    filePath: 'movie.mkv',
    matchKind: 'movie',
  })),
};
const movieTarget = (source: unknown) =>
  expect.objectContaining({ source, filePath: 'movie.mkv', matchKind: 'movie' });

interface StoredFields {
  downloaded?: number;
  videoCompletedAt?: Date | null;
  localOnly?: boolean;
}

/** A media-load client whose stored sources are the records `find` returns. */
const storageOf = (find: (id: number) => StoredFields | null) => ({
  getStorageStates: jest.fn(async (ids: number[]) =>
    ids.flatMap(id => {
      const stored = find(id);
      return stored
        ? [
            {
              sourceId: id,
              verifiedBytes: 0,
              allocatedBytes: 0,
              downloaded: stored.downloaded ?? 0,
              videoComplete: Boolean(stored.videoCompletedAt),
              localOnly: Boolean(stored.localOnly),
            },
          ]
        : [];
    })
  ),
});

describe('PlayablePreparationService', () => {
  it.each([
    { videoCompletedAt: new Date(), downloaded: 8000 },
    { localOnly: true, downloaded: 10000 },
  ])('reuses completed storage before higher-ranked torrents (%j)', async completion => {
    const downloaded = { id: 1, quality: Quality.HD, streamingScore: 1, file: null };
    const fresh = {
      id: 2,
      quality: Quality.FHD,
      streamingScore: 100,
      file: Buffer.from('torrent'),
    };
    const mediaService = {
      getMovieByMediaId: jest.fn().mockResolvedValue({
        local: { id: 7, mediaId: 42, releaseDate: '2020-05-01' },
      }),
    };
    const sourceService = {
      requestMovieVerification: jest.fn(),
      getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([fresh, downloaded]),
      processSourceMetadata: jest.fn(),
    };
    const storageService = storageOf(id => (id === 1 ? completion : null));
    const warmup = { warm: jest.fn().mockResolvedValue({ state: 'ready' }) };
    const service = new PlayablePreparationService({
      mediaService: mediaService as never,
      sourceService: sourceService as never,
      warmup: warmup as never,
      storage: storageService as never,
      targets: movieTargets as never,
    });
    for (const through of ['sources', 'warm'] as const) {
      const result = await service.prepare(
        { kind: 'movie', mediaId: 42 },
        {
          through,
          preferences: { quality: Quality.FHD, allowHevc: false },
          workClass: 'interactive',
        }
      );
      expect(result.source).toBe(downloaded);
    }
    expect(sourceService.getSourcesForMovieWithOnDemandSearch).toHaveBeenCalledWith(
      expect.objectContaining({ id: 7, mediaId: 42, releaseDate: '2020-05-01' }),
      3_000,
      undefined,
      expect.any(Function)
    );
    expect(warmup.warm).toHaveBeenCalledWith(movieTarget(downloaded), 'm:42', 'm:42', {});
    expect(sourceService.processSourceMetadata).not.toHaveBeenCalled();
  });

  it('prebuffers local movies without starting discovery or a download', async () => {
    const source = {
      id: 1,
      hasVideo: true,
      file: Buffer.from(JSON.stringify([{ path: 'Movie.mkv', length: 1024 ** 3, offset: 0 }])),
    };
    const warm = jest.fn();
    const isRangeVerified = jest.fn().mockResolvedValue(false);
    let complete = false;
    const service = new PlayablePreparationService({
      mediaService: { getMovieByMediaId: async () => ({ local: { id: 42 } }) } as never,
      sourceService: { getSourcesForMovie: async () => [source] } as never,
      warmup: { warm } as never,
      storage: {
        ...storageOf(() => (complete ? { videoCompletedAt: new Date() } : null)),
        isRangeVerified,
      },
    });
    const check = (resumeFraction = 0) =>
      service.prepare(
        { kind: 'movie', mediaId: 42 },
        {
          through: 'local',
          preferences: { quality: 'auto', allowHevc: true },
          workClass: 'background',
          resumeFraction,
        }
      );
    expect((await check()).target).toBeNull();
    isRangeVerified.mockResolvedValue(true);
    expect(await check()).toMatchObject({
      localStart: 'opening',
      target: { filePath: 'Movie.mkv' },
    });
    expect((await check(0.5)).target).toBeNull();
    complete = true;
    expect((await check(0.5)).localStart).toBe('complete');
    expect(warm).not.toHaveBeenCalled();
  });

  it('does not take rounded progress for a stored copy', async () => {
    // 99.995% downloaded reads as 10000: the copy is not complete
    const partial = { id: 1, quality: Quality.HD, streamingScore: 1, file: null };
    const fresh = { id: 2, quality: Quality.FHD, streamingScore: 100, file: null };
    const prepared = await new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([partial, fresh]),
        processSourceMetadata: jest.fn(),
      } as never,
      storage: storageOf(id => (id === 1 ? { downloaded: 10000 } : null)) as never,
    }).prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'sources',
        preferences: { quality: Quality.FHD, allowHevc: false },
        workClass: 'interactive',
      }
    );
    expect(prepared.source).toBe(fresh);
  });

  it('keeps a live movie buffer ahead of score while respecting playback limits', async () => {
    const warm = { id: 1, streamingScore: 1, file: Buffer.from('a'), size: 9e9 };
    const cold = { id: 2, streamingScore: 100, file: Buffer.from('b'), size: 1e9 };
    const slot = { playableKey: 'm:42', state: 'ready', sourceId: 1 };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7, runtime: 100 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([cold, warm]),
      } as never,
      warmup: { getState: () => slot } as never,
      targets: movieTargets as never,
    });
    const pick = async (maxBitrateKbps?: number, sourceId?: number) =>
      (
        await service.prepare(
          { kind: 'movie', mediaId: 42 },
          {
            through: 'warm',
            preferences: { quality: 'auto', allowHevc: false, maxBitrateKbps },
            workClass: 'interactive',
            resolveOnly: true,
            sourceId,
          }
        )
      ).source;
    expect(await pick()).toBe(warm);
    expect(await pick(5000)).toBe(cold);
    expect(await pick(undefined, 2)).toBe(cold);
    slot.state = 'paused';
    expect(await pick()).toBe(cold);
  });

  it('warms where a resume will start', async () => {
    const source = { id: 1, quality: Quality.HD, streamingScore: 1, file: null };
    const warmup = { warm: jest.fn().mockResolvedValue({ state: 'warming' }) };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([source]),
        processSourceMetadata: jest.fn(),
      } as never,
      warmup: warmup as never,
      storage: storageOf(() => ({ videoCompletedAt: new Date() })) as never,
      targets: movieTargets as never,
    });

    await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        preferences: { quality: Quality.HD, allowHevc: false },
        workClass: 'background',
        resumeFraction: 0.4,
      }
    );

    expect(warmup.warm).toHaveBeenCalledWith(movieTarget(source), 'm:42', 'm:42', {
      startFraction: 0.4,
    });
  });

  it.each([
    { downloaded: 9999, videoCodec: null },
    { downloaded: 10000, videoCodec: VideoCodec.X265 },
  ])('does not prefer incomplete or incompatible downloads (%j)', async cached => {
    const downloaded = {
      id: 1,
      quality: Quality.HD,
      streamingScore: 1,
      file: Buffer.from('torrent'),
      videoCodec: cached.videoCodec,
    };
    const fresh = {
      id: 2,
      quality: Quality.FHD,
      streamingScore: 100,
      file: Buffer.from('torrent'),
    };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([fresh, downloaded]),
      } as never,
      storage: storageOf(id => (id === 1 ? cached : null)) as never,
    });
    const result = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'sources',
        preferences: { quality: 'auto', allowHevc: false },
        workClass: 'interactive',
      }
    );
    expect(result.source).toBe(fresh);
  });

  it('skips a source whose video the TV reported it does not decode', async () => {
    const av1 = {
      id: 1,
      quality: Quality.FHD,
      streamingScore: 100,
      file: Buffer.from('torrent'),
      videoCodec: VideoCodec.AV1,
    };
    const h264 = {
      id: 2,
      quality: Quality.FHD,
      streamingScore: 1,
      file: Buffer.from('torrent'),
      videoCodec: VideoCodec.X264,
    };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([av1, h264]),
      } as never,
      storage: storageOf(() => null) as never,
    });
    const result = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'sources',
        preferences: { quality: 'auto', allowHevc: true, supportedVideoCodecs: ['h264', 'hevc'] },
        workClass: 'interactive',
      }
    );
    expect(result.source).toBe(h264);
  });

  it('discovers source metadata for browse without starting torrent work', async () => {
    const source = {
      id: 11,
      file: Buffer.from('torrent'),
      hash: 'a'.repeat(40),
      magnetLink: 'magnet:?xt=urn:btih:browse',
      quality: Quality.FHD,
      sourceType: Source.WEB,
      videoCodec: null,
      streamingScore: 12,
    };
    const mediaService = {
      getMovieByMediaId: jest.fn().mockResolvedValue({
        local: {
          id: 7,
          mediaId: 42,
          imdbId: 'tt0000001',
          title: 'Test Movie',
          contentDirectoriesSearched: [],
        },
      }),
    };
    const sourceService = {
      requestMovieVerification: jest.fn(),
      getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([source]),
      processSourceMetadata: jest.fn(),
      getSourcesForMovie: jest.fn(),
    };
    const warmup = { warm: jest.fn() };
    const service = new PlayablePreparationService({
      mediaService: mediaService as never,
      sourceService: sourceService as never,
      warmup: warmup as never,
      targets: movieTargets as never,
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'sources',
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'background',
      }
    );

    expect(prepared).toMatchObject({
      source,
      state: 'metadata',
      warmup: { state: 'not_requested' },
    });
    expect(warmup.warm).not.toHaveBeenCalled();
    expect(sourceService.processSourceMetadata).not.toHaveBeenCalled();
  });

  it('keeps selected quality and source type while details escalates to warmup', async () => {
    const source = {
      id: 12,
      file: Buffer.from('torrent'),
      hash: 'b'.repeat(40),
      magnetLink: 'magnet:?xt=urn:btih:details',
      quality: Quality.FHD,
      sourceType: Source.CAM,
      videoCodec: null,
      streamingScore: 12,
    };
    const mediaService = {
      getMovieByMediaId: jest.fn().mockResolvedValue({
        local: {
          id: 7,
          mediaId: 42,
          imdbId: 'tt0000001',
          title: 'Test Movie',
          contentDirectoriesSearched: [],
        },
      }),
    };
    const sourceService = {
      requestMovieVerification: jest.fn(),
      getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([source]),
      processSourceMetadata: jest.fn(),
      getSourcesForMovie: jest.fn(),
    };
    const warmup = { warm: jest.fn().mockResolvedValue({ state: 'warming' }) };
    const service = new PlayablePreparationService({
      mediaService: mediaService as never,
      sourceService: sourceService as never,
      warmup: warmup as never,
      targets: movieTargets as never,
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'background',
      }
    );

    expect(prepared.source).toMatchObject({
      id: source.id,
      quality: Quality.FHD,
      sourceType: Source.CAM,
    });
    expect(prepared.warmup).toEqual({ state: 'warming' });
  });

  describe('with a bitrate cap', () => {
    const GB = 2 ** 30;
    /** A 100-minute movie: 1 GB is about 1.4 Mbit/s. */
    const setupCapped = (
      sources: object[],
      downloadedIds: number[] = [],
      quality: Quality | 'auto' = 'auto',
      limits: { maxVideoQuality?: 'FHD'; maxBitrateKbps?: number } = { maxBitrateKbps: 8_000 }
    ) => {
      const mediaService = {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7, runtime: 100 } }),
      };
      const sourceService = {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue(sources),
        processSourceMetadata: jest.fn(),
      };
      const storageService = storageOf(id =>
        downloadedIds.includes(id) ? { videoCompletedAt: new Date(), downloaded: 10000 } : null
      );
      const warmup = { warm: jest.fn().mockResolvedValue({ state: 'ready' }) };
      const service = new PlayablePreparationService({
        mediaService: mediaService as never,
        sourceService: sourceService as never,
        warmup: warmup as never,
        storage: storageService as never,
        targets: movieTargets as never,
      });
      const prepare = (through: 'sources' | 'warm') =>
        service.prepare(
          { kind: 'movie', mediaId: 42 },
          {
            through,
            preferences: { quality, allowHevc: true, ...limits },
            workClass: 'interactive',
          }
        );
      return { prepare };
    };
    const source = (id: number, sizeGb: number, streamingScore: number) => ({
      id,
      quality: Quality['4K'],
      size: sizeGb * GB,
      streamingScore,
      file: Buffer.from(`torrent ${id}`),
    });

    it('keeps an explicitly requested quality within the cap', async () => {
      const heavy4k = source(1, 17, 10_000);
      const fhd = { ...source(2, 3, 8_000), quality: Quality.FHD };
      const lean4k = source(3, 4.5, 7_000);

      expect(
        (await setupCapped([heavy4k, fhd, lean4k], [], Quality['4K']).prepare('sources')).source
      ).toBe(lean4k);
      expect((await setupCapped([heavy4k, fhd], [], Quality['4K']).prepare('sources')).source).toBe(
        fhd
      );
    });

    it('passes over a finished download above the cap for a leaner source', async () => {
      const remux = source(1, 24, 7_000);
      const heavy = source(2, 17, 10_000);
      const lean = source(3, 4.5, 9_000);
      const { prepare } = setupCapped([remux, heavy, lean], [remux.id]);

      for (const through of ['sources', 'warm'] as const) {
        expect((await prepare(through)).source).toBe(lean);
      }
    });

    it('keeps a finished download that fits the cap', async () => {
      const downloaded = source(1, 4, 5_000);
      const fresh = source(2, 4.5, 9_000);
      const { prepare } = setupCapped([fresh, downloaded], [downloaded.id]);

      expect((await prepare('warm')).source).toBe(downloaded);
    });

    it("ranks sources within the viewer's picture class first", async () => {
      const lean4k = source(1, 4.5, 10_000);
      const fhd = { ...source(2, 3, 5_000), quality: Quality.FHD };
      const limits = { maxVideoQuality: 'FHD' as const, maxBitrateKbps: 8_000 };

      expect((await setupCapped([lean4k, fhd], [], 'auto', limits).prepare('warm')).source).toBe(
        fhd
      );
      // Released only above it: still plays
      expect((await setupCapped([lean4k], [], 'auto', limits).prepare('warm')).source).toBe(lean4k);
    });

    it('keeps the bitrate over the class and the requested quality when none fits both', async () => {
      const heavyFhd = { ...source(1, 12, 10_000), quality: Quality.FHD };
      const lean4k = source(2, 4.5, 5_000);
      const { prepare } = setupCapped([heavyFhd, lean4k], [], Quality.FHD, {
        maxVideoQuality: 'FHD',
        maxBitrateKbps: 8_000,
      });

      expect((await prepare('sources')).source).toBe(lean4k);
    });

    it("passes over a finished download above the viewer's picture class", async () => {
      const downloaded4k = source(1, 4, 10_000);
      const fhd = { ...source(2, 3, 5_000), quality: Quality.FHD };
      const { prepare } = setupCapped([downloaded4k, fhd], [downloaded4k.id], 'auto', {
        maxVideoQuality: 'FHD',
      });

      expect((await prepare('warm')).source).toBe(fhd);
    });

    it('falls back to the leanest source when none fits', async () => {
      const heavier = source(1, 24, 10_000);
      const lighter = source(2, 17, 5_000);
      const { prepare } = setupCapped([heavier, lighter]);

      expect((await prepare('warm')).source).toBe(lighter);
    });
  });

  it('prefers an existing metadata-backed source over an earlier database row', async () => {
    const pending = {
      id: 7,
      file: undefined,
      hash: 'b'.repeat(40),
      magnetLink: 'magnet:?xt=urn:btih:pending',
      quality: null,
      videoCodec: null,
      streamingScore: 9_000,
    };
    const ready = {
      id: 9,
      file: Buffer.from('torrent'),
      hash: 'a'.repeat(40),
      magnetLink: 'magnet:?xt=urn:btih:ready',
      quality: null,
      videoCodec: null,
      streamingScore: 0,
    };
    const mediaService = {
      getMovieByMediaId: jest.fn().mockResolvedValue({
        local: {
          id: 7,
          mediaId: 42,
          imdbId: 'tt0000001',
          title: 'Test Movie',
          contentDirectoriesSearched: [],
        },
      }),
    };
    const sourceService = {
      requestMovieVerification: jest.fn(),
      getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([pending, ready]),
      processSourceMetadata: jest.fn(),
      getSourcesForMovie: jest.fn(),
    };
    const warmup = { warm: jest.fn().mockResolvedValue({ state: 'warming' }) };
    const service = new PlayablePreparationService({
      mediaService: mediaService as never,
      sourceService: sourceService as never,
      warmup: warmup as never,
      targets: movieTargets as never,
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'interactive',
      }
    );

    expect(prepared.source).toBe(ready);
    expect(prepared.state).toBe('warming');
    expect(sourceService.processSourceMetadata).not.toHaveBeenCalled();
    expect(warmup.warm).toHaveBeenCalledWith(movieTarget(ready), 'm:42', 'm:42', {});
  });

  it('skips a source that stalled during playback while another candidate remains', async () => {
    const stalled = {
      id: 1,
      file: Buffer.from('a'),
      quality: null,
      videoCodec: null,
      streamingScore: 9,
    };
    const healthy = {
      id: 2,
      file: Buffer.from('b'),
      quality: null,
      videoCodec: null,
      streamingScore: 1,
    };
    const sourceService = {
      requestMovieVerification: jest.fn(),
      getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([stalled, healthy]),
      processSourceMetadata: jest.fn(),
    };
    const hasFailed = jest.fn((id: number) => id === 1);
    const prepare = (sources: unknown[]) => {
      sourceService.getSourcesForMovieWithOnDemandSearch.mockResolvedValue(sources);
      return new PlayablePreparationService({
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
        } as never,
        sourceService: sourceService as never,
        targets: movieTargets as never,
        sourceHealth: { hasFailed },
      }).prepare(
        { kind: 'movie', mediaId: 42 },
        {
          through: 'sources',
          preferences: { quality: 'auto', allowHevc: true },
          workClass: 'interactive',
        }
      );
    };

    expect((await prepare([stalled, healthy])).source).toBe(healthy);
    // With nothing else to try, the stalled source is still better than no source.
    expect((await prepare([stalled])).source).toBe(stalled);
  });

  it('plays a downloaded episode first, even after its swarm was judged failed', async () => {
    const episodeSource = (id: number, streamingScore: number) => ({
      id,
      // Its torrent holds the episode's file alone
      file: Buffer.from(JSON.stringify([{ path: `Show.S01E04.${'abc'[id - 1]}.mkv`, length: 1 }])),
      quality: null,
      videoCodec: null,
      streamingScore,
      hasVideo: true,
    });
    const downloaded = episodeSource(1, 10);
    const better = episodeSource(2, 100);
    const service = (stored: number[]) =>
      new PlayablePreparationService({
        mediaService: {
          getTVShowByMediaId: jest.fn().mockResolvedValue({
            local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime: null },
          }),
          markShowAsWatching: jest.fn(),
          getSeason: jest
            .fn()
            .mockResolvedValue({ episodes: [{ id: 81, episodeNumber: 4, airDate: null }] }),
        } as never,
        sourceService: {
          getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([
            { source: better, videoFilePath: 'Show.S01E04.b.mkv', matchKind: 'single' },
            { source: downloaded, videoFilePath: 'Show.S01E04.a.mkv', matchKind: 'single' },
          ]),
        } as never,
        storage: storageOf(id =>
          stored.includes(id) ? { videoCompletedAt: new Date() } : null
        ) as never,
        sourceHealth: { hasFailed: (id: number) => id === 1 },
      }).prepare(
        { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 4 },
        {
          through: 'sources',
          preferences: { quality: 'auto', allowHevc: true },
          workClass: 'interactive',
        }
      );

    expect((await service([1])).source).toBe(downloaded);
    // Not downloaded: the failed swarm is skipped for the healthy one.
    expect((await service([])).source).toBe(better);
  });

  it('adopts only verified data for the exact episode and start position', async () => {
    const path = 'Show/S01E05.mkv';
    const source = {
      id: 10,
      hasVideo: true,
      file: Buffer.from(
        JSON.stringify([
          { path: 'Show/S01E04.mkv', offset: 0, length: 1024 ** 3 },
          { path, offset: 1024 ** 3, length: 1024 ** 3 },
        ])
      ),
    };
    const match = { source, videoFilePath: 'S01E05.mkv', matchKind: 'single' };
    const isFileComplete = jest.fn().mockResolvedValue(false);
    const isRangeVerified = jest.fn().mockResolvedValue(true);
    const forEpisode = jest.fn().mockResolvedValue({ source, filePath: path, matchKind: 'single' });
    const service = new PlayablePreparationService({
      mediaService: {
        getTVShowByMediaId: async () => ({ local: { id: 3, mediaId: 900, name: 'Show' } }),
        markShowAsWatching: jest.fn(),
        getSeason: async () => ({ episodes: [{ id: 85, episodeNumber: 5 }] }),
      } as never,
      sourceService: { getSourcesForEpisodeWithOnDemandSearch: async () => [match] } as never,
      storage: {
        ...storageOf(() => ({ videoCompletedAt: new Date() })),
        isFileComplete,
        isRangeVerified,
      },
      targets: { forEpisode, forMovie: jest.fn() },
    });
    const prepare = (resumeFraction = 0, through: 'local' | 'warm' = 'warm') =>
      service.prepare(
        { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 5 },
        {
          through,
          preferences: { quality: 'auto', allowHevc: true },
          workClass: 'interactive',
          resumeFraction,
        }
      );
    expect(await prepare()).toMatchObject({ localStart: 'opening', target: { filePath: path } });
    expect(isRangeVerified.mock.calls).toEqual([
      [10, path, 1024, 1087],
      [10, path, 2047, 2047],
    ]);
    expect(forEpisode).not.toHaveBeenCalled();
    expect((await prepare(0, 'local')).localStart).toBe('opening');
    isRangeVerified.mockResolvedValueOnce(false);
    expect((await prepare(0, 'local')).target).toBeNull();
    expect(forEpisode).not.toHaveBeenCalled();
    expect((await prepare(0.5)).localStart).toBeUndefined();
    isRangeVerified.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await prepare()).localStart).toBeUndefined();
    expect(forEpisode).toHaveBeenCalledTimes(2);
    isFileComplete.mockResolvedValue(true);
    expect((await prepare(0.5)).localStart).toBe('complete');
    expect(forEpisode).toHaveBeenCalledTimes(2);
  });

  describe("a season pack's stored episode", () => {
    const GB = 1024 ** 3;
    const healthy = {
      id: 2,
      file: Buffer.from(JSON.stringify([{ path: 'Show.S01E02.mkv', length: GB }])),
      quality: null,
      videoCodec: null,
      streamingScore: 10,
      hasVideo: true,
    };
    // The pack's swarm failed: only its stored E02 lets it play ahead of the healthy source.
    const prepare = (
      packFile: Buffer | null,
      storage: ReturnType<typeof storageOf> & { isFileComplete?: jest.Mock }
    ) => {
      const pack = {
        id: 1,
        file: packFile,
        quality: null,
        videoCodec: null,
        streamingScore: 100,
        hasVideo: true,
      };
      return new PlayablePreparationService({
        mediaService: {
          getTVShowByMediaId: jest.fn().mockResolvedValue({
            local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime: null },
          }),
          markShowAsWatching: jest.fn(),
          getSeason: jest
            .fn()
            .mockResolvedValue({ episodes: [{ id: 82, episodeNumber: 2, airDate: null }] }),
        } as never,
        sourceService: {
          getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([
            { source: pack, videoFilePath: 'Show S01/Show.S01E02.mkv', matchKind: 'single' },
            { source: healthy, videoFilePath: 'Show.S01E02.mkv', matchKind: 'single' },
          ]),
        } as never,
        storage: storage as never,
        sourceHealth: { hasFailed: (id: number) => id === 1 },
      })
        .prepare(
          { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 2 },
          {
            through: 'sources',
            preferences: { quality: 'auto', allowHevc: true },
            workClass: 'interactive',
          }
        )
        .then(prepared => prepared.source?.id);
    };
    const packFile = Buffer.from(
      JSON.stringify([
        { path: 'Show S01/Show.S01E01.mkv', length: GB },
        { path: 'Show S01/Show.S01E02.mkv', length: GB },
      ])
    );
    // E01 is complete, so the pack's recorded completion says so
    const packStorage = (episodeComplete: boolean) => ({
      ...storageOf(id => (id === 1 ? { videoCompletedAt: new Date() } : null)),
      isFileComplete: jest.fn(async (_id: number, path: string) =>
        path === 'Show S01/Show.S01E02.mkv' ? episodeComplete : true
      ),
    });

    it('is not taken from the completion of its other episodes', async () => {
      expect(await prepare(packFile, packStorage(false))).toBe(healthy.id);
    });

    it('plays first once the episode file itself is complete', async () => {
      expect(await prepare(packFile, packStorage(true))).toBe(1);
    });

    it('is not assumed while the torrent, and so the episode file, is unknown', async () => {
      expect(await prepare(null, packStorage(true))).toBe(healthy.id);
    });

    it('plays the linked file that is complete when the pack holds the episode twice', async () => {
      const pack = {
        id: 1,
        file: Buffer.from(
          JSON.stringify([
            { path: 'Show S01/Show.S01E02.mkv', length: GB },
            { path: 'Show S01/Show.S01E02.v2.mkv', length: GB },
          ])
        ),
        quality: null,
        videoCodec: null,
        streamingScore: 100,
        hasVideo: true,
      };
      const prepared = await new PlayablePreparationService({
        mediaService: {
          getTVShowByMediaId: jest.fn().mockResolvedValue({
            local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime: null },
          }),
          markShowAsWatching: jest.fn(),
          getSeason: jest
            .fn()
            .mockResolvedValue({ episodes: [{ id: 82, episodeNumber: 2, airDate: null }] }),
        } as never,
        sourceService: {
          getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([
            { source: pack, videoFilePath: 'Show S01/Show.S01E02.mkv', matchKind: 'single' },
            { source: pack, videoFilePath: 'Show S01/Show.S01E02.v2.mkv', matchKind: 'single' },
            { source: healthy, videoFilePath: 'Show.S01E02.mkv', matchKind: 'single' },
          ]),
        } as never,
        storage: {
          ...storageOf(id => (id === 1 ? { videoCompletedAt: new Date() } : null)),
          isFileComplete: jest.fn(async (_id: number, path: string) => path.endsWith('.v2.mkv')),
        } as never,
        sourceHealth: { hasFailed: (id: number) => id === 1 },
      }).prepare(
        { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 2 },
        {
          through: 'sources',
          preferences: { quality: 'auto', allowHevc: true },
          workClass: 'interactive',
        }
      );

      expect(prepared.target).toMatchObject({
        source: { id: 1 },
        filePath: 'Show S01/Show.S01E02.v2.mkv',
      });
    });
  });

  it('opens an episode on the source its prefetch downloads, after a stored one', async () => {
    const episodeSource = (id: number, streamingScore: number) => ({
      id,
      // Its torrent holds the episode's file alone
      file: Buffer.from(JSON.stringify([{ path: `Show.S01E04.${'abc'[id - 1]}.mkv`, length: 1 }])),
      quality: null,
      videoCodec: null,
      streamingScore,
      hasVideo: true,
      audioLangProbed: null as string[] | null,
    });
    const prefetched = episodeSource(1, 10);
    const better = episodeSource(2, 100);
    const downloaded = episodeSource(3, 5);
    const prepare = (
      stored: number[],
      preferSourceIds?: number[],
      failed: number[] = [],
      languagePrefetchSourceId?: number,
      audioLanguage?: string
    ) =>
      new PlayablePreparationService({
        mediaService: {
          getTVShowByMediaId: jest.fn().mockResolvedValue({
            local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime: null },
          }),
          markShowAsWatching: jest.fn(),
          getSeason: jest
            .fn()
            .mockResolvedValue({ episodes: [{ id: 81, episodeNumber: 4, airDate: null }] }),
        } as never,
        sourceService: {
          getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([
            { source: better, videoFilePath: 'Show.S01E04.b.mkv', matchKind: 'single' },
            { source: prefetched, videoFilePath: 'Show.S01E04.a.mkv', matchKind: 'single' },
            { source: downloaded, videoFilePath: 'Show.S01E04.c.mkv', matchKind: 'single' },
          ]),
        } as never,
        storage: storageOf(id =>
          stored.includes(id) ? { videoCompletedAt: new Date() } : null
        ) as never,
        sourceHealth: { hasFailed: (id: number) => failed.includes(id) },
      }).prepare(
        { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 4 },
        {
          through: 'sources',
          preferences: {
            quality: 'auto',
            allowHevc: true,
            ...(audioLanguage ? { audioLanguage } : {}),
          },
          workClass: 'interactive',
          ...(preferSourceIds ? { preferSourceIds } : {}),
          languagePrefetchSourceId,
        }
      );

    expect((await prepare([], [1])).source).toBe(prefetched);
    expect((await prepare([3], [1])).source).toBe(downloaded);
    expect((await prepare([3], [1], [], 1)).source).toBe(prefetched);
    expect((await prepare([3], [1], [1], 1)).source).toBe(downloaded);
    expect((await prepare([])).source).toBe(better);
    // Its swarm failed since: the ranking's healthy source plays instead.
    expect((await prepare([], [1], [1])).source).toBe(better);

    // The language search fell back to a Japanese file: a stored English one plays first
    prefetched.audioLangProbed = ['ja'];
    downloaded.audioLangProbed = ['en'];
    expect((await prepare([3], [1], [], 1, 'en')).source).toBe(downloaded);
    // Confirmed in English, the search's pick stays first
    prefetched.audioLangProbed = ['en'];
    expect((await prepare([3], [1], [], 1, 'en')).source).toBe(prefetched);
    // No stored file has English either: the fallback still plays
    prefetched.audioLangProbed = ['ja'];
    downloaded.audioLangProbed = ['ja'];
    expect((await prepare([3], [1], [], 1, 'en')).source).toBe(prefetched);
  });

  /** Sources whose target resolution proves them fake, the way PlaybackTargetService does. */
  const fakeAwareTargets = (fakeIds: number[]) => ({
    forMovie: jest.fn(async (_movieId: number, source: { id: number; hasVideo?: boolean }) => {
      if (fakeIds.includes(source.id)) {
        source.hasVideo = false;
        throw new Error('Source does not contain a video file');
      }
      return { source, filePath: 'movie.mkv', matchKind: 'movie' };
    }),
  });
  const candidate = (id: number, streamingScore: number, hasVideo: boolean | null = null) => ({
    id,
    file: Buffer.from(String(id)),
    quality: null,
    videoCodec: null,
    streamingScore,
    hasVideo,
  });
  const movieService = (sources: unknown[]) => ({
    requestMovieVerification: jest.fn(),
    getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue(sources),
    processSourceMetadata: jest.fn(),
  });
  const warmOptions = (onSourceAttempt?: jest.Mock) => ({
    through: 'warm' as const,
    preferences: { quality: 'auto' as const, allowHevc: true },
    workClass: 'interactive' as const,
    ...(onSourceAttempt ? { onSourceAttempt } : {}),
  });

  it.each([
    ['it', null, 'it'],
    ['original', null, 'ja'],
    ['it', 'fr', 'fr'],
  ])(
    'uses the profile audio %s with anime override %s when omitted',
    async (normal, anime, expected) => {
      const sourceService = movieService([candidate(1, 100)]);
      const users = {
        findAudioPreference: jest.fn().mockResolvedValue({ default: normal, anime }),
      };
      const service = new PlayablePreparationService({
        sourceService: sourceService as never,
        users: users as never,
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({
            local: { id: 7 },
            detail: { mediaType: 'movie', originalLanguage: 'ja', genres: [{ id: 16 }] },
          }),
        } as never,
      });
      const onProfileAudio = jest.fn();
      const options = {
        ...warmOptions(),
        through: 'sources' as const,
        userId: 'viewer',
        onProfileAudio,
      };
      await service.prepare({ kind: 'movie', mediaId: 42 }, options);
      expect(onProfileAudio).toHaveBeenCalledWith(expected);
      expect(sourceService.getSourcesForMovieWithOnDemandSearch.mock.calls[0][2]).toBe(expected);
      await service.prepare(
        { kind: 'movie', mediaId: 42 },
        { ...options, preferences: { ...options.preferences, audioLanguage: 'es' } }
      );
      expect(sourceService.getSourcesForMovieWithOnDemandSearch.mock.calls[1][2]).toBe('es');
      expect(users.findAudioPreference).toHaveBeenCalledTimes(1);
    }
  );

  it('prefers direct files only when enabled and keeps the requested language ahead of transport', async () => {
    const torrent = { ...candidate(1, 9000, true), audioLangProbed: ['it'] };
    const direct = {
      ...candidate(2, 100, true),
      transport: 'http',
      url: 'sealed',
      filename: 'movie.mp4',
      file: null,
      audioLangProbed: ['it'],
    };
    let prefer = false;
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: { ...movieService([torrent, direct]), preferHttp: () => prefer } as never,
      targets: movieTargets as never,
    });
    const prepare = () =>
      service.prepare(
        { kind: 'movie', mediaId: 42 },
        { ...warmOptions(), preferences: { quality: 'auto', allowHevc: true, audioLanguage: 'it' } }
      );
    expect((await prepare()).source).toBe(torrent);
    prefer = true;
    expect((await prepare()).source).toBe(direct);
    direct.audioLangProbed = ['en'];
    expect((await prepare()).source).toBe(torrent);
  });

  function audioRace(targets: unknown = movieTargets) {
    const warm = { ...candidate(1, 9000, true), audioLangProbed: ['en'] };
    const matches = [2, 3, 4, 5, 6].map(id => ({
      ...candidate(id, 8000 - id),
      file: null,
      audioLangEstimate: ['it'],
    }));
    const sources = movieService([warm, ...matches]);
    const warmup = {
      getState: () => ({ sourceId: 1, playableKey: 'm:42', state: 'ready' }),
      warm: jest.fn().mockResolvedValue({ state: 'warming' }),
    };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: sources as never,
      warmup: warmup as never,
      targets: targets as never,
    });
    const prepare = (signal?: AbortSignal, sourceId?: number) =>
      service.prepare(
        { kind: 'movie', mediaId: 42 },
        {
          ...warmOptions(),
          signal,
          sourceId,
          preferences: { quality: 'auto', allowHevc: true, audioLanguage: 'it' },
        }
      );
    return { warm, matches, prepare, warmup, lookup: sources.processSourceMetadata };
  }

  it('tries four ranked Italian matches together and takes a playable result without waiting for slower peers', async () => {
    const { matches, prepare, lookup, warmup } = audioRace();
    const winner = { ...matches[3], file: Buffer.from('torrent'), hasVideo: true };
    lookup.mockImplementation(async (id: number) => {
      if (id === 2) return new Promise(() => {});
      if (id === 3) throw Error('timeout');
      if (id === 4) return { ...matches[2], file: Buffer.from('fake'), hasVideo: false };
      return winner;
    });
    expect((await prepare()).source).toBe(winner);
    expect(lookup.mock.calls.map(args => args[0])).toEqual([2, 3, 4, 5]);
    expect(warmup.warm).toHaveBeenCalledTimes(1);
    expect(warmup.warm.mock.calls[0][0].source).toBe(winner);
  });

  it('falls back to the warm target when a matching torrent cannot yield a movie file', async () => {
    const forMovie = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockImplementation(movieTargets.forMovie);
    const { warm, matches, prepare, lookup, warmup } = audioRace({ forMovie });
    lookup.mockResolvedValue({ ...matches[0], file: Buffer.from('torrent'), hasVideo: true });
    expect((await prepare()).source).toBe(warm);
    expect(forMovie).toHaveBeenCalledTimes(2);
    expect(warmup.warm).toHaveBeenCalledTimes(1);
    expect(warmup.warm.mock.calls[0][0].source).toBe(warm);
  });

  it('keeps the warmed source if no Italian lookup succeeds', async () => {
    const { warm, prepare, lookup } = audioRace();
    lookup.mockRejectedValue(Error('no metadata'));
    expect((await prepare()).source).toBe(warm);
  });

  it('bounds the time spent waiting on slow matches before returning the warm fallback', async () => {
    jest.useFakeTimers();
    try {
      const { warm, prepare, lookup } = audioRace();
      lookup.mockReturnValue(new Promise(() => {}));
      const pending = prepare();
      await jest.advanceTimersByTimeAsync(1501);
      expect((await pending).source).toBe(warm);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not replace the live slot after the viewer navigates away', async () => {
    const { prepare, lookup, warmup } = audioRace();
    const controller = new AbortController();
    lookup.mockImplementation(async () => {
      controller.abort();
    });
    await expect(prepare(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(warmup.warm).not.toHaveBeenCalled();
  });

  it('takes the requested quality among Italian matches whose files are known', async () => {
    const warm = { ...candidate(1, 9000, true), audioLangProbed: ['en'], quality: Quality['4K'] };
    // Ranked first, but of unknown quality
    const unknown = { ...candidate(2, 8000), audioLangEstimate: ['it'] };
    const uhd = { ...candidate(3, 7000), audioLangEstimate: ['it'], quality: Quality['4K'] };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: movieService([warm, unknown, uhd]) as never,
      // The English 4K file is already downloaded, so it is picked before the language search
      storage: storageOf(id => (id === 1 ? { videoCompletedAt: new Date() } : null)) as never,
      targets: movieTargets as never,
    });
    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        ...warmOptions(),
        preferences: { quality: Quality['4K'], allowHevc: true, audioLanguage: 'it' },
      }
    );
    expect(prepared.source).toBe(uhd);
  });

  it('respects a manually selected source even with a different audio preference', async () => {
    const { warm, prepare, lookup } = audioRace();
    expect((await prepare(undefined, warm.id)).source).toBe(warm);
    expect(lookup).not.toHaveBeenCalled();
  });

  /** A media-load client where only sources of at most `room` bytes fit. */
  const roomFor = (room: number) => ({
    ...storageOf(() => null),
    playbackFits: jest.fn(async (items: Array<{ sourceId: number; bytes: number }>) =>
      items.map(item => item.bytes <= room)
    ),
  });

  /** A source whose torrent lists these files. */
  const withFiles = (
    id: number,
    score: number,
    files: Array<{ path: string; length: number }>
  ) => ({
    ...candidate(id, score),
    size: files.reduce((sum, file) => sum + file.length, 0),
    file: Buffer.from(JSON.stringify(files)),
  });

  it('skips sources too large for storage and counts only the rest', async () => {
    const huge = withFiles(1, 9, [{ path: 'Movie/movie.mkv', length: 43e9 }]);
    const small = withFiles(2, 8, [{ path: 'Movie/movie.mkv', length: 4e9 }]);
    const onSourceAttempt = jest.fn();
    const storage = roomFor(10e9);
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: movieService([huge, small]) as never,
      storage: storage as never,
      targets: movieTargets as never,
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      warmOptions(onSourceAttempt)
    );

    expect(storage.playbackFits).toHaveBeenCalledWith([
      { sourceId: 1, bytes: 43e9, path: 'Movie/movie.mkv' },
      { sourceId: 2, bytes: 4e9, path: 'Movie/movie.mkv' },
    ]);
    expect(prepared.source).toBe(small);
    expect(onSourceAttempt.mock.calls.map(([attempt]) => attempt)).toEqual([
      { sourceId: 2, position: 1, total: 1 },
    ]);
  });

  describe('with a source the viewer chose', () => {
    const prepareChosen = (sources: unknown[], sourceId: number, extra: object = {}) =>
      new PlayablePreparationService({
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
        } as never,
        sourceService: movieService(sources) as never,
        targets: movieTargets as never,
        ...extra,
      }).prepare(
        { kind: 'movie', mediaId: 42 },
        { ...warmOptions(), preferences: { quality: 'auto', allowHevc: false }, sourceId }
      );

    it('plays it over a better-ranked source', async () => {
      const best = candidate(1, 9);
      const picked = candidate(2, 1);
      expect((await prepareChosen([best, picked], 2)).source).toBe(picked);
    });

    it.each([
      ['its codec is not supported', { videoCodec: VideoCodec.X265 }],
      ['it is known to hold no video', { hasVideo: false }],
    ])('falls back to the other sources when %s', async (_case, fields) => {
      const other = candidate(1, 1);
      const picked = { ...candidate(2, 9), ...fields };
      expect((await prepareChosen([other, picked], 2)).source).toBe(other);
    });

    it('starts it from its peers when its file list is unknown, without asking the caches', async () => {
      const best = candidate(1, 9);
      const picked = { ...candidate(2, 1), file: null };
      const sourceService = movieService([best, picked]);
      const forMovie = jest.fn().mockImplementation(movieTargets.forMovie);
      const prepared = await new PlayablePreparationService({
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
        } as never,
        sourceService: sourceService as never,
        targets: { ...movieTargets, forMovie } as never,
      }).prepare(
        { kind: 'movie', mediaId: 42 },
        { ...warmOptions(), preferences: { quality: 'auto', allowHevc: false }, sourceId: 2 }
      );
      expect(prepared.source).toBe(picked);
      expect(forMovie).toHaveBeenCalledWith(7, picked);
      expect(sourceService.processSourceMetadata).not.toHaveBeenCalled();
    });

    it('falls back to a source that fits when it is too large for storage', async () => {
      const huge = withFiles(5, 9, [{ path: 'Movie/movie.mkv', length: 43e9 }]);
      const small = withFiles(2, 8, [{ path: 'Movie/movie.mkv', length: 4e9 }]);
      const prepared = await prepareChosen([huge, small], 5, { storage: roomFor(10e9) });
      expect(prepared.noRoom).toBeUndefined();
      expect(prepared.source).toBe(small);
    });
  });

  it('sizes a movie by its main video, and leaves a source with unknown files to admission', async () => {
    // The whole pack would not fit, but only its largest video is streamed
    const pack = withFiles(1, 9, [
      { path: 'Movie/movie.mkv', length: 8e9 },
      { path: 'Movie/extras/making-of.mkv', length: 6e9 },
      { path: 'Movie/movie.srt', length: 1e5 },
    ]);
    const unknown = { ...candidate(2, 8), size: 43e9, file: null };
    const storage = roomFor(10e9);
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: movieService([pack, unknown]) as never,
      storage: storage as never,
      targets: movieTargets as never,
    });

    const prepared = await service.prepare({ kind: 'movie', mediaId: 42 }, warmOptions());

    expect(storage.playbackFits).toHaveBeenCalledWith([
      { sourceId: 1, bytes: 8e9, path: 'Movie/movie.mkv' },
    ]);
    expect(prepared.source).toBe(pack);
  });

  it('reports no room when no source fits, and tries them all when the engine cannot tell', async () => {
    const sources = () => [
      withFiles(1, 9, [{ path: 'movie.mkv', length: 43e9 }]),
      withFiles(2, 8, [{ path: 'movie.mkv', length: 42e9 }]),
    ];
    const prepare = (storage: unknown, list: unknown[]) =>
      new PlayablePreparationService({
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
        } as never,
        sourceService: movieService(list) as never,
        storage: storage as never,
        targets: movieTargets as never,
      }).prepare({ kind: 'movie', mediaId: 42 }, warmOptions());

    expect(await prepare(roomFor(10e9), sources())).toMatchObject({ source: null, noRoom: true });
    const unknown = { ...storageOf(() => null), playbackFits: jest.fn(async () => null) };
    const list = sources();
    expect(await prepare(unknown, list)).toMatchObject({ source: list[0] });
  });

  it('walks past every fake until a real source and reports each attempt', async () => {
    const sources = [candidate(1, 9), candidate(2, 8), candidate(3, 7), candidate(4, 6)];
    const targets = fakeAwareTargets([1, 2, 3]);
    const onSourceAttempt = jest.fn();
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: movieService(sources) as never,
      targets: targets as never,
      sourceHealth: new SourceHealthService(),
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      warmOptions(onSourceAttempt)
    );

    expect(targets.forMovie.mock.calls.map(([, source]) => source.id)).toEqual([1, 2, 3, 4]);
    expect(prepared).toMatchObject({ source: sources[3], target: { filePath: 'movie.mkv' } });
    expect(onSourceAttempt.mock.calls.map(([attempt]) => attempt)).toEqual([
      { sourceId: 1, position: 1, total: 4 },
      { sourceId: 2, position: 2, total: 4 },
      { sourceId: 3, position: 3, total: 4 },
      { sourceId: 4, position: 4, total: 4 },
    ]);
  });

  it('reports exhaustion once every source proves fake', async () => {
    const sources = [candidate(1, 9), candidate(2, 8)];
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: movieService(sources) as never,
      targets: fakeAwareTargets([1, 2]) as never,
      sourceHealth: new SourceHealthService(),
    });

    const prepared = await service.prepare({ kind: 'movie', mediaId: 42 }, warmOptions());

    expect(prepared).toMatchObject({ source: null, target: null, exhausted: true });
  });

  it('never picks a source already known to be fake', async () => {
    const sources = [candidate(1, 9, false), candidate(2, 1)];
    const targets = fakeAwareTargets([]);
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: movieService(sources) as never,
      targets: targets as never,
      sourceHealth: new SourceHealthService(),
    });
    const onSourceAttempt = jest.fn();

    await service.prepare({ kind: 'movie', mediaId: 42 }, warmOptions(onSourceAttempt));

    expect(targets.forMovie.mock.calls.map(([, source]) => source.id)).toEqual([2]);
    expect(onSourceAttempt).toHaveBeenCalledWith({ sourceId: 2, position: 2, total: 2 });
  });

  it('prefers a recently played source among close candidates, but never over the asked quality', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const seeded = { ...candidate(1, 3_100), quality: Quality.FHD, broadcasters: 20 };
    const played = {
      ...candidate(2, 3_000),
      quality: Quality.HD,
      broadcasters: 15,
      lastPlayedOn: today,
    };
    const prepare = (quality: Quality | 'auto') =>
      new PlayablePreparationService({
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
        } as never,
        sourceService: movieService([seeded, played]) as never,
      }).prepare(
        { kind: 'movie', mediaId: 42 },
        { ...warmOptions(), through: 'sources', preferences: { quality, allowHevc: true } }
      );

    expect((await prepare('auto')).source).toBe(played);
    expect((await prepare(Quality.FHD)).source).toBe(seeded);
  });

  it('plays a release made for another language last, whatever its rank or quality', async () => {
    const french = {
      ...candidate(1, 9_000),
      quality: Quality.FHD,
      languages: [Language.FRENCH, Language.MULTI],
    };
    const neutral = { ...candidate(2, 3_000), quality: Quality.HD, languages: [Language.MULTI] };
    const prepare = (quality: Quality | 'auto', audioLanguages?: string[]) =>
      new PlayablePreparationService({
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
        } as never,
        sourceService: movieService([french, neutral]) as never,
      }).prepare(
        { kind: 'movie', mediaId: 42 },
        {
          ...warmOptions(),
          through: 'sources',
          preferences: { quality, allowHevc: true, ...(audioLanguages ? { audioLanguages } : {}) },
        }
      );

    expect((await prepare('auto')).source).toBe(neutral);
    expect((await prepare(Quality.FHD)).source).toBe(neutral);
    // A French viewer gets it first.
    expect((await prepare('auto', ['fr-FR'])).source).toBe(french);
  });

  it('plays a release likely in the chosen audio language first, whatever its quality', async () => {
    const japanese = {
      ...candidate(1, 9_000),
      quality: Quality.FHD,
      audioLangEstimate: ['ja'],
    };
    const dubbed = { ...candidate(2, 3_000), quality: Quality.HD, audioLangEstimate: ['ja', 'en'] };
    const prepare = (quality: Quality | 'auto', audioLanguage?: string) =>
      new PlayablePreparationService({
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
        } as never,
        sourceService: movieService([japanese, dubbed]) as never,
      }).prepare(
        { kind: 'movie', mediaId: 42 },
        {
          ...warmOptions(),
          through: 'sources',
          preferences: { quality, allowHevc: true, ...(audioLanguage ? { audioLanguage } : {}) },
        }
      );

    expect((await prepare('auto')).source).toBe(japanese);
    expect((await prepare('auto', 'en')).source).toBe(dubbed);
    expect((await prepare(Quality.FHD, 'en')).source).toBe(dubbed);
    expect((await prepare('auto', 'ja')).source).toBe(japanese);
  });

  it('keeps the chosen audio first with a requested quality, even in a release for another market', async () => {
    // Its file has French audio; the viewer, whose device is English, chose French.
    const french = {
      ...candidate(1, 3_000),
      quality: Quality.HD,
      languages: [Language.FRENCH],
      audioLangProbed: ['fr'],
    };
    const english = { ...candidate(2, 9_000), quality: Quality.FHD, audioLangProbed: ['en'] };
    const source = await new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: movieService([french, english]) as never,
    })
      .prepare(
        { kind: 'movie', mediaId: 42 },
        {
          ...warmOptions(),
          through: 'sources',
          preferences: {
            quality: Quality.FHD,
            allowHevc: true,
            audioLanguages: ['en-US'],
            audioLanguage: 'fr',
          },
        }
      )
      .then(result => result.source);
    expect(source).toBe(french);
  });

  it('plays releases named as needing video conversion after the rest', async () => {
    const hi10p = { ...candidate(1, 9_000), videoCodec: VideoCodec.X264_10BIT };
    const hevc = { ...candidate(2, 6_000), videoCodec: VideoCodec.X265 };
    const plain = { ...candidate(3, 3_000), videoCodec: VideoCodec.X264 };
    const prepare = (decodesHevc: boolean) =>
      new PlayablePreparationService({
        mediaService: {
          getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
        } as never,
        sourceService: movieService([hi10p, hevc, plain]) as never,
      }).prepare(
        { kind: 'movie', mediaId: 42 },
        {
          ...warmOptions(),
          through: 'sources',
          preferences: { quality: 'auto', allowHevc: true, decodesHevc },
        }
      );

    expect((await prepare(false)).source).toBe(plain);
    expect((await prepare(true)).source).toBe(hevc);
  });

  it('is exhausted without trying anything when every source is known fake', async () => {
    const targets = fakeAwareTargets([]);
    const sourceService = movieService([candidate(1, 9, false), candidate(2, 1, false)]);
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: sourceService as never,
      targets: targets as never,
    });

    const prepared = await service.prepare({ kind: 'movie', mediaId: 42 }, warmOptions());

    expect(prepared.exhausted).toBe(true);
    expect(targets.forMovie).not.toHaveBeenCalled();
  });

  it('queues background verification while no candidate is verified', async () => {
    const sourceService = movieService([candidate(1, 9)]);
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: sourceService as never,
    });

    await service.prepare(
      { kind: 'movie', mediaId: 42 },
      { ...warmOptions(), through: 'sources', workClass: 'background' }
    );

    expect(sourceService.requestMovieVerification).toHaveBeenCalledWith(7, 10);
  });

  it('prepares the chosen movie source even when the client asked to avoid it', async () => {
    const picked = {
      id: 1,
      file: Buffer.from('a'),
      quality: null,
      videoCodec: null,
      streamingScore: 1,
    };
    const ranked = {
      id: 2,
      file: Buffer.from('b'),
      quality: null,
      videoCodec: null,
      streamingScore: 9,
    };
    const targets = {
      forMovie: jest.fn(async (_movieId: number, source: { id: number }) => ({
        source,
        filePath: 'movie.mkv',
        matchKind: 'movie',
      })),
    };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([picked, ranked]),
        processSourceMetadata: jest.fn(),
      } as never,
      targets: targets as never,
    });

    // It failed on this player before, and the viewer picks it again
    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        sourceId: 1,
        avoidSourceIds: [1],
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'interactive',
      }
    );

    expect(prepared).toMatchObject({ source: picked });
  });

  it('moves to the next source when the chosen movie source holds no video', async () => {
    const fake = {
      id: 1,
      file: Buffer.from('a'),
      quality: null,
      videoCodec: null,
      streamingScore: 9,
    };
    const real = {
      id: 2,
      file: Buffer.from('b'),
      quality: null,
      videoCodec: null,
      streamingScore: 1,
    };
    const health = new SourceHealthService();
    const targets = {
      forMovie: jest.fn(async (_movieId: number, source: { id: number }) => {
        if (source.id === 1) {
          health.markFailed(1);
          throw new Error('Source does not contain a video file');
        }
        return { source, filePath: 'movie.mkv', matchKind: 'movie' };
      }),
    };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([fake, real]),
        processSourceMetadata: jest.fn(),
      } as never,
      targets: targets as never,
      sourceHealth: health,
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'interactive',
      }
    );

    expect(targets.forMovie.mock.calls.map(([, source]) => source.id)).toEqual([1, 2]);
    expect(prepared).toMatchObject({ source: real, target: { filePath: 'movie.mkv' } });
  });

  it('falls back from a chosen movie source to a stored one whose swarm failed', async () => {
    const movieSource = (id: number, streamingScore: number) => ({
      id,
      file: Buffer.from(String(id)),
      quality: null,
      videoCodec: null,
      streamingScore,
      hasVideo: true,
    });
    const chosenSource = movieSource(10, 9);
    const stored = movieSource(20, 1);
    const health = new SourceHealthService();
    health.markFailed(20);
    const targets = {
      forMovie: jest.fn(async (_movieId: number, source: { id: number }) => {
        if (source.id === 10) {
          health.markFailed(10);
          throw new Error('Source does not contain a video file');
        }
        return { source, filePath: 'movie.mkv', matchKind: 'movie' };
      }),
    };
    const prepared = await new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([chosenSource, stored]),
        processSourceMetadata: jest.fn(),
      } as never,
      storage: storageOf(id => (id === 20 ? { videoCompletedAt: new Date() } : null)) as never,
      targets: targets as never,
      sourceHealth: health,
    }).prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        sourceId: 10,
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'interactive',
      }
    );

    // The chosen source goes first; the stored copy plays though its swarm failed.
    expect(targets.forMovie.mock.calls.map(([, source]) => source.id)).toEqual([10, 20]);
    expect(prepared).toMatchObject({ source: stored, target: { filePath: 'movie.mkv' } });
  });

  it('falls back from a chosen movie source to a stored one before a better-ranked fresh one', async () => {
    const movieSource = (id: number, streamingScore: number) => ({
      id,
      file: Buffer.from(String(id)),
      quality: null,
      videoCodec: null,
      streamingScore,
      hasVideo: true,
    });
    const chosenSource = movieSource(10, 9);
    const stored = movieSource(20, 1);
    const fresh = movieSource(30, 5);
    const health = new SourceHealthService();
    const targets = {
      forMovie: jest.fn(async (_movieId: number, source: { id: number }) => {
        if (source.id === 10) {
          health.markFailed(10);
          throw new Error('Source does not contain a video file');
        }
        return { source, filePath: 'movie.mkv', matchKind: 'movie' };
      }),
    };
    const prepared = await new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest
          .fn()
          .mockResolvedValue([chosenSource, stored, fresh]),
        processSourceMetadata: jest.fn(),
      } as never,
      storage: storageOf(id => (id === 20 ? { videoCompletedAt: new Date() } : null)) as never,
      targets: targets as never,
      sourceHealth: health,
    }).prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        sourceId: 10,
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'interactive',
      }
    );

    expect(targets.forMovie.mock.calls.map(([, source]) => source.id)).toEqual([10, 20]);
    expect(prepared).toMatchObject({ source: stored });
  });

  it('prepares a backup by resolving another source without warming it', async () => {
    const primary = {
      id: 1,
      file: Buffer.from('a'),
      quality: null,
      videoCodec: null,
      streamingScore: 9,
    };
    const backup = {
      id: 2,
      file: Buffer.from('b'),
      quality: null,
      videoCodec: null,
      streamingScore: 1,
    };
    const warmup = { warm: jest.fn() };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([primary, backup]),
        processSourceMetadata: jest.fn(),
      } as never,
      warmup: warmup as never,
      targets: movieTargets as never,
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        resolveOnly: true,
        avoidSourceIds: [1],
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'background',
      }
    );

    expect(prepared).toMatchObject({ source: backup, target: movieTarget(backup), state: 'cold' });
    expect(warmup.warm).not.toHaveBeenCalled();
  });

  it.each([
    [2, 2],
    // A chosen source that is no longer a candidate: the usual pick
    [3, 1],
  ])('plays the source the viewer chose (%i) while it is a candidate', async (sourceId, played) => {
    const best = {
      id: 1,
      file: Buffer.from('a'),
      quality: null,
      videoCodec: null,
      streamingScore: 9,
    };
    const dubbed = {
      id: 2,
      file: Buffer.from('b'),
      quality: null,
      videoCodec: null,
      streamingScore: 1,
    };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        requestMovieVerification: jest.fn(),
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([best, dubbed]),
        processSourceMetadata: jest.fn(),
      } as never,
      warmup: { warm: jest.fn() } as never,
      targets: movieTargets as never,
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        resolveOnly: true,
        sourceId,
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'interactive',
      }
    );

    expect(prepared.source?.id).toBe(played);
  });

  it('falls back to magnet playback when source metadata cannot be resolved', async () => {
    const source = {
      id: 208,
      file: undefined,
      hash: 'a'.repeat(40),
      magnetLink: 'magnet:?xt=urn:btih:test',
      quality: null,
      videoCodec: null,
    };
    const media = {
      local: {
        id: 7,
        mediaId: 42,
        imdbId: 'tt0000001',
        title: 'Test Movie',
        contentDirectoriesSearched: [],
      },
    };
    const mediaService = {
      getMovieByMediaId: jest.fn().mockResolvedValue(media),
    };
    const sourceService = {
      requestMovieVerification: jest.fn(),
      getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([source]),
      processSourceMetadata: jest
        .fn()
        .mockRejectedValue(new Error('Source metadata could not be resolved')),
      getSourcesForMovie: jest.fn().mockResolvedValue([source]),
    };
    const warmup = {
      warm: jest.fn().mockResolvedValue({ state: 'warming' }),
    };
    const service = new PlayablePreparationService({
      mediaService: mediaService as never,
      sourceService: sourceService as never,
      warmup: warmup as never,
      targets: movieTargets as never,
    });
    const playable: PlayableRef = { kind: 'movie', mediaId: 42 };

    const prepared = await service.prepare(playable, {
      through: 'warm',
      preferences: { quality: 'auto', allowHevc: true },
      workClass: 'interactive',
      ownerKey: 'm:42',
    });

    expect(prepared).toMatchObject({ playable, source, state: 'warming' });
    expect(sourceService.processSourceMetadata).toHaveBeenCalledWith(208);
    expect(warmup.warm).toHaveBeenCalledWith(movieTarget(source), 'm:42', 'm:42', {});
  });

  it('does not report metadata readiness when the selected source has no file', async () => {
    const source = {
      id: 208,
      file: undefined,
      hash: 'a'.repeat(40),
      magnetLink: 'magnet:?xt=urn:btih:test',
      quality: null,
      videoCodec: null,
    };
    const mediaService = {
      getMovieByMediaId: jest.fn().mockResolvedValue({
        local: {
          id: 7,
          mediaId: 42,
          imdbId: 'tt0000001',
          title: 'Test Movie',
          contentDirectoriesSearched: [],
        },
      }),
    };
    const sourceService = {
      requestMovieVerification: jest.fn(),
      getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([source]),
      processSourceMetadata: jest.fn().mockResolvedValue(undefined),
      getSourcesForMovie: jest.fn().mockResolvedValue([source]),
    };
    const warmup = { warm: jest.fn() };
    const service = new PlayablePreparationService({
      mediaService: mediaService as never,
      sourceService: sourceService as never,
      warmup: warmup as never,
      targets: movieTargets as never,
    });

    await expect(
      service.prepare(
        { kind: 'movie', mediaId: 42 },
        {
          through: 'metadata',
          preferences: { quality: 'auto', allowHevc: true },
          workClass: 'interactive',
        }
      )
    ).resolves.toMatchObject({ source, state: 'metadata' });
    expect(warmup.warm).not.toHaveBeenCalled();
  });

  it('drops a fallback source if refresh removes it or makes it incompatible', async () => {
    const source = {
      id: 208,
      file: undefined,
      hash: 'a'.repeat(40),
      magnetLink: 'magnet:?xt=urn:btih:test',
      quality: null,
      videoCodec: null,
    };
    const mediaService = {
      getMovieByMediaId: jest.fn().mockResolvedValue({
        local: {
          id: 7,
          mediaId: 42,
          imdbId: 'tt0000001',
          title: 'Test Movie',
          contentDirectoriesSearched: [],
        },
      }),
    };
    const sourceService = {
      requestMovieVerification: jest.fn(),
      getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([source]),
      processSourceMetadata: jest.fn().mockResolvedValue(undefined),
      getSourcesForMovie: jest.fn().mockResolvedValue([]),
    };
    const warmup = { warm: jest.fn() };
    const service = new PlayablePreparationService({
      mediaService: mediaService as never,
      sourceService: sourceService as never,
      warmup: warmup as never,
      targets: movieTargets as never,
    });

    await expect(
      service.prepare(
        { kind: 'movie', mediaId: 42 },
        {
          through: 'warm',
          preferences: { quality: 'auto', allowHevc: true },
          workClass: 'interactive',
        }
      )
    ).resolves.toMatchObject({ source: null, state: 'metadata' });
    expect(warmup.warm).not.toHaveBeenCalled();
  });

  it('keeps the selected movie source cold when its file list cannot be resolved', async () => {
    const source = { id: 9, quality: Quality.FHD, streamingScore: 10, file: Buffer.from('t') };
    const warmup = { warm: jest.fn() };
    const service = new PlayablePreparationService({
      mediaService: {
        getMovieByMediaId: jest.fn().mockResolvedValue({ local: { id: 7 } }),
      } as never,
      sourceService: {
        getSourcesForMovieWithOnDemandSearch: jest.fn().mockResolvedValue([source]),
        requestMovieVerification: jest.fn(),
      } as never,
      warmup: warmup as never,
      targets: { forMovie: jest.fn().mockRejectedValue(new Error('metadata timeout')) } as never,
    });

    const prepared = await service.prepare(
      { kind: 'movie', mediaId: 42 },
      {
        through: 'warm',
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'interactive',
      }
    );

    expect(prepared).toMatchObject({ source, target: null, state: 'cold' });
    expect(prepared.warmup.state).toBe('failed');
    expect(warmup.warm).not.toHaveBeenCalled();
  });

  describe('episodes under a bitrate cap', () => {
    const GB = 1024 ** 3;
    const torrent = (files: Array<{ path: string; length: number }>) =>
      Buffer.from(JSON.stringify(files));
    // A 2160p episode release: 6 GB for one 45-minute episode, about 19 Mbit/s
    const heavy = {
      id: 41,
      quality: Quality['4K'],
      streamingScore: 90,
      size: 6 * GB,
      hasVideo: true,
      file: torrent([{ path: 'Show.S01E02.2160p.mkv', length: 6 * GB }]),
    };
    // A season pack: 10 GB in all, but its episode file is 1.2 GB, about 3.8 Mbit/s
    const pack = {
      id: 42,
      quality: Quality.FHD,
      streamingScore: 50,
      size: 10 * GB,
      hasVideo: true,
      file: torrent([
        { path: 'Show S01/Show.S01E01.mkv', length: 1.2 * GB },
        { path: 'Show S01/Show.S01E02.mkv', length: 1.2 * GB },
      ]),
    };
    const setup = (
      episodeRuntime: number | null,
      packMatch: { source: object; videoFilePath: string } = {
        source: pack,
        videoFilePath: 'Show S01/Show.S01E02.mkv',
      }
    ) => {
      const service = new PlayablePreparationService({
        mediaService: {
          getTVShowByMediaId: jest.fn().mockResolvedValue({
            local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime },
          }),
          markShowAsWatching: jest.fn(),
          getSeason: jest
            .fn()
            .mockResolvedValue({ episodes: [{ id: 81, episodeNumber: 2, airDate: null }] }),
        } as never,
        sourceService: {
          getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([
            { source: heavy, videoFilePath: 'Show.S01E02.2160p.mkv', matchKind: 'single' },
            { ...packMatch, matchKind: 'single' },
          ]),
        } as never,
      });
      return (maxBitrateKbps?: number) =>
        service.prepare(
          { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 2 },
          {
            through: 'sources',
            preferences: { quality: 'auto', allowHevc: true, maxBitrateKbps },
            workClass: 'interactive',
          }
        );
    };

    it('prefers a stored or prefetched episode only within the bitrate cap', async () => {
      const prepare = (options: { stored?: number[]; preferSourceIds?: number[] }, cap?: number) =>
        new PlayablePreparationService({
          mediaService: {
            getTVShowByMediaId: jest.fn().mockResolvedValue({
              local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime: 45 },
            }),
            markShowAsWatching: jest.fn(),
            getSeason: jest
              .fn()
              .mockResolvedValue({ episodes: [{ id: 81, episodeNumber: 2, airDate: null }] }),
          } as never,
          sourceService: {
            getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([
              { source: pack, videoFilePath: 'Show S01/Show.S01E02.mkv', matchKind: 'single' },
              { source: heavy, videoFilePath: 'Show.S01E02.2160p.mkv', matchKind: 'single' },
            ]),
          } as never,
          storage: storageOf(id =>
            options.stored?.includes(id) ? { videoCompletedAt: new Date() } : null
          ) as never,
        }).prepare(
          { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 2 },
          {
            through: 'sources',
            preferences: { quality: 'auto', allowHevc: true, maxBitrateKbps: cap },
            workClass: 'interactive',
            ...(options.preferSourceIds ? { preferSourceIds: options.preferSourceIds } : {}),
          }
        );

      // The 19 Mbit/s file is stored or prefetched: it plays when the client has no cap...
      expect((await prepare({ stored: [41] })).source).toBe(heavy);
      expect((await prepare({ preferSourceIds: [41] })).source).toBe(heavy);
      // ...but not over an 8 Mbit/s cap, where the 3.8 Mbit/s episode fits.
      expect((await prepare({ stored: [41] }, 8_000)).source).toBe(pack);
      expect((await prepare({ preferSourceIds: [41] }, 8_000)).source).toBe(pack);
    });

    it('searches the providers when the stored episode is over the bitrate cap', async () => {
      const locally = async (stored: number[], cap?: number) => {
        let answer: boolean | undefined;
        await new PlayablePreparationService({
          mediaService: {
            getTVShowByMediaId: jest.fn().mockResolvedValue({
              local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime: 45 },
            }),
            markShowAsWatching: jest.fn(),
            getSeason: jest
              .fn()
              .mockResolvedValue({ episodes: [{ id: 81, episodeNumber: 2, airDate: null }] }),
          } as never,
          sourceService: {
            getSourcesForEpisodeWithOnDemandSearch: jest.fn(
              async (options: { locallyPlayable?: (found: unknown[]) => Promise<boolean> }) => {
                const found = [
                  { source: pack, videoFilePath: 'Show S01/Show.S01E02.mkv', matchKind: 'single' },
                  { source: heavy, videoFilePath: 'Show.S01E02.2160p.mkv', matchKind: 'single' },
                ];
                answer = await options.locallyPlayable?.(found);
                return found;
              }
            ),
          } as never,
          storage: {
            ...storageOf(id => (stored.includes(id) ? { videoCompletedAt: new Date() } : null)),
            // The pack's own episode file is complete as well.
            isFileComplete: jest.fn(async (id: number) => stored.includes(id)),
          } as never,
        }).prepare(
          { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 2 },
          {
            through: 'warm',
            preferences: { quality: 'auto', allowHevc: true, maxBitrateKbps: cap },
            workClass: 'interactive',
          }
        );
        return answer;
      };

      // The stored 19 Mbit/s file plays without a cap: no need to search.
      expect(await locally([41])).toBe(true);
      // Over an 8 Mbit/s cap it would not be played: the providers are searched.
      expect(await locally([41], 8_000)).toBe(false);
      // A stored episode within the cap still plays without searching.
      expect(await locally([42], 8_000)).toBe(true);
    });

    it('checks the bitrate cap against the stored file of a source linked twice', async () => {
      // The stored E02 is the 6 GB file; the same torrent's 1.2 GB E02 isn't stored.
      const twice = {
        id: 43,
        quality: Quality['4K'],
        streamingScore: 90,
        size: 7.2 * GB,
        hasVideo: true,
        file: torrent([
          { path: 'Show.S01E02.2160p.mkv', length: 6 * GB },
          { path: 'Show.S01E02.1080p.mkv', length: 1.2 * GB },
        ]),
      };
      const prepared = await new PlayablePreparationService({
        mediaService: {
          getTVShowByMediaId: jest.fn().mockResolvedValue({
            local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime: 45 },
          }),
          markShowAsWatching: jest.fn(),
          getSeason: jest
            .fn()
            .mockResolvedValue({ episodes: [{ id: 81, episodeNumber: 2, airDate: null }] }),
        } as never,
        sourceService: {
          getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([
            { source: twice, videoFilePath: 'Show.S01E02.2160p.mkv', matchKind: 'single' },
            { source: twice, videoFilePath: 'Show.S01E02.1080p.mkv', matchKind: 'single' },
            { source: pack, videoFilePath: 'Show S01/Show.S01E02.mkv', matchKind: 'single' },
          ]),
        } as never,
        storage: {
          ...storageOf(id => (id === 43 ? { videoCompletedAt: null } : null)),
          isFileComplete: jest.fn(async (_id: number, path: string) => path.includes('2160p')),
        } as never,
      }).prepare(
        { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 2 },
        {
          through: 'sources',
          preferences: { quality: 'auto', allowHevc: true, maxBitrateKbps: 8_000 },
          workClass: 'interactive',
        }
      );

      // Its 19 Mbit/s stored file is over the 8 Mbit/s cap: the pack's episode fits.
      expect(prepared.source).toBe(pack);
    });

    it('measures a season pack by its episode file when checking storage room', async () => {
      // 5 GB of room: the 6 GB episode does not fit, the pack's 1.2 GB episode does
      const playbackFits = jest.fn(async (items: Array<{ sourceId: number; bytes: number }>) =>
        items.map(item => item.bytes <= 5 * GB)
      );
      const service = new PlayablePreparationService({
        mediaService: {
          getTVShowByMediaId: jest.fn().mockResolvedValue({
            local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1', episodeRuntime: 45 },
          }),
          markShowAsWatching: jest.fn(),
          getSeason: jest
            .fn()
            .mockResolvedValue({ episodes: [{ id: 81, episodeNumber: 2, airDate: null }] }),
        } as never,
        sourceService: {
          getSourcesForEpisodeWithOnDemandSearch: jest.fn().mockResolvedValue([
            { source: heavy, videoFilePath: 'Show.S01E02.2160p.mkv', matchKind: 'single' },
            { source: pack, videoFilePath: 'Show S01/Show.S01E02.mkv', matchKind: 'single' },
          ]),
        } as never,
        storage: { getStorageStates: jest.fn(async () => []), playbackFits } as never,
      });

      const prepared = await service.prepare(
        { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 2 },
        {
          through: 'warm',
          preferences: { quality: 'auto', allowHevc: true },
          workClass: 'interactive',
        }
      );

      expect(playbackFits).toHaveBeenCalledWith([
        { sourceId: 41, bytes: 6 * GB, path: 'Show.S01E02.2160p.mkv' },
        { sourceId: 42, bytes: 1.2 * GB, path: 'Show S01/Show.S01E02.mkv' },
      ]);
      expect(prepared.source).toBe(pack);
    });

    it('ranks a season pack by its episode file, against the show episode length', async () => {
      const prepare = setup(45);
      await expect(prepare(8_000)).resolves.toMatchObject({ source: pack });
      await expect(prepare()).resolves.toMatchObject({ source: heavy });
    });

    it('finds a provider-relative episode path under the torrent folder', async () => {
      // Its 10 GB episode file is over the cap and heavier than the 6 GB source; left unknown,
      // the pack would count as fitting and win.
      const remuxPack = {
        ...pack,
        file: torrent([
          { path: 'Show S01/Show.S01E01.mkv', length: 10 * GB },
          { path: 'Show S01/Show.S01E02.mkv', length: 10 * GB },
        ]),
      };
      const prepare = setup(45, { source: remuxPack, videoFilePath: 'Show.S01E02.mkv' });
      await expect(prepare(8_000)).resolves.toMatchObject({ source: heavy });
    });

    it('leaves the episode file unknown when its relative path matches more than one', async () => {
      // Resolving either 20 GB file would rank the pack after the lighter 6 GB source.
      const ambiguous = {
        ...pack,
        file: torrent([
          { path: 'Show S01/A/Show.S01E02.mkv', length: 20 * GB },
          { path: 'Show S01/B/Show.S01E02.mkv', length: 20 * GB },
        ]),
      };
      const prepare = setup(45, { source: ambiguous, videoFilePath: 'Show.S01E02.mkv' });
      await expect(prepare(8_000)).resolves.toMatchObject({ source: ambiguous });
    });

    it('keeps the order when the show episode length is unknown', async () => {
      await expect(setup(null)(8_000)).resolves.toMatchObject({ source: heavy });
    });
  });

  it('keeps the episode source it tried when no other candidate remains', async () => {
    const source = { id: 31, quality: Quality.FHD, streamingScore: 10, hasVideo: null };
    const mediaService = {
      getTVShowByMediaId: jest
        .fn()
        .mockResolvedValue({ local: { id: 3, mediaId: 900, name: 'Show', imdbId: 'tt1' } }),
      markShowAsWatching: jest.fn(),
      getSeason: jest
        .fn()
        .mockResolvedValue({ episodes: [{ id: 81, episodeNumber: 2, airDate: null }] }),
    };
    const sourceService = {
      getSourcesForEpisodeWithOnDemandSearch: jest
        .fn()
        .mockResolvedValue([{ source, videoFilePath: 'S01E02.mkv', matchKind: 'single' }]),
    };
    const targets = { forEpisode: jest.fn().mockRejectedValue(new Error('no peers')) };
    const health = new SourceHealthService();
    health.markFailed(source.id);
    const service = new PlayablePreparationService({
      mediaService: mediaService as never,
      sourceService: sourceService as never,
      warmup: { warm: jest.fn() } as never,
      targets: targets as never,
      sourceHealth: health,
    });

    const result = await service.prepare(
      { kind: 'episode', showMediaId: 900, seasonNumber: 1, episodeNumber: 2 },
      {
        through: 'warm',
        preferences: { quality: 'auto', allowHevc: true },
        workClass: 'interactive',
      }
    );

    expect(targets.forEpisode).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ source, target: null, state: 'cold' });
    expect(result.warmup.state).toBe('failed');
  });
});
