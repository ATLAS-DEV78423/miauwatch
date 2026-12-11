import type { ListServiceDefinition } from '@miauwatch/service-contracts';

import { composeHomeRows, interleaveByMix } from './home-rows';
import { DEFAULT_MIX, EMPTY_TASTE, type HomeTaste } from './home-taste.service';

const definition = (slug: string, provider = 'trakt'): ListServiceDefinition => ({
  id: slug,
  slug,
  name: slug,
  description: '',
  provider,
  scope: 'public',
  requiresConnection: false,
});

const connected = [
  'my-watchlist',
  'trakt-trending',
  'trakt-movies-watched-weekly',
  'trakt-shows-watched-weekly',
  'trakt-movies-boxoffice',
  'trakt-movies-popular',
  'trakt-shows-trending',
  'trakt-shows-popular',
  'anilist-season-popular',
  'anilist-trending',
  'anilist-top-rated',
  'anilist-movies',
  'anilist-all-time-popular',
  'trakt-recommendations',
  'trakt-watchlist-movies',
  'trakt-watchlist-shows',
  'trakt-favorites',
].map(slug =>
  definition(
    slug,
    slug === 'my-watchlist' ? 'local' : slug.startsWith('anilist') ? 'anilist' : 'trakt'
  )
);

const taste: HomeTaste = {
  mix: { anime: 0.6, movie: 0.3, tv: 0.1 },
  seeds: [
    { mediaType: 'tv', mediaId: 1396, title: 'Breaking Bad', kind: 'tv', reason: 'watched' },
    { mediaType: 'tv', mediaId: 37854, title: 'One Piece', kind: 'anime', reason: 'watched' },
    { mediaType: 'movie', mediaId: 438631, title: 'Dune', kind: 'movie', reason: 'loved' },
  ],
  genres: [
    { id: 10759, name: 'Azione', kind: 'anime' },
    { id: 878, name: 'Fantascienza', kind: 'movie' },
    { id: 18, name: 'Dramma', kind: 'tv' },
    { id: 16, name: 'Animazione', kind: 'anime' },
  ],
};

describe('interleaveByMix', () => {
  it('spreads kinds by their shares', () => {
    const pools = {
      anime: Array.from({ length: 10 }, () => 'A'),
      movie: Array.from({ length: 10 }, () => 'M'),
      tv: Array.from({ length: 10 }, () => 'T'),
    };
    expect(interleaveByMix(pools, { anime: 0.6, movie: 0.3, tv: 0.1 }).slice(0, 10)).toEqual([
      'A',
      'M',
      'A',
      'A',
      'M',
      'A',
      'T',
      'A',
      'M',
      'A',
    ]);
  });

  it('gives the turns of a kind without rows to the others', () => {
    expect(
      interleaveByMix({ anime: ['A'], movie: ['M1', 'M2'], tv: ['T1', 'T2'] }, DEFAULT_MIX)
    ).toEqual(['M1', 'T1', 'A', 'M2', 'T2']);
  });
});

describe('composeHomeRows', () => {
  it('pins the personal rows, then interleaves each kind by the viewing mix', () => {
    const rows = composeHomeRows(connected, taste);
    expect(rows.map(row => row.slug)).toEqual([
      'trakt-recommendations',
      'my-watchlist',
      'trakt-trending',
      'trakt-related-show-37854',
      'trakt-related-movie-438631',
      'anilist-genre-action',
      'anilist-season-popular',
      'genre-movie-878',
      'anilist-trending',
      'trakt-related-show-1396',
      'anilist-top-rated',
      'trakt-movies-watched-weekly',
      'anilist-movies',
      'anilist-all-time-popular',
      'trakt-movies-boxoffice',
      'trakt-movies-popular',
      'genre-tv-18',
      'trakt-shows-watched-weekly',
      'trakt-shows-trending',
      'trakt-shows-popular',
      'trakt-favorites',
    ]);
    expect(rows.find(row => row.slug === 'trakt-related-movie-438631')!.label).toEqual({
      key: 'becauseYouLoved',
      title: 'Dune',
    });
    expect(rows.find(row => row.slug === 'anilist-genre-action')).toMatchObject({
      name: 'Azione anime for you',
      label: { key: 'genreAnime', genre: 'Azione' },
    });
    expect(rows.find(row => row.slug === 'genre-tv-18')!.label).toEqual({
      key: 'genreShows',
      genre: 'Dramma',
    });
    expect(rows[0]!.label).toEqual({ key: 'topPicks' });
  });

  it('shows the public rows in the default mix for a new profile without Trakt', () => {
    const publicOnly = connected.filter(
      row =>
        !['trakt-recommendations', 'trakt-favorites'].includes(row.slug) &&
        !row.slug.startsWith('trakt-watchlist')
    );
    expect(
      composeHomeRows(publicOnly, EMPTY_TASTE)
        .slice(0, 6)
        .map(row => row.slug)
    ).toEqual([
      'my-watchlist',
      'trakt-trending',
      'trakt-movies-watched-weekly',
      'trakt-shows-watched-weekly',
      'anilist-season-popular',
      'trakt-movies-boxoffice',
    ]);
  });

  it('keeps catalog genre rows but drops list service rows when it gave nothing', () => {
    const rows = composeHomeRows([definition('my-watchlist', 'local')], taste);
    expect(rows.map(row => row.slug)).toEqual(['my-watchlist', 'genre-movie-878', 'genre-tv-18']);
  });

  it('appends definitions home does not know, without the hidden Trakt watchlists', () => {
    const rows = composeHomeRows(
      [...connected, definition('anilist-genre-comedy', 'anilist'), definition('trakt-new-list')],
      EMPTY_TASTE
    );
    expect(rows.at(-1)!.slug).toBe('trakt-new-list');
    expect(rows.some(row => row.slug.startsWith('trakt-watchlist'))).toBe(false);
    expect(rows.some(row => row.slug.startsWith('anilist-genre'))).toBe(false);
  });
});
