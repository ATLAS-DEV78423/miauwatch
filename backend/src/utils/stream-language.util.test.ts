import { mergeLanguages, probedLanguages, streamLanguageCode } from './stream-language.util';

describe('streamLanguageCode', () => {
  it.each([
    ['jpn', 'ja'],
    ['eng', 'en'],
    ['fre', 'fr'],
    ['ger', 'de'],
    ['chi', 'zh'],
    ['ja-JP', 'ja'],
    ['pt_BR', 'pt'],
    ['EN', 'en'],
    ['es-419', 'es'],
  ])('reads %s as %s', (tag, code) => {
    expect(streamLanguageCode(tag)).toBe(code);
  });

  it('reads missing and undetermined tags as und', () => {
    expect(streamLanguageCode(undefined)).toBe('und');
    expect(streamLanguageCode('')).toBe('und');
    expect(streamLanguageCode('und')).toBe('und');
    expect(streamLanguageCode('zxx')).toBe('und');
    // Separators only: no primary subtag, so no language
    expect(streamLanguageCode('_')).toBe('und');
    expect(streamLanguageCode('-')).toBe('und');
    expect(streamLanguageCode('ja_JP')).toBe('ja');
  });

  it('keeps a code it has no two-letter form for', () => {
    expect(streamLanguageCode('fil')).toBe('fil');
  });

  it("keeps tags named like Object's own properties as written", () => {
    expect(streamLanguageCode('constructor')).toBe('constructor');
  });
});

describe('probedLanguages', () => {
  it('lists audio and subtitle languages once each, in track order, without commentaries', () => {
    expect(
      probedLanguages({
        streams: [
          { codec_type: 'video' },
          { codec_type: 'audio', tags: { language: 'jpn', title: 'Japanese' } },
          { codec_type: 'audio', tags: { language: 'eng' } },
          { codec_type: 'audio', tags: { language: 'eng', title: "Director's Commentary" } },
          { codec_type: 'audio', tags: { language: 'jpn', title: '5.1' } },
          // A commentary marked by its disposition only
          { codec_type: 'audio', tags: { language: 'fin' }, disposition: { comment: 1 } },
          { codec_type: 'subtitle', tags: { language: 'eng', title: 'Signs' } },
          { codec_type: 'subtitle', tags: { language: 'eng' } },
          { codec_type: 'subtitle', tags: { language: 'spa' } },
          { codec_type: 'attachment', tags: { language: 'ita' } },
        ],
      })
    ).toEqual({ audio: ['ja', 'en'], subtitles: ['en', 'es'] });
  });

  it('reads an untagged track as und', () => {
    expect(probedLanguages({ streams: [{ codec_type: 'audio' }] })).toEqual({
      audio: ['und'],
      subtitles: [],
    });
  });
});

describe('mergeLanguages', () => {
  it('appends the languages missing', () => {
    expect(mergeLanguages(['ja'], ['ja', 'en'])).toEqual(['ja', 'en']);
  });

  it('records that a file has none, and keeps unknown as null', () => {
    expect(mergeLanguages(null, [])).toBeNull();
    expect(mergeLanguages([], [])).toEqual([]);
    expect(mergeLanguages(null, ['en'])).toEqual(['en']);
  });
});
