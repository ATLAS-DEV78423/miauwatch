import type { PlayerMedia } from '@features/player/lib/avplay-media';
import type { LanguageChoice } from '@features/player/lib/language-choice';
import { progressForPlayable, useGetProgressQuery } from '@features/progress/api/progress.api';
import { saveProgressWithRealtime } from '@features/realtime/realtime.middleware';
import type { PlayableRef, PlaybackDelivery, ProgressRequest } from '@miauwatch/backend';
import type { AppDispatch } from '@store/store';
import { type RefObject, useCallback, useEffect, useRef } from 'react';
import { useDispatch } from 'react-redux';

/**
 * The saved progress of a target, and whether playback already moved to it (or chose not to).
 * Kept apart from `usePlaybackProgress` because converted audio resumes on its own.
 */
export function useResumePoint(playable: PlayableRef) {
  const progress = useGetProgressQuery(undefined);
  const resume = progress.data ? progressForPlayable(progress.data.progress, playable) : undefined;
  const resumeRef = useRef(resume);
  resumeRef.current = resume;
  const resumeApplied = useRef(false);
  return {
    resume,
    /** `resume` as of the latest render, for effects that must not rerun when it changes. */
    resumeRef,
    /** The saved progress has loaded (it may hold nothing for this target). */
    hasProgress: !!progress.data,
    /** The saved progress has loaded or failed to: waiting for it longer is pointless. */
    progressSettled: !progress.isLoading,
    resumeApplied,
  };
}

export type ResumePoint = ReturnType<typeof useResumePoint>;

/** The resume position scaled to this file's duration, one second short of its end. */
export function resumePosition(
  saved: { positionSeconds: number; durationSeconds: number },
  duration: number
): number {
  return Math.min(
    (saved.positionSeconds / saved.durationSeconds) * duration,
    Math.max(0, duration - 1)
  );
}

/** Without a credits marker, the last this many seconds of a long enough video count as its end. */
const END_SECONDS = 90;
const MIN_DURATION_FOR_END = 5 * 60;

/**
 * Whether a position is in the video's credits, so leaving there finishes it: from the detected
 * credits start, or within its last 90 seconds (videos over five minutes), whichever is earlier.
 * When a scene follows the credits (`creditsEndSeconds`), only from that scene on, or the last 90
 * seconds if later, as the next-episode countdown waits for it.
 */
export function isInCredits(
  { positionSeconds, durationSeconds }: { positionSeconds: number; durationSeconds: number },
  creditsStartSeconds: number | undefined,
  creditsEndSeconds?: number
): boolean {
  const within = (seconds: number | undefined): seconds is number =>
    seconds !== undefined && Number.isFinite(seconds) && seconds > 0 && seconds < durationSeconds;
  const longEnough = durationSeconds > MIN_DURATION_FOR_END;
  if (within(creditsEndSeconds))
    return (
      positionSeconds >= Math.max(creditsEndSeconds, longEnough ? durationSeconds - END_SECONDS : 0)
    );
  const marker = within(creditsStartSeconds) ? creditsStartSeconds : Infinity;
  const end = longEnough ? durationSeconds - END_SECONDS : Infinity;
  return positionSeconds >= Math.min(marker, end);
}

interface PlaybackProgressOptions {
  playable: PlayableRef;
  videoRef: RefObject<PlayerMedia | null>;
  /** Converted audio is (re)starting: the element's time is not the playback position. */
  audioPreparing: RefObject<boolean>;
  delivery: PlaybackDelivery | undefined;
  /** Set while audio is converted: it resumes itself, so the element is not seeked here. */
  audioDelivery: PlaybackDelivery | undefined;
  resume: ResumePoint;
  /**
   * The playing session's streaming key, sent with its progress: progress is per title, so the
   * server needs it to tell which session finished a watch-once title.
   */
  streamingKey: string | undefined;
  /** The languages chosen for this playable, sent with its progress for the show's next episode. */
  languageChoice?: RefObject<LanguageChoice>;
}

