/**
 * Estimates a release's audio and subtitle languages from its name and what is known about the
 * title. Release names say little about languages, and what they say is often only the part that
 * isn't the original ("DUAL", "MULTi", "Dub (Ukr)", a Cyrillic title): the rules below fill in the
 * rest, as measured against probed files (`scripts/score-release-languages.ts`).
 */

/** What is known about the title the release is of. */
export interface ReleaseLanguageContext {
  /** Japanese animation: its releases keep the Japanese audio, whatever the name's language. */
  anime: boolean;
  /** The title's original language, ISO 639-1. */
  originalLanguage?: string | null;
  /** The title's names, by language (ISO 639-1): its original, English and translated ones. */
  titles?: ReadonlyArray<{ language: string; title: string }>;
}

/** Audio and subtitle languages, ISO 639-1 codes, most likely first; empty when unknown. */
export interface ReleaseLanguages {
  audio: string[];
  subtitles: string[];
}

/** One of the alternatives as a word of its own; letters outside ASCII bound words too. */
const word = (alternatives: string, flags = 'iu') =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{N}])`, `g${flags}`);

type Role = 'audio' | 'either' | 'subtitles';

/**
 * Language tags as release names write them: the language, and what the tag says it is for. Tags
 * joined to a subtitle word ("Eng-Subs") are subtitles; with a space between ("ENG Sub"), the
 * word may be about the next list ("ITA ENG SUB ITA ENG"), which `namedLanguages` decides.
 */
const LANGUAGE_TAGS: Array<{ code: string; regex: RegExp; role: Role }> = [
  { code: 'en', regex: word('eng|english'), role: 'either' },
  { code: 'en', regex: word('EN', 'u'), role: 'either' },
  { code: 'en', regex: word('e-?subs?|eng-?subs?|engsub(?:bed)?'), role: 'subtitles' },
  { code: 'en', regex: word('eng[ ._-]?dub(?:bed)?'), role: 'audio' },
  { code: 'ja', regex: word('jpn?|jap|japanese'), role: 'either' },
  { code: 'fr', regex: word('fre|fra|french'), role: 'either' },
  { code: 'fr', regex: word('truefrench|vf[fqi2]?'), role: 'audio' },
  // A "MULTi" with Canadian French ("Multi.Ca", "MULTi.VFQ").
  { code: 'fr', regex: word('(?<=multi[ ._-])ca'), role: 'audio' },
  { code: 'fr', regex: word('vostfr|subfrench|fr-?subs?'), role: 'subtitles' },
  {
    code: 'es',
    regex: word('spa|esp|spanish|español|espanol|castellano|latino|lat'),
    role: 'either',
  },
  { code: 'de', regex: word('ger|deu|german|deutsch'), role: 'either' },
  { code: 'it', regex: word('ita|italian[oa]?'), role: 'either' },
  { code: 'it', regex: word('sub[ ._-]?ita'), role: 'subtitles' },
  {
    code: 'pt',
    regex: word('por|portuguese|português|portugues|pt[ ._-]?br|dublado'),
    role: 'either',
  },
  { code: 'pt', regex: word('legendado'), role: 'subtitles' },
  { code: 'nl', regex: word('nld|dut|dutch'), role: 'either' },
  { code: 'nl', regex: word('nl-?subs?'), role: 'subtitles' },
  { code: 'sv', regex: word('swe|swedish'), role: 'either' },
  { code: 'da', regex: word('danish|dk'), role: 'either' },
  { code: 'no', regex: word('norwegian|norsk'), role: 'either' },
  { code: 'fi', regex: word('finnish|suomi'), role: 'either' },
  { code: 'pl', regex: word('pl|pol|polish|lektor|pl[ ._-]?dub'), role: 'either' },
  { code: 'pl', regex: word('pl-?subs?'), role: 'subtitles' },
  { code: 'cs', regex: word('cze?|czech'), role: 'either' },
  { code: 'sk', regex: word('slo|sk|svk|slovak'), role: 'either' },
  { code: 'hu', regex: word('HUN', 'u'), role: 'either' },
  { code: 'hu', regex: word('hungarian|magyar'), role: 'either' },
  { code: 'ro', regex: word('romanian|rum|ron'), role: 'either' },
  { code: 'ro', regex: word('ro-?subs?'), role: 'subtitles' },
  { code: 'ru', regex: word('rus|russian'), role: 'either' },
  { code: 'uk', regex: word('ukr|ukrainian'), role: 'either' },
  { code: 'tr', regex: word('TR', 'u'), role: 'either' },
  { code: 'tr', regex: word('turkish'), role: 'either' },
  { code: 'el', regex: word('gre|greek'), role: 'either' },
  { code: 'he', regex: word('heb|hebrew'), role: 'either' },
  { code: 'ar', regex: word('ara|arabic'), role: 'either' },
  { code: 'zh', regex: word('chi|ch[st]|chinese|mandarin'), role: 'either' },
  { code: 'ko', regex: word('kor|korean'), role: 'either' },
  { code: 'th', regex: word('thai'), role: 'either' },
  { code: 'vi', regex: word('vie|vietnamese'), role: 'either' },
  { code: 'hi', regex: word('hin|hindi'), role: 'either' },
  { code: 'ta', regex: word('tam|tamil'), role: 'either' },
  { code: 'te', regex: word('tel|telugu'), role: 'either' },
  { code: 'ml', regex: word('mal|malayalam'), role: 'either' },
  { code: 'kn', regex: word('kan|kannada'), role: 'either' },
  { code: 'bn', regex: word('bengali|bangla'), role: 'either' },
  { code: 'lt', regex: word('ltu|lithuanian|liet|lietuvi\\p{L}*'), role: 'either' },
  { code: 'lt', regex: word('lt-?subs?'), role: 'subtitles' },
];

/** A bare subtitle word, which makes the tags it's next to subtitle languages. */
const SUBTITLE_WORD = word('subs?|subbed|subtitles?|subtitulado|subtitulos');
/** A bare dub word, which makes the tags it's next to audio languages. */
const AUDIO_WORD = word('dub(?:bed)?|audio|original|voice|lektor');
/** What may stand between the tags of one list ("ITA-ENG", "Hindi + Eng"); not "][". */
const LIST_GAP = /^[\s+/,&._\-()]*$/u;
/** What may stand between a list and the word naming its role ("Sub (Rus Eng)", "ENG Sub"). */
const ROLE_GAP = /^[\s+/,&._\-()[\]{}:]*$/u;
/** A gap that closes one bracket and opens another ("Audio][ENG"): the word is another list's. */
const OTHER_GROUP = /[)\]}].*[([{]/u;
const ownsRole = (gap: string) => ROLE_GAP.test(gap) && !OTHER_GROUP.test(gap);

/** Releases with more than one audio track, languages unnamed. */
const DUAL_AUDIO = word('dual(?:[ ._-]?audio)?|(?<=(?:german|ger|deutsch)[ ._-])dl');
const MULTI_AUDIO =
  /(?<![\p{L}\p{N}])multi\d?(?:[ ._-]?(?:audio|lang\p{L}*))?(?![ ._-]?sub)(?![\p{L}\p{N}])/iu;
/** Brazilian releases: "DUAL 5.1", the Portuguese dub and the original. */
const BRAZILIAN_DUAL = /(?<![\p{L}\p{N}])dual[ ._][257][ ._][01](?![\p{N}])/iu;
/** French web releases: "Multi.WEBRIP", "-NOTAG", the French dub and the original. */
const FRENCH_MULTI = /(?<![\p{L}\p{N}])Multi[ ._]WEBRIP(?![\p{L}\p{N}])|-NOTAG(?![\p{L}\p{N}])/u;
/** Subtitles in many languages: English among them nearly always. */
const MULTI_SUBTITLES = word('multi[ ._-]?subs?|multisubs?|multiple[ ._-]?subs?|msubs?');
/**
 * Russian releases: a Cyrillic name, or the voice-over markers of the Russian trackers (`| D |`
 * dubbed, `P`/`MVO` multi-voice, `A`/`AVO` author, in Latin or Cyrillic letters).
 */
const CYRILLIC = /\p{Script=Cyrillic}/u;
const RUSSIAN_VOICE =
  /\|\s*[DPAДРА](?:\s*[,|]|\s+[DPAДРА]\b|\s*$)|(?<![\p{L}\p{N}])(?:MVO|DVO|AVO)(?![\p{L}\p{N}])/u;

const DUB_ONLY_MARKETS = new Set(['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'cs', 'sk']);

interface Mention {
  code: string;
  role: Role;
  start: number;
  end: number;
}

/** Where in the name each of the title's names first appears, as [start, end) spans. */
function titleSpans(
  name: string,
  titles: ReleaseLanguageContext['titles']
): Array<[number, number]> {
  // Accents dropped one code unit at a time, so positions stay those of the name.
  const folded = name
    .split('')
    .map(unit => {
      const base = unit.normalize('NFKD').replace(/\p{M}/gu, '');
      return base.length === 1 ? base : unit;
    })
    .join('');
  const spans: Array<[number, number]> = [];
  for (const { title } of titles ?? []) {
    const words = normalize(title).split(' ').filter(Boolean);
    if (!words.length) continue;
    const escaped = words.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${escaped.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`,
      'iu'
    );
    const match = pattern.exec(folded);
    if (match) spans.push([match.index, match.index + match[0].length]);
  }
  if (!spans.length) return spans;
  // The title comes before the release's year, resolution or episode: a name matched after them
  // is a marker that happens to share an alias's letters ("듀얼.2022.1080p.DUAL.WEB"). Markers
  // ahead of any other word ("[1080p] Dual 2022") lead the name and end no title.
  const [first] = spans.reduce((earliest, span) => (span[0] < earliest[0] ? span : earliest));
  const firstEnd = spans.find(([start]) => start === first)![1];
  const marker = [...name.matchAll(RELEASE_MARKER)].find(
    ({ index }) =>
      index >= firstEnd ||
      (index < first && /[\p{L}\p{N}]/u.test(name.slice(0, index).replace(RELEASE_MARKER, '')))
  );
  return marker ? spans.filter(([start]) => start < marker.index) : spans;
}

