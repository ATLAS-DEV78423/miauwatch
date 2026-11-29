/** What an anime release name says about which episodes it holds. */
export interface AnimeRelease {
  /** Season markers: "S2", "Season 2", "2nd Season", "II". */
  season?: number;
  /** `SxxEyy` pairs, as western-style groups name episodes. */
  pairs: { season: number; episode: number }[];
  /** An anime-style episode number: "Title - 07", "Title - 07v2", "E07", "Episode 7". */
  episode?: number;
  /** A batch range: "01-12", "01~24", "Episodes 1-12". */
  range?: [number, number];
  /** Says it is a batch or a complete season without naming episodes. */
  pack: boolean;
  /** Creditless openings and endings, previews and trailers. */
  extra: boolean;
  /** A year in brackets: "Jujutsu Kaisen (2023) - 02" names the season that aired then. */
  year?: number;
  /**
   * The name before its episode marker, without brackets and technical notes ("Gintama -
   * 3-nen Z-gumi Ginpachi-sensei" of "… - 03v2 (1080p)"): the work it names. Unset when the
   * name gives no episode.
   */
  lead?: string;
}

const ORDINALS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
};
const ROMAN: Record<string, number> = { II: 2, III: 3, IV: 4, V: 5, VI: 6 };
const EXTRA =
  /(?:^|[\s[(_.-])(?:nc ?op|nc ?ed|creditless|pv|preview|trailer|teaser|cm)(?:\s*\d+)?(?:$|[\s\])_.-])/i;
const PACK = /\b(?:batch|complete|bd ?box|season ?pack|全集)\b/i;
const TECHNICAL =
  /\b(?:\d{3,4}p|\d{3,4}x\d{3,4}|[xh]\.?26[45]|hevc|avc|av1|aac(?:\s?\d\.\d)?|flac|opus|ddp?\s?\d\.\d|10 ?bits?|8 ?bits?|hi10p?|web(?:-?dl|rip)?|bd(?:rip)?|blu-?ray|dual[ -]audio|multi[ -]subs?)\b/gi;

/**
 * Reads season markers, episode numbers and ranges from an anime release or file name. Known
 * `titles` are taken out before numbers are read, so a title ending in a number ("Mob Psycho
 * 100", "86", "Kaiju No. 8") is not taken for an episode.
 */
