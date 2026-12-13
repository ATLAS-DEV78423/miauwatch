import { expect, it } from 'bun:test';

import { languageCode, languageCodes } from '../src/util/language';

it('reads language tags as the codes preferences use', () => {
  expect(languageCode('eng')).toBe('en');
  expect(languageCode('en-US')).toBe('en');
  expect(languageCode('pt_BR')).toBe('pt');
  expect(languageCode('DUT')).toBe('nl');
  // No two-letter form: kept as it is
  expect(languageCode('fil')).toBe('fil');
  expect(languageCode('constructor')).toBeUndefined();
  expect(languageCode('')).toBeUndefined();
  expect(languageCodes(['eng', 'en', 'english', 'ita'])).toEqual(['en', 'it']);
});
