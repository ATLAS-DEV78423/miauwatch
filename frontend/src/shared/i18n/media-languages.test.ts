import { mediaLanguage, primaryLanguage } from './media-languages';

describe('primaryLanguage', () => {
  it.each([
    ['it-IT', 'it'],
    ['it_IT', 'it'],
    ['', undefined],
    [null, undefined],
  ])('reads %s as %s', (code, expected) => {
    expect(primaryLanguage(code)).toBe(expected);
  });

  describe('without Intl.Locale (Samsung Tizen 5.5)', () => {
    const locale = Intl.Locale;
    beforeEach(() => {
      // @ts-expect-error: the TV's browser has no Intl.Locale
      delete Intl.Locale;
    });
    afterEach(() => {
      Intl.Locale = locale;
    });

    it.each([
      ['it-IT', 'it'],
      ['pt_BR', 'pt'],
      ['ENG', 'eng'],
      ['und', 'und'],
      ['not a language', undefined],
      ['', undefined],
    ])('reads %s as %s', (code, expected) => {
      expect(primaryLanguage(code)).toBe(expected);
    });

    it('still maps three-letter track codes', () => {
      expect(mediaLanguage('eng')).toBe('en');
      expect(mediaLanguage('jpn')).toBe('ja');
    });

    it('matches a Dutch track, in either three-letter form, to the device language', () => {
      expect(mediaLanguage('dut')).toBe(mediaLanguage('nl'));
      expect(mediaLanguage('nld')).toBe('nl');
    });
  });
});

describe('mediaLanguage', () => {
  it('gives only codes saved progress accepts: two or three lowercase letters', () => {
    expect(mediaLanguage('it-IT')).toBe('it');
    expect(mediaLanguage('fil')).toBe('fil');
    expect(mediaLanguage('chinese')).toBeUndefined();
    expect(mediaLanguage('not a language')).toBeUndefined();
  });
});
