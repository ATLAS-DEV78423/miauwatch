import type { PlayableRef } from './playable.types';

/** Where a viewer is in a playable. */
export interface PlaybackProgressState {
  playable: PlayableRef;
  positionSeconds: number;
  durationSeconds: number;
  state: 'completed' | 'paused' | 'playing';
}

export interface ProgressUpdateRequest extends PlaybackProgressState {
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

export interface ProgressEntry extends PlaybackProgressState {
  updatedAt: string;
  nextEpisode?: true;
}

export interface ProgressListResponse {
  progress: ProgressEntry[];
}
