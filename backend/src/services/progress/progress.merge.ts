import { playableKey } from '@mytypes/playable.types';
import type { ProgressEntry, ProgressLanguages } from '@mytypes/progress.types';

/**
 * The languages of `entry`, completed with `other`'s where `entry` chose none: an absent field
 * is no choice, while a null subtitle language (turned off) is one and is kept. A language taken
 * from `other` keeps when it was chosen, so it does not pass for a choice as recent as `entry`.
 */
const withLanguagesOf = (entry: ProgressEntry, other: ProgressEntry): ProgressEntry => {
  const languages: Pick<ProgressEntry, 'audioLanguageAt' | 'subtitleLanguageAt'> &
    ProgressLanguages = {};
  if (entry.audioLanguage === undefined && other.audioLanguage !== undefined) {
    languages.audioLanguage = other.audioLanguage;
    languages.audioLanguageAt = other.audioLanguageAt ?? other.updatedAt;
  }
  if (entry.subtitleLanguage === undefined && other.subtitleLanguage !== undefined) {
    languages.subtitleLanguage = other.subtitleLanguage;
    languages.subtitleLanguageAt = other.subtitleLanguageAt ?? other.updatedAt;
  }
  return Object.keys(languages).length ? { ...entry, ...languages } : entry;
};

/**
 * Return the newest entry per playable, sorted newest first; local entries win timestamp ties.
 * The newest entry's position and state win, but languages it does not carry (remote progress
 * has none) come from the other entry, with when they were chosen. Does not persist or export imported progress.
 */
export function mergeProgress(local: ProgressEntry[], remote: ProgressEntry[]): ProgressEntry[] {
  const latest = new Map<string, ProgressEntry>();
  for (const entry of [...local, ...remote]) {
    const key = playableKey(entry.playable);
    const previous = latest.get(key);
    if (!previous) latest.set(key, entry);
    else if (Date.parse(entry.updatedAt) > Date.parse(previous.updatedAt))
      latest.set(key, withLanguagesOf(entry, previous));
    else latest.set(key, withLanguagesOf(previous, entry));
  }
  return [...latest.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
