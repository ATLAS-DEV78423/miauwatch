import type { PlayableRef } from './playable.types';

/** Where a viewer is in a playable. */
export interface PlaybackProgressState {
  playable: PlayableRef;
  positionSeconds: number;
  durationSeconds: number;
  state: 'completed' | 'paused' | 'playing';
}

/**
 * The languages the viewer chose for a show, carried by its episodes' progress: the next episode
 * (prefetched and played) follows the latest one's.
 */
export interface ProgressLanguages {
  /** The audio language chosen (ISO 639-1); absent while none was chosen. */
  audioLanguage?: string;
  /** The subtitle language chosen (ISO 639-1), null for subtitles turned off; absent while none was chosen. */
  subtitleLanguage?: string | null;
}

export interface ProgressUpdateRequest extends PlaybackProgressState, ProgressLanguages {
  /**
   * The streaming key of the playback session reporting this progress. A completion uses it to
   * tell which session finished a watch-once title; without it the file waits for the sweep.
   */
  streamingKey?: string;
}

export type ProgressRequest = ProgressUpdateRequest;

export interface ProgressResponse {
  success: boolean;
  message: string;
}

export interface ProgressEntry extends PlaybackProgressState, ProgressLanguages {
  updatedAt: string;
  /**
   * When the audio language was chosen, where that was before `updatedAt`: an entry's language
   * taken from an older one of the same playable (newer progress that carries none) keeps its time.
   */
  audioLanguageAt?: string;
  /** As `audioLanguageAt`, for the subtitle language. */
  subtitleLanguageAt?: string;
  nextEpisode?: true;
}

export interface ProgressListResponse {
  progress: ProgressEntry[];
}
