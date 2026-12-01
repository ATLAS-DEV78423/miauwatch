import type { Entry, EntryEpisode } from './anizip.js';

/** TMDB and AniDB/AniList date specials weeks apart (event screenings, later releases). */
export const SPECIAL_AIR_DATE_WINDOW_DAYS = 60;

/** Where a TMDB special may be on the anime side. */
export interface SpecialCandidate {
  entry: Entry;
  /**
   * An entry of its own (a SPECIAL, OVA or MOVIE row filed under TMDB's season 0), matched by
   * its titles and its episodes'; otherwise a TV entry whose "S<n>" specials are matched.
   */
  dedicated: boolean;
}

export interface SpecialMatch {
  entry: Entry;
  dedicated: boolean;
  /** The episode within the entry; absent when a dedicated entry matched but not one episode. */
  episode?: EntryEpisode;
  /** How it was found. */
  by: 'title' | 'date';
}

/** Words too common in special titles to tell one special from another. */
const GENERIC_WORDS = new Set([
  'a',
  'an',
  'and',
  'anime',
  'at',
  'episode',
  'ep',
  'for',
  'in',
  'movie',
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
export function titleWords(text: string): string[] {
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
 * The word sets a title must be found by, most specific first: all its distinctive words, then
 * those without its last subtitle ("The Semi-Final - Don't Spread…" → "The Semi-Final"), whose
 * numbers are kept ("… Monster Strike - Episode 2"). A title of numbers alone once its filler is
 * left out ("Special 2") gives none: a number tells no special apart.
 */
function variantsOf(title: string, show: Set<string>): string[][] {
  const distinctive = (text: string) =>
    [...new Set(titleWords(text))].filter(word => !GENERIC_WORDS.has(word) && !show.has(word));
  const full = distinctive(title);
  if (!full.some(word => !isNumber(word))) return [];
  const parts = title.replace(/\s+/g, ' ').split(/ [-–] | ?: /);
  const shorter =
    parts.length > 1
      ? distinctive(
          [
            ...parts.slice(0, -1),
            ...titleWords(parts.at(-1)!).filter(word => /^\d+$/.test(word)),
          ].join(' ')
        )
      : [];
  return shorter.some(word => !isNumber(word)) && shorter.length < full.length
    ? [full, shorter]
    : [full];
}

const isNumber = (word: string) => /^\d+$/.test(word);

/**
 * Whether `own` (a name's words) holds `words` run together ("Dai Hanseikai" in "Daihanseikai"),
 * or spells a one-word title apart ("Daihanseikai" as "Dai Hanseikai"): only letters join,
 * numbers must stand as numbers ("Recap 1" is not in "Recap 10").
 */
function holdsJoined(own: string[], words: string[]): boolean {
  const letters = words.filter(word => !isNumber(word));
  const joined = letters.join('');
  if (joined.length < 6 || !words.filter(isNumber).every(word => own.includes(word))) return false;
  // Whole words in a row, never part of one ("Love Incense Archive" is not "Love Incense Arc").
  return spelledBy(
    own.filter(word => !isNumber(word)),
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

/**
 * Whether a title holds every word: as words, or run together ("Dai Hanseikai" in
 * "Daihanseikai"), and the other way round when the title is the shorter one ("Gintama: The
 * Semi-Final" for "The Semi-Final - Don't Spread…", at least two words of its own).
 */
function titleHolds(title: string, words: string[], show: Set<string>): boolean {
  const own = titleWords(title).filter(word => !show.has(word));
  const present = new Set(own);
  if (words.every(word => present.has(word))) return true;
  if (holdsJoined(own, words)) return true;
  // The title the shorter one: its words all among the asked ones, and the asked numbers in it
  // ("Monster Strike" is not "Monster Strike 2").
  const theirs = [...present].filter(word => !GENERIC_WORDS.has(word));
  return (
    theirs.length >= 2 &&
    theirs.every(word => words.includes(word)) &&
    words.filter(isNumber).every(word => present.has(word))
  );
}

/** A special's words releases are searched by: its title without the show's names and filler. */
export function specialSearchWords(title: string, showTitles: readonly string[]): string[] {
  return variantsOf(title, new Set(showTitles.flatMap(titleWords)))[0] ?? [];
}

/**
 * Whether a release name carries one of a special's titles: every distinctive word of the title
 * (or of the title without its last subtitle), as words or run together. Unlike `pickSpecial`,
 * a release naming only some of the title's words does not count.
 */
export function namesSpecial(
  releaseName: string,
  titles: readonly string[],
  showTitles: readonly string[]
): boolean {
  const show = new Set(showTitles.flatMap(titleWords));
  const own = titleWords(releaseName).filter(word => !show.has(word));
  const present = new Set(own);
  return titles.some(title =>
    variantsOf(title, show).some(words => {
      return words.every(word => present.has(word)) || holdsJoined(own, words);
    })
  );
}

const textsOf = (titles: Record<string, string | null> | null | undefined): string[] =>
  Object.values(titles ?? {}).filter((t): t is string => !!t);

const distance = (episode: EntryEpisode, airDay: number) =>
  episode.dates.length ? Math.min(...episode.dates.map(d => Math.abs(d - airDay))) : Infinity;

/**
 * The anime entry and episode a TMDB special (season 0) is. Numbers disagree between TMDB,
 * IMDb, TVDB and AniDB, so a special is matched by title first: the TMDB title's distinctive
 * words (without the show's name) against the dedicated entries' titles and every candidate
 * episode's titles. Several title matches are told apart by air date; with no title match, the
 * closest air date within `SPECIAL_AIR_DATE_WINDOW_DAYS` decides, if no other is as close.
 * Never by number alone; null when nothing decides.
 */
export function pickSpecial(
  candidates: readonly SpecialCandidate[],
  title: string | null | undefined,
  showTitles: readonly string[],
  airDay: number | null
): SpecialMatch | null {
  const show = new Set(showTitles.flatMap(titleWords));
  const episodes = candidates.flatMap(candidate =>
    candidate.entry.episodes
      .filter(episode => candidate.dedicated || episode.special)
      .map(episode => ({ ...candidate, episode }))
  );
  const byDate = <T extends { episode: EntryEpisode }>(hits: T[]): T | null => {
    if (airDay === null) return null;
    const near = hits
      .map(hit => ({ hit, days: distance(hit.episode, airDay) }))
      .filter(near => near.days <= SPECIAL_AIR_DATE_WINDOW_DAYS)
      .sort((a, b) => a.days - b.days);
    if (!near.length || (near.length > 1 && near[1]!.days === near[0]!.days)) return null;
    return near[0]!.hit;
  };

  for (const words of title ? variantsOf(title, show) : []) {
    const named = episodes.filter(hit =>
      textsOf(hit.episode.info.title).some(text => titleHolds(text, words, show))
    );
    if (named.length === 1) return { ...named[0]!, by: 'title' };
    if (named.length > 1) {
      const dated = byDate(named);
      return dated ? { ...dated, by: 'title' } : null;
    }
    // A dedicated entry named like the special: a short one is matched as a whole.
    const entries = candidates.filter(
      candidate =>
        candidate.dedicated &&
        textsOf(candidate.entry.data.titles).some(text => titleHolds(text, words, show))
    );
    if (entries.length > 1) {
      const dated = byDate(
        entries.flatMap(candidate =>
          candidate.entry.episodes.map(episode => ({ ...candidate, episode }))
        )
      );
      return dated ? { ...dated, by: 'title' } : null;
    }
    if (entries.length === 1) {
      const candidate = entries[0]!;
      const own = candidate.entry.episodes.filter(episode => !episode.special);
      const episode =
        own.length === 1 ? own[0] : byDate(own.map(episode => ({ episode })))?.episode;
      return { entry: candidate.entry, dedicated: true, episode, by: 'title' };
    }
  }

  const dated = byDate(episodes);
  return dated ? { ...dated, by: 'date' } : null;
}
