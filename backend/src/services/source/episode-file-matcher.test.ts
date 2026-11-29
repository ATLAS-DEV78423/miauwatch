import { isSpecialFileFor, matchChosenFile, matchEpisodeFile } from './episode-file-matcher';

describe('matchChosenFile', () => {
  it('takes a video naming no episode as the episode itself', () => {
    expect(matchChosenFile('Pack/Video 2.mkv', 1, 8, false)).toEqual({
      videoFilePath: 'Pack/Video 2.mkv',
      matchKind: 'single',
    });
  });

  it('takes a video naming that episode alone as single', () => {
    expect(matchChosenFile('Show.S01E08.mkv', 1, 8, false)?.matchKind).toBe('single');
  });

  it('uses a video holding several episodes only when combined files are allowed', () => {
    expect(matchChosenFile('Show.S01E08E09.mkv', 1, 8, false)).toBeNull();
    expect(matchChosenFile('Show.S01E08-09.mkv', 1, 8, true)).toEqual({
      videoFilePath: 'Show.S01E08-09.mkv',
      matchKind: 'combined',
    });
  });

  it('refuses a video naming other episodes, and files that are not videos', () => {
    expect(matchChosenFile('Show.S01E05.mkv', 1, 8, true)).toBeNull();
    expect(matchChosenFile('Pack/notes.txt', 1, 8, true)).toBeNull();
  });

  it('refuses a special, OVA or recap chosen for a regular episode', () => {
    const special =
      'Gintama Complete Series (001-367+Movies)/New folder/[Anime Time] Gintama Special - The Semi-Final - 01.mkv';
    expect(matchChosenFile(special, 1, 1, false)).toBeNull();
    expect(matchChosenFile('Pack/[Group] Show OVA 2 [1080p].mkv', 1, 2, false)).toBeNull();
    // TMDB keeps specials in season 0
    expect(matchChosenFile(special, 0, 1, false)?.matchKind).toBe('single');
  });
});

describe('isSpecialFileFor', () => {
  it('judges the file by its own name, not its folder', () => {
    expect(isSpecialFileFor('Show (001-367+Specials)/[Group] Show - 001.mkv', 1)).toBe(false);
    expect(isSpecialFileFor('[Group] Show - SP01.mkv', 1)).toBe(true);
    expect(isSpecialFileFor('[Group] Show Specials - 03.mkv', 2)).toBe(true);
    expect(isSpecialFileFor('[Group] Show - Recap.mkv', 1)).toBe(true);
    expect(isSpecialFileFor('[Group] Spectacle - 01.mkv', 1)).toBe(false);
  });

  it('does not take a word of the show title for a special marker', () => {
    expect(isSpecialFileFor('Special.Ops.S01E01.mkv', 1, 'Special Ops')).toBe(false);
    expect(isSpecialFileFor('Special.Ops.Special.01.mkv', 1, 'Special Ops')).toBe(true);
    expect(isSpecialFileFor('Special.Ops.S01E01.mkv', 1)).toBe(true);
  });
});

describe('matchEpisodeFile', () => {
  it('never falls back to a special as a combined file', () => {
    const source = {
      files: ['Show Special - 01.mkv'],
      season: 1,
      episode: 1,
      releaseName: 'Show.S01E01E02',
    } as Parameters<typeof matchEpisodeFile>[0];
    expect(matchEpisodeFile(source, 1, 1, true)).toBeNull();
  });

  it('skips specials numbered like the episode in a pack', () => {
    const source = {
      files: ['Pack/[Group] Show - 01.mkv', 'Pack/Specials/[Group] Show Special - 01.mkv'],
      episodeAliases: [{ episode: 1 }],
    } as Parameters<typeof matchEpisodeFile>[0];
    expect(matchEpisodeFile(source, 1, 1)?.videoFilePath).toBe('Pack/[Group] Show - 01.mkv');
  });
});

