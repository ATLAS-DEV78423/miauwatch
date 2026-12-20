import { describe, expect, it } from 'vitest';

import {
  isForeignAudio,
  languageOptions,
  preferredAudioLanguage,
  preferredAudioLanguageOfUnknownTitle,
  withTrackLanguages,
} from './language-options';

const tracks = [
  { index: 0, language: 'jpn' },
  { index: 1, language: 'ita' },
  { index: 2, language: 'eng' },
];

describe('languageOptions', () => {
  it('offers the preferred audio, the original with subtitles and the preferred with subtitles', () => {
    expect(
      languageOptions({
        tracks,
        preferences: { audio: 'it', subtitles: 'it' },
        originalLanguage: 'ja',
        deviceLanguage: 'en-US',
      })
    ).toEqual([
      { kind: 'audio', audioLanguage: 'it', audioTrackIndex: 1, subtitleLanguage: null },
      { kind: 'original', audioLanguage: 'ja', audioTrackIndex: 0, subtitleLanguage: 'it' },
      { kind: 'subtitled', audioLanguage: 'it', audioTrackIndex: 1, subtitleLanguage: 'it' },
    ]);
  });

  it('lets the original button stand for "with subtitles" when the original is preferred', () => {
    const kinds = languageOptions({
      tracks,
      preferences: { audio: 'original', subtitles: 'en' },
      originalLanguage: 'ja',
      deviceLanguage: 'it-IT',
    }).map(option => [option.kind, option.audioLanguage, option.subtitleLanguage]);
    expect(kinds).toEqual([
      ['audio', 'ja', null],
      ['original', 'ja', 'en'],
    ]);
  });

  it('follows the device for unset choices and leaves out languages the file lacks', () => {
    const options = languageOptions({
      tracks: [{ index: 0, language: 'eng' }],
      preferences: { audio: null, subtitles: null },
      originalLanguage: 'fr',
      deviceLanguage: 'en-GB',
    });
    expect(options.map(option => option.kind)).toEqual(['audio', 'subtitled']);
    expect(options[1]?.subtitleLanguage).toBe('en');
  });

  it('offers nothing for untagged tracks', () => {
    expect(
      languageOptions({
        tracks: [{ index: 0, language: null }],
        preferences: { audio: 'en', subtitles: 'en' },
        originalLanguage: 'en',
        deviceLanguage: 'en',
      })
    ).toEqual([]);
  });
});

describe('preferredAudioLanguage', () => {
  it('resolves original to the title language, and leaves unset to the device', () => {
    expect(preferredAudioLanguage({ audio: 'original', subtitles: null }, 'ja')).toBe('ja');
    expect(preferredAudioLanguage({ audio: 'original', subtitles: null }, null)).toBeUndefined();
    expect(preferredAudioLanguage({ audio: 'it', subtitles: null }, 'ja')).toBe('it');
    expect(preferredAudioLanguage({ audio: null, subtitles: null }, 'ja')).toBeUndefined();
  });
});

describe('preferredAudioLanguageOfUnknownTitle', () => {
  const preferences = (audio: { default: string | null; anime: string | null }) => ({
    interface: null,
    audio,
    subtitles: { default: null, anime: null },
    autoSubtitles: false,
  });

  it('asks for a language only where anime and everything else would get the same', () => {
    expect(preferredAudioLanguageOfUnknownTitle(preferences({ default: 'it', anime: null }))).toBe(
      'it'
    );
    expect(
      preferredAudioLanguageOfUnknownTitle(preferences({ default: 'it', anime: 'ja' }))
    ).toBeUndefined();
    expect(
      preferredAudioLanguageOfUnknownTitle(preferences({ default: 'it', anime: 'original' }))
    ).toBeUndefined();
    expect(preferredAudioLanguageOfUnknownTitle(preferences({ default: 'en', anime: 'en' }))).toBe(
      'en'
    );
  });
});

describe('withTrackLanguages', () => {
  it('leaves a track tagged with a language it cannot read as it is', () => {
    const named = [
      { index: 0, language: 'chinese' },
      { index: 1, language: 'eng' },
    ];
    expect(withTrackLanguages(named, 'ja')).toEqual(named);
  });

  it('reads the only untagged track as the original language', () => {
    expect(
      withTrackLanguages(
        [
          { index: 0, language: 'und' },
          { index: 1, language: 'eng' },
        ],
        'ja'
      )
    ).toEqual([
      { index: 0, language: 'ja' },
      { index: 1, language: 'eng' },
    ]);
    expect(withTrackLanguages([{ index: 0, language: null }], 'ko')).toEqual([
      { index: 0, language: 'ko' },
    ]);
  });

  it('leaves tracks alone when the original is unknown, already named or ambiguous', () => {
    const untagged = { index: 0, language: 'und' };
    expect(withTrackLanguages([untagged], null)).toEqual([untagged]);
    expect(withTrackLanguages([untagged, { index: 1, language: 'jpn' }], 'ja')).toEqual([
      untagged,
      { index: 1, language: 'jpn' },
    ]);
    expect(withTrackLanguages([untagged, { index: 1, language: null }], 'ja')).toEqual([
      untagged,
      { index: 1, language: null },
    ]);
  });

  it('lets the original-language button play an untagged track', () => {
    expect(
      languageOptions({
        tracks: withTrackLanguages(
          [
            { index: 0, language: 'ita' },
            { index: 1, language: 'und' },
          ],
          'ja'
        ),
        preferences: { audio: 'it', subtitles: 'it', autoSubtitles: false },
        originalLanguage: 'ja',
        deviceLanguage: 'it-IT',
      }).find(option => option.kind === 'original')
    ).toEqual({
      kind: 'original',
      audioLanguage: 'ja',
      audioTrackIndex: 1,
      subtitleLanguage: 'it',
    });
  });
});

describe('isForeignAudio', () => {
  const tracks = [
    { index: 0, language: 'jpn' },
    { index: 1, language: 'ita' },
    { index: 2, language: 'und' },
  ];

  it('is true when the playing track speaks another language than the subtitles', () => {
    expect(isForeignAudio(tracks, 0, 'it')).toBe(true);
  });

  it('is false for the subtitle language, an untagged track or no track', () => {
    expect(isForeignAudio(tracks, 1, 'it')).toBe(false);
    expect(isForeignAudio(tracks, 2, 'it')).toBe(false);
    expect(isForeignAudio(tracks, undefined, 'it')).toBe(false);
  });
});
