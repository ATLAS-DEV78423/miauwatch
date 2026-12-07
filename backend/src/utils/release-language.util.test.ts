import { Language } from '@miauwatch/source-metadata-extractor';

import {
  likelyHasAudio,
  madeForOtherLanguage,
  viewerLanguageFirst,
  viewerLanguages,
  wantedAudioFirst,
} from './release-language.util';

const release = (id: number, languages: Language[] | null) => ({ id, languages });

describe('release languages', () => {
  it('reads the viewer languages from the browser and subtitle languages', () => {
    expect(viewerLanguages({ audioLanguages: ['it-IT', 'it', 'en-US'] })).toEqual(['it', 'en']);
    expect(viewerLanguages({ subtitleLanguage: 'fr' })).toEqual(['fr']);
    expect(viewerLanguages({})).toEqual(['en']);
  });

  it.each([
    [[Language.FRENCH, Language.MULTI], ['en'], true],
    [[Language.FRENCH], ['fr'], false],
    [[Language.ITALIAN], ['it', 'en'], false],
    [[Language.ITALIAN, Language.ENGLISH], ['en'], false],
    [[Language.MULTI], ['en'], false],
    [[Language.JAPANESE], ['en'], false],
    [[Language.LITHUANIAN], ['en'], true],
    [[Language.LITHUANIAN], ['lt', 'en'], false],
    [[Language.ITALIAN], ['en'], true],
    [[Language.POLISH], ['it', 'en'], true],
    [[Language.POLISH], ['pl'], false],
    [[Language.HINDI, Language.ENGLISH], ['it'], false],
    [[Language.KOREAN], ['en'], false],
    [[], ['en'], false],
    [null, ['en'], false],
  ] as const)(
    '%j for a viewer of %j is made for another language: %s',
    (languages, viewer, other) => {
      expect(madeForOtherLanguage(release(1, languages ? [...languages] : null), viewer)).toBe(
        other
      );
    }
  );

  it('moves releases made for another language last, keeping the order otherwise', () => {
    const sources = [
      release(1, [Language.FRENCH, Language.MULTI]),
      release(2, [Language.MULTI]),
      release(3, null),
    ];
    expect(viewerLanguageFirst(sources, ['en']).map(source => source.id)).toEqual([2, 3, 1]);
    // When every release is, there is nothing better to put first.
    expect(viewerLanguageFirst([sources[0]!], ['en'])).toEqual([sources[0]]);
  });

  const audio = (id: number, probed: string[] | null, estimate: string[] | null) => ({
    id,
    audioLangProbed: probed,
    audioLangEstimate: estimate,
  });

  it.each([
    [['ja', 'en'], null, true],
    [['ja'], ['ja', 'en'], false],
    [['und'], ['ja', 'en'], true],
    [null, ['ja', 'en'], true],
    [null, ['ja'], false],
    [null, null, false],
  ] as const)('probed %j, estimated %j: likely has English %s', (probed, estimate, has) => {
    expect(
      likelyHasAudio(
        audio(1, probed ? [...probed] : null, estimate ? [...estimate] : null),
        'en-US'
      )
    ).toBe(has);
  });

  it('reads the chosen language in any ISO 639 form', () => {
    expect(likelyHasAudio(audio(1, ['en'], null), 'eng')).toBe(true);
    expect(likelyHasAudio(audio(1, null, ['ja']), 'jpn')).toBe(true);
    expect(likelyHasAudio(audio(1, ['ja'], ['en']), 'eng')).toBe(false);
  });

  it('moves releases likely in the chosen audio language first, keeping the order otherwise', () => {
    const sources = [
      audio(1, null, ['ja']),
      audio(2, null, ['ja', 'en']),
      audio(3, ['ja'], ['ja', 'en']),
      audio(4, ['ja', 'en'], null),
    ];
    expect(wantedAudioFirst(sources, 'en').map(source => source.id)).toEqual([2, 4, 1, 3]);
    expect(wantedAudioFirst(sources)).toBe(sources);
  });
});
