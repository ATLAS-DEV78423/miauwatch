import { useCreateSessionMutation } from '@features/player/api/playback.api';
import type { PlayerMedia } from '@features/player/lib/avplay-media';
import { playbackPreferences } from '@features/player/lib/playback-request';
import type { CreatePlaybackSessionResponse, PlayableRef } from '@miauwatch/backend';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import type { PlaybackSource } from './usePlaybackSource';

/** Where a next session that could not be prepared is asked for again; the server's prefetch starts here too. */
const NEXT_RETRY_AT_FRACTION = 0.4;

export interface NextEpisode {
  playable: PlayableRef;
  title: string;
}

/** Identifies the next target, so per-target state resets when it changes. */
export function nextEpisodeKeyOf(nextEpisode: NextEpisode | null): string | null {
  if (!nextEpisode) return null;
  const { playable } = nextEpisode;
  return playable.kind === 'movie'
    ? `m:${playable.mediaId}`
    : `e:${playable.showMediaId}:${playable.seasonNumber}:${playable.episodeNumber}`;
}

interface PlaybackPromptsOptions {
  playable: PlayableRef;
  nextEpisode: NextEpisode | null;
  session: PlaybackSource['session'];
  /** The player decodes through Samsung's AVPlay. */
  avplay: boolean;
  /**
   * The audio language the viewer chose for this title (the original resolved). The next episode
   * of the same show is prepared in it too, so its source is likely to have it.
   */
  audioLanguage?: string;
  videoRef: RefObject<PlayerMedia | null>;
  /** Seek, restarting converted audio when needed. */
  seekTo: (position: number) => void;
  /** Mark the current target finished, once. */
  completeOnce: () => void;
  onPlayNext: () => void;
}

/**
 * The prompts over the end and start of an episode: "Skip intro" while the opening plays,
 * "Skip credits" with a countdown when a scene follows them, and "Play next episode" with a
 * countdown near the end. The next episode's session is prepared ahead (and retried once at
 * 70%), and its download starts from 70%, so it plays without a wait.
 */