/** What follows a release's title: its year, resolution, or season and episode. */
const RELEASE_MARKER =
  /(?<![\p{L}\p{N}])(?:(?:19|20)\d{2}|\d{3,4}[pi]|S\d{1,2}(?:E\d{1,3})?)(?![\p{L}\p{N}])/giu;

/** The language tags in the name, outside the title's names ("The French Dispatch"). */
function mentions(name: string, titles: Array<[number, number]> = []): Mention[] {
  const found: Mention[] = [];
  for (const { code, regex, role } of LANGUAGE_TAGS) {
    for (const match of name.matchAll(regex)) {
      const start = match.index;
      const end = start + match[0].length;
      if (titles.some(([from, to]) => start >= from && end <= to)) continue;
      // A longer tag over the same letters wins ("Eng-Subs" over "Eng").
      if (found.some(other => other.start <= start && other.end >= end)) continue;
      for (let i = found.length - 1; i >= 0; i--)
        if (start <= found[i]!.start && end >= found[i]!.end) found.splice(i, 1);
      found.push({ code, role, start, end });
    }
  }
  return found.sort((left, right) => left.start - right.start);
}

/** Tags next to each other ("ITA ENG", "Tel + Tam + Hin"), in order. */
function lists(name: string, found: Mention[]): Mention[][] {
  const grouped: Mention[][] = [];
  for (const mention of found) {
    const last = grouped.at(-1)?.at(-1);
    // A joined subtitle tag starts a list of its own: "ITA ENG SubITA ENG" is two.
    const startsSubtitles = mention.role === 'subtitles' && last?.role !== 'subtitles';
    if (last && !startsSubtitles && LIST_GAP.test(name.slice(last.end, mention.start)))
      grouped.at(-1)!.push(mention);
    else grouped.push([mention]);
  }
  return grouped;
}

