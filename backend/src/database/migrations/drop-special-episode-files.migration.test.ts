jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';
import { configureFakerSeed } from '@__test-utils__/utils';
import { logger } from '@logger';

import type { Database } from '@database/database';
import { Episode } from '@entities/episode.entity';
import { EpisodeSource } from '@entities/episode-source.entity';
import { Season } from '@entities/season.entity';
import { TVShow } from '@entities/tvshow.entity';

import { dropSpecialEpisodeFiles } from './drop-special-episode-files.migration';

describe('dropSpecialEpisodeFiles', () => {
  const dbHelper = createTestDatabase();

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  const createEpisode = async (db: Database, show: TVShow, seasonNumber: number) => {
    const season = await db.getRepository(Season).save({
      mediaId: 100 + seasonNumber,
      tvShowId: show.id,
      seasonNumber,
      name: `Season ${seasonNumber}`,
      overview: '',
    } as Partial<Season>);
    return db.getRepository(Episode).save({
      mediaId: 200 + seasonNumber,
      seasonId: season.id,
      episodeNumber: 1,
      name: 'Episode',
      overview: '',
      stillPath: '',
      imdbId: '',
    } as Partial<Episode>);
  };

  it('removes links to specials from regular episodes and keeps the rest', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    const source = await factory.createTestContentSource(movie.id);
    const show = await db.getRepository(TVShow).save({
      mediaId: 1,
      name: 'Gintama',
      overview: '',
      firstAirDate: '2006-04-04',
      poster: '',
      backdrop: '',
      status: 'Ended',
      popularity: 1,
      rating: 1,
    } as Partial<TVShow>);
    const regular = await createEpisode(db, show, 1);
    const specials = await createEpisode(db, show, 0);
    const links = db.getEpisodeSourceRepository();
    const special = 'Pack (001-367+Movies)/New folder/[Anime Time] Gintama Special - 01.mkv';
    const wrong = await links.associate(regular.id, source.id, special, 'single');
    const right = await links.associate(
      regular.id,
      source.id,
      'Pack (001-367+Movies)/[Anime Time] Gintama - 001.mkv',
      'single'
    );
    const inSeasonZero = await links.associate(specials.id, source.id, special, 'single');

    await dropSpecialEpisodeFiles({ db, logger });

    const remaining = (await db.getRepository(EpisodeSource).find()).map(link => link.id);
    expect(remaining.sort()).toEqual([right.id, inSeasonZero.id].sort());
    expect(remaining).not.toContain(wrong.id);
    expect(logger.info).toHaveBeenCalledWith('Migrations', 'Removed 1 episode links to specials');

    // Safe to run again
    await dropSpecialEpisodeFiles({ db, logger });
    expect(await db.getRepository(EpisodeSource).count()).toBe(2);
  });

  it('does nothing on an empty database', async () => {
    const db = await dbHelper.setupTestDatabase();
    await dropSpecialEpisodeFiles({ db, logger });
    expect(await db.getRepository(EpisodeSource).count()).toBe(0);
  });
});
