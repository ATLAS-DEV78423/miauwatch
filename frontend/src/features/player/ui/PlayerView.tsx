import { useRequestAvailabilityMutation } from '@features/notifications/api/notifications.api';
import { useReportOutOfSyncMutation } from '@features/player/api/playback.api';
import { useAudioDelivery } from '@features/player/hooks/useAudioDelivery';
import { useAudioSources } from '@features/player/hooks/useAudioSources';
import { useBetterVideoSwitch } from '@features/player/hooks/useBetterVideoSwitch';
import {
  resumePosition,
  usePlaybackProgress,
  useResumePoint,
} from '@features/player/hooks/usePlaybackProgress';
import { type NextEpisode, usePlaybackPrompts } from '@features/player/hooks/usePlaybackPrompts';
import { usePlaybackSource } from '@features/player/hooks/usePlaybackSource';
import { useSubtitleLanguage } from '@features/player/hooks/useSubtitleLanguage';
import { useSubtitles } from '@features/player/hooks/useSubtitles';
import { getAvplay, type PlayerMedia } from '@features/player/lib/avplay-media';
import { type LanguageChoice, storedLanguageChoice } from '@features/player/lib/language-choice';
import {
  isForeignAudio,
  languageOptions,
  preferredAudioLanguage,
  withTrackLanguages,
} from '@features/player/lib/language-options';
import { mediaSubtitleKey } from '@features/player/lib/media-subtitles';
import { languagePreferencesOf, titleLanguages } from '@features/profiles/lib/language-preferences';
import { useGetProgressQuery } from '@features/progress/api/progress.api';
import { reportPlayerEvent } from '@features/realtime/realtime.middleware';
import type { PlayableRef } from '@miauwatch/backend';
import { builtForTizen } from '@shared/config/constants';
import { Button } from '@shared/design-system';
import { useKeyboardNavigation } from '@shared/hooks/useKeyboardNavigation';
import { languageName, mediaLanguage } from '@shared/i18n';
import { useT } from '@shared/i18n';
import { FocusScope, NavigationProvider, useNavigation } from '@shared/navigation';
import { selectCurrentSessionId, selectCurrentUser } from '@store/slices/auth';
import { selectPlaybackBetterVideo } from '@store/slices/realtime';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';

import {
  getEpisodeLabel,
  getNoSourceMessage,
  getPlaybackStatusMessage,
  getSourceAttemptMessage,
  getStreamStageMessage,
} from '../lib/playback-copy';
import type { AudioTrack } from './AudioMenu';
import { AvplayVideo, type PlayerMediaEvents } from './AvplayVideo';
import { LanguageButtons } from './LanguageButtons';
import { PlayerControls, PlayerHeader, PlayerPrompt } from './PlayerControls';
import * as styles from './playerView.css';
import { PeerCounts, TransferRates } from './SourceStats';
import { SubtitleCaption } from './SubtitleCaption';
import { TvPrebuffer } from './TvPrebuffer';

import BellIcon from '~icons/mdi/bell-ring-outline';

/** How long a held picture waits for AVPlay to play before it goes anyway. */
const PICTURE_HOLD_LIMIT_MS = 15_000;

/** What the title's language buttons need to know about it; null while its details load. */
export interface PlayerTitleLanguage {
  originalLanguage: string | null;
  anime: boolean;
}

interface PlayerViewProps {
  playable: PlayableRef;
  title: string;
  titleLanguage: PlayerTitleLanguage | null;
  /**
   * The title's details are still loading (`titleLanguage` is null for now): the first session
   * waits for them, so it asks for the audio the profile wants for this title. False once they
   * failed to load: playback starts with the profile's languages alone.
   */
  titleLanguageLoading?: boolean;
  onBack: () => void;
  nextEpisode: NextEpisode | null;
  onPlayNext: () => void;
}

/** Nothing chosen yet: the profile's languages apply. */
const NO_CHOICE: LanguageChoice = {};

const NAV = { scope: 'player', retry: 'player-retry', notify: 'player-notify' } as const;

/**
 * Play a target: create its playback session (walking its sources on failure, with a retry),
 * deliver its audio, report and resume progress, draw subtitles, and offer intro/credits skips
 * and the next episode. Each concern lives in a hook under `features/player/hooks`. The player is
 * one navigation scope on the design system.
 */
