import { useSearchSubtitlesMutation } from '@features/player/api/playback.api';
import { assRendererSupported, useAssSubtitles } from '@features/player/lib/ass-subtitles';
import type { PlayerMedia } from '@features/player/lib/avplay-media';
import {
  type MediaSubtitles,
  readMediaSubtitles,
  saveMediaSubtitles,
} from '@features/player/lib/media-subtitles';
import { useSubtitleFont } from '@features/player/lib/subtitle-font';
import { mergeCues, parseVtt, type SubtitleCue } from '@features/player/lib/vtt';
import type { SubtitleTimingCue } from '@features/player/ui/SubtitleTiming';
import type { SubtitleCandidateDto } from '@miauwatch/backend';
import { API_CREDENTIALS, API_URL } from '@shared/config/constants';
import { mediaLanguage, t } from '@shared/i18n';
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type { ResumePoint } from './usePlaybackProgress';
import type { PlaybackSource } from './usePlaybackSource';
import { type SubtitleSearchOptions } from './useSubtitleLanguage';

/** The start of the minute holding `seconds`: embedded tracks are served a window at a time. */
function minuteWindow(seconds: number): number {
  return Math.floor(Math.max(0, seconds) / 60) * 60;
}

/** The cues are created from text already stripped of markup, so `text` is what is shown. */
function cueText(cue: TextTrackCue): string {
  return (cue as VTTCue).text ?? '';
}

const NO_CUES: SubtitleCue[] = [];

const isLocal = (candidate: SubtitleCandidateDto) =>
  candidate.provider === 'embedded' || candidate.provider === 'torrent';

/**
 * A search's tracks in place of the ones it answers for: the tracks at hand, and the language's
 * online ones when the search answered for them (`online`: OpenSubtitles answered). Online tracks
 * of other languages found earlier stay, and all of them after a search of the tracks at hand
 * only (one that may finish after a browse found online tracks).
 */
export function replaceLanguageCandidates(
  current: readonly SubtitleCandidateDto[],
  found: readonly SubtitleCandidateDto[],
  language: string,
  online = true
): SubtitleCandidateDto[] {
  const searched = mediaLanguage(language);
  const ids = new Set(found.map(candidate => candidate.id));
  const kept = current.filter(
    candidate =>
      !isLocal(candidate) &&
      (!online || mediaLanguage(candidate.language) !== searched) &&
      !ids.has(candidate.id)
  );
  return [...found, ...kept];
}

/** A search's tracks added to the ones already found, none of which is dropped. */
export function addCandidates(
  current: readonly SubtitleCandidateDto[],
  found: readonly SubtitleCandidateDto[]
): SubtitleCandidateDto[] {
  const ids = new Set(current.map(candidate => candidate.id));
  const added = found.filter(candidate => !ids.has(candidate.id));
  return added.length ? [...current, ...added] : (current as SubtitleCandidateDto[]);
}

/**
 * The one text track the player fills for a video element. Created once and reused: a media
 * element's script-created tracks cannot be removed, only emptied.
 */
const videoTextTracks = new WeakMap<HTMLVideoElement, TextTrack>();
function videoTextTrack(video: HTMLVideoElement): TextTrack | null {
  const existing = videoTextTracks.get(video);
  if (existing) return existing;
  if (typeof video.addTextTrack !== 'function' || typeof VTTCue === 'undefined') return null;
  const track = video.addTextTrack('subtitles');
  track.mode = 'disabled';
  videoTextTracks.set(video, track);
  return track;
}

function clearTextTrack(track: TextTrack) {
  // `cues` is null while a track is disabled
  track.mode = 'hidden';
  for (const cue of Array.from(track.cues ?? [])) track.removeCue(cue);
}

