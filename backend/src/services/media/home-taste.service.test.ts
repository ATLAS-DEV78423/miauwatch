import type { ProgressEntry } from '@mytypes/progress.types';
import type { MovieDetail, TVShowDetail } from '@services/catalog/catalog.types';

import {
  computeTaste,
  DEFAULT_MIX,
  HomeTasteService,
  tasteTitles,
  viewingHours,
  viewingMix,
} from './home-taste.service';

const movieProgress = (
  mediaId: number,
  updatedAt: string,
  state: ProgressEntry['state'] = 'completed'
): ProgressEntry => ({
  playable: { kind: 'movie', mediaId },
  positionSeconds: 10,
  durationSeconds: 100,
  state,
  updatedAt,
});

const episodeProgress = (showMediaId: number, updatedAt: string): ProgressEntry => ({
  playable: { kind: 'episode', showMediaId, seasonNumber: 1, episodeNumber: 1 },
  positionSeconds: 10,
  durationSeconds: 100,
  state: 'paused',
  updatedAt,
});

const movie = (
  mediaId: number,
  genres: Array<[number, string]>,
  originalLanguage = 'en'
): MovieDetail =>
  ({
    mediaType: 'movie',
    mediaId,
    title: `Movie ${mediaId}`,
    originalLanguage,
    genres: genres.map(([id, name]) => ({ id, name })),
  }) as MovieDetail;

const show = (
  mediaId: number,
  genres: Array<[number, string]>,
  originalLanguage = 'en'
): TVShowDetail =>
  ({
    mediaType: 'tv',
    mediaId,
    name: `Show ${mediaId}`,
    originalLanguage,
    genres: genres.map(([id, name]) => ({ id, name })),
  }) as TVShowDetail;

describe('tasteTitles', () => {
  it('orders titles by newest progress, then rated ones, and drops disliked ones', () => {
    const titles = tasteTitles(
      [
        movieProgress(1, '2026-12-01T00:00:00Z'),
        episodeProgress(2, '2026-12-03T00:00:00Z'),
        movieProgress(3, '2026-12-02T00:00:00Z', 'playing'),
        movieProgress(4, '2026-12-04T00:00:00Z'),
        { ...episodeProgress(5, '2026-12-05T00:00:00Z'), nextEpisode: true },
      ],
      [
        { mediaType: 'movie', mediaId: 4, rating: 'dislike' },
        { mediaType: 'movie', mediaId: 7, rating: 'like' },
        { mediaType: 'tv', mediaId: 8, rating: 'love' },
        { mediaType: 'movie', mediaId: 1, rating: 'love' },
      ]
    );
    expect(titles).toEqual([
      { mediaType: 'tv', mediaId: 2, watched: true, rating: undefined },
      { mediaType: 'movie', mediaId: 3, watched: false, rating: undefined },
      { mediaType: 'movie', mediaId: 1, watched: true, rating: 'love' },
      { mediaType: 'tv', mediaId: 8, watched: false, rating: 'love' },
      { mediaType: 'movie', mediaId: 7, watched: false, rating: 'like' },
    ]);
  });
});

describe('computeTaste', () => {
  it('weighs genres, keeps anime out of Animation and picks watched seeds first', () => {
    const taste = computeTaste(
      [
        { mediaType: 'tv', mediaId: 2, watched: true },
        { mediaType: 'movie', mediaId: 3, watched: false },
        { mediaType: 'movie', mediaId: 1, watched: true, rating: 'love' },
        { mediaType: 'tv', mediaId: 8, watched: false, rating: 'love' },
      ],
      [
        show(
          2,
          [
            [16, 'Animation'],
            [10759, 'Action & Adventure'],
          ],
          'ja'
        ),
        movie(3, [[878, 'Science Fiction']]),
        movie(1, [
          [878, 'Science Fiction'],
          [18, 'Drama'],
        ]),
        show(8, [[18, 'Drama']]),
      ]
    );
    // Per kind: movie Science Fiction 1 + 4, movie Drama 4, TV Drama 3; anime Action & Adventure
    // (2) is under the threshold and anime Animation doesn't count
    expect(taste.genres).toEqual([
      { id: 878, name: 'Science Fiction', kind: 'movie' },
      { id: 18, name: 'Drama', kind: 'movie' },
      { id: 18, name: 'Drama', kind: 'tv' },
    ]);
    expect(taste.seeds).toEqual([
      { mediaType: 'tv', mediaId: 2, title: 'Show 2', kind: 'anime', reason: 'watched' },
      { mediaType: 'movie', mediaId: 1, title: 'Movie 1', kind: 'movie', reason: 'watched' },
      { mediaType: 'tv', mediaId: 8, title: 'Show 8', kind: 'tv', reason: 'loved' },
    ]);
  });
});

