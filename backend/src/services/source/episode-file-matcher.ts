import type { SpecialNames } from '@miauwatch/service-contracts';
import { namesOtherTitle, parseAnimeRelease } from '@miauwatch/source-metadata-extractor';

import type { SourceMetadata } from '@services/sources-client/source-candidate';

import { isVideoFile } from './video-files';

export interface EpisodeFileMatch {
  videoFilePath: string | null;
  matchKind: 'combined' | 'single';
}

/** The catalog's names for an episode, which a special (season 0) must carry as well. */
export interface EpisodeTitles {
  episode?: string | null;
  show?: string | null;
  /** The anime side's names for the special, which its files may carry instead. */
  special?: SpecialNames | null;
  /**
   * An anime episode's other names for the show (`SourceCandidate.animeTitles`). When set, a file
   * naming a title that is none of these nor `show` is another work, outside season 0.
   */
  anime?: string[] | null;
}

/** Match exact episode filenames first; a multi-episode video is returned only as fallback. */
export function matchEpisodeFile(
  source: SourceMetadata,
  seasonNumber: number,
  episodeNumber: number,
  allowCombined = false,
  titles: EpisodeTitles = {}
): EpisodeFileMatch | null {
  const anime = titles.anime ?? source.animeTitles;
  const videoFiles = (source.files ?? []).filter(
    path =>
      isVideoFile(path) &&
      !isSpecialFileFor(path, seasonNumber, titles.show) &&
      !namesOtherWork(path, seasonNumber, titles.show, anime)
  );
  const special = specialRules(seasonNumber, {
    ...titles,
    special: titles.special ?? source.specialNames,
  });
  if (special) return matchSpecialFile(source, videoFiles, special);
  let exact = videoFiles.filter(path => {
    const identity = episodeIdentity(path, seasonNumber);
    return identity.episodes.length === 1 && identity.episodes[0] === episodeNumber;
  });
  // Anime packs number their files by cour ("S2 - 07") or from the first episode ("- 31").
  if (!exact.length && source.episodeAliases?.length)
    exact = videoFiles.filter(path =>
      namesAnimeEpisode(path, source, { season: seasonNumber, episode: episodeNumber })
    );
  if (exact.length === 1) return { videoFilePath: exact[0], matchKind: 'single' };
  if (exact.length > 1) return null;

  // Trust release metadata for a lone video only when its filename names no episode itself.
  if (
    source.season === seasonNumber &&
    source.episode === episodeNumber &&
    videoFiles.length === 1 &&
    !namesAnyEpisode(videoFiles[0])
  ) {
    return { videoFilePath: videoFiles[0], matchKind: 'single' };
  }

  if (!allowCombined) return null;
  const combined = videoFiles.filter(path => {
    const identity = episodeIdentity(path, seasonNumber);
    return identity.episodes.length > 1 && identity.episodes.includes(episodeNumber);
  });
  if (combined.length === 1) return { videoFilePath: combined[0], matchKind: 'combined' };
  if (
    source.season === seasonNumber &&
    source.episode === episodeNumber &&
    /(?:e\d{1,3}\s*[-&+]\s*e?\d{1,3}|e\d{1,3}e\d{1,3})/i.test(source.releaseName ?? '')
  ) {
    const named = videoFiles[0];
    return named ? { videoFilePath: named, matchKind: 'combined' } : null;
  }
  return null;
}

/**
 * How a file a stream addon chose for an episode (by its index in the torrent) holds that episode:
 * a file naming no episode is taken as the episode itself; one naming several, including it, is a
 * combined file, used only when combined files are allowed; one naming other episodes is refused,
 * as is an anime file naming another work ("Magi The Kingdom of Magic 01.mkv").
 */
export function matchChosenFile(
  path: string,
  seasonNumber: number,
  episodeNumber: number,
  allowCombined: boolean,
  titles: EpisodeTitles = {}
): EpisodeFileMatch | null {
  if (
    !isVideoFile(path) ||
    isSpecialFileFor(path, seasonNumber, titles.show) ||
    namesOtherWork(path, seasonNumber, titles.show, titles.anime)
  )
    return null;
  const special = specialRules(seasonNumber, titles);
  if (special)
    return special.some(names => names(fileName(path)))
      ? { videoFilePath: path, matchKind: 'single' }
      : null;
  if (!namesAnyEpisode(path)) return { videoFilePath: path, matchKind: 'single' };
  const { episodes } = episodeIdentity(path, seasonNumber);
  if (!episodes.includes(episodeNumber)) return null;
  if (episodes.length === 1) return { videoFilePath: path, matchKind: 'single' };
  return allowCombined ? { videoFilePath: path, matchKind: 'combined' } : null;
}

