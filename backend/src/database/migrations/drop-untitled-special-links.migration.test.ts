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

import { dropUntitledSpecialLinks } from './drop-untitled-special-links.migration';

describe('dropUntitledSpecialLinks', () => {
  const dbHelper = createTestDatabase();

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  const createEpisode = async (db: Database, show: TVShow, seasonNumber: number, name: string) => {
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
      name,
      overview: '',
      stillPath: '',
      imdbId: '',
    } as Partial<Episode>);
  };

  it('removes special links whose file lacks the title and keeps the rest', async () => {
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
    const special = await createEpisode(db, show, 0, 'Jump Festa 2005 Special');
    const regular = await createEpisode(db, show, 1, 'You Guys!! Do You Even Have a Gintama?! (1)');
    const links = db.getEpisodeSourceRepository();
    const wrong = await links.associate(
      special.id,
      source.id,
      'Gintama Collection/Specials/Gintama x Mameshiba [1080p]/Gintama x Mameshiba - 01.mkv',
      'single'
    );
    const titled = await links.associate(
      special.id,
      source.id,
      'Gintama Collection/Specials/[Group] Gintama - Jump Festa 2005 Special.mkv',
      'single'
    );
    // No release name carries the title here: the file's own name keeps it.
    const hyphenated = await links.associate(
      special.id,
      source.id,
      'Gintama Collection/Specials/[Group] Gintama Jump-Festa 2005.mkv',
      'single'
    );
    const episode = await links.associate(
      regular.id,
      source.id,
      '[Group] Gintama - 001.mkv',
      'single'
    );

    await dropUntitledSpecialLinks({ db, logger });

    const remaining = (await db.getRepository(EpisodeSource).find()).map(link => link.id);
    expect(remaining.sort()).toEqual([titled.id, hyphenated.id, episode.id].sort());
    expect(remaining).not.toContain(wrong.id);
    expect(logger.info).toHaveBeenCalledWith(
      'Migrations',
      'Removed 1 special links lacking their title'
    );

    await dropUntitledSpecialLinks({ db, logger });
    expect(await db.getRepository(EpisodeSource).count()).toBe(3);
  });

  it('keeps a lone-video release whose name carries the title', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    const hash = 'abcdef1234567890abcdef1234567890abcdef12';
    const named = await factory.createTestContentSource(movie.id, {
      hash,
      magnetLink: `magnet:?xt=urn:btih:${hash}&dn=Gintama.Jump.Festa.2005.Special`,
    });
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
    const special = await createEpisode(db, show, 0, 'Jump Festa 2005 Special');
    const kept = await db
      .getEpisodeSourceRepository()
      .associate(special.id, named.id, 'video.mkv', 'single');

    await dropUntitledSpecialLinks({ db, logger });

    expect((await db.getRepository(EpisodeSource).find()).map(link => link.id)).toEqual([kept.id]);
  });

  it('does nothing on an empty database', async () => {
    const db = await dbHelper.setupTestDatabase();
    await dropUntitledSpecialLinks({ db, logger });
    expect(await db.getRepository(EpisodeSource).count()).toBe(0);
  });
});
