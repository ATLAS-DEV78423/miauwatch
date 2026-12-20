import type { MediaDto, ProgressEntry } from '@miauwatch/backend';

import { currentProgress, preferredProgress } from './continue-watching';

/** The lookup key of a card: a movie, or a show for any of its episodes. */
export const progressKey = (media: MediaDto) =>
  `${media._type === 'movie' ? 'movie' : 'show'}:${media.mediaId}`;

const entryKey = (entry: ProgressEntry) =>
  entry.playable.kind === 'movie'
    ? `movie:${entry.playable.mediaId}`
    : entry.playable.kind === 'episode'
      ? `show:${entry.playable.showMediaId}`
      : null;

const EMPTY: ReadonlyMap<string, ProgressEntry> = new Map();
/** One lookup per progress array: every Home row is given the same one. */
const lookups = new WeakMap<readonly ProgressEntry[], ReadonlyMap<string, ProgressEntry>>();

/**
 * The progress each card shows, by `progressKey`: the entry Continue watching would pick. Built
 * once per progress array and shared by every row that receives it, so a row mounting on a move
 * doesn't rebuild it, and a card receives its own entry instead of scanning every entry.
 */
export function progressByMedia(
  progress: readonly ProgressEntry[] | undefined
): ReadonlyMap<string, ProgressEntry> {
  if (!progress) return EMPTY;
  let lookup = lookups.get(progress);
  if (!lookup) lookups.set(progress, (lookup = buildLookup(progress)));
  return lookup;
}

function buildLookup(progress: readonly ProgressEntry[]): Map<string, ProgressEntry> {
  const result = new Map<string, ProgressEntry>();
  for (const entry of currentProgress(progress)) {
    const key = entryKey(entry);
    if (!key) continue;
    const current = result.get(key);
    if (!current || preferredProgress(entry, current) < 0) result.set(key, entry);
  }
  return result;
}
