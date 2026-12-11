jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';

import { Episode } from '@entities/episode.entity';
import { MediaList, MediaListItem } from '@entities/list.entity';
import { Progress } from '@entities/progress.entity';
import { Season } from '@entities/season.entity';
import { TVShow } from '@entities/tvshow.entity';
import { User } from '@entities/user.entity';
import { LOCAL_WATCHLIST_SLUG } from '@services/media/list.service';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-10T12:00:00Z');

describe('TitleEngagementRepository', () => {
  const dbHelper = createTestDatabase();

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  const setupTest = async () => {
    const database = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(database);
    const user = await database
      .getRepository(User)
      .save({ email: 'viewer@example.com', passwordHash: 'x' });

    const progress = async (
      playableKey: string,
      state: Progress['state'],
      daysAgo: number,
      userId = user.id
    ) => {
      const saved = await database.getRepository(Progress).save({
        userId,
        playableKind: playableKey.startsWith('m:') ? 'movie' : 'episode',
        playableKey,
        positionSeconds: 10,
        durationSeconds: 100,
        state,
      });
      // `updatedAt` is set on save; move it back by hand.
      await database
        .getRepository(Progress)
        .query('UPDATE progress SET updatedAt = ? WHERE id = ?', [
          new Date(NOW - daysAgo * DAY).toISOString().replace('T', ' ').slice(0, 19),
          saved.id,
        ]);
    };

    let nextMediaId = 7_000_000;
    /** A show with `seasons[i]` episodes in season i + 1; returns episode ids by `S:E`. */
    const show = async (seasons: number[]) => {
      const tvShow = await database.getRepository(TVShow).save({
        mediaId: nextMediaId++,
        name: 'Show',
        overview: '',
        firstAirDate: '2020-01-01',
        poster: '',
        backdrop: '',
        status: 'Ended',
      });
      const ids = new Map<string, number>();
      for (const [index, count] of seasons.entries()) {
        const season = await database.getRepository(Season).save({
          mediaId: nextMediaId++,
          tvShowId: tvShow.id,
          seasonNumber: index + 1,
          name: `Season ${index + 1}`,
          overview: '',
        });
        for (let number = 1; number <= count; number++) {
          const episode = await database.getRepository(Episode).save({
            mediaId: nextMediaId++,
            seasonId: season.id,
            episodeNumber: number,
            name: `Episode ${number}`,
            overview: '',
            airDate: '2020-01-01',
            stillPath: '',
            imdbId: '',
          });
          ids.set(`${index + 1}:${number}`, episode.id);
        }
      }
      return { mediaId: tvShow.mediaId, key: (at: string) => `e:${ids.get(at)}` };
    };

    const list = async (
      slug: string,
      ownerKey: string,
      items: Array<{ mediaType: 'movie' | 'tv'; mediaId: number }>
    ) => {
      const saved = await database.getRepository(MediaList).save({
        name: slug,
        slug,
        ownerKey,
        activeGeneration: 'g1',
      });
      await database
        .getRepository(MediaListItem)
        .save(
          items.map((item, position) => ({ listId: saved.id, generation: 'g1', position, ...item }))
        );
    };

    return {
      database,
      factory,
      progress,
      show,
      list,
      user,
      levels: () => database.getTitleEngagementRepository().findTitleLevels(NOW),
    };
  };

  it('ranks movies by their progress', async () => {
    const { factory, progress, levels } = await setupTest();
    const watching = await factory.createTestMovie();
    const lapsed = await factory.createTestMovie();
    const finished = await factory.createTestMovie();
    await factory.createTestMovie();
    await progress(`m:${watching.mediaId}`, 'paused', 3);
    await progress(`m:${lapsed.mediaId}`, 'paused', 90);
    await progress(`m:${finished.mediaId}`, 'completed', 1);

    expect(await levels()).toEqual({
      engagedTitles: [`m:${watching.id}`],
      notStartedTitles: [`m:${lapsed.id}`],
    });
  });

  it('counts a movie someone still watches though another finished it', async () => {
    const { database, factory, progress, levels } = await setupTest();
    const movie = await factory.createTestMovie();
    await progress(`m:${movie.mediaId}`, 'completed', 1);
    const other = await database
      .getRepository(User)
      .save({ email: 'other@example.com', passwordHash: 'x' });
    await progress(`m:${movie.mediaId}`, 'playing', 1, other.id);

    expect((await levels()).engagedTitles).toEqual([`m:${movie.id}`]);
  });

  it('keeps the coming episodes of a show being watched, and drops the watched ones', async () => {
    const { progress, show, levels } = await setupTest();
    const series = await show([3, 2, 2]);
    await progress(`e:${series.mediaId}:1:1`, 'completed', 5);
    await progress(`e:${series.mediaId}:1:2`, 'completed', 2);

    const { engagedTitles, notStartedTitles } = await levels();
    // Watched: S1E1, S1E2. Coming: the rest of season 1 and season 2. Later: season 3.
    expect(engagedTitles.sort()).toEqual(['1:3', '2:1', '2:2'].map(series.key).sort());
    expect(notStartedTitles.sort()).toEqual(['3:1', '3:2'].map(series.key).sort());
  });

  it('places a viewer at the furthest episode among those saved in the same instant', async () => {
    const { progress, show, levels } = await setupTest();
    const series = await show([1, 1, 1]);
    await progress(`e:${series.mediaId}:1:1`, 'completed', 2);
    await progress(`e:${series.mediaId}:3:1`, 'completed', 2);

    // At S3E1, not S1E1: season 2 is behind the viewer, not coming up.
    expect((await levels()).engagedTitles).toEqual([]);
  });

  it('keeps the coming episodes of every viewer of a show', async () => {
    const { database, progress, show, levels, user } = await setupTest();
    const series = await show([3, 1, 1, 1]);
    const other = await database
      .getRepository(User)
      .save({ email: 'ahead@example.com', passwordHash: 'x' });
    await progress(`e:${series.mediaId}:1:1`, 'paused', 5, user.id);
    // Another viewer finished season 3 since.
    await progress(`e:${series.mediaId}:3:1`, 'completed', 1, other.id);

    const { engagedTitles, notStartedTitles } = await levels();
    // The first viewer's coming episodes, and the second's next season.
    expect(engagedTitles.sort()).toEqual(
      ['1:1', '1:2', '1:3', '2:1', '4:1'].map(series.key).sort()
    );
    expect(notStartedTitles).toEqual([]);
  });

  it('keeps an episode another viewer finished while one is coming up to it', async () => {
    const { database, progress, show, levels, user } = await setupTest();
    const series = await show([3]);
    const other = await database
      .getRepository(User)
      .save({ email: 'ahead@example.com', passwordHash: 'x' });
    await progress(`e:${series.mediaId}:1:1`, 'paused', 5, user.id);
    await progress(`e:${series.mediaId}:1:2`, 'completed', 30, other.id);

    expect((await levels()).engagedTitles).toContain(series.key('1:2'));
  });

  it('leaves the episodes of a show left long ago for later', async () => {
    const { progress, show, levels } = await setupTest();
    const series = await show([2]);
    await progress(`e:${series.mediaId}:1:1`, 'paused', 60);

    expect(await levels()).toEqual({
      engagedTitles: [],
      notStartedTitles: ['1:1', '1:2'].map(series.key),
    });
  });

  it('ranks what lists hold, a watchlist above the other lists', async () => {
    const { factory, progress, show, list, user, levels } = await setupTest();
    const listed = await factory.createTestMovie();
    const saved = await factory.createTestMovie();
    const finished = await factory.createTestMovie();
    const series = await show([1, 1]);
    await list('trending', 'public', [
      { mediaType: 'movie', mediaId: listed.mediaId },
      { mediaType: 'movie', mediaId: finished.mediaId },
      { mediaType: 'tv', mediaId: series.mediaId },
    ]);
    await list(LOCAL_WATCHLIST_SLUG, user.id, [{ mediaType: 'movie', mediaId: saved.mediaId }]);
    await progress(`m:${finished.mediaId}`, 'completed', 2);

    const { engagedTitles, notStartedTitles } = await levels();
    expect(engagedTitles).toEqual([`m:${saved.id}`]);
    // Only the first season of a listed show.
    expect(notStartedTitles.sort()).toEqual([`m:${listed.id}`, series.key('1:1')].sort());
  });

  it('finds when titles were last played, a whole show for its episodes', async () => {
    const { factory, progress, show, database } = await setupTest();
    const played = await factory.createTestMovie();
    const unplayed = await factory.createTestMovie();
    const series = await show([1, 1]);
    const other = await show([1]);
    await progress(`m:${played.mediaId}`, 'completed', 20);
    await progress(`e:${series.mediaId}:1:1`, 'paused', 30);
    await progress(`e:${series.mediaId}:2:1`, 'playing', 3);

    const lastPlayed = await database
      .getTitleEngagementRepository()
      .findLastPlayed([
        `m:${played.id}`,
        `m:${unplayed.id}`,
        series.key('1:1'),
        series.key('2:1'),
        other.key('1:1'),
      ]);
    const at = (days: number) => Math.floor((NOW - days * DAY) / 1000) * 1000;
    expect(lastPlayed).toEqual(
      new Map([
        [`m:${played.id}`, at(20)],
        [series.key('1:1'), at(3)],
        [series.key('2:1'), at(3)],
      ])
    );
  });

  it('finds the titles on a user’s own watchlist, every episode of a saved show', async () => {
    const { factory, show, list, user, database } = await setupTest();
    const saved = await factory.createTestMovie();
    const trending = await factory.createTestMovie();
    const series = await show([1, 1]);
    await list(LOCAL_WATCHLIST_SLUG, user.id, [
      { mediaType: 'movie', mediaId: saved.mediaId },
      { mediaType: 'tv', mediaId: series.mediaId },
    ]);
    await list('trending', 'public', [{ mediaType: 'movie', mediaId: trending.mediaId }]);

    const watchlisted = await database
      .getTitleEngagementRepository()
      .findWatchlisted([`m:${saved.id}`, `m:${trending.id}`, series.key('2:1')]);
    expect([...watchlisted].sort()).toEqual([`m:${saved.id}`, series.key('2:1')].sort());
  });
});