export function usePlaybackPrompts({
  playable,
  nextEpisode,
  session,
  avplay,
  audioLanguage,
  videoRef,
  seekTo,
  completeOnce,
  onPlayNext,
}: PlaybackPromptsOptions) {
  const [createNextSession] = useCreateSessionMutation();
  /**
   * The next episode's session, prepared early for the countdown. Its download is started by the
   * server once this episode is far enough along.
   */
  const prefetchedNextRef = useRef<CreatePlaybackSessionResponse | null>(null);
  /** The next-session request in flight, with the next episode and playback it was made for. */
  const nextRequestInFlight = useRef<{
    key: string;
    generation: number;
    promise: Promise<void>;
  } | null>(null);
  /** The next episode that already got its one retry once playback was far enough along. */
  const nextRetried = useRef<string | null>(null);
  /** Bumped when the next episode changes or the player closes: a late answer is dropped. */
  const nextGeneration = useRef(0);
  const nextDismissed = useRef<string | null>(null);
  const nextTransitioned = useRef<string | null>(null);
  const suppressCreditAfterSeek = useRef(false);
  const [nextCountdown, setNextCountdown] = useState<{
    remaining: number;
    duration: number;
    /** The viewer stopped the countdown: the next episode plays only when they choose it. */
    cancelled?: true;
  } | null>(null);
  const nextCancelled = useRef(false);
  const cancelNextCountdown = useCallback(() => {
    nextCancelled.current = true;
    // Kept here, not in the prompt: the prompt is drawn again when the player changes engine.
    setNextCountdown(current => current && { ...current, cancelled: true });
  }, []);
  /** Seconds before the credits are skipped to the scene after them; null while not offered. */
  const [skipCountdown, setSkipCountdown] = useState<number | null>(null);
  const skipDismissed = useRef(false);
  const [inIntro, setInIntro] = useState(false);
  const nextEpisodeKey = nextEpisodeKeyOf(nextEpisode);
  const nextEpisodeRef = useRef(nextEpisode);
  nextEpisodeRef.current = nextEpisode;
  const nextEpisodeKeyRef = useRef(nextEpisodeKey);
  nextEpisodeKeyRef.current = nextEpisodeKey;
  const playableRef = useRef(playable);
  playableRef.current = playable;
  const audioLanguageRef = useRef(audioLanguage);
  audioLanguageRef.current = audioLanguage;

  const prepareNextEpisode = useCallback(
    (retry = false): Promise<void> => {
      const target = nextEpisodeRef.current;
      const key = nextEpisodeKeyRef.current;
      if (!target || !key) return Promise.resolve();
      const generation = nextGeneration.current;
      if (prefetchedNextRef.current) return Promise.resolve();
      // A request for an earlier next episode, or made in an earlier playback, does not stand in
      const inFlight = nextRequestInFlight.current;
      if (inFlight?.key === key && inFlight.generation === generation) return inFlight.promise;
      if (retry) {
        // Every timeupdate past the point lands here: one retry, not one per tick.
        if (nextRetried.current === key) return Promise.resolve();
        nextRetried.current = key;
      }
      // Another show's language preference may differ: only the same show's is known here.
      const current = playableRef.current;
      const sameShow =
        current.kind === 'episode' &&
        target.playable.kind === 'episode' &&
        current.showMediaId === target.playable.showMediaId;
      const audioLanguage = sameShow ? audioLanguageRef.current : undefined;
      const request = createNextSession({
        playable: target.playable,
        deferDownload: true,
        preferences: playbackPreferences(avplay, audioLanguage),
      })
        .unwrap()
        .then(result => {
          // Another next episode, or another playback, which asks for its own
          if (nextEpisodeKeyRef.current !== key || nextGeneration.current !== generation) return;
          prefetchedNextRef.current = result;
        })
        .catch(() => {
          // A missing next source is retried once, when playback is far enough along.
        })
        .finally(() => {
          if (nextRequestInFlight.current?.promise === request) nextRequestInFlight.current = null;
        });
      nextRequestInFlight.current = { key, generation, promise: request };
      return request;
    },
    [avplay, createNextSession]
  );

  const playNextEpisode = useCallback(() => {
    if (!nextEpisodeKey || nextTransitioned.current === nextEpisodeKey) return;
    nextTransitioned.current = nextEpisodeKey;
    setNextCountdown(null);
    // Skipping the credits still finishes this episode; onEnded may never fire.
    completeOnce();
    onPlayNext();
  }, [nextEpisodeKey, onPlayNext, completeOnce]);

  const updateNextCountdown = useCallback(() => {
    const video = videoRef.current;
    if (
      !video ||
      !session ||
      !nextEpisodeKey ||
      !prefetchedNextRef.current ||
      session?.episodeMatchKind === 'combined' ||
      nextDismissed.current === nextEpisodeKey ||
      nextTransitioned.current === nextEpisodeKey
    ) {
      setNextCountdown(null);
      return;
    }
    const duration =
      session.delivery?.durationSeconds ?? (Number.isFinite(video.duration) ? video.duration : 0);
    if (!Number.isFinite(duration) || duration <= 0) {
      setNextCountdown(null);
      return;
    }
    const creditsStart = session.delivery?.creditsStartSeconds;
    const hasCreditsMarker =
      !suppressCreditAfterSeek.current &&
      creditsStart !== undefined &&
      session.delivery?.creditsEndSeconds === undefined &&
      Number.isFinite(creditsStart) &&
      creditsStart > 0 &&
      creditsStart < duration;
    let start: number;
    let end: number;
    if (hasCreditsMarker) {
      start = creditsStart!;
      end = start + 5;
    } else {
      // With a scene after the credits, the countdown waits for it instead of covering the credits.
      const creditsEnd = session.delivery?.creditsEndSeconds;
      start = Math.max(
        duration <= 90 ? 0 : duration - 90,
        creditsEnd !== undefined && Number.isFinite(creditsEnd) && creditsEnd < duration
          ? creditsEnd
          : 0
      );
      end = duration;
    }
    if (video.currentTime < start) {
      nextCancelled.current = false;
      setNextCountdown(null);
      return;
    }
    if (nextCancelled.current) return;
    const remaining = end - video.currentTime;
    if (remaining <= 0) playNextEpisode();
    else setNextCountdown({ remaining, duration: end - start });
  }, [nextEpisodeKey, playNextEpisode, session, videoRef]);

  useEffect(() => () => void nextGeneration.current++, []);

  useEffect(() => {
    nextGeneration.current++;
    prefetchedNextRef.current = null;
    nextRetried.current = null;
    nextDismissed.current = null;
    nextCancelled.current = false;
    nextTransitioned.current = null;
    suppressCreditAfterSeek.current = false;
    setNextCountdown(null);
    skipDismissed.current = false;
    setSkipCountdown(null);
    setInIntro(false);
  }, [playable, nextEpisodeKey]);

  useEffect(() => {
    if (session?.streamingKey && nextEpisodeKey) void prepareNextEpisode();
  }, [session?.streamingKey, nextEpisodeKey, prepareNextEpisode]);

  const skipCredits = useCallback(() => {
    const creditsEnd = session?.delivery?.creditsEndSeconds;
    setSkipCountdown(null);
    if (creditsEnd === undefined) return;
    skipDismissed.current = true;
    seekTo(creditsEnd);
  }, [seekTo, session]);

  const skipIntro = useCallback(() => {
    const introEnd = session?.delivery?.introEndSeconds;
    setInIntro(false);
    if (introEnd !== undefined) seekTo(introEnd);
  }, [seekTo, session]);

  /** Show "Skip intro" while the opening plays. */
  const updateIntroSkip = useCallback(() => {
    const video = videoRef.current;
    const start = session?.delivery?.introStartSeconds;
    const end = session?.delivery?.introEndSeconds;
    setInIntro(
      !!video &&
        start !== undefined &&
        end !== undefined &&
        video.currentTime >= start &&
        // The last second is not worth a skip.
        video.currentTime < end - 1
    );
  }, [session, videoRef]);

  /** Offer to skip credits that a scene follows, and skip them after a short countdown. */
  const updateCreditsSkip = useCallback(() => {
    const video = videoRef.current;
    const creditsStart = session?.delivery?.creditsStartSeconds;
    const creditsEnd = session?.delivery?.creditsEndSeconds;
    if (
      !video ||
      creditsStart === undefined ||
      creditsEnd === undefined ||
      skipDismissed.current ||
      suppressCreditAfterSeek.current ||
      video.currentTime < creditsStart ||
      video.currentTime >= creditsEnd
    ) {
      setSkipCountdown(null);
      return;
    }
    const remaining = 5 - (video.currentTime - creditsStart);
    if (remaining <= 0) skipCredits();
    else setSkipCountdown(Math.ceil(remaining));
  }, [session, skipCredits, videoRef]);

  return {
    inIntro,
    skipCountdown,
    nextCountdown,
    cancelNextCountdown,
    skipIntro,
    skipCredits,
    /** Keep watching the credits: the skip is not offered again until a seek before them. */
    watchCredits() {
      skipDismissed.current = true;
      setSkipCountdown(null);
    },
    playNextEpisode,
    /** Stay on this episode: the next one is not offered again for it. */
    stay() {
      nextDismissed.current = nextEpisodeKey;
      setNextCountdown(null);
    },
    updateNextCountdown,
    /** Re-evaluate every prompt against the playhead. */
    updatePrompts() {
      updateNextCountdown();
      updateCreditsSkip();
      updateIntroSkip();
    },
    /** A seek into the credits keeps the countdowns away; one before them offers the skip again. */
    handleSeeked(currentTime: number) {
      const creditsStart = session?.delivery?.creditsStartSeconds;
      suppressCreditAfterSeek.current = creditsStart !== undefined && currentTime >= creditsStart;
      if (creditsStart !== undefined && currentTime < creditsStart) skipDismissed.current = false;
    },
    /** Past 40% of the episode, a next session that could not be prepared is asked for again. */
    handleTimeUpdate(media: PlayerMedia) {
      const duration = session?.delivery?.durationSeconds ?? media.duration;
      if (
        nextEpisode &&
        !prefetchedNextRef.current &&
        Number.isFinite(duration) &&
        duration > 0 &&
        media.currentTime / duration >= NEXT_RETRY_AT_FRACTION
      )
        void prepareNextEpisode(true);
    },
  };
}
