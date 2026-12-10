jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';

import { Episode } from '@entities/episode.entity';
import { EpisodeSource } from '@entities/episode-source.entity';
import { MediaProbe } from '@entities/media-probe.entity';
import { ProviderSearch } from '@entities/provider-search.entity';
import { Season } from '@entities/season.entity';
import { TVShow } from '@entities/tvshow.entity';

describe('ProviderStatsRepository', () => {
  const dbHelper = createTestDatabase();

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  it('keeps a known category when a later search of the episode reports none', async () => {
    const db = await dbHelper.setupTestDatabase();
    const repository = db.getProviderStatsRepository();
    const search = { unit: 'e:321518:1:7', title: 's:321518', position: 7, providerIds: ['nyaa'] };

    await repository.recordSearch({ ...search, category: 'anime' });
    await repository.recordSearch({ ...search, category: null, at: new Date(Date.now() + 1000) });

    const [row] = await repository.searchesOf('s:321518');
    expect(row).toMatchObject({ providerId: 'nyaa', category: 'anime' });
    expect(await repository.latestOf('anime', 10)).toHaveLength(1);
  });

  it("records a later episode's search under the title's known category", async () => {
    const db = await dbHelper.setupTestDatabase();
    const repository = db.getProviderStatsRepository();
    const search = { title: 's:321518', providerIds: ['nyaa'] };

    await repository.recordSearch({ ...search, unit: 'e:1', position: 1, category: 'anime' });
    await repository.recordSearch({ ...search, unit: 'e:2', position: 2, category: null });

    expect((await repository.latestOf('anime', 10)).map(row => row.unit).sort()).toEqual([
      'e:1',
      'e:2',
    ]);
  });

  it("sets the title's known category on a row recorded without one", async () => {
    const db = await dbHelper.setupTestDatabase();
    const repository = db.getProviderStatsRepository();
    const search = { title: 's:321518', providerIds: ['nyaa'] };
    await repository.recordSearch({ ...search, unit: 'e:1', position: 1, category: 'anime' });
    // A backfilled row: no category until the show's next search reports one
    await db.getRepository(ProviderSearch).insert({
      ...search,
      unit: 'e:2',
      providerId: 'nyaa',
      position: 2,
      category: null,
      searchedAt: new Date(),
    });

    await repository.recordSearch({ ...search, unit: 'e:2', position: 2, category: null });

    expect((await repository.latestOf('anime', 10)).map(row => row.unit).sort()).toEqual([
      'e:1',
      'e:2',
    ]);
  });

  it("does not take a season pack's merged probe as proof for each episode", async () => {
    const db = await dbHelper.setupTestDatabase();
    const repository = db.getProviderStatsRepository();
    const factory = new TestDataFactory(db);
    const show = await db.getRepository(TVShow).save({
      mediaId: 900,
      name: 'Show',
      overview: '',
      firstAirDate: '2026-10-07',
      poster: '',
      backdrop: '',
      status: 'Returning Series',
      popularity: 1,
      rating: 1,
    } as Partial<TVShow>);
    const season = await db.getRepository(Season).save({
      mediaId: 901,
      tvShowId: show.id,
      seasonNumber: 1,
      name: 'Season 1',
      overview: '',
    } as Partial<Season>);
    const [first, second] = await Promise.all(
      [1, 2].map(episodeNumber =>
        db.getRepository(Episode).save({
          mediaId: 1000 + episodeNumber,
          seasonId: season.id,
          episodeNumber,
          name: `Episode ${episodeNumber}`,
          overview: '',
          stillPath: '',
          imdbId: '',
        } as Partial<Episode>)
      )
    );
    const pack = await factory.createTestContentSource(null, {
      hash: 'a'.repeat(40),
      audioLangEstimate: ['ja'],
      audioLangProbed: ['ja', 'en'],
    });
    const single = await factory.createTestContentSource(null, {
      hash: 'b'.repeat(40),
      audioLangEstimate: [],
      audioLangProbed: ['en'],
    });
    for (const [episode, path] of [
      [first!, 'Show.S01E01.mkv'],
      [second!, 'Show.S01E02.mkv'],
    ] as const)
      await db.getRepository(EpisodeSource).save({
        episodeId: episode.id,
        sourceId: pack.id,
        videoFilePath: path,
        matchKind: 'single',
      });
    await db.getRepository(EpisodeSource).save({
      episodeId: second!.id,
      sourceId: single.id,
      videoFilePath: 'Show.S01E02.single.mkv',
      matchKind: 'single',
    });
    // A pack linked to E02 alone whose only probe is of its E01 file.
    const stray = await factory.createTestContentSource(null, {
      hash: 'c'.repeat(40),
      audioLangEstimate: [],
      audioLangProbed: ['en'],
    });
    await db.getRepository(EpisodeSource).save({
      episodeId: second!.id,
      sourceId: stray.id,
      videoFilePath: 'Stray.S01E02.mkv',
      matchKind: 'single',
    });
    // The single video linked twice (a path kept from before the torrent was known)
    await db.getRepository(EpisodeSource).save({
      episodeId: second!.id,
      sourceId: single.id,
      videoFilePath: 'Show.S01E02.single.old.mkv',
      matchKind: 'single',
    });
    await db.getRepository(MediaProbe).save([
      { sourceId: single.id, filePath: 'Show.S01E02.single.mkv', result: '{}' },
      { sourceId: stray.id, filePath: 'Stray.S01E01.mkv', result: '{}' },
    ]);
    await repository.addSourceProviders(pack.id, ['nyaa']);
    await repository.addSourceProviders(single.id, ['torrentio']);
    await repository.addSourceProviders(stray.id, ['torrentio']);

    const rows = await repository.sourcesOf([`e:${second!.id}`]);
    // The pack's probe only suggests its languages; the single video's is proof.
    expect(rows.find(row => row.sourceId === pack.id)).toMatchObject({
      estimate: ['ja', 'en'],
      probed: null,
    });
    // Both links of the single video agree: one row, its probe proof.
    expect(rows.filter(row => row.sourceId === single.id)).toEqual([
      expect.objectContaining({ probed: ['en'] }),
    ]);
    expect(rows.find(row => row.sourceId === stray.id)).toMatchObject({
      estimate: ['en'],
      probed: null,
    });
  });
  it("credits a provider for the episode it was searched for, not a pack's other episodes", async () => {
    const db = await dbHelper.setupTestDatabase();
    const repository = db.getProviderStatsRepository();
    const factory = new TestDataFactory(db);
    const show = await db.getRepository(TVShow).save({
      mediaId: 900,
      name: 'Show',
      overview: '',
      firstAirDate: '2026-10-07',
      poster: '',
      backdrop: '',
      status: 'Returning Series',
      popularity: 1,
      rating: 1,
    } as Partial<TVShow>);
    const season = await db.getRepository(Season).save({
      mediaId: 901,
      tvShowId: show.id,
      seasonNumber: 1,
      name: 'Season 1',
      overview: '',
    } as Partial<Season>);
    const [first, second, third] = await Promise.all(
      [1, 2, 3].map(episodeNumber =>
        db.getRepository(Episode).save({
          mediaId: 1000 + episodeNumber,
          seasonId: season.id,
          episodeNumber,
          name: `Episode ${episodeNumber}`,
          overview: '',
          stillPath: '',
          imdbId: '',
        } as Partial<Episode>)
      )
    );
    const search = (episode: Episode) => ({
      unit: `e:${episode.id}`,
      title: 's:900',
      position: episode.episodeNumber,
      category: 'anime' as const,
      providerIds: ['nyaa'],
    });
    // Nyaa answered E1 with nothing; asked for E2, it returned a pack linked to every episode
    await repository.recordSearch(search(first!));
    const pack = await factory.createTestContentSource(null, {
      hash: 'a'.repeat(40),
      audioLangEstimate: ['en'],
    });
    for (const episode of [first!, second!, third!])
      await db.getRepository(EpisodeSource).save({
        episodeId: episode.id,
        sourceId: pack.id,
        videoFilePath: `Show.S01E0${episode.episodeNumber}.mkv`,
        matchKind: 'single',
      });
    await repository.addSourceProviders(pack.id, ['nyaa']);
    await repository.addUnitSourceProviders(`e:${second!.id}`, pack.id, ['nyaa']);
    await repository.recordSearch(search(second!));

    const credited = async (episode: Episode) =>
      (await repository.sourcesOf([`e:${episode.id}`])).map(row => row.providerId);
    expect(await credited(first!)).toEqual([]);
    expect(await credited(second!)).toEqual(['nyaa']);
    // E3 was never searched live: credit is inferred from the providers of its sources.
    expect(await credited(third!)).toEqual(['nyaa']);

    // A search of E1 that could not record Nyaa's credits leaves Nyaa's inferred; Torrentio,
    // whose were recorded (none), isn't credited with the pack it returned elsewhere.
    await repository.addSourceProviders(pack.id, ['torrentio']);
    await repository.recordSearch({
      ...search(first!),
      providerIds: ['nyaa', 'torrentio'],
      unattributed: ['nyaa'],
    });
    expect(await credited(first!)).toEqual(['nyaa']);
  });
});
