import { readMediaSubtitles, saveMediaSubtitles } from '@features/player/lib/media-subtitles';
import type { SubtitleCandidateDto } from '@miauwatch/backend';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { searchSubtitles } = vi.hoisted(() => ({ searchSubtitles: vi.fn() }));

vi.mock('@features/player/api/playback.api', () => ({
  useSearchSubtitlesMutation: () => [searchSubtitles],
}));
vi.mock('@features/player/lib/ass-subtitles', () => ({
  assRendererSupported: () => false,
  useAssSubtitles: () => undefined,
}));
vi.mock('@features/player/lib/subtitle-font', () => ({ useSubtitleFont: () => undefined }));

import type { PlaybackSource } from './usePlaybackSource';
import { replaceLanguageCandidates, useSubtitles } from './useSubtitles';

const storageKey = 'subtitles:test';
const session = { streamingKey: 'key' } as PlaybackSource['session'];
const candidate = {
  id: 'track-1',
  fileId: 11,
  language: 'it',
  languageLabel: 'Italian',
  hearingImpaired: false,
  provider: 'opensubtitles',
} as unknown as SubtitleCandidateDto;

const embeddedCandidate = {
  ...candidate,
  id: 'embedded-1',
  fileId: 'source:file.mkv:embedded:2',
  provider: 'embedded',
} as unknown as SubtitleCandidateDto;

const httpCandidate = {
  ...candidate,
  id: 'http-1',
  fileId: 'http-source:abc:track-1',
  provider: 'http-source',
} as unknown as SubtitleCandidateDto;

function renderSubtitles(
  options: {
    preferredLanguage?: string;
    autoEnable?: boolean;
    showLanguage?: string | null;
    mediaElement?: HTMLVideoElement | null;
    playsInAvplay?: boolean;
  } = {}
) {
  // Refs keep their identity across renders, as they do in the player.
  const sessionStorageKey = { current: storageKey };
  const videoRef = { current: options.mediaElement ?? null };
  const resumeRef = { current: undefined };
  return renderHook(() =>
    useSubtitles({
      session,
      storageKey,
      sessionStorageKey,
      videoRef,
      mediaElement: null,
      resumeRef,
      playsInAvplay: false,
      audioSeek: null,
      audioTrackIndex: undefined,
      ...options,
    })
  );
}

/** Two overlapping windows of an embedded track; one line spans the minute between them. */
const windows: Record<string, string> = {
  '0': 'WEBVTT\n\n00:10.000 --> 00:12.000\nFirst\n\n01:57.900 --> 02:00.870\nBoundary\n',
  '60': 'WEBVTT\n\n01:57.900 --> 02:00.870\nBoundary\n\n02:01.000 --> 02:03.000\nNext\n',
};

