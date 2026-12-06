import { describe, expect, it } from 'vitest';

import { getEpisodeLabel, getPlayerTitle } from './playback-copy';

describe('getPlayerTitle', () => {
  it('names a movie by its title alone', () => {
    expect(getPlayerTitle('Toy Story 5', null, 'ignored')).toBe('Toy Story 5');
  });

  it('adds the episode number and name to the show', () => {
    expect(
      getPlayerTitle('Severance', { seasonNumber: 1, episodeNumber: 3 }, 'In Perpetuity')
    ).toBe('Severance S1 E3 · In Perpetuity');
  });

  it('shows the number alone while the episode name is unknown', () => {
    expect(getPlayerTitle('Severance', { seasonNumber: 2, episodeNumber: 10 }, null)).toBe(
      'Severance S2 E10'
    );
    expect(getPlayerTitle('Severance', { seasonNumber: 2, episodeNumber: 10 }, '  ')).toBe(
      'Severance S2 E10'
    );
  });
});

describe('getEpisodeLabel', () => {
  it('says the number and name, or the number alone', () => {
    expect(getEpisodeLabel({ seasonNumber: 1, episodeNumber: 4 }, 'The You You Are')).toBe(
      'S1 E4 · The You You Are'
    );
    expect(getEpisodeLabel({ seasonNumber: 1, episodeNumber: 4 })).toBe('S1 E4');
  });
});