/**
 * Specials are numbered differently by TMDB, IMDb (what stream addons are asked in) and release
 * groups ("Mameshiba - 01", "OAD - 02"), so a number alone points at the wrong special. In season
 * 0 a file must also carry the special's name (see `specialRules`), tried in order: a name that
 * more than one file carries decides nothing itself, and the later rules choose among those
 * files only. A release of one video may carry it in its own name instead ("[HonokaSubs] Gintama Jump Special Anime Festa 2015 - 01").
 */
function matchSpecialFile(
  source: SourceMetadata,
  videoFiles: string[],
  rules: SpecialRules
): EpisodeFileMatch | null {
  // A name several files carry narrows the files the later rules choose among.
  let files = videoFiles;
  for (const names of rules) {
    const named = files.filter(path => names(fileName(path)));
    if (named.length === 1) return { videoFilePath: named[0], matchKind: 'single' };
    if (named.length > 1) files = named;
    // Not a file naming another of the entry's episodes ("- 01" in a release named "- 02").
    else if (
      videoFiles.length === 1 &&
      names(source.releaseName ?? '') &&
      !rules.otherEpisode?.(fileName(videoFiles[0]))
    )
      return { videoFilePath: videoFiles[0], matchKind: 'single' };
  }
  return null;
}

/**
 * Whether a file's own name carries the special's title; null when the title decides nothing
 * (outside season 0, or a title with no word of its own).
 */
export function fileNamesSpecialTitle(
  path: string,
  seasonNumber: number,
  titles: EpisodeTitles
): boolean | null {
  const rules = specialRules(seasonNumber, titles);
  return rules ? rules.some(names => names(fileName(path))) : null;
}

/**
 * Whether a release's name carries the special's title, for a release of one video (see
 * `matchSpecialFile`); null when the title decides nothing.
 */
export function releaseNamesSpecialTitle(
  releaseName: string,
  seasonNumber: number,
  titles: EpisodeTitles
): boolean | null {
  const rules = specialRules(seasonNumber, titles);
  return rules ? rules.some(names => names(releaseName)) : null;
}

/** A file's own name: not its folder's, nor its extension. */
function fileName(path: string): string {
  return (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '');
}

/** Words too common in special titles and file names to tell one special from another. */
const GENERIC_TITLE_WORDS = new Set([
  'a',
  'an',
  'and',
  'at',
  'episode',
  'ep',
  'for',
  'in',
  'no',
  'oad',
  'of',
  'on',
  'ova',
  'sp',
  'special',
  'specials',
  'the',
  'to',
  'with',
  'x',
]);

/** Lowercase words without accents or apostrophes; numbers without leading zeros ("01" → "1"). */
function titleWords(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(word => (/^\d+$/.test(word) ? String(Number(word)) : word));
}

/**
 * The word sets a title is found by, most specific first: its distinctive words, then those
 * without its last subtitle ("The Semi-Final - Don't Spread…" → "The Semi-Final"); empty when it
 * has no word of its own beyond the show's name.
 */
function titleVariants(title: string, show: Set<string>): string[][] {
  const distinctive = (text: string) =>
    [...new Set(titleWords(text))].filter(
      word => !GENERIC_TITLE_WORDS.has(word) && !show.has(word)
    );
  const full = distinctive(title);
  if (!full.length) return [];
  const parts = title.replace(/\s+/g, ' ').split(/ [-–] | ?: /);
  // A dropped subtitle's numbers still tell specials apart ("… Monster Strike - Episode 2").
  const shorter =
    parts.length > 1
      ? distinctive(
          [
            ...parts.slice(0, -1),
            ...titleWords(parts.at(-1)!).filter(word => /^\d+$/.test(word)),
          ].join(' ')
        )
      : [];
  return shorter.length && shorter.length < full.length ? [full, shorter] : [full];
}

/** Whether a name (a file's own, or a release's) is the special's. */
type SpecialRule = (name: string) => boolean;
/** The rules, and what tells a name of another episode of the special's entry. */
type SpecialRules = SpecialRule[] & { otherEpisode?: (name: string) => boolean };

/**
 * What names a special's files, most specific first; null outside season 0, or when no title
 * has a word of its own beyond the show's name (numbers then decide, as elsewhere).
 *
 * - The catalog's title, then the anime side's titles of the special itself. Those of only
 *   numbers once the show's name is left out ("Episode 2", as AniList names an entry's
 *   episodes) are skipped.
 * - A dedicated entry's title ("Aizome Kaori-hen"): alone for an entry of one episode, with the
 *   special's number within it otherwise ("Aizome Kaori-hen - 02").
 */
