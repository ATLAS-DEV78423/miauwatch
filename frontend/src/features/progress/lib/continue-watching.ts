import type { ProgressEntry } from '@miauwatch/backend';

/**
 * Whether Continue watching offers `entry`: not completed, and past the first five seconds and
 * short of the last one (next-episode suggestions bypass the position limits).
 */
export const isUnfinished = (entry: ProgressEntry) =>
  entry.state !== 'completed' &&
  (Boolean(entry.nextEpisode) ||
    (entry.positionSeconds > 5 && entry.positionSeconds < entry.durationSeconds - 1));

/** Local playback of an episode only opened: kept as a suggestion when the user moved on to it. */
const isJustOpened = (entry: ProgressEntry) =>
  !entry.nextEpisode && entry.state !== 'completed' && entry.positionSeconds <= 5;

const episodeOrder = (entry: ProgressEntry) =>
  entry.playable.kind === 'episode'
    ? entry.playable.seasonNumber * 1_000_000 + entry.playable.episodeNumber
    : 0;

/**
 * A show's playback as of where the user is now: an episode is dropped once a later episode of
 * the same show has newer playback (the user moved on, e.g. left an earlier one in its credits),
 * so it cannot pull the show back. A barely started episode opened after the latest one really
 * watched, and later than it, is kept as a next-episode suggestion, so the show continues there;
 * a barely started earlier episode (a brief revisit) is not. Other episodes' playback older than
 * that opened episode is dropped too, so an earlier viewing that went further can't win over it.
 * Movies pass through unchanged.
 */
export function currentProgress(entries: readonly ProgressEntry[]): ProgressEntry[] {
  const byShow = new Map<number, ProgressEntry[]>();
  for (const entry of entries) {
    if (entry.playable.kind !== 'episode') continue;
    const show = byShow.get(entry.playable.showMediaId) ?? [];
    show.push(entry);
    byShow.set(entry.playable.showMediaId, show);
  }
  const dropped = new Set<ProgressEntry>();
  const movedOnTo = new Set<ProgressEntry>();
  for (const show of byShow.values()) {
    // Group by episode: playback and a suggestion for the same episode never supersede each other.
    const episodes = new Map<number, ProgressEntry[]>();
    for (const entry of show) {
      const order = episodeOrder(entry);
      episodes.set(order, [...(episodes.get(order) ?? []), entry]);
    }
    const ordered = [...episodes.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, group]) => group);
    let newestLater = -Infinity;
    for (const group of [...ordered].reverse()) {
      const times = group.map(entry => Date.parse(entry.updatedAt));
      group.forEach((entry, index) => newestLater > times[index] && dropped.add(entry));
      newestLater = Math.max(newestLater, ...times);
    }
    // Moving on is measured from the latest real watching (finished, or past the first five
    // seconds): a later episode opened after it. A barely opened earlier one is a revisit.
    let latestWatched: ProgressEntry | undefined;
    for (const entry of show) {
      if (entry.nextEpisode || (entry.state !== 'completed' && entry.positionSeconds <= 5))
        continue;
      if (!latestWatched || Date.parse(entry.updatedAt) > Date.parse(latestWatched.updatedAt))
        latestWatched = entry;
    }
    if (latestWatched) {
      const watchedOrder = episodeOrder(latestWatched);
      const watchedAt = Date.parse(latestWatched.updatedAt);
      for (const entry of show) {
        if (episodeOrder(entry) > watchedOrder && Date.parse(entry.updatedAt) > watchedAt)
          movedOnTo.add(entry);
      }
      // The episode opened now is where the show is: older playback of other episodes (an
      // earlier viewing that went further) no longer outranks it as a suggestion would
      const opened = show.filter(entry => movedOnTo.has(entry) && isJustOpened(entry));
      for (const current of opened) {
        const openedAt = Date.parse(current.updatedAt);
        for (const entry of show) {
          if (
            episodeOrder(entry) !== episodeOrder(current) &&
            Date.parse(entry.updatedAt) < openedAt
          )
            dropped.add(entry);
        }
      }
    }
  }
  return entries.flatMap(entry => {
    if (dropped.has(entry)) return [];
    if (movedOnTo.has(entry) && isJustOpened(entry))
      return [{ ...entry, nextEpisode: true as const }];
    return [entry];
  });
}

/**
 * Orders a title's entries the way Continue watching picks one: unfinished first, then actual
 * playback over next-episode suggestions, then recency. Cards and details follow it too.
 */
export const preferredProgress = (left: ProgressEntry, right: ProgressEntry) =>
  Number(!isUnfinished(left)) - Number(!isUnfinished(right)) ||
  Number(Boolean(left.nextEpisode)) - Number(Boolean(right.nextEpisode)) ||
  Date.parse(right.updatedAt) - Date.parse(left.updatedAt);

/**
 * Return one unfinished entry per movie or show, newest first.
 * Exclude completed entries and playback at or before five seconds or within one second of
 * the end. Next-episode suggestions bypass position limits, but actual playback takes
 * priority over suggestions for the same title; otherwise the newest timestamp wins. Episodes the
 * user has moved past are left out (see currentProgress).
 */
export function unfinishedProgress(entries: ProgressEntry[]): ProgressEntry[] {
  const latest = new Map<string, ProgressEntry>();
  for (const entry of currentProgress(entries)) {
    if (!isUnfinished(entry)) continue;
    const key =
      entry.playable.kind === 'movie'
        ? `movie:${entry.playable.mediaId}`
        : `show:${entry.playable.showMediaId}`;
    const previous = latest.get(key);
    if (
      !previous ||
      (previous.nextEpisode && !entry.nextEpisode) ||
      (Boolean(previous.nextEpisode) === Boolean(entry.nextEpisode) &&
        Date.parse(previous.updatedAt) < Date.parse(entry.updatedAt))
    )
      latest.set(key, entry);
  }
  return [...latest.values()].sort(
    (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
  );
}