interface SubtitlesOptions {
  session: PlaybackSource['session'];
  /** Where this user's subtitle choice for this target is remembered. */
  storageKey: string;
  /** The storage key the current session was created for; null while one is requested. */
  sessionStorageKey: RefObject<string | null>;
  /** Changes when `sessionStorageKey` is set for a new session, which may render first. */
  sessionKeyVersion?: number;
  videoRef: RefObject<PlayerMedia | null>;
  /** The same element as `videoRef`, for the styled (ASS) renderer that attaches to it. */
  mediaElement: PlayerMedia | null;
  resumeRef: ResumePoint['resumeRef'];
  /** AVPlay has no `<track>`: the cues are fetched and drawn over it instead. */
  playsInAvplay: boolean;
  /** A converted-audio restart or track switch, after which the track is set up again. */
  audioSeek: unknown;
  audioTrackIndex: number | undefined;
  /** The profile's subtitle language for this title (ISO 639-1); the device's when absent. */
  preferredLanguage?: string;
  /** Turn a track in `preferredLanguage` on when nothing is remembered for the title. */
  autoEnable?: boolean;
  /**
   * The subtitle language the viewer chose for the show (null: turned off), undefined while they
   * chose none. It wins over the title's own remembered choice, which is restored (its file and
   * offset) only when it agrees.
   */
  showLanguage?: string | null;
}

/** Whether a title's remembered subtitles agree with the show's choice (null: turned off). */
const agreesWith = (remembered: MediaSubtitles, showLanguage: string | null | undefined) =>
  showLanguage === undefined ||
  (showLanguage === null
    ? remembered.selectedFileId === null
    : remembered.selectedFileId !== null &&
      mediaLanguage(remembered.language) === mediaLanguage(showLanguage));

/**
 * Subtitle search, choice and timing for the current session: restores the remembered choice
 * (or searches in the profile's subtitle language, turning a track on when the profile asks for
 * automatic subtitles), loads the chosen track as WebVTT, as styled
 * ASS, or as cues for AVPlay, and keeps the remembered choice and offset up to date.
 */
