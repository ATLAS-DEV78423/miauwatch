import { Language } from './types';

/** ISO 639-1 and 639-2 codes of each language a release name can give. */
export const RELEASE_LANGUAGE_CODES: Partial<Record<Language, string[]>> = {
  [Language.ENGLISH]: ['en', 'eng'],
  [Language.FRENCH]: ['fr', 'fra', 'fre'],
  [Language.SPANISH]: ['es', 'spa'],
  [Language.GERMAN]: ['de', 'deu', 'ger'],
  [Language.ITALIAN]: ['it', 'ita'],
  [Language.PORTUGUESE]: ['pt', 'por'],
  [Language.DUTCH]: ['nl', 'nld', 'dut'],
  [Language.SWEDISH]: ['sv', 'swe'],
  [Language.CZECH]: ['cs', 'ces', 'cze'],
  [Language.SLOVAK]: ['sk', 'slk', 'slo'],
  [Language.CHINESE]: ['zh', 'zho', 'chi'],
  [Language.JAPANESE]: ['ja', 'jpn'],
  [Language.KOREAN]: ['ko', 'kor'],
  [Language.LITHUANIAN]: ['lt', 'lit'],
  [Language.DANISH]: ['da', 'dan'],
  [Language.NORWEGIAN]: ['no', 'nor', 'nb', 'nob'],
  [Language.FINNISH]: ['fi', 'fin'],
  [Language.POLISH]: ['pl', 'pol'],
  [Language.HUNGARIAN]: ['hu', 'hun'],
  [Language.ROMANIAN]: ['ro', 'ron', 'rum'],
  [Language.RUSSIAN]: ['ru', 'rus'],
  [Language.UKRAINIAN]: ['uk', 'ukr'],
  [Language.TURKISH]: ['tr', 'tur'],
  [Language.GREEK]: ['el', 'ell', 'gre'],
  [Language.HINDI]: ['hi', 'hin'],
};

/** The ISO 639-1 code of a language a release name gives; undefined for MULTI. */
export function releaseLanguageCode(language: Language): string | undefined {
  return RELEASE_LANGUAGE_CODES[language]?.[0];
}
