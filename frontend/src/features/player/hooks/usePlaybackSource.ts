import { useCreateSessionMutation } from '@features/player/api/playback.api';
import {
  describePlaybackFailure,
  isUnavailablePlaybackFailure,
  type PlaybackStatus,
} from '@features/player/lib/playback-copy';
import { backendUrl, playbackPreferences } from '@features/player/lib/playback-request';
import type {
  CreatePlaybackSessionResponse,
  PlayableRef,
  PlaybackDelivery,
} from '@miauwatch/backend';
import { t } from '@shared/i18n';
import {
  realtimeActions,
  selectPlaybackAudioFound,
  selectPlaybackDelivered,
  selectPlaybackDelivery,
  selectPlaybackPieces,
  selectPlaybackStage,
  selectPlaybackTransfer,
  selectServerNetworkStatus,
  selectSourceAttempt,
} from '@store/slices/realtime';
import type { AppDispatch } from '@store/store';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

/**
 * What the rest of the player does as the session request moves along. Read when the request
 * effect runs, so the handlers can come from hooks that are called after this one; they are
 * expected to keep their identity, like the state setters and refs they replace.
 */
export interface PlaybackSessionHandlers {
  /** A session request starts for the current target. */
  onRequestStart(): void;
  /**
   * The current target's session arrived, on a source that has not failed here; with the audio
   * track the viewer chose the source for (another release's synced track), when they did.
   */
  onSessionCreated(session: CreatePlaybackSessionResponse, audioTrackIndex?: number): void;
  /** The target is being left: returns what to run if that turns out to be a real change. */
  onTargetLeave(target: PlayableRef): (() => void) | null;
}

const noHandlers: PlaybackSessionHandlers = {
  onRequestStart: () => undefined,
  onSessionCreated: () => undefined,
  onTargetLeave: () => null,
};

interface PlaybackSourceOptions {
  playable: PlayableRef;
  title: string;
  /** The player decodes through Samsung's AVPlay. */
  avplay: boolean;
  /**
   * The subtitle preferences key of this target (it follows the signed-in user). It
   * does not start a new session; the current one follows it through `sessionSubtitleKey`.
   */
  subtitleKey: string;
  /** The profile's audio language for this title (ISO 639-1); the device's when absent. */
  audioLanguage?: string;
  /**
   * False while `audioLanguage` can't be known yet (the title's details, which say its original
   * language, are loading): the first session waits rather than ask for the wrong audio.
   */
  audioLanguageKnown?: boolean;
}

/**
 * Playing this long proves a source works here: a later stream error reloads it once before
 * moving on, since a stall that outlasts the player's patience is not a source that cannot play.
 */
export const PROVEN_SOURCE_SECONDS = 30;
/** Playhead steps longer than this are seeks, not playback. */
const MAX_PLAY_STEP_SECONDS = 2;

/**
 * Create the playback session for a target and walk its sources: a source whose stream fails
 * is reported to the backend through `avoidSourceIds`, so the next session brings the next
 * candidate; a repeat, or nothing left to try, ends in an error that offers a retry.
 */
