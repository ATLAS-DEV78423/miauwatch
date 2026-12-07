import { describe, expect, it } from 'bun:test';

import { estimateReleaseLanguages } from './release-language-estimate.util';

const anime = { anime: true, originalLanguage: 'ja' };
const english = { anime: false, originalLanguage: 'en' };

describe('estimateReleaseLanguages', () => {
  it('reads an untagged release as the original language', () => {
    expect(
      estimateReleaseLanguages('[SubsPlease] Yowaki Max - 07 (1080p) [05D526D8].mkv', anime)
    ).toEqual({ audio: ['ja'], subtitles: ['en'] });
    expect(
      estimateReleaseLanguages('Project Hail Mary (2026) 1080p BRRip x264 -YTS', english)
    ).toEqual({ audio: ['en'], subtitles: [] });
  });

  it('reads anime dual audio as Japanese and an English dub', () => {
    const { audio } = estimateReleaseLanguages(
      '[AnoZu] Though I Am an Inept Villainess S01E04 1080p CR WEB-DL Dual-Audio DDP 2.0 H.264',
      anime
    );
    expect(audio).toEqual(['ja', 'en']);
  });

  it('keeps multi subtitles out of the audio', () => {
    expect(
      estimateReleaseLanguages(
        '[ToonsHub] Though I Am an Inept Villainess S01E05 1080p DSNP WEB-DL AAC2.0 H.264 (Multi-Subs)',
        anime
      )
    ).toEqual({ audio: ['ja'], subtitles: ['en'] });
  });

  it('does not read WEB-DL as a German dual-language release', () => {
    expect(
      estimateReleaseLanguages('Gintama° OAD Aizome Kaori-hen [AMZN WEB-DL 1080p AVC E-AC3]', anime)
        .audio
    ).toEqual(['ja']);
  });

  it('tells audio tags from subtitle tags', () => {
    expect(
      estimateReleaseLanguages(
        'Blade Runner (1982) WEBRip 1080p x264 EAC3 ITA ENG SUB ITA ENG - Lullozzo',
        english
      )
    ).toEqual({ audio: ['it', 'en'], subtitles: ['it', 'en'] });
    expect(
      estimateReleaseLanguages('Hope.2026.4K.HDR.2160p.WEBDL Kor Sub Ita x265-NAHOM', {
        anime: false,
        originalLanguage: 'ko',
      })
    ).toEqual({ audio: ['ko'], subtitles: ['it'] });
    expect(
      estimateReleaseLanguages(
        '[WonderhoyRips] Puella Magi Madoka Magica (2026) [720p CAM][JPN][ESP + ENG Sub]',
        anime
      )
    ).toEqual({ audio: ['ja'], subtitles: ['es', 'en'] });
  });

  it('adds the original and English to an unnamed MULTi or DUAL', () => {
    expect(
      estimateReleaseLanguages('The.Mongoose.2026.MULTi.VF2.1080p.WEB.H264-SUPPLY', english).audio
    ).toEqual(['fr', 'en']);
    expect(
      estimateReleaseLanguages('Possible Love 2026 1080p REPACK (DUAL) WEB-DL HEVC x265 5.1 BONE', {
        anime: false,
        originalLanguage: 'ko',
      }).audio
    ).toEqual(['ko', 'en']);
  });

  it('knows the Brazilian and French release conventions', () => {
    expect(
      estimateReleaseLanguages('Coração.Selvagem.2026.1080p.WEB-DL.DUAL.5.1', english).audio
    ).toEqual(['pt', 'en']);
    expect(estimateReleaseLanguages('Hellfire.2026.Multi.WEBRIP-NOTAG', english).audio).toEqual([
      'fr',
      'en',
    ]);
  });

  it('reads Russian releases from the script and the voice-over markers', () => {
    expect(
      estimateReleaseLanguages('Тайный дневник Верити / Verity (2026) WEB-DL 1080p | D Р', english)
        .audio
    ).toEqual(['ru', 'en']);
    expect(
      estimateReleaseLanguages('Tenzing (2026) WEB-DL 1080p от New-Team | D, P | HDRezka', english)
        .audio
    ).toEqual(['ru', 'en']);
  });

  it('keeps the original beside a named dub, except where releases name all they have', () => {
    expect(
      estimateReleaseLanguages('Matchbox la pelicula (2026) [Bluray][Esp]', english).audio
    ).toEqual(['es', 'en']);
    expect(
      estimateReleaseLanguages('Pravda nebo lež / Verity (2026)(CZ)[1080p]', english).audio
    ).toEqual(['cs']);
    expect(
      estimateReleaseLanguages(
        'Jailer 2 (2026) 1080p TRUE WEB-DL [Tel + Tam + Hin + Mal + Kan] - 13GB - ESub',
        { anime: false, originalLanguage: 'ta' }
      )
    ).toEqual({ audio: ['te', 'ta', 'hi', 'ml', 'kn'], subtitles: ['en'] });
  });

  it('keeps the Japanese of anime made for a dub-only market', () => {
    expect(estimateReleaseLanguages('Movie.2026.1080p.HIN', anime).audio).toEqual(['hi', 'ja']);
    expect(estimateReleaseLanguages('Movie.2026.1080p.HIN', english).audio).toEqual(['hi']);
  });

  it('reads a title given in another language as made for that market', () => {
    const context = {
      ...english,
      titles: [
        { language: 'en', title: 'Heart of the Beast' },
        { language: 'it', title: 'Il cuore della bestia' },
      ],
    };
    expect(estimateReleaseLanguages('Il.Cuore.Della.Bestia.2026.1080p.WEB', context).audio).toEqual(
      ['it', 'en']
    );
    expect(estimateReleaseLanguages('Heart.of.the.Beast.2026.1080p.WEB', context).audio).toEqual([
      'en',
    ]);
  });

  it('does not read a language word in the title as a tag', () => {
    const dispatch = {
      ...english,
      titles: [{ language: 'en', title: 'The French Dispatch' }],
    };
    expect(estimateReleaseLanguages('The.French.Dispatch.2021.1080p.WEB', dispatch).audio).toEqual([
      'en',
    ]);
    // A tag after the title still counts.
    expect(
      estimateReleaseLanguages('The.French.Dispatch.2021.FRENCH.1080p.WEB', dispatch).audio
    ).toEqual(['fr', 'en']);
  });

  it("keeps a bracketed list's role word to that list", () => {
    expect(estimateReleaseLanguages('Movie.2026.1080p.[JPN Audio][ENG Sub]', english)).toEqual({
      audio: ['ja', 'en'],
      subtitles: ['en'],
    });
    // Reversed: the label first in each bracket.
    expect(estimateReleaseLanguages('Movie.2026.1080p.[Audio JPN][Sub ENG]', english)).toEqual({
      audio: ['ja', 'en'],
      subtitles: ['en'],
    });
    expect(estimateReleaseLanguages('Movie.2026.1080p.ITA.ENG.Sub', english).subtitles).toEqual([
      'it',
      'en',
    ]);
  });

  it('reads no dual or multi audio in the title itself', () => {
    const dual = {
      anime: false,
      originalLanguage: 'ko',
      titles: [{ language: 'en', title: 'Dual' }],
    };
    expect(estimateReleaseLanguages('Dual.2022.1080p.WEB', dual).audio).toEqual(['ko']);
    // A marker after the title still counts.
    expect(estimateReleaseLanguages('Dual.2022.1080p.DUAL.WEB', dual).audio).toEqual(['ko', 'en']);
    // A marker matching an alias of a title named in another script is still a marker
    const korean = { ...dual, titles: [{ language: 'ko', title: '듀얼' }, ...dual.titles] };
    expect(estimateReleaseLanguages('듀얼.2022.1080p.DUAL.WEB', korean).audio).toEqual([
      'ko',
      'en',
    ]);
    expect(estimateReleaseLanguages('듀얼.2022.1080p.DUAL.WEB', dual).audio).toEqual(['ko', 'en']);
    // A marker leading the name doesn't end the title before it starts
    expect(estimateReleaseLanguages('[1080p] Dual 2022 WEB', dual).audio).toEqual(['ko']);
    expect(estimateReleaseLanguages('[1080p] Dual 2022 DUAL WEB', dual).audio).toEqual([
      'ko',
      'en',
    ]);
  });

  it('reads French next to a subtitle word as subtitles, and VF as a dub', () => {
    const korean = { anime: false, originalLanguage: 'ko' };
    expect(estimateReleaseLanguages('Movie.2026.1080p.Sub.French', korean)).toEqual({
      audio: ['ko'],
      subtitles: ['fr'],
    });
    expect(estimateReleaseLanguages('Movie.2026.VFF.1080p', korean).audio).toEqual(['fr', 'ko']);
  });

  it('gives no audio language when the original is unknown and the name names none', () => {
    expect(
      estimateReleaseLanguages('[MTBB] K-ON! the Movie (2011) (BD 1080p)', { anime: false })
    ).toEqual({ audio: [], subtitles: [] });
  });
});
