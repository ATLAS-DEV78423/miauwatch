import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type AniZip, days, toEntry } from './anizip.js';
import { indexCompact, isCurrentCompact, toCompact } from './fribb.js';
import {
  namesSpecial,
  pickSpecial,
  type SpecialCandidate,
  specialSearchWords,
} from './specials.js';

const SHOW = ['Gintama'];
const base = { anidbId: null, tvdbSeason: null, kitsuId: null };

// AniDB 3468 (AniList 918): regular episodes plus "S<n>" specials, as ani.zip lists them.
const tv: AniZip = {
  titles: { en: 'Gintama', 'x-jat': 'Gintama' },
  episodes: {
    '1': { airDate: '2006-04-04', title: { en: 'You Guys!! Do You Even Have a Gintama?' } },
    S1: { airDate: '2005-09-01', title: { en: 'Jump Festa Anime Tour 2005 Special' } },
    S2: { airDate: '2009-09-30', title: { en: 'Jump Anime Tour 2008: Birth of White Demon' } },
    S3: {
      airDate: '2010-03-31',
      seasonNumber: 0,
      episodeNumber: 21,
      title: { en: 'Anime Gintama Daihanseikai' },
    },
    S4: { airDate: '2010-08-24', title: { en: 'Harumatsuri 2010' } },
  },
};
const jumpFesta2014: AniZip = {
  titles: { en: 'Gintama: Jump Festa 2014 Special', 'x-jat': 'Gintama°: Jump Festa 2014 Special' },
  episodes: { '1': { airDate: '2014-12-20' } },
};
const loveIncense: AniZip = {
  titles: { en: 'Gintama: Love Incense Arc', 'x-jat': 'Gintama°: Aizome Kaori-hen' },
  episodes: { '1': { airDate: '2016-08-04' }, '2': { airDate: '2016-11-04' } },
};

const candidates: SpecialCandidate[] = [
  {
    entry: toEntry({ ...base, anilistId: 918, type: 'TV', tmdbSeason: 1 }, tv, { specials: true }),
    dedicated: false,
  },
  {
    entry: toEntry(
      { ...base, anilistId: 20882, type: 'SPECIAL', tmdbSeason: 0, kitsuId: 8627 },
      jumpFesta2014
    ),
    dedicated: true,
  },
  {
    entry: toEntry(
      { ...base, anilistId: 21588, type: 'OVA', tmdbSeason: 0, kitsuId: 11759 },
      loveIncense
    ),
    dedicated: true,
  },
];

const pick = (title: string | null, airDate: string | null) =>
  pickSpecial(candidates, title, SHOW, days(airDate));

describe('toEntry', () => {
  it('adds "S<n>" specials only when asked', () => {
    assert.equal(toEntry(candidates[0]!.entry.entry, tv).episodes.length, 1);
    const specials = candidates[0]!.entry.episodes.filter(e => e.special);
    assert.deepEqual(
      specials.map(e => e.number),
      [1, 2, 3, 4]
    );
  });
});

describe('fribb rows', () => {
  it('keeps the Kitsu id and indexes season 0 entries of any kind', () => {
    const rows = [
      {
        type: 'TV',
        anilist_id: 918,
        kitsu_id: 818,
        themoviedb_id: { tv: 57041 },
        season: { tmdb: 1 },
      },
      {
        type: 'SPECIAL',
        anilist_id: 20882,
        kitsu_id: 8627,
        themoviedb_id: { tv: 57041 },
        season: { tmdb: 0 },
      },
    ].flatMap(toCompact);
    assert.ok(isCurrentCompact(rows));
    assert.ok(!isCurrentCompact([[918, 3468, 'TV', 57041, [], 1, 1]]));
    const { shows, specials } = indexCompact(rows);
    assert.deepEqual(
      shows.get(57041)?.map(e => [e.anilistId, e.kitsuId]),
      [[918, 818]]
    );
    assert.deepEqual(
      specials.get(57041)?.map(e => e.anilistId),
      [20882]
    );
  });
});