export function usePlaybackSource({
  playable,
  title,
  avplay,
  subtitleKey,
  audioLanguage,
  audioLanguageKnown = true,
}: PlaybackSourceOptions) {
  const dispatch = useDispatch<AppDispatch>();
  const [createSession, sessionRequest] = useCreateSessionMutation();
  const resetSessionRequestRef = useRef(sessionRequest.reset);
  resetSessionRequestRef.current = sessionRequest.reset;
  const resetSessionRequest = useCallback(() => resetSessionRequestRef.current(), []);
  const createdSession = sessionRequest.data ?? null;
  // Streams start before the file is probed; the probe's delivery arrives over realtime.
  const deliveryUpdate = useSelector(selectPlaybackDelivery(createdSession?.playbackId));
  const downloadedRanges = useSelector(selectPlaybackPieces(createdSession?.playbackId));
  const transfer = useSelector(selectPlaybackTransfer(createdSession?.playbackId));
  const streamStage = useSelector(selectPlaybackStage(createdSession?.playbackId));
  const audioFound = useSelector(selectPlaybackAudioFound(createdSession?.playbackId));
  // Only a delivery changes the session: a `recreate` must not restart what is playing, nor undo
  // the delivery that came before it.
  const deliveredUpdate =
    useSelector(selectPlaybackDelivered(createdSession?.playbackId)) ?? undefined;
  const session = useMemo(
    () =>
      createdSession && deliveredUpdate
        ? {
            ...createdSession,
            delivery: deliveredUpdate.delivery,
            streamUrl: backendUrl(deliveredUpdate.streamUrl),
            deliveryPending: false,
          }
        : createdSession && { ...createdSession, streamUrl: backendUrl(createdSession.streamUrl) },
    [createdSession, deliveredUpdate]
  );
  /** The probe ended without a delivery: the direct stream is all there will be. */
  const probeGaveUp = deliveryUpdate?.type === 'unprobed';
  /**
   * The direct stream failed before the probe said how this file must be delivered, and whether
   * the server's connection was down then (a failure it explains rules out no source, even if the
   * connection is back by the time the probe answers).
   */
  const directFailedWhilePending = useRef<{ networkDown: boolean } | null>(null);
  /**
   * Sources whose stream failed for this playable. The backend rules out fakes and stalled
   * swarms, so each new session normally brings the next candidate; a repeat ends the walk.
   */
  const failedSources = useRef<{ key: string; ids: Set<number> }>({ key: '', ids: new Set() });
  /**
   * The source the viewer chose for this playable (one in another language) and the audio it is
   * chosen for: the sessions that follow play it, until it fails or the viewer retries.
   */
  const chosenSource = useRef<{
    key: string;
    /**
     * Undefined once the chosen source stopped delivering data: sessions then ask for the chosen
     * audio language alone, and the server plays its best source in it.
     */
    sourceId: number | undefined;
    audioLanguage: string;
    /** The track it is chosen for, when not just its audio language (a synced track). */
    audioTrackIndex?: number;
    /** The source playing when it was chosen: played again should the chosen one be refused. */
    previousSourceId?: number;
  } | null>(null);
  /** A proven source whose stream failed: the next session reloads it, once. */
  const reloadSource = useRef<{ key: string; sourceId: number } | null>(null);
  /** Seconds the current session has played; a new session starts the count over. */
  const played = useRef<{ playbackId: string | null; lastTime: number | null; seconds: number }>({
    playbackId: null,
    lastTime: null,
    seconds: 0,
  });
  const pushedAttempt = useSelector(selectSourceAttempt(playable));
  /** Null until the server says whether it can reach peers. */
  const networkProtected = useSelector(selectServerNetworkStatus);
  const networkProtectedRef = useRef(networkProtected);
  networkProtectedRef.current = networkProtected;
  /** Playback stopped because the server's connection was down: it starts again once it's back. */
  const waitingForNetwork = useRef(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * The audio language of a source the viewer chose that could not play: the player went back to
   * the source it was playing. Null once dismissed or another source is chosen.
   */
  const [rejectedChoice, setRejectedChoice] = useState<{ key: string; language: string } | null>(
    null
  );
  const [status, setStatus] = useState<PlaybackStatus>('checking');
  const [attempt, setAttempt] = useState(0);
  const previous = useRef<{ key: string; playbackId: string } | null>(null);
  const requestId = useRef(0);
  const sessionInFlight = useRef<{
    key: string;
    promise: Promise<CreatePlaybackSessionResponse>;
  } | null>(null);
  /** The subtitle key of the current session; null while it is being requested. */
  const sessionSubtitleKey = useRef<string | null>(null);
  const [subtitleKeyVersion, setSubtitleKeyVersion] = useState(0);
  const handlers = useRef<PlaybackSessionHandlers>(noHandlers);
  // Read when a session settles, not dependencies of the session effect: a new title or subtitle
  // key must not rerun the request lifecycle (status, progress and audio resets) on a live session.
  const titleRef = useRef(title);
  titleRef.current = title;
  const subtitleKeyRef = useRef(subtitleKey);
  subtitleKeyRef.current = subtitleKey;
  // Read when a session is requested; a later change applies to the next one
  const audioLanguageRef = useRef(audioLanguage);
  audioLanguageRef.current = audioLanguage;

  useEffect(() => {
    if (sessionSubtitleKey.current !== null) sessionSubtitleKey.current = subtitleKey;
  }, [subtitleKey]);

  /**
   * The session shown while its replacement is requested, so a switch keeps playing (and keeps
   * its picture) instead of tearing the player down; dropped once the new one arrives.
   */
  const [heldSession, setHeldSession] = useState<typeof session>(null);
  /**
   * The playback whose picture stays on screen until the player releases it (`releasePicture`).
   */
  const [heldPlaybackId, setHeldPlaybackId] = useState<string | null>(null);
  /** The title the held session plays: another title shows none of it. */
  const [heldFor, setHeldFor] = useState<string | null>(null);
  const playableKey = JSON.stringify(playable);
  const holdsThisTitle = heldFor === playableKey;
  /**
   * The target whose audio language was known once: from then on its sessions don't wait, so
   * details reloading (or failing) later never restarts a session that is playing.
   */
  const [knownFor, setKnownFor] = useState<string | null>(null);
  if (audioLanguageKnown && knownFor !== playableKey) setKnownFor(playableKey);
  const canRequest = audioLanguageKnown || knownFor === playableKey;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const heldSessionRef = useRef(heldSession);
  heldSessionRef.current = holdsThisTitle ? heldSession : null;

  /**
   * Ask for a new session, for example when the backend says the current one must be recreated.
   * With `keepPicture`, the current session plays on until the new one arrives, and its picture
   * stays until `releasePicture`. With `sourceFailed` (the server says the current source stopped
   * delivering data), the new session avoids that source, also when the viewer chose it: a
   * chosen source gives way to the best one in its audio language, rather than being asked for
   * again and starving the same way.
   */
  const restartSession = useCallback(
    (keepPicture = false, { sourceFailed = false }: { sourceFailed?: boolean } = {}) => {
      const failedId = sourceFailed ? sessionRef.current?.source.id : undefined;
      if (failedId !== undefined) {
        if (failedSources.current.key !== playableKey)
          failedSources.current = { key: playableKey, ids: new Set() };
        failedSources.current.ids.add(failedId);
        const chosen = chosenSource.current;
        if (chosen?.key === playableKey && chosen.sourceId === failedId)
          chosenSource.current = { ...chosen, sourceId: undefined, audioTrackIndex: undefined };
        if (reloadSource.current?.sourceId === failedId) reloadSource.current = null;
      }
      if (keepPicture && sessionRef.current) {
        setHeldSession(sessionRef.current);
        setHeldPlaybackId(sessionRef.current.playbackId);
        setHeldFor(playableKey);
      }
      setAttempt(value => value + 1);
    },
    [playableKey]
  );

  /**
   * Play another source of this playable, with its audio in `audioLanguage` (on `audioTrackIndex`
   * when given: a synced track from another release): the current session plays on until the
   * new one arrives.
   */
  const chooseSource = useCallback(
    (sourceId: number, audioLanguage: string, audioTrackIndex?: number) => {
      // Picked on purpose: one that failed here before is tried again, not avoided
      if (failedSources.current.key === playableKey) failedSources.current.ids.delete(sourceId);
      chosenSource.current = {
        key: playableKey,
        sourceId,
        audioLanguage,
        ...(audioTrackIndex !== undefined ? { audioTrackIndex } : {}),
        previousSourceId: sessionRef.current?.source.id ?? heldSessionRef.current?.source.id,
      };
      setRejectedChoice(null);
      restartSession(true);
    },
    [playableKey, restartSession]
  );

  const releasePicture = useCallback(() => {
    setHeldPlaybackId(null);
    setHeldSession(null);
    setHeldFor(null);
  }, []);

  useEffect(() => {
    if (heldFor !== null && !holdsThisTitle) releasePicture();
  }, [heldFor, holdsThisTitle, releasePicture]);

  /**
   * Playback cannot go on: show the error and drop the session. A failure of a session held while
   * its replacement is requested only ends the hold: the replacement plays on its own.
   */
  const failPlayback = useCallback(
    (message: string) => {
      if (heldSessionRef.current && !sessionRef.current) {
        releasePicture();
        return;
      }
      setStatus('error');
      setError(message);
      resetSessionRequest();
    },
    [releasePicture, resetSessionRequest]
  );

  useEffect(() => {
    if (createdSession) setHeldSession(null);
  }, [createdSession]);

  useEffect(() => {
    if (status === 'error' || status === 'exhausted') releasePicture();
  }, [status, releasePicture]);

  /** Count playback from the playhead's moves (`timeupdate`), toward proving the source. */
  const notePlayhead = useCallback((time: number) => {
    const playbackId = sessionRef.current?.playbackId ?? null;
    const current = played.current;
    if (current.playbackId !== playbackId) {
      played.current = { playbackId, lastTime: time, seconds: 0 };
      return;
    }
    if (current.lastTime !== null) {
      const step = time - current.lastTime;
      if (step > 0 && step <= MAX_PLAY_STEP_SECONDS) current.seconds += step;
    }
    current.lastTime = time;
  }, []);

  /**
   * The connection is back after playback stopped for it: request again, keeping the viewer's
   * chosen source and the sources that failed here (none failed for the outage itself), unlike a
   * retry the viewer asks for.
   */
  const recoverFromNetwork = useCallback(() => {
    waitingForNetwork.current = false;
    setError(null);
    setStatus('checking');
    setAttempt(value => value + 1);
  }, []);

  /**
   * The current source's stream failed. `networkDown` says whether the connection was down when
   * it did (a deferred failure); otherwise it is read now.
   */
  const failSource = useCallback(
    (networkDown = networkProtectedRef.current !== true) => {
      if (networkDown) {
        // The outage isn't the source's fault: the request after it asks for the same source
        // again, rather than whatever ranks first by then.
        const sourceId = sessionRequest.data?.source.id;
        if (sourceId !== undefined)
          reloadSource.current = { key: JSON.stringify(playable), sourceId };
        // It failed during an outage that is already over: try the same source again at once
        if (networkProtectedRef.current === true) {
          recoverFromNetwork();
          return;
        }
        // While the server can't reach peers every source fails alike (only downloaded parts
        // play): moving on would rule out sources that work. Wait for the connection instead,
        // also before the server has said (it reports on connecting, and a true one retries).
        waitingForNetwork.current = true;
        resetSessionRequest();
        setStatus('error');
        setError(t('player.failure.serverOffline', { title }));
        return;
      }
      const key = JSON.stringify(playable);
      if (failedSources.current.key !== key) failedSources.current = { key, ids: new Set() };
      const sourceId = sessionRequest.data?.source.id;
      const proven =
        played.current.playbackId === sessionRequest.data?.playbackId &&
        played.current.seconds >= PROVEN_SOURCE_SECONDS;
      if (sourceId !== undefined && proven) {
        // It played: reload it where the viewer is. Failing again before it proves itself anew
        // moves on to another source.
        played.current = { playbackId: null, lastTime: null, seconds: 0 };
        reloadSource.current = { key, sourceId };
        restartSession(true);
        return;
      }
      // A chosen source that fails isn't asked for again
      if (chosenSource.current?.sourceId === sourceId) chosenSource.current = null;
      if (sourceId !== undefined && !failedSources.current.ids.has(sourceId)) {
        // The backend records a source that cannot play, so a new session picks the next one.
        failedSources.current.ids.add(sourceId);
        setAttempt(value => value + 1);
        return;
      }
      resetSessionRequest();
      setStatus('error');
      setError(t('player.failure.selectedSource', { title }));
    },
    [playable, recoverFromNetwork, resetSessionRequest, restartSession, sessionRequest.data, title]
  );

  /** The media element rejected the stream. */
  const handleMediaError = useCallback(() => {
    // The held session's stream failed: its replacement is still coming.
    if (heldSessionRef.current && !sessionRef.current) {
      releasePicture();
      return;
    }
    // The browser may reject an unprobed file whose audio needs transcoding;
    // the pending delivery decides whether that is a real failure. A probe that gave up
    // (`unprobed`) brings no delivery: nothing is pending any more.
    if (session?.deliveryPending && !probeGaveUp) {
      directFailedWhilePending.current = { networkDown: networkProtectedRef.current !== true };
      return;
    }
    failSource();
  }, [failSource, probeGaveUp, releasePicture, session?.deliveryPending]);

  /** The probe decided how the file is delivered: settle a direct-stream failure seen meanwhile. */
  const settlePendingFailure = useCallback(
    (mode: PlaybackDelivery['mode']) => {
      const failed = directFailedWhilePending.current;
      directFailedWhilePending.current = null;
      if (mode !== 'audio-transcode' && failed) failSource(failed.networkDown);
    },
    [failSource]
  );

  const dismissRejectedChoice = useCallback(() => setRejectedChoice(null), []);

  /** Start over from the first source, after a failure. */
  const retry = useCallback(() => {
    waitingForNetwork.current = false;
    setRejectedChoice(null);
    failedSources.current = { key: '', ids: new Set() };
    chosenSource.current = null;
    reloadSource.current = null;
    setError(null);
    setStatus('checking');
    setAttempt(value => value + 1);
  }, []);

  useEffect(() => {
    if (networkProtected === true && waitingForNetwork.current) recoverFromNetwork();
  }, [networkProtected, recoverFromNetwork]);

  useEffect(() => {
    waitingForNetwork.current = false;
    if (!canRequest) {
      // Another target's session (or its request) doesn't stay on while this one waits
      requestId.current += 1;
      sessionInFlight.current = null;
      resetSessionRequest();
      setStatus('checking');
      return;
    }
    const currentRequest = ++requestId.current;
    const { onRequestStart, onSessionCreated, onTargetLeave } = handlers.current;
    directFailedWhilePending.current = null;
    sessionSubtitleKey.current = null;
    const sessionKey = JSON.stringify([playable, attempt]);
    if (previous.current?.key !== playableKey) previous.current = null;
    if (sessionInFlight.current?.key !== sessionKey) {
      resetSessionRequest();
      dispatch(realtimeActions.sourceAttemptCleared(playable));
    }
    setError(null);
    setStatus('preparing');
    performance.mark?.('playback-request');
    onRequestStart();

    // Sources this player already failed to play: the backend cannot see a browser rejection.
    const avoidSourceIds =
      failedSources.current.key === JSON.stringify(playable) ? [...failedSources.current.ids] : [];
    const chosen =
      chosenSource.current?.key === JSON.stringify(playable) ? chosenSource.current : null;
    const reload =
      reloadSource.current?.key === JSON.stringify(playable) ? reloadSource.current : null;
    reloadSource.current = null;
    if (sessionInFlight.current?.key !== sessionKey)
      sessionInFlight.current = {
        key: sessionKey,
        promise: createSession({
          playable,
          ...(previous.current ? { previousPlaybackId: previous.current.playbackId } : {}),
          ...(avoidSourceIds.length ? { avoidSourceIds } : {}),
          ...(chosen?.sourceId !== undefined
            ? { sourceId: chosen.sourceId }
            : reload
              ? { sourceId: reload.sourceId }
              : {}),
          preferences: playbackPreferences(
            avplay,
            chosen?.audioLanguage ?? audioLanguageRef.current
          ),
        }).unwrap(),
      };
    void sessionInFlight.current.promise
      .then(result => {
        if (currentRequest !== requestId.current) return;
        previous.current = { key: playableKey, playbackId: result.playbackId };
        const failed = failedSources.current;
        if (failed.key === JSON.stringify(playable) && failed.ids.has(result.source.id)) {
          // Nothing new to try: the only sources left already failed here.
          resetSessionRequest();
          setStatus('error');
          setError(t('player.failure.allSources', { title: titleRef.current }));
          return;
        }
        // The server played another source in the chosen language instead (the chosen one
        // can't play here): later sessions ask for that one, rather than the chosen one again,
        // on its own track: the index chosen was the other file's.
        if (chosen && chosenSource.current === chosen && result.source.id !== chosen.sourceId)
          chosenSource.current = {
            ...chosen,
            sourceId: result.source.id,
            audioTrackIndex: undefined,
          };
        setStatus(result.preparation.state === 'warm' ? 'ready' : 'preparing');
        performance.mark?.('playback-session');
        onSessionCreated(
          result,
          chosen && chosen.sourceId === result.source.id ? chosen.audioTrackIndex : undefined
        );
        sessionSubtitleKey.current = subtitleKeyRef.current;
        // The session can render before this settles (its store update may flush first): the
        // version lets effects reading the key run again once it is set
        setSubtitleKeyVersion(version => version + 1);
      })
      .catch((reason: unknown) => {
        if (currentRequest !== requestId.current) return;
        // The source the viewer chose can't play here (a conversion the server can't make): go
        // back to the one playing before, rather than stop on an error.
        const previous = chosen?.previousSourceId;
        if (
          chosen &&
          chosenSource.current === chosen &&
          previous !== undefined &&
          previous !== chosen.sourceId
        ) {
          chosenSource.current = null;
          reloadSource.current = { key: JSON.stringify(playable), sourceId: previous };
          setRejectedChoice({ key: chosen.key, language: chosen.audioLanguage });
          setAttempt(value => value + 1);
          return;
        }
        if (isUnavailablePlaybackFailure(reason) && avoidSourceIds.length) {
          // Only sources that already failed here are left.
          setStatus('error');
          setError(t('player.failure.allSources', { title: titleRef.current }));
          return;
        }
        if (isUnavailablePlaybackFailure(reason)) {
          // No source exists, or every one proved fake: offer to notify once one is out.
          setStatus('exhausted');
          return;
        }
        setStatus('error');
        setError(describePlaybackFailure(reason, titleRef.current, playable.kind));
      });

    return () => {
      requestId.current += 1;
      const cleanupRequest = requestId.current;
      const leave = onTargetLeave(playable);
      queueMicrotask(() => {
        // StrictMode immediately sets up the same target again. A real target change
        // still runs the old target's leave (its progress save) before its refs are reused.
        if (
          leave &&
          (requestId.current === cleanupRequest || sessionInFlight.current?.key !== sessionKey)
        ) {
          leave();
        }
      });
    };
  }, [
    attempt,
    avplay,
    canRequest,
    createSession,
    playable,
    playableKey,
    resetSessionRequest,
    dispatch,
  ]);

  return {
    session: session ?? (holdsThisTitle ? heldSession : null),
    /** The previous session's picture is held on screen while the new one starts. */
    pictureHeld: holdsThisTitle && heldPlaybackId !== null,
    releasePicture,
    /** The session that replaces the one whose picture is held has arrived. */
    replacementReady:
      holdsThisTitle &&
      heldPlaybackId !== null &&
      !!createdSession &&
      createdSession.playbackId !== heldPlaybackId,
    deliveryUpdate,
    /** The audio language sessions are asked for: a chosen source's, else the viewer's. */
    sessionAudioLanguage:
      chosenSource.current?.key === playableKey
        ? chosenSource.current.audioLanguage
        : audioLanguage,
    /** Another source has audio in the viewer's language, which this session's lacks. */
    audioFound,
    /** The audio language of a chosen source that could not play; null when none. */
    rejectedChoice: rejectedChoice?.key === playableKey ? rejectedChoice.language : null,
    dismissRejectedChoice,
    downloadedRanges,
    /** How fast the playing source downloads and uploads; null until the server says. */
    transfer,
    /** The realtime source attempt, else the one the session was created with. */
    sourceAttempt: pushedAttempt ?? session?.sourceAttempt ?? null,
    /** Where the session's converted stream is while the player waits for it (a seek, say). */
    streamStage,
    status,
    setStatus,
    error,
    failPlayback,
    failSource,
    notePlayhead,
    restartSession,
    chooseSource,
    retry,
    handleMediaError,
    settlePendingFailure,
    sessionSubtitleKey,
    subtitleKeyVersion,
    /** Set by the player during render; read when the request effect runs. */
    handlers,
  };
}

export type PlaybackSource = ReturnType<typeof usePlaybackSource>;
