import { en } from '@shared/i18n/messages/en';
import { it as italian } from '@shared/i18n/messages/it';
import { describe, expect, it } from 'vitest';

import { composeHomeCategories, CONTINUE_CATEGORY, homeRowName, uniqueHomeRows } from './home-feed';

describe('composeHomeCategories', () => {
  const lists = [{ slug: 'trending' }, { slug: 'popular' }];

  it.each([
    [true, ['continue-watching', 'trending', 'popular']],
    [false, ['trending', 'popular']],
  ])('with Continue watching cards: %s', (hasContinue, expected) => {
    expect(composeHomeCategories(lists, hasContinue).map(row => row.slug)).toEqual(expected);
  });

  it('shows Continue watching alone before any list has loaded', () => {
    expect(composeHomeCategories([], true)).toEqual([CONTINUE_CATEGORY]);
    expect(composeHomeCategories([], false)).toEqual([]);
  });

  it('does not modify the lists it was given', () => {
    const input = [...lists];
    composeHomeCategories(input, true);
    expect(input).toEqual(lists);
  });
});

describe('homeRowName', () => {
  const translate =
    (messages: Record<string, string>) => (key: string, params?: Record<string, string | number>) =>
      messages[key]!.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]));
  const t = translate(italian) as never;

  it('names labelled rows in the interface language', () => {
    expect(
      homeRowName(
        { slug: 'trakt-recommendations', name: 'Top picks for you', label: { key: 'topPicks' } },
        t
      )
    ).toBe('Scelti per te');
    expect(
      homeRowName(
        {
          slug: 'trakt-related-show-1',
          name: 'Because you watched Breaking Bad',
          label: { key: 'becauseYouWatched', title: 'Breaking Bad' },
        },
        t
      )
    ).toBe('Perché hai guardato Breaking Bad');
    expect(
      homeRowName(
        {
          slug: 'genre-movie-878',
          name: 'Fantascienza movies for you',
          label: { key: 'genreMovies', genre: 'Fantascienza' },
        },
        t
      )
    ).toBe('Fantascienza: film per te');
    expect(homeRowName(CONTINUE_CATEGORY, t)).toBe('Continua a guardare');
  });

  it('keeps the server name for rows without a label', () => {
    expect(homeRowName({ slug: 'trakt-community-1', name: 'IMDB: Top Rated Movies' }, t)).toBe(
      'IMDB: Top Rated Movies'
    );
  });

  it('has every row label in English', () => {
    expect(
      homeRowName(
        { slug: 'x', name: 'x', label: { key: 'mostWatchedShows' } },
        translate(en) as never
      )
    ).toBe('Most watched shows this week');
  });
});

describe('uniqueHomeRows', () => {
  it('drops repeated slugs and same-named popular list copies, never other rows', () => {
    const rows = uniqueHomeRows([
      { slug: 'trakt-favorites', name: 'Favorites' },
      { slug: 'my-favorites', name: ' favorites ' },
      { slug: 'trakt-community-1', name: 'Marvel' },
      { slug: 'trakt-community-2', name: ' marvel ' },
      { slug: 'trakt-community-3', name: 'Favorites' },
      { slug: 'trakt-community-1', name: 'Marvel' },
    ]);
    expect(rows.map(row => row.slug)).toEqual([
      'trakt-favorites',
      'my-favorites',
      'trakt-community-1',
      'trakt-community-3',
    ]);
  });
});
