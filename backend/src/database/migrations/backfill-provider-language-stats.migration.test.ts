jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';
import { configureFakerSeed } from '@__test-utils__/utils';
import { logger } from '@logger';

import { Episode } from '@entities/episode.entity';
import { EpisodeSource } from '@entities/episode-source.entity';
import { ProviderSearch } from '@entities/provider-search.entity';
import { Season } from '@entities/season.entity';
import { SourceProvider } from '@entities/source-provider.entity';
import { TVShow } from '@entities/tvshow.entity';

import { backfillProviderLanguageStats } from './backfill-provider-language-stats.migration';

describe('backfillProviderLanguageStats', () => {
  const dbHelper = createTestDatabase();

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  it('credits sources to their provider and records the searches their links imply', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    const movieSource = await factory.createTestContentSource(movie.id, {
      hash: 'a'.repeat(40),
      source: 'prowlarr-yts',
    });
    const show = await db.getRepository(TVShow).save({
      mediaId: 321518,
      name: 'The Strongest Witch',
      overview: '',
      firstAirDate: '2026-10-07',
      poster: '',
      backdrop: '',
      status: 'Returning Series',
      popularity: 1,
      rating: 1,
    } as Partial<TVShow>);
    const season = await db.getRepository(Season).save({
      mediaId: 9,
      tvShowId: show.id,
      seasonNumber: 1,
      name: 'Season 1',
      overview: '',
    } as Partial<Season>);
    const episode = await db.getRepository(Episode).save({
      mediaId: 7903445,
      seasonId: season.id,
      episodeNumber: 6,
      name: 'I Tried Becoming a God!',
      overview: '',
      stillPath: '',
      imdbId: '',
    } as Partial<Episode>);
    const episodeSource = await factory.createTestContentSource(null, {
      hash: 'b'.repeat(40),
      source: 'maury91-animetosho',
    });
    // Linked twice (two files): still one search
    for (const file of ['a.mkv', 'b.mkv'])
      await db.getRepository(EpisodeSource).save({
        episodeId: episode.id,
        sourceId: episodeSource.id,
        videoFilePath: file,
        matchKind: 'single',
      });

    await backfillProviderLanguageStats({ db, logger });
    await backfillProviderLanguageStats({ db, logger });

    expect(
      (await db.getRepository(SourceProvider).find()).map(({ sourceId, providerId }) => ({
        sourceId,
        providerId,
      }))
    ).toEqual(
      expect.arrayContaining([
        { sourceId: movieSource.id, providerId: 'prowlarr-yts' },
        { sourceId: episodeSource.id, providerId: 'maury91-animetosho' },
      ])
    );
    const searches = await db.getRepository(ProviderSearch).find({ order: { unit: 'ASC' } });
    expect(searches).toHaveLength(2);
    expect(searches).toEqual([
      expect.objectContaining({
        unit: `e:${episode.id}`,
        providerId: 'maury91-animetosho',
        title: 's:321518',
        position: 10006,
        category: null,
      }),
      expect.objectContaining({
        unit: `m:${movie.id}`,
        providerId: 'prowlarr-yts',
        title: `m:${movie.id}`,
        position: 0,
        category: 'movie',
      }),
    ]);
  });

  it('does nothing on an empty database', async () => {
    const db = await dbHelper.setupTestDatabase();
    jest.clearAllMocks();
    await backfillProviderLanguageStats({ db, logger });
    expect(await db.getRepository(ProviderSearch).count()).toBe(0);
    expect(logger.info).not.toHaveBeenCalledWith(
      'Migrations',
      expect.stringContaining('Recorded the providers')
    );
  });
});