describe('specials (season 0) are matched by title as well', () => {
  const show = 'Gintama';
  const pack = (files: string[], releaseName = 'Gintama Collection') =>
    ({ files, releaseName }) as Parameters<typeof matchEpisodeFile>[0];
  const collection = pack([
    'Gintama Collection/Specials/Gintama x Mameshiba [1080p]/Gintama x Mameshiba - 01.mkv',
    'Gintama Collection/Specials/[Group] Gintama - Jump Festa 2005 Special.mkv',
    'Gintama Collection/Specials/[Group] Gintama - Jump Festa 2014 Special.mkv',
    'Gintama Collection/Specials/[Group] Gintama x Monster Strike - 01.mkv',
    'Gintama Collection/Specials/[Group] Gintama x Monster Strike - 02.mkv',
  ]);

  it('refuses a special that only shares the number', () => {
    const mameshiba =
      'Gintama Collection/Specials/Gintama x Mameshiba [1080p]/Gintama x Mameshiba - 01.mkv';
    expect(
      matchChosenFile(mameshiba, 0, 1, false, { episode: 'Jump Festa 2005 Special', show })
    ).toBeNull();
    expect(
      matchChosenFile('Pack/[Silver-Yasha] Gintama OAD – 02 [480p].mkv', 0, 2, false, {
        episode: 'Jump Anime Tour 2008: Birth of White Demon',
        show,
      })
    ).toBeNull();
  });

  it('finds the file carrying the title, whatever its number', () => {
    expect(
      matchEpisodeFile(collection, 0, 1, false, { episode: 'Jump Festa 2005 Special', show })
        ?.videoFilePath
    ).toBe('Gintama Collection/Specials/[Group] Gintama - Jump Festa 2005 Special.mkv');
    // TMDB's 6 is IMDb's 9: the year tells the two Jump Festa specials apart
    expect(
      matchEpisodeFile(collection, 0, 6, false, { episode: 'Jump Festa 2014 Special', show })
        ?.videoFilePath
    ).toBe('Gintama Collection/Specials/[Group] Gintama - Jump Festa 2014 Special.mkv');
    expect(
      matchEpisodeFile(collection, 0, 11, false, {
        episode: 'Gintama x Monster Strike - Episode 2',
        show,
      })?.videoFilePath
    ).toBe('Gintama Collection/Specials/[Group] Gintama x Monster Strike - 02.mkv');
  });

  it('does not take a compound for its last part', () => {
    const both = pack([
      'Gintama/[Group] Gintama Special - The Semi-Final - 01.mkv',
      'Gintama/[Group] Gintama Movie - The Final.mkv',
    ]);
    expect(
      matchEpisodeFile(both, 0, 17, false, { episode: 'Gintama: The Final', show })?.videoFilePath
    ).toBe('Gintama/[Group] Gintama Movie - The Final.mkv');
    expect(
      matchChosenFile('Gintama Special - The.Semi.Final - 01.mkv', 0, 18, false, {
        episode: 'Gintama: The Semi-Final',
        show,
      })?.matchKind
    ).toBe('single');
  });

  it('takes a hyphenated word for its parts when they all belong to the title', () => {
    expect(
      matchChosenFile('[Group] Gintama-Jump-Festa 2005 Special.mkv', 0, 1, false, {
        episode: 'Jump Festa 2005 Special',
        show,
      })?.matchKind
    ).toBe('single');
    expect(
      matchChosenFile('[Group] Gintama Special - The Semi-Final - 01.mkv', 0, 18, false, {
        episode: 'Gintama: Semi Final',
        show,
      })?.matchKind
    ).toBe('single');
  });

  it('keeps the number of a dropped subtitle', () => {
    expect(
      matchEpisodeFile(pack(['Gintama x Monster Strike - 01.mkv']), 0, 11, false, {
        episode: 'Gintama x Monster Strike - Episode 2',
        show,
      })
    ).toBeNull();
  });

  it('reads a dotted release name whole, its last part being no extension', () => {
    expect(
      matchEpisodeFile(pack(['video.mkv'], 'Gintama.Jump.Festa.2015'), 0, 7, false, {
        episode: 'Jump Festa 2015 Special',
        show,
      })?.videoFilePath
    ).toBe('video.mkv');
  });

  it('accepts the title in the name of a one-video release', () => {
    const release = pack(
      ['[HonokaSubs] Gintama Jump Special Anime Festa 2015 - 01 [720p].mkv'],
      '[HonokaSubs] Gintama Jump Special Anime Festa 2015 - 01 [720p]'
    );
    expect(
      matchEpisodeFile(release, 0, 7, false, { episode: 'Jump Festa 2015 Special', show })
        ?.matchKind
    ).toBe('single');
    expect(
      matchEpisodeFile(release, 0, 6, false, { episode: 'Jump Festa 2014 Special', show })
    ).toBeNull();
  });

  it('falls back to the title without its subtitle, refusing when that is ambiguous', () => {
    const semiFinal = pack([
      'Gintama/10. Gintama; The Semi-Final/[mal lu zen] Gintama Special - The Semi-Final - 01 [BD 720p].mkv',
      'Gintama/10. Gintama; The Semi-Final/[mal lu zen] Gintama Special - The Semi-Final - 02 [BD 720p].mkv',
    ]);
    expect(
      matchEpisodeFile(semiFinal, 0, 18, false, {
        episode: "Gintama: The Semi-Final - Don't Spread the Wrapping Cloth Without Thinking Ahead",
        show,
      })
    ).toBeNull();
    const theFinal = pack([
      'Gintama (2006-2021)/11. Gintama; The Final/Gintama Movie - The Final.mkv',
    ]);
    expect(
      matchEpisodeFile(theFinal, 0, 17, false, { episode: 'Gintama: The Final', show })?.matchKind
    ).toBe('single');
  });

  it('keeps numbers alone when the catalog gives no title', () => {
    expect(matchChosenFile('Pack/Video 2.mkv', 0, 1, false)?.matchKind).toBe('single');
  });
});