export function PlayerView(props: PlayerViewProps) {
  return (
    <NavigationProvider>
      <PlayerScreen {...props} />
    </NavigationProvider>
  );
}

function PlayerScreen({
  playable,
  title,
  titleLanguage,
  titleLanguageLoading = false,
  onBack,
  nextEpisode,
  onPlayNext,
}: PlayerViewProps) {
  const t = useT();
  const currentUser = useSelector(selectCurrentUser);
  const sessionId = useSelector(selectCurrentSessionId);
  const [started, setStarted] = useState<string>();
  const languages = titleLanguages(
    languagePreferencesOf(currentUser),
    titleLanguage?.anime ?? false
  );
  const originalLanguage = titleLanguage?.originalLanguage ?? null;
  /** Samsung TVs play through AVPlay, which decodes far more than their browser does. */
  const [avplay] = useState(() => (builtForTizen ? getAvplay() : undefined));
  const videoRef = useRef<PlayerMedia | null>(null);
  /** The same element as `videoRef`, for effects that attach to it (the ASS renderer). */
  const [mediaElement, setMediaElement] = useState<PlayerMedia | null>(null);
  const setMedia = useCallback((media: PlayerMedia | null) => {
    videoRef.current = media;
    setMediaElement(media);
  }, []);
  /** The `<video>` element, which can stay on screen (paused) after AVPlay took over. */
  const videoElement = useRef<HTMLVideoElement | null>(null);
  const setVideoElement = useCallback(
    (element: HTMLVideoElement | null) => {
      if (element) {
        videoElement.current = element;
        setMedia(element);
        return;
      }
      const detached = videoElement.current;
      // A held picture going away must not drop the player that replaced it.
      if (videoRef.current === detached) setMedia(null);
      videoElement.current = null;
      // A held picture kept its converted stream attached: let the decoder go. The ref also
      // detaches while a Suspense boundary hides the player, with the element kept and its stream
      // playing on: only an element the commit removed from the page is emptied.
      queueMicrotask(() => {
        if (detached?.isConnected || !detached?.getAttribute('src')?.startsWith('blob:')) return;
        detached.removeAttribute('src');
        detached.load();
      });
    },
    [setMedia]
  );
  const subtitleStorageKey = mediaSubtitleKey(currentUser?.id, playable);

  // Call order matters: each hook's effects run in this order, and later ones rely on it
  // (the session request resets resume state before the direct stream resumes, and converted
  // audio starts before a delivery update reads the element's position).
  // The languages chosen for this playable (its show's latest choice, then what the viewer picks
  // here): reported with progress, so the next episode is prefetched and played in them.
  const progressList = useGetProgressQuery(undefined);
  const playableKey = JSON.stringify(playable);
  const [choice, setChoice] = useState<{
    key: string;
    /** The show the playable belongs to: its next episode carries the choice over. */
    show?: number;
    value: LanguageChoice;
    /** The saved choice was merged in (the progress list had loaded). */
    stored: boolean;
  } | null>(null);
  const show = playable.kind === 'episode' ? playable.showMediaId : undefined;
  if (choice?.key !== playableKey) {
    // The episode before it, in this player: what was chosen there is newer than the cached
    // list, which may not have its last report yet.
    const carried = show !== undefined && choice && choice.show === show ? choice.value : undefined;
    if (progressList.data || carried)
      setChoice({
        key: playableKey,
        show,
        value: {
          ...(progressList.data ? storedLanguageChoice(progressList.data.progress, playable) : {}),
          ...carried,
        },
        stored: !!progressList.data,
      });
  } else if (progressList.data && !choice.stored)
    // Chosen before the saved choice loaded: what was chosen here wins.
    setChoice({
      ...choice,
      value: { ...storedLanguageChoice(progressList.data.progress, playable), ...choice.value },
      stored: true,
    });
  const languageChoice = choice?.key === playableKey ? choice.value : NO_CHOICE;
  // Without the saved progress (it failed to load), the profile's languages apply.
  const choiceKnown = choice?.key === playableKey || !progressList.isLoading;
  const languageChoiceRef = useRef(languageChoice);
  languageChoiceRef.current = languageChoice;
  const choose = useCallback(
    (update: LanguageChoice) =>
      setChoice(current => {
        const same = current?.key === playableKey;
        return {
          key: playableKey,
          show,
          value: { ...(same ? current.value : {}), ...update },
          stored: same ? current.stored : false,
        };
      }),
    [playableKey, show]
  );
  const audioLanguage =
    languageChoice.audioLanguage ?? preferredAudioLanguage(languages, originalLanguage);
  const source = usePlaybackSource({
    playable,
    title,
    avplay: !!avplay,
    subtitleKey: subtitleStorageKey,
    audioLanguage,
    audioLanguageKnown: (titleLanguage !== null || !titleLanguageLoading) && choiceKnown,
  });
  const { session, status, error } = source;
  /** The playback whose offer of a source with the viewer's audio was turned down. */
  const [audioOfferDismissed, setAudioOfferDismissed] = useState<string | null>(null);
  const audioOffer =
    source.audioFound && session && audioOfferDismissed !== session.playbackId
      ? source.audioFound
      : null;
  const [requestAvailability, availabilityRequest] = useRequestAvailabilityMutation();
  const resume = useResumePoint(playable);
  const audio = useAudioDelivery({
    session,
    deliveryUpdate: source.deliveryUpdate,
    audioLanguage: source.sessionAudioLanguage,
    avplay: !!avplay,
    videoRef,
    resume,
    setStatus: source.setStatus,
    failPlayback: source.failPlayback,
    restartSession: source.restartSession,
    pictureHeld: source.pictureHeld,
    settlePendingFailure: source.settlePendingFailure,
  });
  const { audioDelivery, audioPreparing, playsInAvplay } = audio;
  const progress = usePlaybackProgress({
    playable,
    videoRef,
    audioPreparing,
    delivery: session?.delivery,
    audioDelivery,
    resume,
    streamingKey: session?.streamingKey,
    languageChoice: languageChoiceRef,
  });
  source.handlers.current = {
    onRequestStart: progress.resetForRequest,
    onSessionCreated: audio.resetForSession,
    onTargetLeave: progress.captureLeave,
  };
  // An untagged track is the original language when the file names no other track with it
  const audioTracks = withTrackLanguages(audio.audioTracks ?? [], originalLanguage);
  const subtitleLanguage =
    mediaLanguage(languages.subtitles) ?? mediaLanguage(navigator.language) ?? 'en';
  const foreignAudio = isForeignAudio(
    audioTracks,
    audio.audioTrackIndex ?? session?.delivery?.defaultAudioTrackIndex,
    subtitleLanguage
  );
  const subtitles = useSubtitles({
    session,
    storageKey: subtitleStorageKey,
    sessionStorageKey: source.sessionSubtitleKey,
    sessionKeyVersion: source.subtitleKeyVersion,
    videoRef,
    mediaElement,
    resumeRef: resume.resumeRef,
    playsInAvplay,
    audioSeek: audio.audioSeek,
    audioTrackIndex: audio.audioTrackIndex,
    preferredLanguage: languageChoice.subtitleLanguage ?? mediaLanguage(languages.subtitles),
    // The show's choice wins, subtitles turned off included (the title's own remembered track is
    // kept only when it agrees); then the profile's
    autoEnable:
      languageChoice.subtitleLanguage !== undefined
        ? languageChoice.subtitleLanguage !== null
        : languages.autoSubtitles || foreignAudio,
    showLanguage: languageChoice.subtitleLanguage,
  });
  const showLanguageSubtitles = useSubtitleLanguage(subtitles);
  /** Subtitles in a language, or none: the viewer's choice, kept for the show. */
  const showSubtitleLanguage = useCallback(
    (language: string | null) => {
      showLanguageSubtitles(language);
      choose({ subtitleLanguage: language });
    },
    [choose, showLanguageSubtitles]
  );
  const { select: selectSubtitleTrack, candidates: subtitleCandidates } = subtitles;
  const selectSubtitle = useCallback(
    (id: string | null) => {
      selectSubtitleTrack(id);
      const language =
        id === null
          ? null
          : mediaLanguage(subtitleCandidates.find(candidate => candidate.id === id)?.language);
      if (language !== undefined) choose({ subtitleLanguage: language });
    },
    [choose, selectSubtitleTrack, subtitleCandidates]
  );
  const { selectAudioTrack: selectFileAudioTrack } = audio;
  /** A track of this file: its language is the viewer's choice, kept for the show. */
  const selectAudioTrack = useCallback(
    (index: number) => {
      selectFileAudioTrack(index);
      const language = mediaLanguage(audioTracks.find(track => track.index === index)?.language);
      if (language && language !== 'und') choose({ audioLanguage: language });
    },
    [audioTracks, choose, selectFileAudioTrack]
  );
  const { chooseSource: playSource } = source;
  /** Another source, for its audio in `language`: the viewer's choice, kept for the show. */
  const chooseSource = useCallback(
    (sourceId: number, language: string) => {
      playSource(sourceId, language);
      const chosen = mediaLanguage(language);
      if (chosen) choose({ audioLanguage: chosen });
    },
    [choose, playSource]
  );
  const audioSources = useAudioSources(playable);
  const prompts = usePlaybackPrompts({
    playable,
    nextEpisode,
    session,
    avplay: !!avplay,
    audioLanguage,
    videoRef,
    seekTo: audio.seekTo,
    completeOnce: progress.completeOnce,
    onPlayNext,
  });
  const [reportOutOfSync] = useReportOutOfSyncMutation();
  /** A synced track heard out of sync: reported, and the release its audio comes from plays. */
  const reportSyncedTrack = useCallback(
    (track: AudioTrack) => {
      const language = mediaLanguage(track.language);
      if (!session || !track.syncedFrom || !language) return;
      void reportOutOfSync({
        playbackId: session.playbackId,
        fromSourceId: track.syncedFrom,
        language,
      });
      playSource(track.syncedFrom, language);
    },
    [playSource, reportOutOfSync, session]
  );
  /** A better picture from another source, with this source's audio synced onto it. */
  const betterVideo = useSelector(selectPlaybackBetterVideo(session?.playbackId));
  const switchingToBetterVideo = useBetterVideoSwitch(
    session?.playbackId ?? null,
    status === 'ready',
    betterVideo,
    prompts.skipCountdown !== null || prompts.nextCountdown !== null,
    playSource
  );

  // A switch from converted audio to AVPlay: the paused <video> keeps its last frame on top while
  // AVPlay prepares underneath from the same position. AVPlay's picture replaces it once it plays.
  const { pictureHeld, releasePicture } = source;
  /**
   * Whether the held playback was in the <video> (converted audio). Read as the hold starts,
   * while the session on screen is still the one held; null while nothing is held.
   */
  const [heldFromVideo, setHeldFromVideo] = useState<boolean | null>(null);
  if (pictureHeld && heldFromVideo === null) setHeldFromVideo(!(avplay && playsInAvplay));
  if (!pictureHeld && heldFromVideo !== null) setHeldFromVideo(null);
  const holdingPicture =
    pictureHeld && heldFromVideo === true && source.replacementReady && !!avplay && playsInAvplay;
  /**
   * A switch from one AVPlay stream to another: there is no <video> frame to hold, so the new
   * stream opens where the old one is, as the old one was (playing or paused), once per session.
   */
  const avplayHandoff = useRef<{ playbackId: string; start: number; autoplay: boolean } | null>(
    null
  );
  if (
    pictureHeld &&
    heldFromVideo === false &&
    source.replacementReady &&
    avplay &&
    playsInAvplay &&
    session &&
    avplayHandoff.current?.playbackId !== session.playbackId &&
    videoRef.current
  ) {
    const held = videoRef.current;
    avplayHandoff.current = {
      playbackId: session.playbackId,
      start: Number.isFinite(held.currentTime) ? Math.max(0, held.currentTime) : 0,
      autoplay: !held.paused,
    };
    // The saved progress lags the viewer: it must not move the new stream.
    resume.resumeApplied.current = true;
  }
  const handoff =
    session && avplayHandoff.current?.playbackId === session.playbackId
      ? avplayHandoff.current
      : null;
  /** The player a held picture's position was handed to, once. */
  const handedOverTo = useRef<PlayerMedia | null>(null);
  useEffect(() => {
    if (!pictureHeld) return;
    // The new session plays in the <video> again: nothing to hand over.
    if (source.replacementReady && !(avplay && playsInAvplay)) {
      releasePicture();
      return;
    }
    // AVPlay to AVPlay: the new stream opens where the old one was; no picture to keep.
    if (source.replacementReady && heldFromVideo === false) {
      releasePicture();
      return;
    }
    const media = mediaElement;
    if (!holdingPicture || !media || media === videoElement.current) return;
    if (handedOverTo.current !== media) {
      handedOverTo.current = media;
      resume.resumeApplied.current = true;
      media.currentTime = videoElement.current?.currentTime ?? media.currentTime;
    }
    media.addEventListener('playing', releasePicture);
    media.addEventListener('error', releasePicture);
    // Paused, the held picture stays until the viewer plays: AVPlay shows nothing before.
    const timer = media.autoplay ? window.setTimeout(releasePicture, PICTURE_HOLD_LIMIT_MS) : 0;
    return () => {
      media.removeEventListener('playing', releasePicture);
      media.removeEventListener('error', releasePicture);
      window.clearTimeout(timer);
    };
  }, [
    avplay,
    heldFromVideo,
    holdingPicture,
    mediaElement,
    pictureHeld,
    playsInAvplay,
    releasePicture,
    resume.resumeApplied,
    source.replacementReady,
  ]);

  // AVPlay opens a TV version still being built from near its newest segment: its playlist is
  // asked to start where playback will (the held picture, else the resume point), once per stream,
  // so it waits for the saved progress (null until then).
  const avplayStart = useRef<{
    streamUrl: string;
    src: string;
    start: number;
    autoplay: boolean;
  } | null>(null);
  const avplayOpen = (() => {
    if (!session || session.delivery?.mode !== 'remux')
      return {
        src: session?.streamUrl ?? '',
        // Leaving converted audio for a track AVPlay decodes: it opens where the audio was.
        start: handoff?.start ?? audio.avplayReturn?.start,
        autoplay: handoff?.autoplay ?? audio.avplayReturn?.autoplay ?? true,
      };
    if (avplayStart.current?.streamUrl === session.streamUrl) return avplayStart.current;
    const holding = pictureHeld && !!videoElement.current;
    if (!holding && !resume.progressSettled) return null;
    const saved = resume.resumeRef.current;
    const duration = session.delivery.durationSeconds;
    const start = handoff
      ? handoff.start
      : holding && videoElement.current
        ? videoElement.current.currentTime
        : saved && saved.state !== 'completed' && saved.positionSeconds > 5 && duration > 0
          ? resumePosition(saved, duration)
          : 0;
    const src = `${session.streamUrl}?start=${Math.floor(start)}`;
    // A viewer who paused before the handoff finds it paused after.
    const autoplay = handoff ? handoff.autoplay : !(holding && videoElement.current?.paused);
    avplayStart.current = { streamUrl: session.streamUrl, src, start, autoplay };
    return avplayStart.current;
  })();

  useEffect(() => {
    document.body.dataset['miauwatchPlayer'] = 'true';
    return () => {
      delete document.body.dataset['miauwatchPlayer'];
    };
  }, []);

  const mediaEvents: Required<PlayerMediaEvents> = {
    onLoadedMetadata: (event: { currentTarget: PlayerMedia }) => {
      progress.handleLoadedMetadata(event.currentTarget);
    },
    onSeeked: (event: { currentTarget: PlayerMedia }) => {
      if (audioPreparing.current) return;
      prompts.handleSeeked(event.currentTarget.currentTime);
      subtitles.followPlayhead(event.currentTarget.currentTime);
      prompts.updatePrompts();
    },
    onTimeUpdate: (event: { currentTarget: PlayerMedia }) => {
      if (audioPreparing.current) return;
      source.notePlayhead(event.currentTarget.currentTime);
      prompts.handleTimeUpdate(event.currentTarget);
      subtitles.followPlayhead(event.currentTarget.currentTime);
      progress.readProgressSnapshot();
      prompts.updatePrompts();
    },
    onCanPlay: () => {
      if (!audioPreparing.current) source.setStatus('ready');
    },
    onPlaying: () => {
      if (!audioPreparing.current) {
        source.setStatus('ready');
        if (avplay && session) setStarted(session.playbackId);
        progress.handlePlaying();
      }
    },
    onPause: () => progress.handlePause(),
    onEnded: () => {
      progress.handleEnded();
      prompts.updateNextCountdown();
    },
    onError: (event: { currentTarget: PlayerMedia }) => {
      reportMediaError(source.session?.playbackId, event.currentTarget);
      source.handleMediaError();
    },
  };

  const navigation = useNavigation();
  // Back leaves the player, after whatever is open inside it (the subtitle panel) took it. An
  // element scope, so it wins over page-wide handlers of the screens underneath.
  const keyboardRef = useKeyboardNavigation({
    onBack: () => {
      onBack();
      return true;
    },
  });
  /** The player element: the subtitle panel is drawn over it, in full screen too. */
  const [page, setPage] = useState<HTMLElement | null>(null);
  const pageRef = useCallback(
    (element: HTMLElement | null) => {
      keyboardRef(element);
      setPage(element);
    },
    [keyboardRef]
  );
  // A failure's action takes the focus, in the commit that shows it
  const notifyShown = status === 'exhausted' && !availabilityRequest.isSuccess;
  useLayoutEffect(() => {
    if (error) navigation.focus(NAV.retry);
    else if (notifyShown) navigation.focus(NAV.notify);
    // The store's focus is stable
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error, notifyShown]);

  const { sourceAttempt, streamStage } = source;
  // Sources are tried only while a session is being created: once one plays, a wait (a seek, a
  // track switch) is its stream restarting, and the backend says where that stands.
  const statusMessage = switchingToBetterVideo
    ? t('player.switchingToBetterVideo')
    : !session && sourceAttempt && (status === 'checking' || status === 'preparing')
      ? getSourceAttemptMessage(sourceAttempt, title)
      : session && status === 'preparing' && streamStage && streamStage !== 'ready'
        ? getStreamStageMessage(streamStage, title)
        : getPlaybackStatusMessage(status, title);
  const selectedSubtitle = subtitles.selected;
  const languageChoices = languageOptions({
    tracks: audioTracks,
    preferences: languages,
    originalLanguage,
    deviceLanguage: navigator.language,
  });

  return (
    <main ref={pageRef} className={styles.page} aria-label={t('player.label')}>
      {avplay &&
        window.webapis?.avplaystore &&
        sessionId &&
        session &&
        started === session.playbackId &&
        session.episodeMatchKind !== 'combined' &&
        nextEpisode && (
          <TvPrebuffer
            from={playable}
            session={sessionId}
            playable={nextEpisode.playable}
            audioLanguage={audioLanguage}
          />
        )}
      <FocusScope id={NAV.scope}>
        {!session && <PlayerHeader onBack={onBack} />}
        {session ? (
          <>
            {avplay && playsInAvplay && avplayOpen && (
              <AvplayVideo
                avplay={avplay}
                mediaRef={setMedia}
                src={avplayOpen.src}
                startSeconds={avplayOpen.start}
                durationSeconds={session.delivery?.durationSeconds}
                aria-label={title}
                autoPlay={avplayOpen.autoplay}
                subtitleCues={selectedSubtitle ? subtitles.avplayCues : []}
                subtitleOffset={subtitles.offset}
                subtitleRaise={subtitles.controlsInset}
                subtitleFontFamily={subtitles.fontFamily}
                {...mediaEvents}
              />
            )}
            {(!(avplay && playsInAvplay) || holdingPicture) && (
              <video
                ref={setVideoElement}
                className={styles.video}
                data-held={holdingPicture || undefined}
                src={audioDelivery || holdingPicture ? undefined : session.streamUrl}
                // The TV app's backend is cross-origin, and subtitle tracks only load across origins with CORS
                crossOrigin={builtForTizen ? 'anonymous' : undefined}
                aria-label={title}
                autoPlay={!audioDelivery && !holdingPicture}
                playsInline
                {...(holdingPicture ? {} : mediaEvents)}
              />
            )}
            {!playsInAvplay && selectedSubtitle && subtitles.nativeCaption && (
              <SubtitleCaption
                text={subtitles.nativeCaption}
                raise={subtitles.controlsInset}
                fontFamily={subtitles.fontFamily}
                data-testid="subtitle-caption"
              />
            )}
            <PlayerControls
              // The controls listen to one media element; a switch to converted audio replaces it
              key={playsInAvplay ? 'avplay' : 'video'}
              onSkipIntro={prompts.inIntro ? prompts.skipIntro : undefined}
              nextPrompt={
                prompts.skipCountdown === null && nextEpisode && prompts.nextCountdown
                  ? {
                      ...prompts.nextCountdown,
                      play: prompts.playNextEpisode,
                      stay: prompts.stay,
                      cancel: prompts.cancelNextCountdown,
                    }
                  : null
              }
              prompts={
                <>
                  {prompts.skipCountdown !== null && (
                    <PlayerPrompt label={t('player.credits')}>
                      <Button navId="player-skip-credits" onClick={prompts.skipCredits}>
                        {t('player.skipCredits', { seconds: prompts.skipCountdown })}
                      </Button>
                      <Button navId="player-watch-credits" onClick={prompts.watchCredits}>
                        {t('player.watchCredits')}
                      </Button>
                    </PlayerPrompt>
                  )}
                  {source.rejectedChoice &&
                    !audioOffer &&
                    prompts.skipCountdown === null &&
                    prompts.nextCountdown === null && (
                      <PlayerPrompt
                        label={t('player.audioUnavailable', {
                          language: languageName(source.rejectedChoice),
                        })}
                      >
                        <Button
                          navId="player-audio-unavailable-ok"
                          onClick={source.dismissRejectedChoice}
                        >
                          {t('player.audioUnavailableOk')}
                        </Button>
                      </PlayerPrompt>
                    )}
                  {audioOffer &&
                    session &&
                    prompts.skipCountdown === null &&
                    prompts.nextCountdown === null && (
                      <PlayerPrompt label={t('player.audioFound')}>
                        <Button
                          navId="player-switch-audio"
                          onClick={() => {
                            setAudioOfferDismissed(session.playbackId);
                            chooseSource(audioOffer.sourceId, audioOffer.language);
                          }}
                        >
                          {t('player.switchAudio', { language: languageName(audioOffer.language) })}
                        </Button>
                        <Button
                          navId="player-keep-audio"
                          onClick={() => setAudioOfferDismissed(session.playbackId)}
                        >
                          {t('player.keepAudio')}
                        </Button>
                      </PlayerPrompt>
                    )}
                </>
              }
              videoRef={videoRef}
              preparing={status !== 'ready' && !pictureHeld}
              title={title}
              onBack={onBack}
              nextEpisodeLabel={
                nextEpisode
                  ? nextEpisode.playable.kind === 'episode'
                    ? getEpisodeLabel(nextEpisode.playable, nextEpisode.title)
                    : nextEpisode.title
                  : undefined
              }
              // Unlike the prompt at the end, the header's button leaves this episode unfinished:
              // its progress stays where it was left
              onNextEpisode={nextEpisode ? onPlayNext : undefined}
              subtitleSearchPreferences={subtitles.searchPreferences}
              subtitleCues={subtitles.cues}
              subtitleCandidates={subtitles.candidates}
              subtitleConfigured={subtitles.configured}
              subtitleAvailable={subtitles.available}
              subtitleLoading={subtitles.loading}
              subtitleSearchingLanguage={subtitles.browsingLanguage}
              subtitleMessage={subtitles.message}
              selectedSubtitleId={subtitles.selectedId}
              subtitleOffset={subtitles.offset}
              onSearchSubtitles={subtitles.browse}
              onSelectSubtitle={selectSubtitle}
              onSubtitleOffsetChange={subtitles.changeOffset}
              subtitlePreferencesKey={currentUser?.id ?? null}
              subtitleDefaultLanguage={mediaLanguage(languages.subtitles)}
              overlayContainer={page}
              onControlsInsetChange={subtitles.setControlsInset}
              onHeaderInsetChange={subtitles.setHeaderInset}
              languageButtons={
                <LanguageButtons
                  options={languageChoices}
                  audioTrackIndex={audio.audioTrackIndex}
                  subtitleLanguage={selectedSubtitle?.language ?? null}
                  onChoose={option => {
                    selectAudioTrack(option.audioTrackIndex);
                    showSubtitleLanguage(option.subtitleLanguage);
                  }}
                />
              }
              downloadedRanges={source.downloadedRanges}
              sourceStats={
                // Off unless the profile turned it on in Preferences
                currentUser?.showSourceStats ? (
                  <>
                    <PeerCounts
                      seeders={source.transfer?.seeders}
                      leechers={source.transfer?.leechers}
                    />
                    {source.transfer && (
                      <span className={styles.transferRates}>
                        <TransferRates
                          download={source.transfer.downloadSpeed}
                          upload={source.transfer.uploadSpeed}
                        />
                      </span>
                    )}
                  </>
                ) : undefined
              }
              durationSeconds={audioDelivery?.durationSeconds}
              pendingPosition={audio.pendingPosition}
              audioTracks={audioTracks}
              selectedAudioTrackIndex={audio.audioTrackIndex}
              onSelectAudioTrack={selectAudioTrack}
              audioMenu={{
                // The tracks remembered per language belong to this file: the title (an
                // episode of a season pack has its own) from this source
                fileKey: `${subtitleStorageKey}:${session.source.id}`,
                originalLanguage,
                defaultLanguage: mediaLanguage(
                  preferredAudioLanguage(languages, originalLanguage) ?? navigator.language
                ),
                sources: audioSources.sources,
                sourcesFailed: audioSources.sourcesFailed,
                currentSourceId: session.source.id,
                playbackId: session.playbackId,
                searching: audioSources.searching,
                searchFailed: audioSources.searchFailed,
                onSearch: audioSources.searchLanguage,
                onPlaySource: chooseSource,
                onReportOutOfSync: reportSyncedTrack,
                onOpenChange: audioSources.onPanelOpenChange,
              }}
              onSeek={audioDelivery ? audio.seekConvertedAudio : undefined}
              thumbnailSource={session.streamUrl}
            />
            <p
              className={styles.videoStatus}
              data-ready={
                (!switchingToBetterVideo && (status === 'ready' || pictureHeld)) || undefined
              }
              role="status"
              aria-live="polite"
            >
              {statusMessage}
            </p>
          </>
        ) : (
          <div
            className={styles.message}
            role={error ? 'alert' : 'status'}
            aria-live={error ? 'assertive' : 'polite'}
          >
            <h1 className={styles.title}>{title}</h1>
            {status === 'exhausted' ? (
              <>
                <span>
                  {availabilityRequest.isSuccess
                    ? t('player.notifyPromised', { title })
                    : getNoSourceMessage(title)}
                </span>
                {!availabilityRequest.isSuccess && (
                  <Button
                    navId={NAV.notify}
                    icon={<BellIcon />}
                    loading={availabilityRequest.isLoading}
                    onClick={() => void requestAvailability(playable)}
                  >
                    {t('player.notifyMe')}
                  </Button>
                )}
                {availabilityRequest.isError && (
                  <span role="alert">{t('player.notifyFailed')}</span>
                )}
              </>
            ) : (
              <span>{error ?? statusMessage}</span>
            )}
            {error && (
              <Button navId={NAV.retry} onClick={source.retry}>
                {t('common.retry')}
              </Button>
            )}
          </div>
        )}
      </FocusScope>
    </main>
  );
}

/** Log what the player said about a stream it rejected, on the backend, to tell why it switched. */
function reportMediaError(playbackId: string | undefined, media: PlayerMedia): void {
  const detail =
    'errorDetail' in media
      ? (media.errorDetail as string | null)
      : media instanceof HTMLMediaElement && media.error
        ? `${media.error.code}: ${media.error.message}`
        : null;
  const at = Number.isFinite(media.currentTime) ? Math.max(0, media.currentTime) : 0;
  reportPlayerEvent({
    ...(playbackId ? { playbackId } : {}),
    kind: 'media-error',
    from: at,
    to: at,
    buffered: [],
    ...(detail ? { detail: detail.slice(0, 200) } : {}),
  });
}
