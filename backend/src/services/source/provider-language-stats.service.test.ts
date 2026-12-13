jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';
import { configureFakerSeed } from '@__test-utils__/utils';

import type { Database } from '@database/database';
import { Episode } from '@entities/episode.entity';
import { EpisodeSource } from '@entities/episode-source.entity';
import { Season } from '@entities/season.entity';
import { TVShow } from '@entities/tvshow.entity';
import type { UnitSourceRow } from '@repositories/provider-stats.repository';

import {
  bandOf,
  languageWeight,
  preferenceOrder,
  providerBands,
  ProviderLanguageStatsService,
} from './provider-language-stats.service';

const row = (
  unit: string,
  providerId: string,
  sourceId: number,
  estimate: string[] | null,
  probed: string[] | null = null
): UnitSourceRow => ({ unit, providerId, sourceId, estimate, probed });

describe('provider language bands', () => {
  it('bands releases per episode: 0, under 1, 1-2, 3-9, 10+', () => {
    expect([0, 0.5, 1, 2.5, 3, 9.9, 10, 40].map(bandOf)).toEqual([0, 1, 2, 2, 3, 3, 4, 4]);
  });

  it('trusts probes over names, and counts a name alone as half', () => {
    expect(languageWeight(row('e:1', 'p', 1, ['ja', 'en'], ['ja', 'en']), 'en')).toEqual({
      weight: 1,
      lacks: false,
    });
    expect(languageWeight(row('e:1', 'p', 1, ['ja', 'en']), 'en')).toEqual({
      weight: 0.5,
      lacks: false,
    });
    // A MULTi release whose file has Japanese audio only
    expect(languageWeight(row('e:1', 'p', 1, ['ja', 'en'], ['ja']), 'en')).toEqual({
      weight: 0,
      lacks: true,
    });
    // An untagged track may be the language
    expect(languageWeight(row('e:1', 'p', 1, ['en'], ['und']), 'en').weight).toBe(0.5);
    // Probes say three-letter codes as the backend stores them, or two-letter: both count
    expect(languageWeight(row('e:1', 'p', 1, null, ['eng']), 'en').weight).toBe(1);
  });

  it('averages per searched episode, counting the ones a provider answered with nothing', () => {
    const searches = ['e:1', 'e:2'].flatMap(unit =>
      ['torrentio', 'animetosho'].map(providerId => ({ unit, providerId }))
    );
    const bands = providerBands(
      searches,
      [
        row('e:1', 'torrentio', 1, ['en'], ['en']),
        row('e:1', 'torrentio', 2, ['ja', 'en']),
        row('e:1', 'torrentio', 3, ['en']),
        row('e:1', 'torrentio', 4, ['en']),
        row('e:1', 'animetosho', 5, ['ja']),
        row('e:1', 'animetosho', 6, ['ja', 'en']),
      ],
      'en'
    );
    // Torrentio: 2.5 on e:1, nothing on e:2 → 1.25 per episode; AnimeTosho: 0.25
    expect(bands).toEqual(
      expect.arrayContaining([
        { providerId: 'torrentio', band: 2, perUnit: 1.25 },
        { providerId: 'animetosho', band: 1, perUnit: 0.25 },
      ])
    );
  });

  it('weighs the latest episodes more, so a provider that started bringing dubs moves up', () => {
    const units = ['e:1', 'e:2', 'e:3', 'e:4', 'e:5', 'e:6'];
    const searches = units.map(unit => ({ unit, providerId: 'nyaa' }));
    const sources = units
      .slice(3)
      .flatMap((unit, index) =>
        [0, 1, 2, 3].map(n => row(unit, 'nyaa', index * 10 + n, ['en'], ['en']))
      );
    // 4 per episode on the last 3 of 6: 0.6 × 4 + 0.4 × 2 = 3.2, not the plain mean of 2
    expect(providerBands(searches, sources, 'en')).toEqual([
      { providerId: 'nyaa', band: 3, perUnit: expect.closeTo(3.2) },
    ]);
    // Across a category's titles the latest searches are no recent form: the plain mean.
    expect(providerBands(searches, sources, 'en', 0)).toEqual([
      { providerId: 'nyaa', band: 2, perUnit: 2 },
    ]);
  });

  it('drops a band when recent probes prove the language missing more often than present', () => {
    const bands = providerBands(
      [{ unit: 'e:1', providerId: 'p' }],
      [
        row('e:1', 'p', 1, ['en'], ['en']),
        row('e:1', 'p', 2, ['ja', 'en'], ['ja']),
        row('e:1', 'p', 3, ['ja', 'en'], ['ja']),
      ],
      'en'
    );
    expect(bands).toEqual([{ providerId: 'p', band: 1, perUnit: 1 }]);
  });

  it('orders best band first, shuffles ties, and leaves out providers that bring none', () => {
    const bands = [
      { providerId: 'nyaa', band: 3, perUnit: 4 },
      { providerId: 'torrentio', band: 3, perUnit: 8 },
      { providerId: 'eztv', band: 1, perUnit: 0.5 },
      { providerId: 'animetosho', band: 0, perUnit: 0 },
    ];
    expect(preferenceOrder(bands, () => 0.99)).toEqual(['nyaa', 'torrentio', 'eztv']);
    expect(preferenceOrder(bands, () => 0)).toEqual(['torrentio', 'nyaa', 'eztv']);
  });
});