export function useSubtitles({
  session,
  storageKey,
  sessionStorageKey,
  sessionKeyVersion,
  videoRef,
  mediaElement,
  resumeRef,
  playsInAvplay,
  audioSeek,
  audioTrackIndex,
  preferredLanguage,
  autoEnable = false,
  showLanguage,
}: SubtitlesOptions) {
  const [searchSubtitles] = useSearchSubtitlesMutation();
  const rememberedSubtitles = useRef<MediaSubtitles | null>(readMediaSubtitles(storageKey));
  const [searchPreferences, setSearchPreferences] = useState<{ language: string } | undefined>();
  const [candidates, setCandidates] = useState<SubtitleCandidateDto[]>([]);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  /** The language looked up online without changing what shows (the panel's search). */
  const [browsingLanguage, setBrowsingLanguage] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [subtitleWindow, setSubtitleWindow] = useState(0);
  const [cues, setCues] = useState<SubtitleTimingCue[]>([]);
  /** The native track's current line, drawn by `SubtitleCaption` rather than the browser. */
  const [nativeCaption, setNativeCaption] = useState('');
  /** Pixels the open player controls cover at the bottom; captions sit above them. */
  const [controlsInset, setControlsInset] = useState(0);
  /** Pixels the open header covers at the top; styled subtitles are drawn below it. */
  const [headerInset, setHeaderInset] = useState(0);
  const insets = useMemo(
    () => ({ top: headerInset, bottom: controlsInset }),
    [headerInset, controlsInset]
  );
  /** The video element's track the cues are added to; null for AVPlay, which draws them itself. */
  const [textTrack, setTextTrack] = useState<TextTrack | null>(null);
  // Added once the render is committed: a render React drops leaves the video untouched
  useLayoutEffect(() => {
    setTextTrack(
      mediaElement instanceof HTMLVideoElement && !playsInAvplay
        ? videoTextTrack(mediaElement)
        : null
    );
  }, [mediaElement, playsInAvplay]);
  const textTrackRef = useRef<TextTrack | null>(null);
  textTrackRef.current = textTrack;
  const requestId = useRef(0);
  const browseRequestId = useRef(0);
  const currentStreamingKey = useRef<string | null>(null);
  const cueTimes = useRef(new WeakMap<TextTrackCue, { start: number; end: number }>());
  const offsetRef = useRef(0);
  currentStreamingKey.current = session?.streamingKey ?? null;
  offsetRef.current = offset;

  useEffect(() => {
    requestId.current += 1;
    browseRequestId.current += 1;
    setBrowsingLanguage(null);
    setCandidates([]);
    setConfigured(null);
    setAvailable(null);
    setLoading(false);
    setMessage('');
    setSelectedId(null);
    setCues([]);
    setOffset(0);
    cueTimes.current = new WeakMap();
    return () => {
      requestId.current += 1;
      browseRequestId.current += 1;
    };
  }, [session?.streamingKey]);

  const applyOffset = useCallback(() => {
    const trackCues = textTrackRef.current?.cues;
    if (!trackCues) return;
    for (const cue of Array.from(trackCues)) {
      let original = cueTimes.current.get(cue);
      if (!original) {
        original = { start: cue.startTime, end: cue.endTime };
        cueTimes.current.set(cue, original);
      }
      const current = offsetRef.current;
      cue.startTime = Math.max(0, original.start + current);
      cue.endTime = Math.max(cue.startTime + 0.01, original.end + current);
    }
  }, []);

  useEffect(() => {
    setSubtitleWindow(minuteWindow((videoRef.current?.currentTime ?? 0) - offset));
  }, [offset, videoRef]);

  const syncNativeCaption = useCallback(() => {
    const track = textTrackRef.current;
    const active = track && track.mode !== 'disabled' ? track.activeCues : null;
    setNativeCaption(active ? Array.from(active).map(cueText).filter(Boolean).join('\n') : '');
  }, []);

  const search = useCallback(
    async (
      language: string,
      {
        restoring = false,
        localOnly = false,
        autoSelect = false,
        persist = !localOnly,
      }: SubtitleSearchOptions = {}
    ) => {
      if (!session || sessionStorageKey.current !== storageKey) return;
      const request = ++requestId.current;
      const streamingKey = session.streamingKey;
      setLoading(true);
      setMessage('');
      setSelectedId(null);
      setCues([]);
      setOffset(0);
      setSearchPreferences({ language });
      const saved = rememberedSubtitles.current;
      const remembered = restoring || saved?.language === language ? saved : null;
      try {
        const result = await searchSubtitles({
          streamingKey,
          language,
          refresh: !restoring,
          ...(localOnly ? { localOnly: true } : {}),
        }).unwrap();
        if (requestId.current !== request || currentStreamingKey.current !== streamingKey) return;
        setCandidates(current =>
          replaceLanguageCandidates(
            current,
            result.candidates,
            language,
            !localOnly && result.searchedOnline === true
          )
        );
        setConfigured(result.configured);
        setAvailable(result.available);
        if (result.available && (result.configured || result.candidates.length > 0)) {
          // Turned on automatically, a track is in the language asked for: the file's own tracks
          // come back whatever their language, in the file's order.
          const wanted = mediaLanguage(language);
          const selected =
            (remembered?.selectedFileId == null
              ? undefined
              : result.candidates.find(
                  candidate => candidate.fileId === remembered.selectedFileId
                )) ??
            (autoSelect
              ? result.candidates.find(candidate => mediaLanguage(candidate.language) === wanted)
              : undefined);
          // The offset was tuned for the remembered file: another one (auto-selected) starts at 0
          const keepsOffset =
            selected !== undefined && selected.fileId === remembered?.selectedFileId;
          const preferences: MediaSubtitles = {
            language,
            selectedFileId: selected?.fileId ?? null,
            offset: keepsOffset ? remembered.offset : 0,
          };
          rememberedSubtitles.current = preferences;
          if (persist) saveMediaSubtitles(storageKey, preferences);
          setSelectedId(selected?.id ?? null);
          setOffset(preferences.offset);
        }
        setMessage(
          result.configured && result.available && result.candidates.length === 0
            ? t('subtitles.noneFound')
            : ''
        );
      } catch {
        if (requestId.current === request && currentStreamingKey.current === streamingKey) {
          setAvailable(false);
          setMessage(t('subtitles.searchFailed'));
        }
      } finally {
        if (requestId.current === request) setLoading(false);
      }
    },
    [searchSubtitles, session, sessionStorageKey, storageKey]
  );

  /**
   * Looks a language's tracks up online and adds them to the ones found, leaving what shows (and
   * the remembered choice) as it is: the panel's search for more tracks. True once the online
   * provider answered (whatever it found); false when it wasn't asked (not set up, or an episode),
   * failed or was superseded. The tracks at hand are kept either way.
   */
  const browse = useCallback(
    async (language: string): Promise<boolean> => {
      if (!session || sessionStorageKey.current !== storageKey) return false;
      const request = ++browseRequestId.current;
      const streamingKey = session.streamingKey;
      setBrowsingLanguage(language);
      setMessage('');
      try {
        const result = await searchSubtitles({
          streamingKey,
          language,
          refresh: true,
        }).unwrap();
        if (browseRequestId.current !== request || currentStreamingKey.current !== streamingKey)
          return false;
        setCandidates(current => addCandidates(current, result.candidates));
        setConfigured(result.configured);
        setAvailable(result.available);
        return result.searchedOnline === true;
      } catch {
        if (browseRequestId.current === request && currentStreamingKey.current === streamingKey)
          setMessage(t('subtitles.searchFailed'));
        return false;
      } finally {
        if (browseRequestId.current === request) setBrowsingLanguage(null);
      }
    },
    [searchSubtitles, session, sessionStorageKey, storageKey]
  );

  // Read when a session starts, not a dependency: the title's details can arrive later
  const preferredLanguageRef = useRef('en');
  preferredLanguageRef.current = preferredLanguage ?? (navigator.language.split('-')[0] || 'en');
  const autoEnableRef = useRef(autoEnable);
  autoEnableRef.current = autoEnable;
  const showLanguageRef = useRef(showLanguage);
  showLanguageRef.current = showLanguage;

  useEffect(() => {
    if (!session || sessionStorageKey.current !== storageKey) return;
    const stored = readMediaSubtitles(storageKey);
    // A title remembered otherwise than the show's latest choice follows the show (the record
    // stays, until the viewer picks here): `autoEnable` and `preferredLanguage` carry it.
    rememberedSubtitles.current =
      stored && agreesWith(stored, showLanguageRef.current) ? stored : null;
    const remembered = rememberedSubtitles.current;
    const saved = resumeRef.current;
    if (remembered && saved && saved.state !== 'completed' && saved.positionSeconds > 5)
      setSubtitleWindow(minuteWindow(saved.positionSeconds));
    if (remembered) void search(remembered.language, { restoring: true });
    else if (autoEnableRef.current)
      // Any provider may have the track; the choice is remembered only once the viewer makes one
      void search(preferredLanguageRef.current, {
        restoring: true,
        autoSelect: true,
        persist: false,
      });
    else void search(preferredLanguageRef.current, { restoring: true, localOnly: true });
  }, [session, storageKey, search, sessionStorageKey, sessionKeyVersion, resumeRef]);

  /** A search still running won't apply its result: a later choice of the viewer's replaced it. */
  const cancelSearch = useCallback(() => {
    requestId.current += 1;
    setLoading(false);
  }, []);

  const select = useCallback(
    (id: string | null) => {
      cancelSearch();
      setSubtitleWindow(Math.floor((videoRef.current?.currentTime ?? 0) / 60) * 60);
      setSelectedId(id);
      setCues([]);
      setOffset(0);
      setMessage('');
      cueTimes.current = new WeakMap();
      const remembered = rememberedSubtitles.current;
      const chosen = candidates.find(candidate => candidate.id === id);
      // A track is looked for again in its own language: one found by searching another language
      // than the remembered one is remembered with its language
      const chosenLanguage = chosen ? mediaLanguage(chosen.language) : undefined;
      const language =
        chosenLanguage && /^[a-z]{2,3}$/.test(chosenLanguage) ? chosenLanguage : undefined;
      if (remembered) {
        const next = {
          ...remembered,
          ...(language ? { language } : {}),
          selectedFileId: chosen?.fileId ?? null,
          offset: 0,
        };
        rememberedSubtitles.current = next;
        saveMediaSubtitles(storageKey, next);
      } else if (chosen && language) {
        const next: MediaSubtitles = {
          language,
          selectedFileId: chosen.fileId,
          offset: 0,
        };
        rememberedSubtitles.current = next;
        saveMediaSubtitles(storageKey, next);
      } else if (id === null) {
        // Off before the first automatic search settled: remembered, so it isn't turned on again
        const next: MediaSubtitles = {
          language: searchPreferences?.language ?? preferredLanguageRef.current,
          selectedFileId: null,
          offset: 0,
        };
        rememberedSubtitles.current = next;
        saveMediaSubtitles(storageKey, next);
      }
    },
    [cancelSearch, candidates, searchPreferences, storageKey, videoRef]
  );

  const changeOffset = useCallback(
    (value: number) => {
      setOffset(value);
      const remembered = rememberedSubtitles.current;
      if (remembered) {
        const next = { ...remembered, offset: value };
        rememberedSubtitles.current = next;
        saveMediaSubtitles(storageKey, next);
      }
    },
    [storageKey]
  );

  const selected = candidates.find(candidate => candidate.id === selectedId);
  const trackUrl = selected
    ? `${API_URL.replace(/\/+$/, '')}/api/subtitles/tracks/${encodeURIComponent(selected.id)}`
    : null;
  /** A styled track whose renderer failed falls back to WebVTT captions. */
  const [assFailedId, setAssFailedId] = useState<string | null>(null);
  const usesAss =
    !!selected?.styled &&
    assFailedId !== selected.id &&
    mediaElement instanceof HTMLVideoElement &&
    assRendererSupported();
  const handleAssCues = useCallback((assCues: SubtitleTimingCue[]) => setCues(assCues), []);
  const handleAssError = useCallback(() => {
    setAssFailedId(selectedId);
    setCues([]);
  }, [selectedId]);
  useAssSubtitles({
    video: usesAss ? (mediaElement as HTMLVideoElement) : null,
    trackUrl: usesAss ? trackUrl : null,
    streamingKey: session?.streamingKey ?? '',
    windowed: selected?.provider === 'embedded',
    windowStart: subtitleWindow,
    offset,
    insets,
    onCues: handleAssCues,
    onError: handleAssError,
  });
  /** The chosen plain (WebVTT) track, unless it is drawn as styled ASS. */
  const url =
    selected && session && !usesAss
      ? `${trackUrl}?streamingKey=${encodeURIComponent(session.streamingKey)}`
      : null;
  const windowed = selected?.provider === 'embedded';
  const fontFamily = useSubtitleFont(
    selected?.embeddedFonts && session && !usesAss
      ? `${API_URL.replace(/\/+$/, '')}/api/subtitles/tracks/${encodeURIComponent(selected.id)}/font?streamingKey=${encodeURIComponent(session.streamingKey)}`
      : null
  );

  /**
   * The chosen plain track's cues, gathered across every window loaded so far. Windows are added
   * to what is there, never swapped for it: a line on screen as the playhead crosses into the
   * next window stays up (each window spans two minutes, so the next one's lines are already in).
   */
  const [loaded, setLoaded] = useState<{ url: string | null; cues: SubtitleCue[] }>({
    url: null,
    cues: NO_CUES,
  });
  const plainCues = loaded.url === url ? loaded.cues : NO_CUES;
  const loadedWindows = useRef(new Set<number>());
  /** The window the playhead is in: a failure of one it left shows no error. */
  const currentWindow = useRef(subtitleWindow);
  currentWindow.current = subtitleWindow;
  const loadController = useRef<AbortController | null>(null);

  useEffect(() => {
    loadedWindows.current = new Set();
    if (!url) return;
    const controller = new AbortController();
    loadController.current = controller;
    return () => {
      controller.abort();
      if (loadController.current === controller) loadController.current = null;
    };
  }, [url]);

  useEffect(() => {
    const controller = loadController.current;
    if (!url || !controller) return;
    const start = windowed ? subtitleWindow : 0;
    const windows = loadedWindows.current;
    if (windows.has(start)) return;
    windows.add(start);
    fetch(windowed ? `${url}&start=${start}` : url, {
      credentials: API_CREDENTIALS,
      signal: controller.signal,
    })
      .then(async (response: Response) => {
        if (!response.ok) throw new Error(`Subtitle request failed: ${response.status}`);
        const parsed = parseVtt(await response.text());
        if (controller.signal.aborted) return;
        setLoaded(current =>
          current.url === url
            ? { url, cues: mergeCues(current.cues, parsed) }
            : { url, cues: mergeCues(NO_CUES, parsed) }
        );
        // The window showing loaded: a load failure said before is over. Another message (a failed
        // search) stays, and so does a failure while a window other than this one shows.
        if (!windowed || currentWindow.current === start) {
          const failed = t('subtitles.loadFailed');
          setMessage(current => (current === failed ? '' : current));
        }
      })
      .catch(() => {
        // The next visit to this window tries again; the cues already in stay up.
        windows.delete(start);
        if (!controller.signal.aborted && (!windowed || currentWindow.current === start))
          setMessage(t('subtitles.loadFailed'));
      });
  }, [url, windowed, subtitleWindow]);

  useEffect(() => {
    if (!usesAss) setCues(plainCues);
  }, [plainCues, usesAss]);

  /** The video element's track holds the cues of `url`; emptied when the choice changes. */
  const addedCues = useRef(new Set<SubtitleCue>());
  useEffect(() => {
    if (!textTrack) return;
    textTrack.addEventListener('cuechange', syncNativeCaption);
    return () => {
      textTrack.removeEventListener('cuechange', syncNativeCaption);
      clearTextTrack(textTrack);
      textTrack.mode = 'disabled';
      addedCues.current = new Set();
      setNativeCaption('');
    };
  }, [textTrack, url, syncNativeCaption]);

  useEffect(() => {
    if (!textTrack || !url) return;
    textTrack.mode = 'hidden';
    const current = offsetRef.current;
    for (const cue of plainCues) {
      if (addedCues.current.has(cue)) continue;
      addedCues.current.add(cue);
      const start = Math.max(0, cue.start + current);
      const added = new VTTCue(start, Math.max(start + 0.01, cue.end + current), cue.text);
      cueTimes.current.set(added, { start: cue.start, end: cue.end });
      textTrack.addCue(added);
    }
    syncNativeCaption();
  }, [textTrack, url, plainCues, syncNativeCaption]);

  useEffect(() => {
    if (!textTrack) return;
    // Hidden still tracks the active cues; the player draws them itself
    textTrack.mode = url ? 'hidden' : 'disabled';
    if (url) applyOffset();
    syncNativeCaption();
  }, [applyOffset, syncNativeCaption, textTrack, url, offset, audioSeek, audioTrackIndex]);

  /** Follow the playhead (on seek and time updates) so embedded tracks load the right window. */
  const followPlayhead = useCallback((currentTime: number) => {
    setSubtitleWindow(minuteWindow(currentTime - offsetRef.current));
  }, []);

  return {
    searchPreferences,
    candidates,
    configured,
    available,
    loading,
    browsingLanguage,
    message,
    selectedId,
    selected,
    offset,
    cues,
    /** The chosen subtitle's track URL, unless it is drawn as styled ASS. */
    url,
    fontFamily,
    nativeCaption,
    /** The selected subtitle's cues, drawn over AVPlay, which has no text tracks. */
    avplayCues: playsInAvplay ? plainCues : NO_CUES,
    controlsInset,
    setControlsInset,
    setHeaderInset,
    search,
    browse,
    cancelSearch,
    select,
    changeOffset,
    followPlayhead,
  };
}