function stubWindowFetch() {
  const fetchMock = vi.fn((url: string) => {
    const start = /[?&]start=(\d+)/.exec(url)?.[1] ?? '0';
    return Promise.resolve({ ok: true, text: () => Promise.resolve(windows[start] ?? 'WEBVTT') });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function rememberEmbeddedTrack() {
  searchSubtitles.mockReturnValue({
    unwrap: () =>
      Promise.resolve({ configured: true, available: true, candidates: [embeddedCandidate] }),
  });
  saveMediaSubtitles(storageKey, {
    language: 'it',
    selectedFileId: embeddedCandidate.fileId,
    offset: 0,
  });
}

/** A video element with a text track that keeps its cues, as a browser's does. */
function videoWithTextTrack() {
  const cues: { startTime: number; endTime: number; text: string }[] = [];
  const track = {
    mode: 'disabled' as TextTrackMode,
    get cues() {
      return track.mode === 'disabled' ? null : cues;
    },
    activeCues: [],
    addCue: vi.fn((cue: (typeof cues)[number]) => cues.push(cue)),
    removeCue: vi.fn((cue: (typeof cues)[number]) => cues.splice(cues.indexOf(cue), 1)),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const video = document.createElement('video');
  video.addTextTrack = vi.fn(() => track as unknown as TextTrack);
  return { video, track, cues };
}

describe('replaceLanguageCandidates', () => {
  const online = (id: string, language: string) =>
    ({ ...candidate, id, language, provider: 'opensubtitles' }) as SubtitleCandidateDto;
  const local = { ...embeddedCandidate, language: 'es' } as SubtitleCandidateDto;

  it("replaces the language's online tracks only when the search answered for them", () => {
    const current = [online('found-es', 'es'), online('found-fr', 'fr')];
    // A search of the tracks at hand, finishing after a browse found Spanish online tracks
    expect(replaceLanguageCandidates(current, [local], 'es', false).map(item => item.id)).toEqual([
      local.id,
      'found-es',
      'found-fr',
    ]);
    expect(replaceLanguageCandidates(current, [local], 'es').map(item => item.id)).toEqual([
      local.id,
      'found-fr',
    ]);
  });

  it('treats tracks from this source as non-local, like online ones', () => {
    const fromSource = (id: string, language: string) =>
      ({ ...httpCandidate, id, language }) as SubtitleCandidateDto;
    const current = [fromSource('http-es', 'es'), fromSource('http-fr', 'fr')];
    // A search of the tracks at hand keeps them; one that answered online replaces
    // this source's tracks of its language only
    expect(replaceLanguageCandidates(current, [local], 'es', false).map(item => item.id)).toEqual([
      local.id,
      'http-es',
      'http-fr',
    ]);
    expect(replaceLanguageCandidates(current, [local], 'es').map(item => item.id)).toEqual([
      local.id,
      'http-fr',
    ]);
  });
});

describe('useSubtitles', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    window.localStorage.clear();
    searchSubtitles.mockReset().mockReturnValue({
      unwrap: () => Promise.resolve({ configured: true, available: true, candidates: [candidate] }),
    });
  });

  it('searches locally in the browser language when nothing is remembered', async () => {
    const { result } = renderSubtitles();
    await waitFor(() => expect(result.current.candidates).toEqual([candidate]));
    expect(searchSubtitles).toHaveBeenCalledWith(
      expect.objectContaining({ streamingKey: 'key', refresh: false, localOnly: true })
    );
    expect(result.current.selectedId).toBeNull();
  });

  it('turns a track on with automatic subtitles, remembering it only once the viewer chooses', async () => {
    const { result } = renderSubtitles({ preferredLanguage: 'it', autoEnable: true });
    await waitFor(() => expect(result.current.selectedId).toBe('track-1'));
    const request = searchSubtitles.mock.calls[0]?.[0];
    expect(request).toMatchObject({ streamingKey: 'key', language: 'it', refresh: false });
    expect(request).not.toHaveProperty('localOnly');
    expect(readMediaSubtitles(storageKey)).toBeNull();

    act(() => result.current.select(null));
    expect(readMediaSubtitles(storageKey)).toMatchObject({ language: 'it', selectedFileId: null });
  });

  it('keeps subtitles the viewer turned off for the title, even with automatic subtitles', async () => {
    saveMediaSubtitles(storageKey, {
      language: 'it',
      selectedFileId: null,
      offset: 0,
    });
    const { result } = renderSubtitles({ preferredLanguage: 'it', autoEnable: true });
    await waitFor(() => expect(result.current.candidates).toEqual([candidate]));
    expect(result.current.selectedId).toBeNull();
  });

  it('restores the remembered track and offset, and remembers changes', async () => {
    saveMediaSubtitles(storageKey, {
      language: 'it',
      selectedFileId: 11,
      offset: 1.5,
    });
    const { result } = renderSubtitles();
    await waitFor(() => expect(result.current.selectedId).toBe('track-1'));
    expect(result.current.offset).toBe(1.5);
    expect(result.current.url).toMatch(/\/api\/subtitles\/tracks\/track-1\?streamingKey=key$/);

    act(() => result.current.changeOffset(-2));
    expect(readMediaSubtitles(storageKey)?.offset).toBe(-2);

    act(() => result.current.select(null));
    expect(result.current.selectedId).toBeNull();
    expect(readMediaSubtitles(storageKey)).toMatchObject({ selectedFileId: null, offset: 0 });
  });

  it('turns subtitles off as chosen for the show, over a track remembered for the episode', async () => {
    saveMediaSubtitles(storageKey, { language: 'it', selectedFileId: 11, offset: 1.5 });
    // As PlayerView passes a show choice of "off"
    const { result } = renderSubtitles({ showLanguage: null, autoEnable: false });
    await waitFor(() => expect(result.current.candidates).toEqual([candidate]));
    expect(result.current.selectedId).toBeNull();
    expect(result.current.offset).toBe(0);
    // The episode's record stays until the viewer picks here.
    expect(readMediaSubtitles(storageKey)).toMatchObject({ selectedFileId: 11 });
  });

  it('shows the language chosen for the show over another remembered for the episode', async () => {
    saveMediaSubtitles(storageKey, { language: 'it', selectedFileId: 99, offset: 3 });
    // The file's own Italian track comes back first, whatever language was asked for.
    const english = { ...candidate, id: 'track-en', fileId: 12, language: 'eng' };
    searchSubtitles.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          configured: true,
          available: true,
          candidates: [embeddedCandidate, english],
        }),
    });
    const { result } = renderSubtitles({
      showLanguage: 'en',
      preferredLanguage: 'en',
      autoEnable: true,
    });
    await waitFor(() => expect(result.current.selectedId).toBe('track-en'));
    expect(searchSubtitles.mock.calls[0]?.[0]).toMatchObject({ language: 'en' });
    expect(result.current.offset).toBe(0);
  });

  it('restores the episode’s track and offset when they agree with the show’s choice', async () => {
    saveMediaSubtitles(storageKey, { language: 'it', selectedFileId: 11, offset: 1.5 });
    const { result } = renderSubtitles({
      showLanguage: 'it',
      preferredLanguage: 'it',
      autoEnable: true,
    });
    await waitFor(() => expect(result.current.selectedId).toBe('track-1'));
    expect(result.current.offset).toBe(1.5);
  });

  it('restores a remembered track from this source by its fileId, with its offset', async () => {
    searchSubtitles.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          configured: true,
          available: true,
          candidates: [embeddedCandidate, httpCandidate],
        }),
    });
    saveMediaSubtitles(storageKey, {
      language: 'it',
      selectedFileId: httpCandidate.fileId,
      offset: 1.5,
    });
    const { result } = renderSubtitles();
    await waitFor(() => expect(result.current.selectedId).toBe('http-1'));
    expect(result.current.offset).toBe(1.5);
  });

  it('prefers the embedded track over one from this source when auto-selecting', async () => {
    searchSubtitles.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          configured: true,
          available: true,
          candidates: [embeddedCandidate, httpCandidate],
        }),
    });
    const { result } = renderSubtitles({ preferredLanguage: 'it', autoEnable: true });
    await waitFor(() => expect(result.current.selectedId).toBe('embedded-1'));
    expect(readMediaSubtitles(storageKey)).toBeNull();
  });
  it('starts an auto-selected track that is not the remembered one at no offset', async () => {
    saveMediaSubtitles(storageKey, {
      language: 'it',
      selectedFileId: 99,
      offset: 3,
    });
    const { result } = renderSubtitles();
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(() => result.current.search('it', { autoSelect: true }));
    expect(result.current.selectedId).toBe('track-1');
    expect(result.current.offset).toBe(0);
    expect(readMediaSubtitles(storageKey)).toMatchObject({ selectedFileId: 11, offset: 0 });
  });

  it('adds the tracks a browse finds, keeping the one showing and those found before', async () => {
    const spanish = {
      ...candidate,
      id: 'track-es',
      fileId: 12,
      language: 'es',
      languageLabel: 'Spanish',
      hearingImpaired: true,
    } as SubtitleCandidateDto;
    const { result } = renderSubtitles();
    await waitFor(() => expect(result.current.candidates).toEqual([candidate]));
    act(() => result.current.select('track-1'));

    let finish!: (value: unknown) => void;
    searchSubtitles.mockReturnValue({ unwrap: () => new Promise(resolve => (finish = resolve)) });
    let browsing: unknown;
    act(() => {
      browsing = result.current.browse('es');
    });
    expect(result.current.browsingLanguage).toBe('es');
    expect(searchSubtitles).toHaveBeenLastCalledWith(
      expect.objectContaining({ language: 'es', refresh: true })
    );
    await act(async () => {
      finish({
        configured: true,
        available: true,
        searchedOnline: true,
        candidates: [embeddedCandidate, spanish],
      });
      await browsing;
    });
    expect(result.current.browsingLanguage).toBeNull();
    // A provider answered: the panel may say what it found, or that nothing was
    expect(await browsing).toBe(true);
    expect(result.current.selectedId).toBe('track-1');
    expect(result.current.candidates.map(item => item.id)).toEqual([
      'track-1',
      'embedded-1',
      'track-es',
    ]);

    // Local tracks alone (the provider not asked, or failing) don't say nothing is online
    searchSubtitles.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          configured: true,
          available: true,
          searchedOnline: false,
          candidates: [embeddedCandidate],
        }),
    });
    let skipped: unknown;
    await act(async () => {
      skipped = await result.current.browse('de');
    });
    expect(skipped).toBe(false);
    expect(result.current.candidates.map(item => item.id)).toContain('embedded-1');

    // A track of the browsed language is remembered in its language, to be found again there
    act(() => result.current.select('track-es'));
    expect(readMediaSubtitles(storageKey)).toMatchObject({
      language: 'es',
      selectedFileId: 12,
    });

    // A later search answers for its own language only: Spanish found online stays
    searchSubtitles.mockReturnValue({
      unwrap: () => Promise.resolve({ configured: true, available: true, candidates: [candidate] }),
    });
    await act(() => result.current.search('it'));
    expect(result.current.candidates.map(item => item.id)).toEqual(['track-1', 'track-es']);
  });

  it('lets a later choice cancel a search that would turn a track on', async () => {
    const { result } = renderSubtitles();
    await waitFor(() => expect(result.current.loading).toBe(false));
    let finish = (_value: unknown) => undefined as void;
    searchSubtitles.mockReturnValue({
      unwrap: () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    });
    let searching: unknown;
    act(() => {
      searching = result.current.search('it', { autoSelect: true });
    });
    expect(result.current.loading).toBe(true);
    act(() => result.current.select(null));
    expect(result.current.loading).toBe(false);
    await act(async () => {
      finish({ configured: true, available: true, candidates: [candidate] });
      await searching;
    });
    expect(result.current.selectedId).toBeNull();
  });

  it('adds the next window of an embedded track to the video track, keeping the line on screen', async () => {
    const fetchMock = stubWindowFetch();
    vi.stubGlobal(
      'VTTCue',
      class {
        constructor(
          public startTime: number,
          public endTime: number,
          public text: string
        ) {}
      }
    );
    rememberEmbeddedTrack();
    const { video, track, cues } = videoWithTextTrack();
    const { result } = renderSubtitles({ mediaElement: video });
    await waitFor(() => expect(cues.map(cue => cue.text)).toEqual(['First', 'Boundary']));
    expect(track.mode).toBe('hidden');

    act(() => result.current.followPlayhead(61));
    await waitFor(() => expect(cues.map(cue => cue.text)).toEqual(['First', 'Boundary', 'Next']));
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('&start=60'),
      expect.anything()
    );
    // Crossing into the next window never takes a cue down
    expect(track.removeCue).not.toHaveBeenCalled();
    expect(result.current.cues.map(cue => cue.text)).toEqual(['First', 'Boundary', 'Next']);

    // A window already loaded is not requested again
    act(() => result.current.followPlayhead(5));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    act(() => result.current.select(null));
    expect(cues).toHaveLength(0);
    expect(track.mode).toBe('disabled');
  });

  it('reports no failure of a window the playhead left, once the next one loaded', async () => {
    let failFirst!: () => void;
    const fetchMock = vi.fn((url: string) => {
      const start = /[?&]start=(\d+)/.exec(url)?.[1] ?? '0';
      if (start === '0')
        return new Promise((_, reject) => (failFirst = () => reject(new Error('timed out'))));
      return Promise.resolve({ ok: true, text: () => Promise.resolve(windows[start]!) });
    });
    vi.stubGlobal('fetch', fetchMock);
    rememberEmbeddedTrack();
    const { result } = renderSubtitles({ playsInAvplay: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => result.current.followPlayhead(61));
    await waitFor(() =>
      expect(result.current.avplayCues.map(cue => cue.text)).toEqual(['Boundary', 'Next'])
    );
    await act(async () => failFirst());
    expect(result.current.message).toBe('');

    // The window it left is tried again when the playhead comes back, and its failure then shows
    act(() => result.current.followPlayhead(5));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await act(async () => failFirst());
    expect(result.current.message).not.toBe('');
  });

  it('clears a window load failure once the window showing loads', async () => {
    const fetchMock = vi.fn((url: string) => {
      const start = /[?&]start=(\d+)/.exec(url)?.[1] ?? '0';
      if (start === '0') return Promise.reject(new Error('timed out'));
      return Promise.resolve({ ok: true, text: () => Promise.resolve(windows[start]!) });
    });
    vi.stubGlobal('fetch', fetchMock);
    rememberEmbeddedTrack();
    const { result } = renderSubtitles({ playsInAvplay: true });
    await waitFor(() => expect(result.current.message).not.toBe(''));

    act(() => result.current.followPlayhead(61));
    await waitFor(() =>
      expect(result.current.avplayCues.map(cue => cue.text)).toEqual(['Boundary', 'Next'])
    );
    expect(result.current.message).toBe('');
  });

  it('merges the windows of an embedded track drawn over AVPlay', async () => {
    stubWindowFetch();
    rememberEmbeddedTrack();
    const { result } = renderSubtitles({ playsInAvplay: true });
    await waitFor(() =>
      expect(result.current.avplayCues.map(cue => cue.text)).toEqual(['First', 'Boundary'])
    );
    act(() => result.current.followPlayhead(61));
    await waitFor(() =>
      expect(result.current.avplayCues.map(cue => cue.text)).toEqual(['First', 'Boundary', 'Next'])
    );
  });

  it('reports a failed search without stopping playback', async () => {
    searchSubtitles.mockReturnValue({ unwrap: () => Promise.reject(new Error('down')) });
    const { result } = renderSubtitles();
    await waitFor(() =>
      expect(result.current.message).toBe("Couldn't search for subtitles. You can keep watching.")
    );
    expect(result.current.available).toBe(false);
    expect(result.current.loading).toBe(false);
  });
});
