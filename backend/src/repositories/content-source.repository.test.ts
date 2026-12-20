jest.unmock('@database/database');
jest.unmock('parse-torrent');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';
import { Quality } from '@miauwatch/source-metadata-extractor';

import { ContentSource } from '@entities/content-source.entity';
import { Episode } from '@entities/episode.entity';
import { MovieSource } from '@entities/movie-source.entity';
import { Season } from '@entities/season.entity';
import { TVShow } from '@entities/tvshow.entity';
import { type ContentSourceInput, flatFileQuota } from '@repositories/content-source.repository';
import { calculateStreamingScore } from '@utils/streaming-score.util';

const UPPERCASE_HASH = 'ABCDEF1234567890ABCDEF1234567890ABCDEF12';

const sourceInput = (overrides: Partial<ContentSourceInput> = {}): ContentSourceInput => ({
  hash: UPPERCASE_HASH,
  magnetLink: 'magnet:?xt=urn:btih:test',
  quality: null,
  size: 100,
  videoCodec: null,
  source: 'test',
  sourceType: null,
  ...overrides,
});

describe('ContentSourceRepository', () => {
  const dbHelper = createTestDatabase();

  const setupTest = async () => {
    const database = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(database);
    return {
      database,
      factory,
      repository: database.getContentSourceRepository(),
      countSources: () => database.getRepository(ContentSource).count(),
      countLinks: () => database.getRepository(MovieSource).count(),
    };
  };

  const createEpisode = async (database: Awaited<ReturnType<typeof setupTest>>['database']) => {
    const show = await database.getRepository(TVShow).save({
      mediaId: 9_910_001,
      name: 'Shared Source Show',
      overview: '',
      firstAirDate: '2020-01-01',
      poster: '',
      backdrop: '',
      status: 'Ended',
    });
    const season = await database.getRepository(Season).save({
      mediaId: 9_920_001,
      tvShowId: show.id,
      seasonNumber: 1,
      name: 'Season 1',
      overview: '',
    });
    const episode = await database.getRepository(Episode).save({
      mediaId: 9_930_001,
      seasonId: season.id,
      episodeNumber: 1,
      name: 'Episode 1',
      overview: '',
      airDate: '2020-01-01',
      stillPath: '',
      imdbId: '',
    });
    return { show, episode };
  };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['Date'] });
  });

  afterEach(async () => {
    await dbHelper.cleanup();
    jest.useRealTimers();
  });

  it('stores one row per info hash regardless of provider casing', async () => {
    const { repository, countSources } = await setupTest();

    const first = await repository.upsertByHash(sourceInput());
    const second = await repository.upsertByHash(
      sourceInput({ hash: UPPERCASE_HASH.toLowerCase(), magnetLink: 'magnet:?xt=urn:btih:new' })
    );

    expect(second.id).toBe(first.id);
    expect(second.hash).toBe(UPPERCASE_HASH.toLowerCase());
    expect(second.magnetLink).toBe('magnet:?xt=urn:btih:new');
    expect(await countSources()).toBe(1);
  });

  it('converges concurrent upserts of the same hash on one row', async () => {
    const { repository, countSources } = await setupTest();

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        repository.upsertByHash(sourceInput({ size: 100 + index }))
      )
    );

    expect(new Set(results.map(result => result.id)).size).toBe(1);
    expect(await countSources()).toBe(1);
  });

  it('keeps a resolved torrent file when the provider reports the source again', async () => {
    const { repository } = await setupTest();
    const stored = await repository.upsertByHash(sourceInput());
    const torrent = 'd8:announce3:url4:infod4:name1:aee';
    await repository.updateSourceFile(stored.id, Buffer.from(torrent));

    const refreshed = await repository.upsertByHash(sourceInput({ broadcasters: 50 }));

    expect(refreshed.file?.toString()).toBe(torrent);
  });

  it('never stores bytes that are no torrent file, keeping the magnet link', async () => {
    const { repository } = await setupTest();
    const stored = await repository.upsertByHash(sourceInput());
    await repository.updateSourceFile(stored.id, Buffer.from('100,56,58,97', 'base64'));

    const after = await repository.findById(stored.id);
    expect(after?.file).toBeUndefined();
    expect(after?.magnetLink).toBe(stored.magnetLink);
  });

  it('links one source to several movies without duplicating it', async () => {
    const { repository, factory, countSources, countLinks } = await setupTest();
    const first = await factory.createTestMovie();
    const second = await factory.createTestMovie();
    const other = await factory.createTestMovie();

    const [forFirst] = await repository.upsertForMovie(first.id, [sourceInput()]);
    const [forSecond] = await repository.upsertForMovie(second.id, [
      sourceInput({ hash: UPPERCASE_HASH.toLowerCase() }),
    ]);
    await repository.upsertForMovie(first.id, [sourceInput()]);

    expect(forSecond.id).toBe(forFirst.id);
    expect(await countSources()).toBe(1);
    expect(await countLinks()).toBe(2);
    expect((await repository.findByMovieId(first.id)).map(source => source.id)).toEqual([
      forFirst.id,
    ]);
    expect((await repository.findByMovieId(second.id)).map(source => source.id)).toEqual([
      forFirst.id,
    ]);
    expect(await repository.isLinkedToMovie(second.id, forFirst.id)).toBe(true);
    expect(await repository.isLinkedToMovie(other.id, forFirst.id)).toBe(false);
  });

  it('stores sources already known as the first writes after a restart', async () => {
    const { database, factory } = await setupTest();
    const movie = await factory.createTestMovie();
    const [stored] = await database
      .getContentSourceRepository()
      .upsertForMovie(movie.id, [sourceInput()]);

    // On a fresh connection SQLite reports no row id for a skipped insert, which TypeORM
    // couldn't map back to an entity: a search finding a known source failed after startup.
    await database.close();
    const reopened = await dbHelper.setupTestDatabase();
    const repository = reopened.getContentSourceRepository();
    const [again] = await repository.upsertForMovie(movie.id, [sourceInput()]);

    expect(again.id).toBe(stored.id);
    expect(await repository.isLinkedToMovie(movie.id, stored.id)).toBe(true);
    expect(await reopened.getRepository(ContentSource).count()).toBe(1);
    expect(await reopened.getRepository(MovieSource).count()).toBe(1);
  });

  it('queues a shared source for metadata once and skips sources without movies', async () => {
    const { repository, factory } = await setupTest();
    const first = await factory.createTestMovie();
    const second = await factory.createTestMovie();
    // Null-quality sources are excluded by the 3D filter, as before the refactor.
    const [shared] = await repository.upsertForMovie(first.id, [
      sourceInput({ quality: Quality.FHD }),
    ]);
    await repository.linkMovie(second.id, shared.id);
    await repository.upsertByHash(
      sourceInput({ hash: '0000000000000000000000000000000000000001', quality: Quality.FHD })
    );

    const queued = await repository.getNextSourcesToProcess(10, flatFileQuota(4));

    expect(queued.map(source => source.id)).toEqual([shared.id]);
  });

  it('never queues an http source for metadata: it has no .torrent to fetch', async () => {
    const { repository, factory } = await setupTest();
    const movie = await factory.createTestMovie();
    const [http, torrent] = await repository.upsertForMovie(movie.id, [
      sourceInput({
        hash: '0000000000000000000000000000000000000002',
        magnetLink: '',
        transport: 'http',
        filename: 'a.mp4',
        url: 'sealed',
        quality: Quality.FHD,
      }),
      sourceInput({ quality: Quality.HD }),
    ]);

    const queued = await repository.getNextSourcesToProcess(10, flatFileQuota(4));

    expect(queued.map(source => source.id)).toEqual([torrent.id]);
    expect(http.transport).toBe('http');
  });

  it('rescores a direct link stored as an unseeded source', async () => {
    const { database, repository, factory } = await setupTest();
    const movie = await factory.createTestMovie();
    const [http] = await repository.upsertForMovie(movie.id, [
      sourceInput({
        hash: '0000000000000000000000000000000000000003',
        magnetLink: '',
        transport: 'http',
        filename: 'a.mp4',
        url: 'sealed',
        quality: Quality.FHD,
      }),
    ]);
    // As stored before direct links counted as available
    await database.getRepository(ContentSource).update(http.id, { streamingScore: 30 });

    expect(await repository.rescoreUnseededSources()).toBe(1);

    const stored = await database.getRepository(ContentSource).findOneByOrFail({ id: http.id });
    expect(stored.streamingScore).toBe(calculateStreamingScore(stored));
    expect(stored.streamingScore).toBeGreaterThan(1000);
  });

  it('shares one source between a movie and an episode', async () => {
    const { database, repository, factory, countSources } = await setupTest();
    const movie = await factory.createTestMovie();
    const { show, episode } = await createEpisode(database);
    const episodeSources = database.getEpisodeSourceRepository();

    const tvRelease = await repository.upsertByHash(
      sourceInput({ hash: UPPERCASE_HASH.toLowerCase(), quality: Quality.FHD })
    );
    await episodeSources.associate(episode.id, tvRelease.id, 'Show.S01E01.mkv', 'single');
    const [movieRelease] = await repository.upsertForMovie(movie.id, [sourceInput()]);

    expect(movieRelease.id).toBe(tvRelease.id);
    expect(await countSources()).toBe(1);
    expect(await repository.isLinkedToMovie(movie.id, tvRelease.id)).toBe(true);
    const playback = await episodeSources.findForPlayback(show.mediaId, 1, 1, tvRelease.id);
    expect(playback?.source.id).toBe(tvRelease.id);
    expect(playback?.videoFilePath).toBe('Show.S01E01.mkv');
  });

  it('converges concurrent episode file associations on one row', async () => {
    const { database, repository } = await setupTest();
    const { episode } = await createEpisode(database);
    const source = await repository.upsertByHash(sourceInput());
    const episodeSources = database.getEpisodeSourceRepository();
    const links = await Promise.all([
      episodeSources.associate(episode.id, source.id, 'Pack/episode.mkv', 'single'),
      episodeSources.associate(episode.id, source.id, 'Pack/episode.mkv', 'single'),
    ]);
    expect(links[0].id).toBe(links[1].id);
    expect(await episodeSources.findByEpisodeId(episode.id)).toHaveLength(1);
  });

  it('converges concurrent episode associations with unknown filenames', async () => {
    const { database, repository } = await setupTest();
    const { episode } = await createEpisode(database);
    const source = await repository.upsertByHash(sourceInput());
    const associations = database.getEpisodeSourceRepository();
    const links = await Promise.all([
      associations.associate(episode.id, source.id, null, 'single'),
      associations.associate(episode.id, source.id, null, 'single'),
    ]);
    expect(links[0].id).toBe(links[1].id);
    expect(await associations.findByEpisodeId(episode.id)).toHaveLength(1);
  });

  it('merges a stale provider path into an already-associated canonical episode path', async () => {
    const { database, repository } = await setupTest();
    const { episode } = await createEpisode(database);
    const source = await repository.upsertByHash(sourceInput());
    const associations = database.getEpisodeSourceRepository();
    const stale = await associations.associate(episode.id, source.id, 'episode.mkv', 'single');
    await associations.associate(episode.id, source.id, 'Pack/episode.mkv', 'single');
    await expect(
      Promise.all([
        associations.setVideoFilePath(stale.id, 'episode.mkv', 'Pack/episode.mkv'),
        associations.setVideoFilePath(stale.id, 'episode.mkv', 'Pack/episode.mkv'),
      ])
    ).resolves.toEqual(['Pack/episode.mkv', 'Pack/episode.mkv']);
    expect(await associations.findByEpisodeId(episode.id)).toHaveLength(1);
  });

  it('serializes association with canonicalization and reuses the canonical link on rediscovery', async () => {
    const { database, repository } = await setupTest();
    const { episode } = await createEpisode(database);
    const source = await repository.upsertByHash(sourceInput());
    const links = database.getEpisodeSourceRepository();
    const stale = await links.associate(episode.id, source.id, 'episode.mkv', 'single');
    await expect(
      Promise.all([
        links.associate(episode.id, source.id, 'episode.mkv', 'single'),
        links.setVideoFilePath(stale.id, 'episode.mkv', 'Pack/episode.mkv'),
        links.associate(episode.id, source.id, 'episode.mkv', 'single'),
      ])
    ).resolves.toHaveLength(3);
    expect(await links.findByEpisodeId(episode.id)).toHaveLength(1);
    await expect(
      links.associate(episode.id, source.id, 'episode.mkv', 'single')
    ).resolves.toMatchObject({ videoFilePath: 'Pack/episode.mkv' });
  });

  it('surfaces constraint violations other than the hash conflict', async () => {
    const { repository, countSources } = await setupTest();
    const withoutProvider = sourceInput({ source: undefined });

    await expect(repository.upsertByHash(withoutProvider)).rejects.toThrow(/NOT NULL/);
    expect(await countSources()).toBe(0);
  });

  it('keeps the first stored main video path for a movie link', async () => {
    const { repository, factory } = await setupTest();
    const movie = await factory.createTestMovie();
    const [source] = await repository.upsertForMovie(movie.id, [sourceInput()]);

    expect(await repository.findMovieVideoFilePath(movie.id, source.id)).toBeNull();
    await expect(
      repository.setMovieVideoFilePath(movie.id, source.id, 'Movie/Movie.mkv')
    ).resolves.toBe('Movie/Movie.mkv');
    await expect(
      repository.setMovieVideoFilePath(movie.id, source.id, 'Movie/Other.mkv')
    ).resolves.toBe('Movie/Movie.mkv');
    expect(await repository.findMovieVideoFilePath(movie.id, source.id)).toBe('Movie/Movie.mkv');
  });

  it('records a proven play as an encrypted UTC day, never the exact time', async () => {
    const { database, repository } = await setupTest();
    const source = await repository.upsertByHash(sourceInput());
    const sources = database.getRepository(ContentSource);
    await sources.query('UPDATE content_source SET updatedAt = ? WHERE id = ?', [
      '2026-01-02 03:04:05',
      source.id,
    ]);

    await repository.recordPlayed(source.id, Date.parse('2026-10-29T23:41:17Z'));

    const stored = await sources.findOneByOrFail({ id: source.id });
    expect(stored.lastPlayedOn).toBe('2026-10-29');
    const [raw] = await sources.query('SELECT pd, updatedAt FROM content_source WHERE id = ?', [
      source.id,
    ]);
    expect(raw.pd).not.toContain('2026');
    expect(raw.updatedAt).toBe('2026-01-02 03:04:05');
  });

  it('finds linked sources without a language estimate, with their movie or show', async () => {
    const { database, repository, factory } = await setupTest();
    const movie = await factory.createTestMovie();
    const { show, episode } = await createEpisode(database);
    const [forMovie] = await repository.upsertForMovie(movie.id, [sourceInput()]);
    const forEpisode = await repository.upsertByHash(
      sourceInput({ hash: '0000000000000000000000000000000000000002' })
    );
    await database
      .getEpisodeSourceRepository()
      .associate(episode.id, forEpisode.id, 'Show.S01E01.mkv', 'single');
    const [estimated] = await repository.upsertForMovie(movie.id, [
      sourceInput({
        hash: '0000000000000000000000000000000000000003',
        audioLangEstimate: ['en'],
        subLangEstimate: [],
      }),
    ]);
    // Not linked to anything: no title to estimate it with.
    await repository.upsertByHash(
      sourceInput({ hash: '0000000000000000000000000000000000000004' })
    );

    const missing = await repository.findWithoutLanguageEstimate(10);

    expect(missing.map(source => source.id)).toEqual([forMovie.id, forEpisode.id]);
    expect(missing[0]!.movies?.[0]?.movie.mediaId).toBe(movie.mediaId);
    expect(missing[1]!.episodes?.[0]?.episode.season.tvShow.mediaId).toBe(show.mediaId);
    expect(estimated.audioLangEstimate).toEqual(['en']);

    await repository.updateLanguageEstimate(forMovie.id, {
      audioLangEstimate: ['ja', 'en'],
      subLangEstimate: ['en'],
    });
    const updated = await database
      .getRepository(ContentSource)
      .findOneByOrFail({ id: forMovie.id });
    expect(updated.audioLangEstimate).toEqual(['ja', 'en']);
    expect(updated.subLangEstimate).toEqual(['en']);
    expect((await repository.findWithoutLanguageEstimate(10)).map(source => source.id)).toEqual([
      forEpisode.id,
    ]);
    // A sweep goes on after the sources it already read.
    expect(await repository.findWithoutLanguageEstimate(10, forEpisode.id)).toEqual([]);

    // An estimate refreshed meanwhile (the provider reported the source again) is kept.
    await repository.upsertByHash(
      sourceInput({
        hash: '0000000000000000000000000000000000000002',
        audioLangEstimate: ['fr'],
        subLangEstimate: [],
      })
    );
    await repository.updateLanguageEstimate(forEpisode.id, {
      audioLangEstimate: ['en'],
      subLangEstimate: [],
    });
    const kept = await database.getRepository(ContentSource).findOneByOrFail({ id: forEpisode.id });
    expect(kept.audioLangEstimate).toEqual(['fr']);
  });

  it('refreshes the language estimate when a provider reports the source again', async () => {
    const { repository } = await setupTest();
    await repository.upsertByHash(sourceInput());

    const refreshed = await repository.upsertByHash(
      sourceInput({ audioLangEstimate: ['ja', 'en'], subLangEstimate: ['en'] })
    );
    // A report without an estimate (the catalog was down) keeps the stored one.
    const kept = await repository.upsertByHash(sourceInput());

    expect(refreshed.audioLangEstimate).toEqual(['ja', 'en']);
    expect(kept.audioLangEstimate).toEqual(['ja', 'en']);
  });

  describe('torrent files kept per title', () => {
    /** A `.torrent` file parse-torrent reads, announcing `tracker`. */
    const torrentFile = (tracker = 'udp://tracker.example:1337/announce') => {
      const str = (value: string) => `${Buffer.byteLength(value)}:${value}`;
      return Buffer.from(
        `d8:announce${str(tracker)}4:infod6:lengthi1e4:name${str('a.mkv')}` +
          `12:piece lengthi16384e6:pieces${str('x'.repeat(20))}ee`
      );
    };

    /** A movie with sources scored `scores` (best first is not assumed), each with a file. */
    const movieWithSources = async (
      setup: Awaited<ReturnType<typeof setupTest>>,
      scores: number[]
    ) => {
      const movie = await setup.factory.createTestMovie();
      const sources: ContentSource[] = [];
      for (const score of scores) {
        const source = await setup.factory.createTestContentSource(movie.id, {
          file: torrentFile(),
        });
        await setup.database.getRepository(ContentSource).update(source.id, {
          streamingScore: score,
        });
        sources.push(source);
      }
      return { movie, sources };
    };

    it('finds the files outside each title’s best ranked sources', async () => {
      const setup = await setupTest();
      const {
        sources: [low, best, mid, second],
      } = await movieWithSources(setup, [100, 900, 500, 800]);

      expect(await setup.repository.findSurplusFileIds(flatFileQuota(2))).toEqual([low.id, mid.id]);
      expect(await setup.repository.isAmongKeptFiles(best.id, flatFileQuota(2))).toBe(true);
      expect(await setup.repository.isAmongKeptFiles(second.id, flatFileQuota(2))).toBe(true);
      expect(await setup.repository.isAmongKeptFiles(mid.id, flatFileQuota(2))).toBe(false);
      expect(await setup.repository.isAmongKeptFiles(mid.id, flatFileQuota(3))).toBe(true);
    });

    it('gives the place of a source judged to hold no video to the next one', async () => {
      const setup = await setupTest();
      const {
        sources: [fake, best, next],
      } = await movieWithSources(setup, [900, 800, 100]);
      await setup.database.getRepository(ContentSource).update(fake.id, { hasVideo: false });

      expect(await setup.repository.findSurplusFileIds(flatFileQuota(2))).toEqual([fake.id]);
      expect(await setup.repository.isAmongKeptFiles(fake.id, flatFileQuota(2))).toBe(false);
      expect(await setup.repository.isAmongKeptFiles(next.id, flatFileQuota(2))).toBe(true);
      expect(await setup.repository.isAmongKeptFiles(best.id, flatFileQuota(2))).toBe(true);
    });

    it('keeps a source that is among the best of any of its titles', async () => {
      const setup = await setupTest();
      const {
        sources: [shared],
      } = await movieWithSources(setup, [100, 900, 800]);
      const other = await setup.factory.createTestMovie();
      await setup.repository.linkMovie(other.id, shared.id);

      expect(await setup.repository.findSurplusFileIds(flatFileQuota(2))).toEqual([]);
      expect(await setup.repository.isAmongKeptFiles(shared.id, flatFileQuota(2))).toBe(true);
    });

    it('ranks the sources of an episode, and drops the files of sources of no title', async () => {
      const setup = await setupTest();
      const { episode } = await createEpisode(setup.database);
      const episodeSources = setup.database.getEpisodeSourceRepository();
      const sources: ContentSource[] = [];
      for (const [index, score] of [300, 200, 100].entries()) {
        const source = await setup.factory.createTestContentSource(null, { file: torrentFile() });
        await setup.database
          .getRepository(ContentSource)
          .update(source.id, { streamingScore: score });
        // Two files of one source count it once.
        await episodeSources.associate(episode.id, source.id, `E01-${index}.mkv`, 'single');
        await episodeSources.associate(episode.id, source.id, `E01-${index}b.mkv`, 'single');
        sources.push(source);
      }
      const orphan = await setup.factory.createTestContentSource(null, { file: torrentFile() });

      expect(await setup.repository.findSurplusFileIds(flatFileQuota(2))).toEqual([
        sources[2].id,
        orphan.id,
      ]);
      expect(await setup.repository.isAmongKeptFiles(sources[1].id, flatFileQuota(2))).toBe(true);
      expect(await setup.repository.isAmongKeptFiles(orphan.id, flatFileQuota(2))).toBe(false);
    });

    it('keeps the files of downloaded sources and of sources that played well', async () => {
      const setup = await setupTest();
      const {
        sources: [, downloaded, played],
      } = await movieWithSources(setup, [900, 100, 50]);
      await setup.database
        .getRepository(ContentSource)
        .update(played.id, { lastPlayedOn: '2026-12-01' });

      expect(await setup.repository.findSurplusFileIds(flatFileQuota(1))).toEqual([downloaded.id]);
      expect(await setup.repository.findSurplusFileIds(flatFileQuota(1), [downloaded.id])).toEqual(
        []
      );
    });

    it('drops surplus files, giving the sources a magnet link with their trackers', async () => {
      const setup = await setupTest();
      const {
        sources: [best, surplus],
      } = await movieWithSources(setup, [900, 100]);
      // Storing the file cleared the link the source came with.
      await setup.database.getRepository(ContentSource).update(surplus.id, { magnetLink: '' });

      expect(await setup.repository.dropSurplusFiles(flatFileQuota(1))).toBe(1);

      const sources = setup.database.getRepository(ContentSource);
      const dropped = await sources.findOneByOrFail({ id: surplus.id });
      expect(dropped.file).toBeUndefined();
      expect(dropped.magnetLink).toContain(`xt=urn:btih:${surplus.hash.toLowerCase()}`);
      expect(dropped.magnetLink).toContain(
        `tr=${encodeURIComponent('udp://tracker.example:1337/announce')}`
      );
      expect((await sources.findOneByOrFail({ id: best.id })).file).toEqual(torrentFile());
      expect(await setup.repository.dropSurplusFiles(flatFileQuota(1))).toBe(0);
    });

    it('ranks the sources never fetched in the background, 3D and unknown quality, last', async () => {
      const setup = await setupTest();
      const {
        sources: [threeD, unknown, flat],
      } = await movieWithSources(setup, [900, 800, 100]);
      const sources = setup.database.getRepository(ContentSource);
      await sources.update(threeD.id, { quality: '3D' });
      await sources.query('UPDATE content_source SET quality = NULL WHERE id = ?', [unknown.id]);

      expect(await setup.repository.isAmongKeptFiles(flat.id, flatFileQuota(1))).toBe(true);
      expect(await setup.repository.isAmongKeptFiles(threeD.id, flatFileQuota(1))).toBe(false);
      expect(await setup.repository.isAmongKeptFiles(threeD.id, flatFileQuota(2))).toBe(true);
      expect(await setup.repository.findSurplusFileIds(flatFileQuota(1))).toEqual([
        threeD.id,
        unknown.id,
      ]);
      await sources.query('UPDATE content_source SET file = NULL WHERE id = ?', [flat.id]);
      const queued = await setup.repository.getNextSourcesToProcess(10, flatFileQuota(1));
      expect(queued.map(source => source.id)).toEqual([flat.id]);
    });

    it('keeps the file of a source picked as surplus that played well since', async () => {
      const setup = await setupTest();
      const {
        sources: [, surplus],
      } = await movieWithSources(setup, [900, 100]);
      expect(await setup.repository.findSurplusFileIds(flatFileQuota(1))).toEqual([surplus.id]);
      await setup.database
        .getRepository(ContentSource)
        .update(surplus.id, { lastPlayedOn: '2026-12-01' });

      expect(await setup.repository.clearSourceFiles([surplus.id])).toBe(0);
      const kept = await setup.database
        .getRepository(ContentSource)
        .findOneByOrFail({ id: surplus.id });
      expect(kept.file).toEqual(torrentFile());
    });

    it('keeps the file of a source picked as surplus that became a kept one since', async () => {
      const setup = await setupTest();
      const {
        sources: [best, surplus],
      } = await movieWithSources(setup, [900, 100]);
      expect(await setup.repository.findSurplusFileIds(flatFileQuota(1))).toEqual([surplus.id]);
      // The best source turns out to hold no video: the other takes its place.
      await setup.database.getRepository(ContentSource).update(best.id, { hasVideo: false });

      expect(await setup.repository.clearSourceFiles([surplus.id], flatFileQuota(1))).toBe(0);
      // Without a quota (an explicit clearing) it still goes.
      expect(await setup.repository.clearSourceFiles([surplus.id])).toBe(1);
    });

    it('queues metadata only for the sources that keep a file', async () => {
      const setup = await setupTest();
      const movie = await setup.factory.createTestMovie();
      const scored = async (score: number) => {
        const source = await setup.factory.createTestContentSource(movie.id);
        await setup.database
          .getRepository(ContentSource)
          .update(source.id, { streamingScore: score });
        return source;
      };
      const best = await scored(900);
      const second = await scored(800);
      await scored(100);

      const queued = await setup.repository.getNextSourcesToProcess(10, flatFileQuota(2));

      expect(queued.map(source => source.id).sort()).toEqual([best.id, second.id].sort());
    });
  });
});