function specialRules(seasonNumber: number, titles: EpisodeTitles): SpecialRules | null {
  if (seasonNumber !== 0) return null;
  const show = new Set(titleWords(titles.show ?? ''));
  // Words that tell no special apart, which a hyphenated word may be made of.
  const ignored = new Set([...show, ...GENERIC_TITLE_WORDS]);
  const own = (title: string) =>
    titleVariants(title, show).filter(words => words.some(word => !/^\d+$/.test(word)));
  const variants = [
    ...(titles.episode ? titleVariants(titles.episode, show) : []),
    ...(titles.special?.titles ?? []).flatMap(own),
  ];
  const rules: SpecialRule[] = variants.map(words => name => holdsWords(name, words, ignored));
  const entry = titles.special?.entry;
  if (entry && (entry.episodes === 1 || entry.number !== undefined)) {
    const numbered = (name: string) => {
      if (entry.episodes === 1) return true;
      const parsed = parseAnimeRelease(name);
      return !parsed.extra && entryNumbers(parsed).includes(entry.number!);
    };
    for (const words of entry.titles.flatMap(own))
      rules.push(name => holdsWords(name, words, ignored) && numbered(name));
  }
  // A file named for an entry of several episodes with another number is another of its
  // episodes, whichever title found it ("Love Incense Arc - 01" for the entry's episode 2).
  if (entry && entry.number !== undefined && entry.episodes !== 1) {
    const entryWords = entry.titles.flatMap(own);
    const otherEpisode = (name: string) => {
      const numbers = entryNumbers(parseAnimeRelease(name));
      return (
        numbers.length > 0 &&
        !numbers.includes(entry.number!) &&
        entryWords.some(words => holdsWords(name, words, ignored))
      );
    };
    if (!rules.length) return null;
    const guarded: SpecialRules = rules.map(
      rule => (name: string) => rule(name) && !otherEpisode(name)
    );
    guarded.otherEpisode = otherEpisode;
    return guarded;
  }
  return rules.length ? rules : null;
}

/** The episode numbers a name gives within its entry: its `SxxEyy` ones, or its "- 02". */
function entryNumbers(parsed: ReturnType<typeof parseAnimeRelease>): number[] {
  if (parsed.pairs.length) return parsed.pairs.map(pair => pair.episode);
  return parsed.episode === undefined ? [] : [parsed.episode];
}

/** Stands for a hyphen inside a word while `titleWords` splits the rest; a letter, so kept. */
const JOINED = 'ǂ';

/**
 * Whether `text` (a release name: its last dotted part is no extension) holds every word. A
 * hyphenated word counts as its parts ("Jump-Festa" holds "jump" and "festa") only when each part
 * belongs to the title or is `ignored`; otherwise it is a word of its own, so "The Semi-Final"
 * does not hold the "final" of "The Final". All of the title's words run together count too
 * ("Daihanseikai" for "Dai Hanseikai").
 */
function holdsWords(text: string, words: string[], ignored: Set<string>): boolean {
  const known = new Set([...words, ...ignored]);
  const present = new Set<string>();
  for (const token of titleWords(text.replace(/(\p{L})-(?=\p{L})/gu, `$1${JOINED}`))) {
    const parts = token.split(JOINED);
    present.add(parts.join(''));
    if (parts.length > 1 && parts.every(part => known.has(part)))
      for (const part of parts) present.add(part);
  }
  if (words.every(word => present.has(word))) return true;
  // Run together, only letters join: numbers must stand as numbers ("Episode 1" is not in
  // "Episode 10").
  const isNumber = (word: string) => /^\d+$/.test(word);
  const letters = words.filter(word => !isNumber(word));
  const joined = letters.join('');
  if (joined.length < 6 || !words.filter(isNumber).every(word => present.has(word))) return false;
  // Whole words of the name in a row spell the title's words run together ("Daihanseikai" for
  // "Dai Hanseikai"), or its one word spelled apart ("Dai Hanseikai" for "Daihanseikai"); never
  // part of a word ("Love Incense Archive" is not "Love Incense Arc").
  return spelledBy(
    titleWords(text).filter(word => !isNumber(word)),
    joined,
    letters.length > 1 ? 1 : 2
  );
}

/** Whether `least` or more of `words` in a row, whole, spell `joined`. */
function spelledBy(words: readonly string[], joined: string, least: number): boolean {
  for (let from = 0; from < words.length; from++) {
    let spelled = '';
    for (let to = from; to < words.length && spelled.length < joined.length; to++) {
      spelled += words[to];
      if (spelled === joined && to - from + 1 >= least) return true;
    }
  }
  return false;
}

/** Specials, OVAs and recaps count on their own: "Gintama Special - 01" is not episode 1. */
const SPECIAL_MARKER = /^(?:specials?|sp|ova|oad|omake|recap)\d*$/;

