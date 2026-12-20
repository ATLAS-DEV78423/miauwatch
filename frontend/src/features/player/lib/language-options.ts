import { type TitleLanguages, titleLanguages } from '@features/profiles/lib/language-preferences';
import type { LanguagePreferences } from '@miauwatch/backend';
import { mediaLanguage, ORIGINAL_LANGUAGE } from '@shared/i18n';

/** An audio track as the delivery lists it. */
interface Track {
  index: number;
  language: string | null;
}

/**
 * One way to watch, offered under the seek bar: `audio` is the preferred language alone,
 * `original` the title's own language with subtitles, `subtitled` the preferred language with
 * subtitles.
 */
export interface LanguageOption {
  kind: 'audio' | 'original' | 'subtitled';
  /** ISO 639-1 language of the audio. */
  audioLanguage: string;
  audioTrackIndex: number;
  /** ISO 639-1 language of the subtitles; null for none. */
  subtitleLanguage: string | null;
}

export interface LanguageOptionsInput {
  tracks: readonly Track[];
  /** The profile's choices for this kind of title. */
  preferences: TitleLanguages;
  /** The title's own language, when the catalog knows it. */
  originalLanguage: string | null;
  /** Used for choices left to the device. */
  deviceLanguage: string;
}

/**
 * The language buttons for a file's audio tracks. A button is offered only when the file has its
 * audio language; when the preferred audio is the original language, the original button covers
 * "with subtitles".
 */
export function languageOptions({
  tracks,
  preferences,
  originalLanguage,
  deviceLanguage,
}: LanguageOptionsInput): LanguageOption[] {
  const original = mediaLanguage(originalLanguage) ?? null;
  const device = mediaLanguage(deviceLanguage) ?? 'en';
  const preferredAudio =
    preferences.audio === ORIGINAL_LANGUAGE
      ? (original ?? device)
      : (mediaLanguage(preferences.audio) ?? device);
  const subtitles = mediaLanguage(preferences.subtitles) ?? device;
  const trackFor = (language: string) =>
    tracks.find(track => mediaLanguage(track.language) === language)?.index;

  const options: LanguageOption[] = [];
  const preferredTrack = trackFor(preferredAudio);
  if (preferredTrack !== undefined)
    options.push({
      kind: 'audio',
      audioLanguage: preferredAudio,
      audioTrackIndex: preferredTrack,
      subtitleLanguage: null,
    });
  const originalTrack = original ? trackFor(original) : undefined;
  if (original && originalTrack !== undefined)
    options.push({
      kind: 'original',
      audioLanguage: original,
      audioTrackIndex: originalTrack,
      subtitleLanguage: subtitles,
    });
  if (preferredTrack !== undefined && preferredAudio !== original)
    options.push({
      kind: 'subtitled',
      audioLanguage: preferredAudio,
      audioTrackIndex: preferredTrack,
      subtitleLanguage: subtitles,
    });
  return options;
}

/** The audio language the player asks the server to start with; undefined follows the device. */
export function preferredAudioLanguage(
  preferences: TitleLanguages,
  originalLanguage: string | null
): string | undefined {
  if (preferences.audio === ORIGINAL_LANGUAGE) return mediaLanguage(originalLanguage);
  return mediaLanguage(preferences.audio);
}

/**
 * The audio language to ask for when it isn't known yet whether the title is anime (a row on the
 * home page carries neither that nor its original language): one only where every kind of title
 * would get the same, so an anime doesn't start in the language meant for everything else.
 */
export function preferredAudioLanguageOfUnknownTitle(
  preferences: LanguagePreferences
): string | undefined {
  const plain = preferredAudioLanguage(titleLanguages(preferences, false), null);
  const anime = preferredAudioLanguage(titleLanguages(preferences, true), null);
  return plain === anime ? plain : undefined;
}

/**
 * Whether a track names no language: none, or `und` (undetermined). A tag that names one this
 * can't read (`chinese`) still names it.
 */
function untagged(language: string | null): boolean {
  const tag = language?.trim();
  return !tag || tag.toLowerCase().split(/[-_]/)[0] === 'und';
}

/**
 * The tracks with an untagged one read as the title's original language: files often leave the
 * language off their only track, or off the one in the language the title was made in. Only when
 * a single track is untagged and no other one already names the original language.
 */
export function withTrackLanguages<T extends Track>(
  tracks: readonly T[],
  originalLanguage: string | null
): T[] {
  const original = mediaLanguage(originalLanguage);
  const unnamed = tracks.filter(track => untagged(track.language));
  if (
    !original ||
    unnamed.length !== 1 ||
    tracks.some(track => mediaLanguage(track.language) === original)
  )
    return [...tracks];
  return tracks.map(track => (track === unnamed[0] ? { ...track, language: original } : track));
}

/**
 * Whether the playing track speaks another language than the subtitles would show: subtitles are
 * then turned on even when they aren't automatic. An untagged track says nothing.
 */
export function isForeignAudio(
  tracks: readonly Track[],
  trackIndex: number | undefined,
  subtitleLanguage: string
): boolean {
  const code = mediaLanguage(tracks.find(track => track.index === trackIndex)?.language);
  // An untagged track says nothing, nor does one whose tag can't be read.
  return !!code && code !== 'und' && code !== mediaLanguage(subtitleLanguage);
}
