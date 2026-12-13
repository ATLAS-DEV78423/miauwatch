import type { PlayableRef, ProgressEntry } from '@miauwatch/backend';

/**
 * The languages the viewer chose while watching: reported with progress, so the show's next
 * episode (prefetched by the server and played here) follows them, on any device.
 */
export interface LanguageChoice {
  /** The audio language chosen (ISO 639-1); absent while none was chosen. */
  audioLanguage?: string;
  /** The subtitle language chosen, null for subtitles turned off; absent while none was chosen. */
  subtitleLanguage?: string | null;
}

/** The entry whose language (`chosen`) was chosen last, by when it was chosen. */
function latestChoice(
  entries: readonly ProgressEntry[],
  chosen: (entry: ProgressEntry) => boolean,
  chosenAt: (entry: ProgressEntry) => string | undefined
): ProgressEntry | undefined {
  let latest: ProgressEntry | undefined;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (!chosen(entry)) continue;
    const at = Date.parse(chosenAt(entry) ?? entry.updatedAt);
    if (latest === undefined || at > latestAt) {
      latest = entry;
      latestAt = at;
    }
  }
  return latest;
}

/**
 * The languages last chosen for a playable: for an episode, its show's episode where each was
 * chosen last (a language carried over from an older report counts from when it was chosen);
 * for a movie, its own.
 */
export function storedLanguageChoice(
  entries: readonly ProgressEntry[],
  playable: PlayableRef
): LanguageChoice {
  const related = entries.filter(entry =>
    playable.kind === 'episode'
      ? entry.playable.kind === 'episode' && entry.playable.showMediaId === playable.showMediaId
      : entry.playable.kind === 'movie' && entry.playable.mediaId === playable.mediaId
  );
  const audio = latestChoice(
    related,
    entry => entry.audioLanguage !== undefined,
    entry => entry.audioLanguageAt
  )?.audioLanguage;
  const subtitles = latestChoice(
    related,
    entry => entry.subtitleLanguage !== undefined,
    entry => entry.subtitleLanguageAt
  );
  return {
    ...(audio !== undefined ? { audioLanguage: audio } : {}),
    ...(subtitles ? { subtitleLanguage: subtitles.subtitleLanguage ?? null } : {}),
  };
}