/**
 * Whether a file is a special, OVA or recap (judged by its own name, not its folder's), which
 * can stand for an episode only in season 0, where TMDB keeps specials. The show's own title is
 * left out first, so "Special.Ops.S01E01" of a show named "Special Ops" is a regular episode.
 */
export function isSpecialFileFor(
  path: string,
  seasonNumber: number,
  showTitle?: string | null
): boolean {
  if (seasonNumber === 0) return false;
  const name = (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '');
  return withoutSequence(titleWords(name), titleWords(showTitle ?? '')).some(word =>
    SPECIAL_MARKER.test(word)
  );
}

/**
 * Whether an anime file (by its own name) names a work other than the show before its episode
 * number: a spin-off or special sharing the show's name ("Gintama - 3-nen Z-gumi Ginpachi-sensei
 * - 03", "Gintama Jump Festa 2015 - 01"), or another show a stream addon picked ("Magi The Kingdom
 * of Magic 01.mkv"). Only for anime (`anime` set) outside season 0: other shows' file names often
 * carry a localized or extended title. A file of just a number ("01.mkv") names no work.
 */
export function namesOtherWork(
  path: string,
  seasonNumber: number,
  showTitle?: string | null,
  anime?: readonly string[] | null
): boolean {
  if (seasonNumber === 0 || !anime?.length) return false;
  const titles = [showTitle ?? '', ...anime].filter(Boolean);
  return namesOtherTitle(parseAnimeRelease(fileName(path), titles).lead, titles);
}

/** `words` with every run of `sequence` in it removed. */
function withoutSequence(words: string[], sequence: string[]): string[] {
  if (!sequence.length) return words;
  const kept: string[] = [];
  for (let index = 0; index < words.length; ) {
    if (sequence.every((word, offset) => words[index + offset] === word)) {
      index += sequence.length;
    } else {
      kept.push(words[index++]);
    }
  }
  return kept;
}

/**
 * Whether an anime file names the episode in one of the numberings the sources service gave
 * (`episodeAliases`). A file without a season marker inherits the pack's; a number counted from
 * the first episode (an alias without a season) only matches files that name no season.
 */
function namesAnimeEpisode(
  path: string,
  source: SourceMetadata,
  requested: { season: number; episode: number }
): boolean {
  const file = parseAnimeRelease(path);
  if (file.extra) return false;
  const aliases = [requested, ...(source.episodeAliases ?? [])];
  if (file.pairs.length)
    return file.pairs.some(pair =>
      aliases.some(alias => alias.season === pair.season && alias.episode === pair.episode)
    );
  if (file.episode === undefined) return false;
  const season = file.season ?? parseAnimeRelease(source.releaseName ?? '').season ?? 1;
  return aliases.some(
    alias =>
      alias.episode === file.episode &&
      (alias.season === undefined ? file.season === undefined : alias.season === season)
  );
}

const EPISODE_EXPRESSIONS = [
  /s(\d{1,2})[ ._-]*e(\d{1,3})(?!\d)((?:[ ._-]*e\d{1,3}(?!\d))|(?:\s*[-–]\s*e?\d{1,3}(?!\d)))*/gi,
  /(?:^|\D)(\d{1,2})x(\d{1,3})(?!\d)(?:(?:[ ._-]*\d{1,2}x\d{1,3}(?!\d))|(?:\s*[-–]\s*\d{1,2}x?\d{1,3}(?!\d)))*/gi,
];

/** True when the filename carries any SxxEyy or NxM episode marker, whatever its season. */
function namesAnyEpisode(name: string): boolean {
  return EPISODE_EXPRESSIONS.some(expression => new RegExp(expression.source, 'i').test(name));
}

function episodeIdentity(name: string, seasonNumber: number): { episodes: number[] } {
  const episodes = new Set<number>();
  for (const expression of EPISODE_EXPRESSIONS) {
    for (const match of name.matchAll(expression)) {
      const foundSeason = Number(match[1]);
      if (foundSeason !== seasonNumber) continue;
      const firstEpisode = Number(match[2]);
      episodes.add(firstEpisode);
      const suffix = match[3] ?? match[0].slice(match[0].indexOf(match[2]) + match[2].length);
      // An NxM suffix names its own season; only same-season episodes extend the range.
      for (const token of suffix.matchAll(/(?:(\d{1,2})x|e)?(\d{1,3})/gi)) {
        if (token[1] !== undefined && Number(token[1]) !== seasonNumber) continue;
        const value = Number(token[2]);
        if (value > firstEpisode && value <= firstEpisode + 20) {
          for (let episode = firstEpisode + 1; episode <= value; episode++) episodes.add(episode);
        }
      }
    }
  }
  return { episodes: [...episodes] };
}
