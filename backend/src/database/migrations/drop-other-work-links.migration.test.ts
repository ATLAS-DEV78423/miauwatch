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

import { dropOtherWorkLinks } from './drop-other-work-links.migration';

describe('dropOtherWorkLinks', () => {
  const dbHelper = createTestDatabase();

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  const createShow = (db: Database, mediaId: number, name: string) =>
    db.getRepository(TVShow).save({
      mediaId,
      name,
      overview: '',
      firstAirDate: '2006-04-04',
      poster: '',
      backdrop: '',
      status: 'Ended',
      popularity: 1,
      rating: 1,
    } as Partial<TVShow>);

  const createEpisode = async (db: Database, show: TVShow, mediaId: number) => {
    const season = await db.getRepository(Season).save({
      mediaId,
      tvShowId: show.id,
      seasonNumber: 1,
      name: 'Season 1',
      overview: '',
    } as Partial<Season>);
    return db.getRepository(Episode).save({
      mediaId: mediaId + 1000,
      seasonId: season.id,
      episodeNumber: 1,
      name: 'Episode 1',
      overview: '',
      stillPath: '',
      imdbId: '',
    } as Partial<Episode>);
  };

  const sourceNamed = (factory: TestDataFactory, movieId: number, hash: string, name: string) =>
    factory.createTestContentSource(movieId, {
      hash,
      magnetLink: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}`,
    });

  it("removes links to spin-offs, specials and other shows' packs, and keeps the rest", async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    const gintamaPack = await sourceNamed(
      factory,
      movie.id,
      'a'.repeat(40),
      '[Shinsen-Subs] Gintama 001-165 (480p)'
    );
    const magiPack = await sourceNamed(
      factory,
      movie.id,
      'b'.repeat(40),
      'Маги / Magi [S01-02] (2012-2013) BDRip-HEVC 1080p'
    );
    const kusuriya = await sourceNamed(
      factory,
      movie.id,
      'c'.repeat(40),
      '[SubsPlease] Kusuriya no Hitorigoto - 01 (1080p) [F1E2BDCC].mkv'
    );
    const kusuriyaPack = await sourceNamed(
      factory,
      movie.id,
      'd'.repeat(40),
      'Kusuriya no Hitorigoto Season 1 Batch'
    );
    const friendsPack = await sourceNamed(factory, movie.id, 'e'.repeat(40), 'Friends Season 1');
    const gintama = await createEpisode(db, await createShow(db, 1, 'Gintama'), 101);
    const friends = await createEpisode(db, await createShow(db, 3, 'Friends'), 301);
    const apothecary = await createEpisode(
      db,
      await createShow(db, 2, 'The Apothecary Diaries'),
      201
    );
    const links = db.getEpisodeSourceRepository();
    const removed = [
      await links.associate(
        gintama.id,
        gintamaPack.id,
        '[HorribleSubs] Gintama Jump Festa 2015 - 01 [720p][7AA75458].mkv',
        'single'
      ),
      await links.associate(
        gintama.id,
        gintamaPack.id,
        '[SubsPlease] Gintama - 3-nen Z-gumi Ginpachi-sensei - 01 (1080p).mkv',
        'single'
      ),
      await links.associate(gintama.id, magiPack.id, 'Magi The Kingdom of Magic 01.mkv', 'single'),
    ];
    const kept = [
      await links.associate(
        gintama.id,
        gintamaPack.id,
        '[HorribleSubs] Gintama - 01.mkv',
        'single'
      ),
      await links.associate(gintama.id, gintamaPack.id, 'Pack/01.mkv', 'single'),
      await links.associate(
        apothecary.id,
        kusuriya.id,
        '[SubsPlease] Kusuriya no Hitorigoto - 01 (1080p) [F1E2BDCC].mkv',
        'single'
      ),
      // A pack named after its files' title, which isn't stored.
      await links.associate(
        apothecary.id,
        kusuriyaPack.id,
        'Kusuriya no Hitorigoto - 02.mkv',
        'single'
      ),
      // Not anime: an episode title in the file name is no other work.
      await links.associate(friends.id, friendsPack.id, 'Friends - Pilot - 01.mkv', 'single'),
    ];

    await dropOtherWorkLinks({ db, logger });

    const remaining = (await db.getRepository(EpisodeSource).find()).map(link => link.id);
    expect(remaining.sort()).toEqual(kept.map(link => link.id).sort());
    expect(remaining).not.toContain(removed[0].id);
    expect(logger.info).toHaveBeenCalledWith(
      'Migrations',
      'Removed 3 episode links to files of other works'
    );
  });

  it('does nothing on an empty database', async () => {
    const db = await dbHelper.setupTestDatabase();
    await dropOtherWorkLinks({ db, logger });
    expect(await db.getRepository(EpisodeSource).count()).toBe(0);
  });
});