/**
 * Report progress while playing (every ten seconds), on pause, on completion, and when the
 * target is left; resume unfinished progress beyond five seconds by its fraction of the
 * saved duration.
 */
export function usePlaybackProgress({
  playable,
  videoRef,
  audioPreparing,
  delivery,
  audioDelivery,
  resume: { resume, hasProgress, resumeApplied },
  streamingKey,
  languageChoice,
}: PlaybackProgressOptions) {
  const dispatch = useDispatch<AppDispatch>();
  const deliveryRef = useRef(delivery);
  deliveryRef.current = delivery;
  const streamingKeyRef = useRef(streamingKey);
  streamingKeyRef.current = streamingKey;
  const playableKeyRef = useRef(JSON.stringify(playable));
  playableKeyRef.current = JSON.stringify(playable);
  /**
   * The language choice of the target shown, and of the one before it: by the time the target
   * left is saved, `languageChoice` already holds the next target's.
   */
  const choices = useRef<{
    current: { key: string; value: LanguageChoice | undefined };
    previous: { key: string; value: LanguageChoice | undefined } | null;
  }>({ current: { key: playableKeyRef.current, value: undefined }, previous: null });
  if (choices.current.current.key !== playableKeyRef.current)
    choices.current = {
      current: { key: playableKeyRef.current, value: languageChoice?.current },
      previous: choices.current.current,
    };
  else choices.current.current.value = languageChoice?.current;
  /** The languages chosen for `targetKey`, while it is the target shown or the one just left. */
  const choiceFor = (targetKey: string): LanguageChoice | undefined => {
    const { current, previous } = choices.current;
    if (current.key === targetKey) return current.value;
    return previous?.key === targetKey ? previous.value : undefined;
  };
  /** Unset once the player closes: a leave save then knows the viewer left. */
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const latestProgress = useRef<{
    positionSeconds: number;
    durationSeconds: number;
  } | null>(null);
  const completedRef = useRef(false);
  /** Removes a resume still waiting for a usable duration (see handleLoadedMetadata). */
  const cancelPendingResume = useRef<(() => void) | null>(null);

  const readProgressSnapshot = useCallback(() => {
    if (audioPreparing.current) return latestProgress.current;
    const video = videoRef.current;
    // A remux still being built lists only its finished segments: its own duration grows.
    const duration =
      deliveryRef.current?.mode === 'audio-transcode' || deliveryRef.current?.mode === 'remux'
        ? deliveryRef.current.durationSeconds
        : video?.duration;
    if (video && duration !== undefined && Number.isFinite(duration) && duration > 0) {
      latestProgress.current = {
        positionSeconds: Math.min(Math.max(video.currentTime, 0), duration),
        durationSeconds: duration,
      };
    }
    return latestProgress.current;
  }, [audioPreparing, videoRef]);

  const saveProgress = useCallback(
    (state: 'playing' | 'paused' | 'completed') => {
      const snapshot = readProgressSnapshot();
      if (!snapshot) return;
      const update: ProgressRequest = {
        playable,
        ...snapshot,
        state,
        ...(streamingKeyRef.current ? { streamingKey: streamingKeyRef.current } : {}),
        ...languageChoice?.current,
      };
      void dispatch(saveProgressWithRealtime(update));
    },
    [dispatch, languageChoice, playable, readProgressSnapshot]
  );

  /** A new session request starts: nothing is resumed, reported or completed yet. */
  const resetForRequest = useCallback(() => {
    cancelPendingResume.current?.();
    cancelPendingResume.current = null;
    resumeApplied.current = false;
    completedRef.current = false;
    latestProgress.current = null;
  }, [resumeApplied]);

  /**
   * Snapshot the target being left; the returned save reports it as paused, or as completed
   * when the viewer left it in its credits (the next-episode prompt may never have been taken).
   * A source restart of the same target stays paused, so the new source resumes from it.
   */
  const captureLeave = useCallback(
    (target: PlayableRef) => {
      const snapshot = readProgressSnapshot();
      if (!snapshot || completedRef.current) return null;
      const inCredits = isInCredits(
        snapshot,
        deliveryRef.current?.creditsStartSeconds,
        deliveryRef.current?.creditsEndSeconds
      );
      const streamingKey = streamingKeyRef.current;
      const targetKey = JSON.stringify(target);
      const languages = choiceFor(targetKey);
      // Runs after the next render's effects: by then the player shows another target, or closed.
      // completedRef is left alone: the next target's request has reset it.
      return () => {
        const left = !mountedRef.current || playableKeyRef.current !== targetKey;
        void dispatch(
          saveProgressWithRealtime(
            inCredits && left
              ? {
                  playable: target,
                  ...snapshot,
                  state: 'completed',
                  ...(streamingKey ? { streamingKey } : {}),
                  ...languages,
                }
              : { playable: target, ...snapshot, state: 'paused', ...languages }
          )
        );
      };
    },
    [dispatch, readProgressSnapshot]
  );

  /** Mark the target finished, once; skipping the credits finishes it before `ended` fires. */
  const completeOnce = useCallback(() => {
    if (completedRef.current) return;
    completedRef.current = true;
    saveProgress('completed');
  }, [saveProgress]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (
        !audioPreparing.current &&
        !completedRef.current &&
        videoRef.current &&
        !videoRef.current.paused
      )
        saveProgress('playing');
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [audioPreparing, saveProgress, videoRef]);

  /**
   * Seek `media` to the saved position now, or, while its duration is still unknown (NaN) or
   * unbounded (Infinity), at the first usable `durationchange`. A new request cancels the wait.
   */
  const resumeWhenDurationKnown = useCallback(
    (media: PlayerMedia, saved: Parameters<typeof resumePosition>[0]) => {
      const applyResume = () => {
        if (resumeApplied.current) return true;
        if (!Number.isFinite(media.duration) || media.duration <= 0) return false;
        resumeApplied.current = true;
        media.currentTime = resumePosition(saved, media.duration);
        return true;
      };
      cancelPendingResume.current?.();
      cancelPendingResume.current = null;
      if (applyResume()) return;
      const stop = () => media.removeEventListener('durationchange', onDurationChange);
      const onDurationChange = () => {
        if (!applyResume()) return;
        stop();
        cancelPendingResume.current = null;
      };
      media.addEventListener('durationchange', onDurationChange);
      cancelPendingResume.current = stop;
    },
    [resumeApplied]
  );

  // Progress that loads after `loadedmetadata` resumes here.
  useEffect(() => {
    const video = videoRef.current;
    if (audioDelivery || !video || resumeApplied.current || !resume || resume.state === 'completed')
      return;
    if (resume.positionSeconds <= 5) return;
    resumeWhenDurationKnown(video, resume);
  }, [resume, audioDelivery, resumeApplied, videoRef, resumeWhenDurationKnown]);

  return {
    readProgressSnapshot,
    saveProgress,
    resetForRequest,
    captureLeave,
    completeOnce,
    /** Media `loadedmetadata`: resume a direct stream once the saved progress is known. */
    handleLoadedMetadata(media: PlayerMedia) {
      if (audioDelivery) return;
      if (!resumeApplied.current && hasProgress) {
        if (!resume || resume.state === 'completed' || resume.positionSeconds <= 5) {
          resumeApplied.current = true;
        } else {
          resumeWhenDurationKnown(media, resume);
        }
      }
      readProgressSnapshot();
    },
    handlePlaying() {
      saveProgress('playing');
    },
    handlePause() {
      if (!audioPreparing.current && !completedRef.current) saveProgress('paused');
    },
    handleEnded() {
      completedRef.current = true;
      saveProgress('completed');
    },
  };
}