describe('ProviderLanguageStatsService', () => {
  const dbHelper = createTestDatabase();

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  const createEpisodes = async (db: Database, mediaId: number, count: number) => {
    const show = await db.getRepository(TVShow).save({
      mediaId,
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
      mediaId: mediaId + 1,
      tvShowId: show.id,
      seasonNumber: 1,
      name: 'Season 1',
      overview: '',
    } as Partial<Season>);
    const episodes: Episode[] = [];
    for (let number = 1; number <= count; number++)
      episodes.push(
        await db.getRepository(Episode).save({
          mediaId: mediaId + 100 + number,
          seasonId: season.id,
          episodeNumber: number,
          name: `Episode ${number}`,
          overview: '',
          stillPath: '',
          imdbId: '',
        } as Partial<Episode>)
      );
    return episodes;
  };

  const link = async (
    db: Database,
    factory: TestDataFactory,
    episode: Episode,
    hash: string,
    languages: { estimate: string[]; probed?: string[] }
  ) => {
    const source = await factory.createTestContentSource(null, {
      hash,
      audioLangEstimate: languages.estimate,
      audioLangProbed: languages.probed ?? null,
    });
    await db.getRepository(EpisodeSource).save({
      episodeId: episode.id,
      sourceId: source.id,
      videoFilePath: `${hash}.mkv`,
      matchKind: 'single',
    });
    return source;
  };

  it("searches a show's first episode everywhere, then asks first the providers with its dubs", async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const stats = new ProviderLanguageStatsService(db, () => 0);
    const [first, second] = await createEpisodes(db, 321518, 2);

    expect(await stats.planEpisode(321518, 'en')).toEqual({
      preferProviders: [],
      exhaustive: true,
    });

    const dub = await link(db, factory, first!, 'a'.repeat(40), {
      estimate: ['en'],
      probed: ['en'],
    });
    await stats.addSourceProviders(dub.id, ['torrentio', 'nyaa']);
    await stats.addUnitSourceProviders(`e:${first!.id}`, dub.id, ['torrentio', 'nyaa']);
    const fansub = await link(db, factory, first!, 'b'.repeat(40), {
      estimate: ['ja'],
      probed: ['ja'],
    });
    await stats.addSourceProviders(fansub.id, ['animetosho', 'nyaa']);
    await stats.addUnitSourceProviders(`e:${first!.id}`, fansub.id, ['animetosho', 'nyaa']);
    await stats.recordEpisodeSearch({
      episodeId: first!.id,
      showTmdbId: 321518,
      seasonNumber: 1,
      episodeNumber: 1,
      providerIds: ['animetosho', 'nyaa', 'torrentio', 'eztv'],
      category: 'anime',
    });

    // Torrentio and Nyaa tie (one dub each); AnimeTosho and EZTV brought none
    const plan = await stats.planEpisode(321518, 'en');
    expect(plan.exhaustive).toBe(false);
    expect(plan.showPreferenceCount).toBe(2);
    expect([...plan.preferProviders].sort()).toEqual(['nyaa', 'torrentio']);
    // Japanese: AnimeTosho and Nyaa
    expect([...(await stats.planEpisode(321518, 'ja')).preferProviders].sort()).toEqual([
      'animetosho',
      'nyaa',
    ]);

    // Episode 2's dub comes from Torrentio alone: it is now the only provider in the top band
    const next = await link(db, factory, second!, 'c'.repeat(40), {
      estimate: ['en'],
      probed: ['en'],
    });
    await stats.addSourceProviders(next.id, ['torrentio']);
    await stats.addUnitSourceProviders(`e:${second!.id}`, next.id, ['torrentio']);
    const another = await link(db, factory, second!, 'd'.repeat(40), { estimate: ['en'] });
    await stats.addSourceProviders(another.id, ['torrentio']);
    await stats.addUnitSourceProviders(`e:${second!.id}`, another.id, ['torrentio']);
    await stats.recordEpisodeSearch({
      episodeId: second!.id,
      showTmdbId: 321518,
      seasonNumber: 1,
      episodeNumber: 2,
      providerIds: ['torrentio', 'nyaa'],
    });
    expect((await stats.planEpisode(321518, 'en')).preferProviders).toEqual(['torrentio', 'nyaa']);
    // Without a language, nothing to prefer
    expect(await stats.planEpisode(321518, undefined)).toEqual({
      preferProviders: [],
      exhaustive: false,
    });
  });

  it("ranks providers a show hasn't asked by their standing across its category", async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const stats = new ProviderLanguageStatsService(db, () => 0);
    const [other] = await createEpisodes(db, 1000, 1);
    const [witch] = await createEpisodes(db, 2000, 1);

    const dub = await link(db, factory, other!, 'e'.repeat(40), {
      estimate: ['en'],
      probed: ['en'],
    });
    await stats.addSourceProviders(dub.id, ['torrentio']);
    await stats.addUnitSourceProviders(`e:${other!.id}`, dub.id, ['torrentio']);
    await stats.recordEpisodeSearch({
      episodeId: other!.id,
      showTmdbId: 1000,
      seasonNumber: 1,
      episodeNumber: 1,
      providerIds: ['torrentio'],
      category: 'anime',
    });
    // The witch's first search stopped at AnimeTosho, with no dub
    await stats.recordEpisodeSearch({
      episodeId: witch!.id,
      showTmdbId: 2000,
      seasonNumber: 1,
      episodeNumber: 1,
      providerIds: ['animetosho'],
      category: 'anime',
    });
    expect(await stats.planEpisode(2000, 'en')).toMatchObject({
      preferProviders: ['torrentio'],
      showPreferenceCount: 0,
    });
  });

  it('plans movies from what providers brought for movies', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const stats = new ProviderLanguageStatsService(db, () => 0);
    const movie = await factory.createTestMovie();
    const italian = await factory.createTestContentSource(movie.id, {
      hash: 'f'.repeat(40),
      audioLangEstimate: ['it'],
    });
    await stats.addSourceProviders(italian.id, ['ilcorsaronero']);
    await stats.addUnitSourceProviders(`m:${movie.id}`, italian.id, ['ilcorsaronero']);
    await stats.recordMovieSearch({ movieId: movie.id, providerIds: ['ilcorsaronero', 'yts'] });

    expect(await stats.planMovie('it')).toEqual({
      preferProviders: ['ilcorsaronero'],
      exhaustive: false,
    });
    expect(await stats.planMovie(undefined)).toEqual({ preferProviders: [], exhaustive: false });
  });
});

describe('category bands cache', () => {
  it('keeps a newer read when an expired one it replaced fails', async () => {
    let clock = 0;
    const reads: Array<{ reject: (error: Error) => void; resolve: () => void }> = [];
    const repository = {
      latestOf: jest.fn(
        () => new Promise((resolve, reject) => reads.push({ resolve: () => resolve([]), reject }))
      ),
      sourcesOf: jest.fn(async () => []),
    };
    const service = new ProviderLanguageStatsService(
      { getProviderStatsRepository: () => repository } as unknown as Database,
      () => 0,
      () => clock
    );
    const read = () =>
      (
        service as unknown as {
          categoryBands(category: string, language: string): Promise<unknown>;
        }
      ).categoryBands('anime', 'en');

    const first = read();
    clock += 2 * 60 * 60_000;
    const second = read();
    reads[1]!.resolve();
    await second;
    reads[0]!.reject(new Error('db busy'));
    await first.catch(() => undefined);

    // Answered from the newer read: no third query.
    void read();
    expect(repository.latestOf).toHaveBeenCalledTimes(2);
  });
});