describe('viewingHours', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();

  it('counts local time, Trakt history by runtime, decay and the per-title cap', () => {
    const anime = {
      ...show(
        10,
        [
          [16, 'Animation'],
          [10759, 'Action & Adventure'],
        ],
        'ja'
      ),
      episodeRunTime: [],
    } as TVShowDetail;
    const film = { ...movie(20, [[18, 'Drama']]), runtime: 120 } as MovieDetail;
    const series = { ...show(30, [[18, 'Drama']]), episodeRunTime: [60] } as TVShowDetail;
    const traktEpisode = (showMediaId: number, episodeNumber: number, at: string) => ({
      playable: { kind: 'episode' as const, showMediaId, seasonNumber: 1, episodeNumber },
      positionSeconds: 1,
      durationSeconds: 1,
      state: 'completed' as const,
      updatedAt: at,
    });
    const hours = viewingHours(
      [
        // 30 anime episodes today at 24 min: 12 h, capped at 10
        ...Array.from({ length: 30 }, (_, index) => traktEpisode(10, index + 1, daysAgo(0))),
        // A film finished 30 days ago counts half its 2 h
        { ...movieProgress(20, daysAgo(30)), positionSeconds: 7200, durationSeconds: 7200 },
        // Half an hour into an episode today
        {
          ...episodeProgress(30, daysAgo(0)),
          positionSeconds: 1800,
          durationSeconds: 3600,
        },
        // Out of the window
        traktEpisode(30, 2, daysAgo(200)),
      ],
      [anime, film, series],
      now
    );
    expect(hours.anime).toBeCloseTo(10);
    expect(hours.movie).toBeCloseTo(1);
    expect(hours.tv).toBeCloseTo(0.5);
  });
});

describe('viewingHours of an unfinished entry', () => {
  it('counts where it stopped even before the duration is known', () => {
    const now = Date.parse('2026-12-11T00:00:00Z');
    const film = { ...movie(20, [[18, 'Drama']]), runtime: 120 } as MovieDetail;
    const hours = viewingHours(
      [
        {
          ...movieProgress(20, new Date(now).toISOString(), 'paused'),
          positionSeconds: 1800,
          durationSeconds: 1,
        },
      ],
      [film],
      now
    );
    expect(hours.movie).toBeCloseTo(0.5);
  });
});

describe('viewingMix', () => {
  it('is the default mix without history', () => {
    expect(viewingMix({ anime: 0, movie: 0, tv: 0 })).toEqual(DEFAULT_MIX);
  });

  it('blends the default mix in as ten hours of viewing', () => {
    const mix = viewingMix({ anime: 30, movie: 10, tv: 0 });
    // anime (2.5 + 30) / 50, movie (4 + 10) / 50, TV 3.5 / 50 = 7%, raised to 10%
    expect(mix.tv).toBeCloseTo(0.1);
    expect(mix.anime).toBeCloseTo((0.65 / 0.93) * 0.9);
    expect(mix.movie).toBeCloseTo((0.28 / 0.93) * 0.9);
    expect(mix.anime + mix.movie + mix.tv).toBeCloseTo(1);
  });

  it('keeps every kind at 10% or more for a profile that only watches anime', () => {
    const mix = viewingMix({ anime: 500, movie: 0, tv: 0 });
    expect(mix).toEqual({ anime: expect.closeTo(0.8), movie: 0.1, tv: 0.1 });
  });
});

describe('HomeTasteService', () => {
  it('reads progress, ratings and details once per profile and language while fresh', async () => {
    let now = 0;
    const progress = { findByUser: jest.fn().mockResolvedValue([movieProgress(1, '2026-12-01')]) };
    const ratings = { findByUser: jest.fn().mockResolvedValue([]) };
    const catalog = {
      batch: jest.fn().mockResolvedValue({ items: [movie(1, [[18, 'Dramma']])] }),
    };
    const service = new HomeTasteService(progress, ratings, catalog as never, () => now);

    const first = await service.taste('user', 'it');
    await service.taste('user', 'it');
    expect(first.seeds.map(seed => seed.mediaId)).toEqual([1]);
    expect(catalog.batch).toHaveBeenCalledTimes(1);
    expect(catalog.batch).toHaveBeenCalledWith(
      [{ mediaType: 'movie', mediaId: 1 }],
      'it',
      'background'
    );

    now = 6 * 60 * 1000;
    await service.taste('user', 'it');
    expect(catalog.batch).toHaveBeenCalledTimes(2);
  });

  it('gives no taste when progress fails', async () => {
    const service = new HomeTasteService(
      { findByUser: jest.fn().mockRejectedValue(new Error('down')) },
      { findByUser: jest.fn().mockResolvedValue([]) },
      { batch: jest.fn() } as never
    );
    await expect(service.taste('user', 'en')).resolves.toEqual({
      mix: DEFAULT_MIX,
      seeds: [],
      genres: [],
    });
  });
});