export function parseAnimeRelease(name: string, titles: readonly string[] = []): AnimeRelease {
  const base = name.replace(/\.(?:mkv|mp4|avi|webm|m4v|ts)$/i, '');
  const pairs = [...base.matchAll(/\bS(\d{1,2})[ ._-]?E(\d{1,4})(?!\d)/gi)].map(m => ({
    season: Number(m[1]),
    episode: Number(m[2]),
  }));
  // Group tags, checksums and technical notes in brackets say nothing about the episode,
  // except a bracketed range ("[01-12]") which is read before they go.
  const bracketRange = base.match(/[[(]\s*(\d{1,4})\s*[-~]\s*(\d{1,4})\s*[\])]/);
  // A bracketed episode marker ("[S01E01]") is kept, unbracketed, to end the lead at.
  let stripped = base.replace(
    /[[(]\s*(S\d{1,2}[ ._-]?E\d{1,4}(?:[ ._-]?E?\d{1,4})?)\s*[\])]/gi,
    ' $1 '
  );
  // Innermost first, so nested notes ("(Episodes 3,4 (Fixed),12)") go entirely.
  for (let previous = ''; previous !== stripped; ) {
    previous = stripped;
    stripped = stripped.replace(/\[[^[\]]*\]|\([^()]*\)|【[^【】]*】/g, ' ');
  }
  const text = stripped
    .replace(TECHNICAL, ' ')
    .replace(/[_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s-]+$/, '')
    .trim();
  // Inside brackets only as a fallback: "(Season 1) (Batch)", but not "(Season 2 - Title)" first.
  const season = seasonOf(text) ?? seasonOf(base.replace(/[[\]()【】]/g, ' ')) ?? pairs[0]?.season;
  const rest = withoutTitles(text, titles).replace(SEASON_MARKERS, ' ');
  let range: [number, number] | undefined;
  const ranges = [
    // The end of a range is only looked at, so "Part 2 - 01 ~ 10" still finds "01 ~ 10".
    ...[
      ...rest.matchAll(
        /(?<![\p{L}\d.])(?:(?:ep(?:isodes?)?|e)\.? ?)?(\d{1,4})( ?[-~] ?)(?=(\d{1,4})(?:\s|$))/giu
      ),
    ].map(m => ({ from: m[1]!, separator: m[2]!, to: m[3]!, before: rest.slice(0, m.index) })),
    ...(bracketRange
      ? [{ from: bracketRange[1]!, separator: '-', to: bracketRange[2]!, before: '' }]
      : []),
  ];
  for (const { from, separator, to, before } of ranges) {
    // A number ending the title is not the start of a spaced range: "Kaiju No. 8 - 09",
    // "Part 2 - 10". A compact one is the range itself: "Vol.1-3", "Part 1-2". Batches spaced
    // like episodes pad both ends alike ("13 - 30").
    const spaced = separator.startsWith(' ') && separator.endsWith(' ');
    if (spaced && /\b(?:part|no|cour|vol)\.?\s*$/i.test(before)) continue;
    if (separator === ' - ' && from.length !== to.length) continue;
    // Years ("2019-2021") are not ranges.
    if (Number(from) < Number(to) && !(Number(from) >= 1900 && Number(to) >= 1900)) {
      range = [Number(from), Number(to)];
      break;
    }
  }
  const episode = range
    ? undefined
    : (num(rest.match(/\s-\s(\d{1,4})(?:v\d)?(?:\s|$)/)) ??
      num(rest.match(/\b(?:ep(?:isode)?|e)\.? ?(\d{1,4})(?:v\d)?\b/i)) ??
      num(rest.match(/#(\d{1,4})\b/)) ??
      // A trailing number is the episode, unless it ends the title ("Kaiju No. 8 [BD]").
      (pairs.length || TITLE_NUMBER.test(rest)
        ? undefined
        : num(rest.match(/(?:^|\s)(\d{1,4})(?:v\d)?$/))));
  const year = num(base.match(/[[(]((?:19|20)\d{2})[\])]/));
  const markers = [
    /\bS\d{1,2}[ ._-]?E\d{1,4}/i,
    /\s-\s(?:ep(?:isode)?\.? ?)?\d{1,4}(?:v\d)?(?:\s|$)/i,
    /\b(?:ep(?:isode)?|e)\.? ?\d{1,4}(?:v\d)?\b/i,
    /#\d{1,4}\b/,
    /(?<![\p{L}\d.])\d{1,4} ?[-~] ?\d{1,4}(?:\s|$)/u,
    /(?:^|\s)\d{1,4}(?:v\d)?$/,
  ]
    .map(marker => text.search(marker))
    .filter(index => index >= 0);
  const lead =
    episode !== undefined || range || pairs.length
      ? text.slice(0, markers.length ? Math.min(...markers) : text.length).trim()
      : undefined;
  return {
    season,
    year,
    ...(lead !== undefined ? { lead } : {}),
    pairs,
    episode,
    range,
    pack: PACK.test(base) || (season !== undefined && !episode && !range && !pairs.length),
    extra: EXTRA.test(base),
  };
}

/** A number that belongs to the title: "Part 2", "No. 8", "Cour 2", "Vol. 3". */
const TITLE_NUMBER = /\b(?:part|no|cour|vol)\.?\s*\d{1,4}(?:v\d)?$/i;

/** Read like the release text: dots and underscores are spaces. */
const normalizeTitle = (title: string) => title.replace(/[_.]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Takes known titles out of the text, longest first, as whole words. */
function withoutTitles(text: string, titles: readonly string[]): string {
  let result = text;
  for (const title of [...titles].map(normalizeTitle).sort((a, b) => b.length - a.length)) {
    if (!title) continue;
    const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`(^|\\s)${escaped}(?=\\s|$)`, 'i'), '$1 ');
  }
  // Leading space kept: " - 05" still reads as an episode after its title.
  return result.replace(/\s+/g, ' ');
}

const SEASON_MARKERS =
  /\bS\d{1,2}(?![\dE])\b|\bseason ?\d{1,2}\b|\b\d{1,2}(?:st|nd|rd|th) season\b|\b(?:first|second|third|fourth|fifth|sixth) season\b/gi;

function seasonOf(text: string): number | undefined {
  return (
    num(text.match(/\bS(\d{1,2})(?![\dE])\b/i)) ??
    num(text.match(/\bseason ?(\d{1,2})\b/i)) ??
    num(text.match(/\b(\d{1,2})(?:st|nd|rd|th) season\b/i)) ??
    ORDINALS[
      text.match(/\b(first|second|third|fourth|fifth|sixth) season\b/i)?.[1].toLowerCase() ?? ''
    ] ??
    ROMAN[text.match(/\s(II|III|IV|V|VI)(?=\s|$|:)/)?.[1] ?? '']
  );
}

function num(match: RegExpMatchArray | null): number | undefined {
  return match ? Number(match[1]) : undefined;
}

/** Words a release name carries beside the work's title, which name no other work. */
const RELEASE_WORDS = new Set([
  'a',
  'and',
  'audio',
  'batch',
  'bd',
  'bdrip',
  'complete',
  'cour',
  'dub',
  'dubbed',
  'dual',
  'dvd',
  'e',
  'eng',
  'english',
  'ep',
  'episode',
  'episodes',
  'esp',
  'fhd',
  'fre',
  'ger',
  'hd',
  'ita',
  'jap',
  'japanese',
  'jpn',
  'multi',
  'no',
  'of',
  'part',
  'raw',
  'raws',
  'remastered',
  'rus',
  's',
  'sd',
  'season',
  'spa',
  'sub',
  'subbed',
  'subs',
  'the',
  'tv',
  'uhd',
  'uncensored',
  'uncut',
  'vol',
  'vostfr',
  'web',
  'webrip',
]);

const leadWords = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * Whether a release's `lead` names a work other than `titles`: a word that is none of the
 * titles' (as words or run together), nor a number, season marker or release tag. "Gintama -
 * 3-nen Z-gumi Ginpachi-sensei" names another work than "Gintama"; "Gintama 2nd Season",
 * "Gin Tama" (for "Gintama"), "Gintama ITA" and "銀魂" do not.
 */
export function namesOtherTitle(lead: string | undefined, titles: readonly string[]): boolean {
  if (!lead) return false;
  // Runs of a title's words, together: a run of the lead's words spelling one, apart or run
  // together ("Gin Tama", "AttackOn Titan"), is the title's.
  const runs = new Set<string>();
  for (const title of titles) {
    const words = leadWords(title);
    for (let from = 0; from < words.length; from++)
      for (let to = from + 1; to <= words.length; to++) runs.add(words.slice(from, to).join(''));
  }
  const all = leadWords(lead);
  const covered = all.map(() => false);
  for (let from = 0; from < all.length; from++)
    for (let to = all.length; to > from; to--)
      if (runs.has(all.slice(from, to).join(''))) {
        covered.fill(true, from, to);
        break;
      }
  // Only Latin-script words count: the titles known are romaji and English, and a name in
  // Japanese or Cyrillic ("銀魂 - 01") is the show's as often as not.
  const words = all.filter(
    (word, index) =>
      /[a-z]/.test(word) &&
      !covered[index] &&
      !RELEASE_WORDS.has(word) &&
      !/^\d+(?:st|nd|rd|th)?$/.test(word) &&
      !/^s\d{1,2}$/.test(word) &&
      !/^(?:ii|iii|iv|v|vi)$/.test(word)
  );
  return words.length > 0;
}
