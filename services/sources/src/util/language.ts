/**
 * Three-letter codes (ISO 639-2, bibliographic and terminology forms) of languages with an
 * ISO 639-1 code: the convention the viewer's language preferences use, which the planner
 * matches providers' languages against.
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

/**
 * A language tag as the code preferences use (`eng`, `en-US` → `en`). A three-letter code with no
 * two-letter form stays as it is (`fil`); undefined for anything that is not a language code.
 */
export function languageCode(tag: string | null | undefined): string | undefined {
  const primary = tag?.trim().split(/[-_]/)[0]?.toLowerCase();
  if (!primary || !/^[a-z]{2,3}$/.test(primary)) return undefined;
  return Object.hasOwn(ISO_639_2, primary) ? ISO_639_2[primary] : primary;
}

/** Tags as preference codes, each once, in their order; those that aren't codes are left out. */
export function languageCodes(tags: readonly string[]): string[] {
  return [...new Set(tags.flatMap(tag => languageCode(tag) ?? []))];
}