/** Whether a role word sits right before or after the text from `start` to `end`. */
function nextTo(name: string, start: number, end: number, role: RegExp) {
  const before = [...name.slice(0, start).matchAll(role)].at(-1);
  if (before && ownsRole(name.slice(before.index + before[0].length, start))) return 'before';
  const after = [...name.slice(end).matchAll(role)][0];
  if (after && ownsRole(name.slice(end, end + after.index))) return 'after';
  return null;
}

/** The roles of the named languages: "Sub ITA" and "ESP + ENG Sub" are subtitles. */
function namedLanguages(name: string, titles: Array<[number, number]>) {
  const audio: string[] = [];
  const subtitles: string[] = [];
  const grouped = lists(name, mentions(name, titles));
  grouped.forEach((list, index) => {
    const start = list[0]!.start;
    const end = list.at(-1)!.end;
    const subtitleWord = nextTo(name, start, end, SUBTITLE_WORD);
    // A list with a subtitle tag in it ("SubITA ENG") is all subtitles. Before a subtitle word,
    // a list is the audio when the subtitles follow it ("Kor Sub Ita", "ITA ENG SUB ITA ENG").
    const nextList = grouped[index + 1];
    const subtitlesFollow =
      !!nextList &&
      (nextList.some(({ role }) => role === 'subtitles') ||
        nextTo(name, nextList[0]!.start, nextList.at(-1)!.end, SUBTITLE_WORD) === 'before');
    const subtitleList =
      list.some(({ role }) => role === 'subtitles') ||
      subtitleWord === 'before' ||
      (subtitleWord === 'after' && !subtitlesFollow);
    const audioWord = !!nextTo(name, start, end, AUDIO_WORD);
    for (const { code, role } of list) {
      const asSubtitles = role === 'subtitles' || (role === 'either' && subtitleList && !audioWord);
      (asSubtitles ? subtitles : audio).push(code);
    }
  });
  return { audio, subtitles };
}