describe('pickSpecial', () => {
  it('finds an "S<n>" special by title despite a date weeks apart', () => {
    const hit = pick('Jump Festa 2005 Special', '2005-09-25');
    assert.equal(hit?.dedicated, false);
    assert.equal(hit?.episode?.number, 1);
    assert.equal(hit?.by, 'title');
  });

  it('matches words run together', () => {
    assert.equal(pick('Gintama Dai Hanseikai', '2010-01-01')?.episode?.number, 3);
  });

  it('matches a dedicated entry by its own title, five months off', () => {
    const hit = pick('Jump Festa 2014 Special', '2015-05-20');
    assert.equal(hit?.entry.entry.kitsuId, 8627);
    assert.equal(hit?.episode?.number, 1);
  });

  it('falls back to the air date', () => {
    const hit = pick('A Heart Without Love Does Not Smoke', '2016-11-04');
    assert.equal(hit?.entry.entry.kitsuId, 11759);
    assert.equal(hit?.episode?.number, 2);
    assert.equal(hit?.by, 'date');
  });

  it("keeps the asked title's numbers when a candidate's title is the shorter one", () => {
    const strikes: AniZip = {
      titles: { en: 'Gintama' },
      episodes: {
        '1': { airDate: '2006-04-04' },
        S1: { airDate: '2019-01-01', title: { en: 'Monster Strike' } },
        S2: { airDate: '2019-02-01', title: { en: 'Monster Strike 2' } },
      },
    };
    const tvOnly: SpecialCandidate[] = [
      {
        entry: toEntry({ ...base, anilistId: 918, type: 'TV', tmdbSeason: 1 }, strikes, {
          specials: true,
        }),
        dedicated: false,
      },
    ];
    const hit = pickSpecial(tvOnly, 'Gintama x Monster Strike 2', SHOW, null);
    assert.equal(hit?.episode?.info.title?.en, 'Monster Strike 2');
  });

  it('never picks by number alone', () => {
    assert.equal(pick('Monster Strike', null), null);
    assert.equal(pick('Monster Strike', '2019-01-01'), null);
  });
});

describe('special titles in release names', () => {
  it('gives the words to search a special by', () => {
    assert.deepEqual(specialSearchWords('Jump Festa 2005 Special', SHOW), [
      'jump',
      'festa',
      '2005',
    ]);
    assert.deepEqual(specialSearchWords('Gintama Dai Hanseikai', SHOW), ['dai', 'hanseikai']);
  });

  it('reads a special title in a release name, words run together too', () => {
    const titles = ['Gintama Dai Hanseikai', 'Anime Gintama Daihanseikai'];
    assert.ok(namesSpecial('[Group] Gintama Daihanseikai [DVD]', titles, SHOW));
    assert.ok(
      namesSpecial(
        '[Group] Gintama Jump Festa Anime Tour 2005 Special',
        ['Jump Festa 2005 Special'],
        SHOW
      )
    );
    assert.ok(
      !namesSpecial('[Group] Gintama Jump Festa 2015 Special', ['Jump Festa 2005 Special'], SHOW)
    );
    assert.ok(!namesSpecial('[Group] Gintama - 01 [1080p]', ['Jump Festa 2005 Special'], SHOW));
  });

  it('joins words run together by their letters only, numbers standing as numbers', () => {
    const titles = ['Monster Strike 1'];
    assert.ok(namesSpecial('[Group] Gintama MonsterStrike 1', titles, SHOW));
    assert.ok(!namesSpecial('[Group] Gintama MonsterStrike 10', titles, SHOW));
  });

  it('reads a one-word title spelled apart', () => {
    assert.ok(namesSpecial('Gintama Dai Hanseikai', ['Anime Gintama Daihanseikai'], SHOW));
    assert.ok(!namesSpecial('Gintama Dai Hanseikai 2', ['Daihanseikai 1'], SHOW));
  });

  it('joins whole words only', () => {
    assert.ok(!namesSpecial('[Group] Gintama LoveIncenseArchive', ['Love Incense Arc'], SHOW));
    assert.ok(namesSpecial('[Group] Gintama LoveIncenseArc', ['Love Incense Arc'], SHOW));
  });

  it('takes no title of numbers alone', () => {
    assert.deepEqual(specialSearchWords('Special 2', SHOW), []);
    assert.ok(!namesSpecial('[Group] Gintama OVA 2', ['Special 2'], SHOW));
  });
});
