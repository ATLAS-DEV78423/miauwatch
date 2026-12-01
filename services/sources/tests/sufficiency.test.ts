import type { SourceCandidate, SourceSearchRequest } from '@miauwatch/service-contracts';
import { expect, it } from 'bun:test';

import { isSufficient } from '../src/planner/sufficiency';

const request: SourceSearchRequest = {
  media: { kind: 'show', tmdbId: 57041, imdbId: 'tt0988818', title: 'Gintama' },
  season: 1,
  episode: 3,
  purpose: 'interactive',
};
const candidate = (extra: Partial<SourceCandidate>) =>
  ({ broadcasters: 20, season: 1, ...extra }) as SourceCandidate;
const cfg = { minSeeders: 5, movieMinHealthy: 2 };

it('takes a healthy season pack as enough for a show', () => {
  expect(isSufficient(request, [candidate({ batch: true })], cfg)).toBe(true);
});

it('takes an anime pack as enough only once it is known to hold the episode', () => {
  const anime = { ...cfg, anime: true };
  // A complete-series pack from an anime site: its files come from peers, later.
  expect(isSufficient(request, [candidate({ batch: true })], anime)).toBe(false);
  expect(
    isSufficient(request, [candidate({ batch: true, files: ['Gintama - 003.mkv'] })], anime)
  ).toBe(true);
  expect(
    isSufficient(
      request,
      [candidate({ batch: true, streamFile: { season: 1, episode: 3, index: 2 } })],
      anime
    )
  ).toBe(true);
  expect(isSufficient(request, [candidate({ episode: 3 })], anime)).toBe(true);
  // Its listed files must hold the episode, in TMDB's numbering or an anime one.
  expect(
    isSufficient(
      request,
      [candidate({ batch: true, files: ['S01/Gintama S01E01.mkv', 'S01/Gintama S01E02.mkv'] })],
      anime
    )
  ).toBe(false);
  expect(
    isSufficient(
      request,
      [candidate({ batch: true, files: ['Gintama - 15.mkv'], episodeAliases: [{ episode: 15 }] })],
      anime
    )
  ).toBe(true);
  // A file of another work numbered as the episode doesn't count.
  const spinOff = (file: string) =>
    candidate({ batch: true, files: [file], animeTitles: ['Gintama', "Gintama'"] });
  expect(
    isSufficient(request, [spinOff('Gintama - 3-nen Z-gumi Ginpachi-sensei - 03.mkv')], anime)
  ).toBe(false);
  expect(isSufficient(request, [spinOff('Gintama - 03.mkv')], anime)).toBe(true);
});
