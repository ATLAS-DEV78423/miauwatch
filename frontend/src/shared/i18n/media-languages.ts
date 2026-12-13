import type { MessageKey } from './messages/en';
import { t } from './translate';

/** Languages offered for audio and subtitles: the ones subtitle search supports. */
export const MEDIA_LANGUAGES = [
  'en',
  'it',
  'lt',
  'pl',
  'ru',
  'es',
  'fr',
  'de',
  'pt',
  'ja',
  'ko',
  'zh',
] as const;

/** Audio preference value that plays the language a title was made in. */
export const ORIGINAL_LANGUAGE = 'original';

/** The primary subtag of a language tag (`it-IT`, `ita`, `it_IT` → `it`); undefined if unreadable. */
export function primaryLanguage(code: string | null | undefined): string | undefined {
  if (!code) return undefined;
  const tag = code.replace(/_/g, '-');
  // Samsung's Tizen 5.5 browser (Chromium 69) has no Intl.Locale: read the subtag by hand there.
  if (typeof Intl.Locale !== 'function') {
    const primary = tag.split('-')[0]!.toLowerCase();
    return /^[a-z]{2,3}$/.test(primary) ? primary : undefined;
  }
  try {
    return new Intl.Locale(tag).language;
  } catch {
    return undefined;
  }
}

/**
 * Three-letter codes media files carry (ISO 639-2, bibliographic and terminology forms), as their
 * ISO 639-1 code. Intl.Locale maps only some of them, and Tizen 5.5 has no Intl.Locale at all.
 */
const ISO_639_2: Record<string, string> = {
  ara: 'ar',
  chi: 'zh',
  zho: 'zh',
  cze: 'cs',
  ces: 'cs',
  dan: 'da',
  dut: 'nl',
  nld: 'nl',
  eng: 'en',
  fin: 'fi',
  fre: 'fr',
  fra: 'fr',
  ger: 'de',
  deu: 'de',
  gre: 'el',
  ell: 'el',
  heb: 'he',
  hin: 'hi',
  hun: 'hu',
  ind: 'id',
  ita: 'it',
  jpn: 'ja',
  kor: 'ko',
  lit: 'lt',
  may: 'ms',
  msa: 'ms',
  nob: 'nb',
  nor: 'no',
  pol: 'pl',
  por: 'pt',
  rum: 'ro',
  ron: 'ro',
  rus: 'ru',
  slo: 'sk',
  slk: 'sk',
  spa: 'es',
  swe: 'sv',
  tha: 'th',
  tur: 'tr',
  ukr: 'uk',
  vie: 'vi',
};

/** Every language with a known code: the offered ones first, then the others media files carry. */
export const KNOWN_LANGUAGES: readonly string[] = [
  ...new Set<string>([...MEDIA_LANGUAGES, ...Object.values(ISO_639_2)]),
];

/**
 * A media language tag as the ISO 639-1 code the preferences use, when there is one; otherwise
 * its two- or three-letter code. Undefined for anything else (a long subtag such as `chinese`),
 * which saved progress would reject.
 */
export function mediaLanguage(code: string | null | undefined): string | undefined {
  const primary = primaryLanguage(code)?.toLowerCase();
  if (!primary) return undefined;
  // Own codes only: a tag like `constructor` isn't looked up on Object's prototype
  const language = Object.prototype.hasOwnProperty.call(ISO_639_2, primary)
    ? ISO_639_2[primary]!
    : primary;
  return /^[a-z]{2,3}$/.test(language) ? language : undefined;
}

/**
 * A language's name in the interface language. The offered languages are translated; others use
 * the browser's names where it has them (older TVs do not), else the code.
 */
export function languageName(code: string): string {
  const language = mediaLanguage(code) ?? code;
  if ((MEDIA_LANGUAGES as readonly string[]).includes(language))
    return t(`language.${language}` as MessageKey);
  try {
    const name = new Intl.DisplayNames([t('meta.locale')], { type: 'language' }).of(language);
    if (name) return name.charAt(0).toLocaleUpperCase() + name.slice(1);
  } catch {
    // No Intl.DisplayNames, or an unfamiliar tag
  }
  return code;
}
