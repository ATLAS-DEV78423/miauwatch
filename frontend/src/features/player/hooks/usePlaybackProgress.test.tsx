import type { PlayerMedia } from '@features/player/lib/avplay-media';
import type { PlaybackDelivery, ProgressEntry } from '@miauwatch/backend';
import { configureStore } from '@reduxjs/toolkit';
import { act, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { saved, resumeEntry, progressLoaded } = vi.hoisted(() => ({
  saved: vi.fn(),
  resumeEntry: { current: undefined as ProgressEntry | undefined },
  progressLoaded: { current: true },
}));

vi.mock('@features/progress/api/progress.api', () => ({
  progressForPlayable: () => resumeEntry.current,
  useGetProgressQuery: () => ({ data: progressLoaded.current ? { progress: [] } : undefined }),
}));
vi.mock('@features/realtime/realtime.middleware', () => ({
  saveProgressWithRealtime: (progress: unknown) => () => saved(progress),
}));

import {
  isInCredits,
  resumePosition,
  usePlaybackProgress,
  useResumePoint,
} from './usePlaybackProgress';

const playable = { kind: 'movie' as const, mediaId: 7 };

function media(currentTime: number, duration: number, paused = false) {
  return { currentTime, duration, paused } as PlayerMedia;
}

function renderProgress(
  video: PlayerMedia | null,
  audioDelivery?: PlaybackDelivery,
  streamingKey?: string
) {
  const store = configureStore({ reducer: { noop: () => null } });
  const wrapper = ({ children }: PropsWithChildren) => (
    <Provider store={store}>{children}</Provider>
  );
  const videoRef = { current: video };
  const audioPreparing = { current: false };
  const view = renderHook(
    () => {
      const resume = useResumePoint(playable);
      return {
        resume,
        ...usePlaybackProgress({
          playable,
          videoRef,
          audioPreparing,
          delivery: audioDelivery,
          audioDelivery,
          resume,
          streamingKey,
        }),
      };
    },
    { wrapper }
  );
  return { ...view, videoRef, audioPreparing };
}

describe('resumePosition', () => {
  it('scales the saved fraction to the new duration, one second short of the end', () => {
    expect(resumePosition({ positionSeconds: 30, durationSeconds: 60 }, 100)).toBe(50);
    expect(resumePosition({ positionSeconds: 60, durationSeconds: 60 }, 100)).toBe(99);
  });
});

describe('isInCredits', () => {
  const at = (positionSeconds: number, durationSeconds = 1420) => ({
    positionSeconds,
    durationSeconds,
  });

  it('counts from the credits marker, or the last 90 seconds, whichever comes first', () => {
    expect(isInCredits(at(1336), undefined)).toBe(true);
    expect(isInCredits(at(1300), undefined)).toBe(false);
    expect(isInCredits(at(1300), 1290)).toBe(true);
    expect(isInCredits(at(1340), 1380)).toBe(true);
  });

  it('ignores a marker outside the video and has no end window for short videos', () => {
    expect(isInCredits(at(1300), 0)).toBe(false);
    expect(isInCredits(at(1300), 2000)).toBe(false);
    expect(isInCredits(at(250, 280), undefined)).toBe(false);
    expect(isInCredits(at(250, 280), 240)).toBe(true);
  });

  it('waits for a scene after the credits, or the last 90 seconds if later', () => {
    // Credits 1200-1380, then a scene
    expect(isInCredits(at(1250), 1200, 1380)).toBe(false);
    expect(isInCredits(at(1340), 1200, 1380)).toBe(false);
    expect(isInCredits(at(1380), 1200, 1380)).toBe(true);
    // A scene starting before the last 90 seconds: those still count
    expect(isInCredits(at(1310), 1100, 1250)).toBe(false);
    expect(isInCredits(at(1330), 1100, 1250)).toBe(true);
    expect(isInCredits(at(250, 280), 200, 260)).toBe(false);
    expect(isInCredits(at(265, 280), 200, 260)).toBe(true);
  });
});

describe('usePlaybackProgress', () => {
  beforeEach(() => {
    saved.mockReset();
    progressLoaded.current = true;
    resumeEntry.current = undefined;
  });
  afterEach(() => vi.useRealTimers());

  it('reports a snapshot clamped to the duration', () => {
    const { result } = renderProgress(media(130, 120));
    act(() => result.current.saveProgress('paused'));
    expect(saved).toHaveBeenCalledWith({
      playable,
      positionSeconds: 120,
      durationSeconds: 120,
      state: 'paused',
    });
  });

  it("names the playing session's streaming key so a completion can be told apart", () => {
    const { result } = renderProgress(media(119, 120), undefined, 'session-key');
    act(() => result.current.completeOnce());
    expect(saved).toHaveBeenCalledWith({
      playable,
      positionSeconds: 119,
      durationSeconds: 120,
      state: 'completed',
      streamingKey: 'session-key',
    });
  });

  it('keeps the last snapshot while converted audio prepares', () => {
    const { result, videoRef, audioPreparing } = renderProgress(media(40, 120));
    expect(result.current.readProgressSnapshot()).toEqual({
      positionSeconds: 40,
      durationSeconds: 120,
    });
    audioPreparing.current = true;
    videoRef.current = media(0, 120);
    expect(result.current.readProgressSnapshot()).toEqual({
      positionSeconds: 40,
      durationSeconds: 120,
    });
  });

  it('completes once, and does not report a completed target as paused when left', () => {
    const { result } = renderProgress(media(100, 120));
    act(() => {
      result.current.completeOnce();
      result.current.completeOnce();
    });
    expect(saved).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ state: 'completed' }));
    expect(result.current.captureLeave(playable)).toBeNull();
    result.current.handlePause();
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('returns a paused save for the left target until a new request resets it', () => {
    const { result } = renderProgress(media(10, 120));
    const other = { kind: 'movie' as const, mediaId: 8 };
    const leave = result.current.captureLeave(other);
    leave?.();
    expect(saved).toHaveBeenCalledWith({
      playable: other,
      positionSeconds: 10,
      durationSeconds: 120,
      state: 'paused',
    });
  });

  it('finishes a target left in its credits when the player closes, with the session key', () => {
    const { result, unmount } = renderProgress(media(1336, 1420), undefined, 'key');
    const leave = result.current.captureLeave(playable);
    unmount();
    leave?.();
    expect(saved).toHaveBeenCalledWith({
      playable,
      positionSeconds: 1336,
      durationSeconds: 1420,
      state: 'completed',
      streamingKey: 'key',
    });
  });

  it('finishes a target left in its credits for another one', () => {
    const episode = { kind: 'episode' as const, showMediaId: 1, seasonNumber: 1, episodeNumber: 7 };
    const { result } = renderProgress(media(1336, 1420));
    result.current.captureLeave(episode)?.();
    expect(saved).toHaveBeenCalledWith(
      expect.objectContaining({ playable: episode, state: 'completed' })
    );
  });

  it('saves the left episode with its own languages, not those of the one shown next', () => {
    const store = configureStore({ reducer: { noop: () => null } });
    const wrapper = ({ children }: PropsWithChildren) => (
      <Provider store={store}>{children}</Provider>
    );
    const episode = (episodeNumber: number) => ({
      kind: 'episode' as const,
      showMediaId: 1,
      seasonNumber: 1,
      episodeNumber,
    });
    const languageChoice = { current: { audioLanguage: 'ja', subtitleLanguage: null } as object };
    const videoRef = { current: media(600, 1420) };
    const { result, rerender } = renderHook(
      ({ target }) => {
        const resume = useResumePoint(target);
        return usePlaybackProgress({
          playable: target,
          videoRef,
          audioPreparing: { current: false },
          delivery: undefined,
          audioDelivery: undefined,
          resume,
          streamingKey: undefined,
          languageChoice,
        });
      },
      { wrapper, initialProps: { target: episode(7) } }
    );
    // As PlayerView does: episode 8 is shown with its own (none yet) before 7's leave is saved.
    languageChoice.current = {};
    rerender({ target: episode(8) });
    result.current.captureLeave(episode(7))?.();
    expect(saved).toHaveBeenCalledWith({
      playable: episode(7),
      positionSeconds: 600,
      durationSeconds: 1420,
      state: 'paused',
      audioLanguage: 'ja',
      subtitleLanguage: null,
    });
  });

  it('keeps a target restarted on another source resumable, even in its credits', () => {
    const { result } = renderProgress(media(1336, 1420), undefined, 'key');
    result.current.captureLeave(playable)?.();
    expect(saved).toHaveBeenCalledWith({
      playable,
      positionSeconds: 1336,
      durationSeconds: 1420,
      state: 'paused',
    });
  });

  it('reports playing progress every ten seconds', () => {
    vi.useFakeTimers();
    renderProgress(media(10, 120));
    act(() => vi.advanceTimersByTime(10_000));
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ state: 'playing' }));
  });

  it('resumes a direct stream on loadedmetadata, once', () => {
    resumeEntry.current = {
      playable,
      positionSeconds: 30,
      durationSeconds: 60,
      state: 'paused',
    } as ProgressEntry;
    const { result } = renderProgress(null);
    const element = media(0, 100);
    result.current.handleLoadedMetadata(element);
    expect(element.currentTime).toBe(50);
    expect(result.current.resume.resumeApplied.current).toBe(true);
    element.currentTime = 5;
    result.current.handleLoadedMetadata(element);
    expect(element.currentTime).toBe(5);
  });

  it('waits for a usable duration before resuming a direct stream', () => {
    resumeEntry.current = {
      playable,
      positionSeconds: 30,
      durationSeconds: 60,
      state: 'paused',
    } as ProgressEntry;
    const { result } = renderProgress(null);
    const element = new EventTarget() as EventTarget & { currentTime: number; duration: number };
    element.currentTime = 0;
    element.duration = Number.NaN;

    result.current.handleLoadedMetadata(element as unknown as PlayerMedia);
    expect(element.currentTime).toBe(0);
    expect(result.current.resume.resumeApplied.current).toBe(false);

    element.duration = 100;
    element.dispatchEvent(new Event('durationchange'));
    expect(element.currentTime).toBe(50);
    expect(result.current.resume.resumeApplied.current).toBe(true);
  });

  it('drops a resume waiting for a duration when a new request starts', () => {
    resumeEntry.current = {
      playable,
      positionSeconds: 30,
      durationSeconds: 60,
      state: 'paused',
    } as ProgressEntry;
    const { result } = renderProgress(null);
    const element = new EventTarget() as EventTarget & { currentTime: number; duration: number };
    element.currentTime = 0;
    element.duration = Number.POSITIVE_INFINITY;

    result.current.handleLoadedMetadata(element as unknown as PlayerMedia);
    result.current.resetForRequest();
    element.duration = 100;
    element.dispatchEvent(new Event('durationchange'));
    expect(element.currentTime).toBe(0);
  });

  it('resumes once the duration is known when progress loads after loadedmetadata', () => {
    progressLoaded.current = false;
    resumeEntry.current = undefined;
    const element = new EventTarget() as EventTarget & { currentTime: number; duration: number };
    element.currentTime = 0;
    element.duration = Number.NaN;
    const { result, rerender } = renderProgress(element as unknown as PlayerMedia);
    result.current.handleLoadedMetadata(element as unknown as PlayerMedia);

    resumeEntry.current = {
      playable,
      positionSeconds: 30,
      durationSeconds: 60,
      state: 'paused',
    } as ProgressEntry;
    progressLoaded.current = true;
    rerender();
    expect(element.currentTime).toBe(0);

    element.duration = 100;
    element.dispatchEvent(new Event('durationchange'));
    expect(element.currentTime).toBe(50);
  });
});