const normalize = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * The languages whose own name for the title the release gives ("Coração Selvagem" →
 * Portuguese): a release named for a market is likely dubbed for it. The original and English
 * names, and names shared with them, say nothing.
 */
function titleLanguages(name: string, context: ReleaseLanguageContext): string[] {
  const titles = (context.titles ?? []).map(({ language, title }) => ({
    language,
    title: ` ${normalize(title)} `,
  }));
  const text = ` ${normalize(name)} `;
  const neutral = titles
    .filter(({ language }) => language === context.originalLanguage || language === 'en')
    .map(({ title }) => title);
  // A name that gives the original or English title isn't named for another market.
  if (neutral.some(title => text.includes(title))) return [];
  const sharedBy = new Map<string, number>();
  for (const { title } of titles) sharedBy.set(title, (sharedBy.get(title) ?? 0) + 1);
  const languages = new Set<string>();
  for (const { language, title } of titles) {
    if (title.length < 6 || !text.includes(title)) continue;
    // Part of the original or English title ("Substance"), or a name many languages share
    // ("Obsesión"): it doesn't tell which market the release was made for.
    if (neutral.some(other => other.includes(title)) || sharedBy.get(title)! > 2) continue;
    languages.add(language);
  }
  return languages.size <= 2 ? [...languages] : [];
}

const unique = (codes: Array<string | null | undefined>) => [
  ...new Set(codes.filter((code): code is string => !!code)),
];

export function estimateReleaseLanguages(
  name: string,
  context: ReleaseLanguageContext
): ReleaseLanguages {
  // TMDB gives Cantonese titles `cn`; their tracks are tagged Chinese.
  const original = context.originalLanguage === 'cn' ? 'zh' : (context.originalLanguage ?? null);
  const spans = titleSpans(name, context.titles);
  const named = namedLanguages(name, spans);
  const has = (pattern: RegExp) => name.search(pattern) >= 0;
  // The name with the title's own words blanked: "Dual" or "Multi" there marks no audio.
  let untitled = name;
  for (const [from, to] of spans)
    untitled = untitled.slice(0, from) + ' '.repeat(to - from) + untitled.slice(to);
  const russian = has(CYRILLIC) || has(RUSSIAN_VOICE);
  const dual = untitled.search(DUAL_AUDIO) >= 0;
  const multi = untitled.search(MULTI_AUDIO) >= 0;
  const marketTitle = context.anime ? [] : titleLanguages(name, context);

  let audio: string[];
  if (dual || multi) {
    // Anime dual audio is the Japanese and an English dub; elsewhere the original and English
    // nearly always, with the languages named and the market's.
    audio = unique([
      ...named.audio,
      ...(russian ? ['ru'] : []),
      ...(has(BRAZILIAN_DUAL) ? ['pt'] : []),
      ...(has(FRENCH_MULTI) ? ['fr'] : []),
      ...marketTitle,
      original,
      'en',
    ]);
  } else if (named.audio.length || russian) {
    // A dub keeps the original beside it, except in the markets that name all they have: the
    // Indian ones, and the Czech and Slovak ("Pravda nebo lež / Verity (CZ)"). Japanese animation
    // keeps its Japanese there too.
    const local = unique([...(russian ? ['ru'] : []), ...named.audio]);
    const dubOnly = !context.anime && local.some(code => DUB_ONLY_MARKETS.has(code));
    audio = unique([...local, ...(dubOnly ? [] : [original])]);
  } else if (marketTitle.length) {
    audio = unique([...marketTitle, original]);
  } else {
    audio = unique([original]);
  }

  const subtitles = unique([
    ...named.subtitles,
    ...(has(MULTI_SUBTITLES) ? ['en'] : []),
    // Anime is released subtitled in English, unless made for another market.
    ...(context.anime && !named.audio.some(code => code !== 'en' && code !== original)
      ? ['en']
      : []),
  ]);
  return { audio, subtitles };
}
