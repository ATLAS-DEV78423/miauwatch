import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'bun:test';

import { KitsuEpisodes } from '../src/anime/kitsu';
import { openDatabase } from '../src/db/database';
import { Store } from '../src/db/store';
import { HttpClient } from '../src/http/http-client';
import { fixtureFetch, fixtureResolver } from './http-fixture';

const KITSU = 'https://kitsu.invalid/api/edge';
const NOW = Date.parse('2026-08-02T12:00:00Z');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// An invented split: AniList's 26-episode entry is Kitsu's 100 (12 episodes) and its sequel 101
// (14); entry 200 has two sequels, 300 is still airing.
const entries: Record<string, { episodeCount: number | null; status: string; sequels: string[] }> =
  {
    '100': { episodeCount: 12, status: 'finished', sequels: ['101'] },
    '101': { episodeCount: 14, status: 'finished', sequels: [] },
    '200': { episodeCount: 12, status: 'finished', sequels: ['201', '202'] },
    '201': { episodeCount: 12, status: 'finished', sequels: [] },
    '202': { episodeCount: 12, status: 'finished', sequels: [] },
    '300': { episodeCount: 12, status: 'current', sequels: [] },
    // Relations over two pages: a sequel on each (ambiguous), or one on the second.
    '400': { episodeCount: 12, status: 'finished', sequels: ['401', '402'] },
    '401': { episodeCount: 12, status: 'finished', sequels: [] },
    '402': { episodeCount: 12, status: 'finished', sequels: [] },
    '500': { episodeCount: 12, status: 'finished', sequels: ['501'] },
    '501': { episodeCount: 12, status: 'finished', sequels: [] },
  };
/** Entries whose relations come one per page, the sequels after a prequel. */
const PAGED = new Set(['400', '500']);
const airdates: Record<string, string> = { '101:1': '2022-12-01', '100:3': '2022-01-15' };

const setup = (online = true) => {
  const dir = mkdtempSync(join(tmpdir(), 'kitsu-'));
  dirs.push(dir);
  const calls: string[] = [];
  const http = new HttpClient(
    { timeout: () => 2000, flareSolverr: () => '' },
    fixtureFetch(url => {
      calls.push(url.pathname + url.search);
      if (!online) throw new Error('offline');
      const [, id, part] = /\/anime\/(\d+)(?:\/([\w-]+))?/.exec(url.pathname) ?? [];
      const entry = entries[id!];
      if (!entry) return new Response('{}', { status: 404 });
      if (!part)
        return Response.json({
          data: { attributes: { episodeCount: entry.episodeCount, status: entry.status } },
        });
      if (part === 'media-relationships') {
        const relation = (role: string, other: string) => ({
          data: [
            {
              attributes: { role },
              relationships: { destination: { data: { type: 'anime', id: other } } },
            },
          ],
          included: [{ id: other, type: 'anime', attributes: { subtype: 'TV' } }],
        });
        if (PAGED.has(id!)) {
          const pages = [
            relation('prequel', '1'),
            ...entry.sequels.map(s => relation('sequel', s)),
          ];
          const page = Number(url.searchParams.get('page[offset]') ?? 0);
          const next = new URL(url.href);
          next.searchParams.set('page[offset]', String(page + 1));
          return Response.json({
            ...pages[page],
            links: page + 1 < pages.length ? { next: next.href } : {},
          });
        }
        return Response.json({
          data: entry.sequels.map(sequel => ({
            attributes: { role: 'sequel' },
            relationships: { destination: { data: { type: 'anime', id: sequel } } },
          })),
          included: entry.sequels.map(sequel => ({
            id: sequel,
            type: 'anime',
            attributes: { subtype: 'TV' },
          })),
        });
      }
      const number = url.searchParams.get('filter[number]');
      const airdate = airdates[`${id}:${number}`];
      return Response.json({ data: airdate ? [{ attributes: { airdate } }] : [] });
    }),
    () => NOW,
    fixtureResolver
  );
  const store = new Store(
    openDatabase(dir),
    s => s,
    s => s,
    () => NOW
  );
  return { kitsu: new KitsuEpisodes(http, store, KITSU), calls };
};
const signal = () => new AbortController().signal;

it("counts an episode past the mapped entry's end on into its sequel", async () => {
  const { kitsu } = setup();
  expect(await kitsu.locate(100, 3, null, signal())).toEqual({ kitsuId: 100, episode: 3 });
  expect(await kitsu.locate(100, 13, '2022-12-02', signal())).toEqual({
    kitsuId: 101,
    episode: 1,
  });
  // Past the sequel's end too: Kitsu doesn't have it.
  expect(await kitsu.locate(100, 27, null, signal())).toBeNull();
});

it('gives up on several sequels, or an air date that names another episode', async () => {
  const { kitsu } = setup();
  expect(await kitsu.locate(200, 13, null, signal())).toBeNull();
  expect(await kitsu.locate(100, 13, '2023-03-01', signal())).toBeNull();
  // An air date Kitsu doesn't have decides nothing.
  expect(await kitsu.locate(100, 4, '2030-01-01', signal())).toEqual({ kitsuId: 100, episode: 4 });
});

it('takes the numbering as it is for an airing entry, or without Kitsu', async () => {
  expect(await setup().kitsu.locate(300, 20, null, signal())).toEqual({
    kitsuId: 300,
    episode: 20,
  });
  expect(await setup(false).kitsu.locate(100, 13, null, signal())).toEqual({
    kitsuId: 100,
    episode: 13,
  });
});

it('reads every page of relations before following a sequel', async () => {
  const { kitsu } = setup();
  expect(await kitsu.locate(500, 13, null, signal())).toEqual({ kitsuId: 501, episode: 1 });
  expect(await kitsu.locate(400, 13, null, signal())).toBeNull();
});

it('asks Kitsu about an entry once', async () => {
  const { kitsu, calls } = setup();
  await kitsu.locate(100, 13, null, signal());
  await kitsu.locate(100, 14, null, signal());
  expect(calls.filter(call => call.startsWith('/api/edge/anime/100?'))).toHaveLength(1);
});
