import type { CreatePlaybackSessionResponse, ProgressEntry } from '@miauwatch/backend';
import { configureStore } from '@reduxjs/toolkit';
import { act, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import { type PropsWithChildren, type ReactElement, StrictMode } from 'react';
import { Provider } from 'react-redux';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  createSession,
  updateProgress,
  resumeEntry,
  progressEntries,
  startAudioPlayback,
  stopAudioPlayback,
  searchSubtitles,
  requestAvailability,
  reportOutOfSync,
} = vi.hoisted(() => ({
  reportOutOfSync: vi.fn(),
  requestAvailability: vi.fn(),
  searchSubtitles: vi.fn(),
  createSession: vi.fn(),
  updateProgress: vi.fn(),
  resumeEntry: { current: undefined as ProgressEntry | undefined },
  progressEntries: { current: [] as ProgressEntry[] },
  startAudioPlayback: vi.fn(),
  stopAudioPlayback: vi.fn(),
}));

vi.mock('@features/player/api/playback.api', async () => {
  const React = await import('react');
  return {
    // The audio panel's sources load only once it opens
    useGetAudioSourcesQuery: () => ({ data: undefined, isError: false }),
    useSearchAudioSourcesMutation: () => [vi.fn(), { isLoading: false, isError: false }],
    useReportOutOfSyncMutation: () => [reportOutOfSync],
    useCreateSessionMutation: () => {
      const [result, setResult] = React.useState<{ data?: CreatePlaybackSessionResponse }>({});
      const [requestVersion, setRequestVersion] = React.useState(0);
      const reset = React.useCallback(() => {
        setResult({});
        setRequestVersion(requestVersion + 1);
      }, [requestVersion]);
      const trigger = React.useCallback((request: unknown) => {
        const response = createSession(request);
        setResult({});
        setRequestVersion(version => version + 1);
        const requestPromise = response.unwrap().then(
          (data: CreatePlaybackSessionResponse) => {
            setResult({ data });
            return data;
          },
          (error: unknown) => {
            setResult({});
            throw error;
          }
        );
        return { unwrap: () => requestPromise };
      }, []);
      return [trigger, { ...result, reset }] as const;
    },
    useSearchSubtitlesMutation: () => [searchSubtitles],
  };
});
vi.mock('@features/notifications/api/notifications.api', async () => {
  const React = await import('react');
  return {
    useRequestAvailabilityMutation: () => {
      const [state, setState] = React.useState({
        isLoading: false,
        isSuccess: false,
        isError: false,
      });
      const trigger = React.useCallback((playable: unknown) => {
        requestAvailability(playable);
        setState({ isLoading: false, isSuccess: true, isError: false });
      }, []);
      return [trigger, state] as const;
    },
  };
});
vi.mock('@features/player/lib/audio-playback', () => ({ startAudioPlayback }));
vi.mock('@features/progress/api/progress.api', () => ({
  progressForPlayable: () => resumeEntry.current,
  useGetProgressQuery: () => ({ data: { progress: progressEntries.current } }),
  useUpdateProgressMutation: () => [updateProgress],
}));
vi.mock('@features/realtime/realtime.middleware', () => ({
  saveProgressWithRealtime: (progress: unknown) => () => updateProgress(progress),
  reportPlayerEvent: vi.fn(),
}));

import { realtimeActions, realtimeSlice } from '@store/slices/realtime';

import { describePlaybackFailure, getPlaybackStatusMessage } from '../lib/playback-copy';
import { PlayerView } from './PlayerView';

function render(ui: ReactElement, showSourceStats = false) {
  const store = configureStore({
    reducer: {
      auth: () => ({ currentUser: showSourceStats ? { id: 'viewer', showSourceStats } : null }),
      realtime: realtimeSlice.reducer,
    },
  });
  // The server reports its connection as the realtime client connects
  store.dispatch(realtimeActions.serverNetworkChanged(true));
  function Wrapper({ children }: PropsWithChildren) {
    return <Provider store={store}>{children}</Provider>;
  }

  return { ...rtlRender(ui, { wrapper: Wrapper }), store };
}

const playable = { kind: 'movie' as const, mediaId: 123 };

/**
 * The video element's script-created subtitle track and the subtitle windows it is filled from:
 * `fetch` answers every subtitle request with `vtt`.
 */
function stubSubtitleTrack(vtt = 'WEBVTT\n') {
  const cueListeners = new Set<() => void>();
  const cues: { startTime: number; endTime: number; text: string }[] = [];
  const textTrack = {
    mode: 'disabled' as TextTrackMode,
    get cues() {
      return textTrack.mode === 'disabled' ? null : cues;
    },
    activeCues: [] as { text: string }[],
    addCue: (cue: (typeof cues)[number]) => cues.push(cue),
    removeCue: (cue: (typeof cues)[number]) => cues.splice(cues.indexOf(cue), 1),
    addEventListener: (_type: string, listener: () => void) => cueListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => cueListeners.delete(listener),
  };
  const prototype = window.HTMLMediaElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'addTextTrack');
  Object.defineProperty(prototype, 'addTextTrack', {
    configurable: true,
    value: () => textTrack,
  });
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
  const fetchMock = vi.fn((url: string) =>
    Promise.resolve(
      url.includes('/api/subtitles/tracks/')
        ? { ok: true, text: () => Promise.resolve(vtt) }
        : { ok: true, body: { cancel: vi.fn() } }
    )
  );
  vi.stubGlobal('fetch', fetchMock);
  const subtitleRequests = () =>
    fetchMock.mock.calls.map(([url]) => url).filter(url => url.includes('/api/subtitles/tracks/'));
  return {
    textTrack,
    cues,
    subtitleRequests,
    cueChange: () => act(() => cueListeners.forEach(listener => listener())),
    restore: () => {
      if (descriptor) Object.defineProperty(prototype, 'addTextTrack', descriptor);
      else Reflect.deleteProperty(prototype, 'addTextTrack');
      vi.unstubAllGlobals();
    },
  };
}
const session: CreatePlaybackSessionResponse = {
  playbackId: 'playback-1',
  streamingKey: 'streaming-key',
  streamUrl: '/api/stream/streaming-key',
  source: {
    id: 9,
    quality: null,
    size: 100,
    videoCodec: null,
    broadcasters: null,
    watchers: null,
  },
  preparation: {
    state: 'warm',
    verifiedBytes: 100,
    allocatedBytes: 100,
  },
  expiresAt: new Date().toISOString(),
};

describe('PlayerView', () => {
  beforeEach(() => {
    // jsdom lays nothing out; the navigation layer only focuses elements on screen
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
      () => [{}] as unknown as DOMRectList
    );
    window.localStorage.clear();
    createSession.mockReset();
    updateProgress.mockReset();
    searchSubtitles.mockReset().mockReturnValue({
      unwrap: () => Promise.resolve({ configured: false, available: false, candidates: [] }),
    });
    resumeEntry.current = undefined;
    progressEntries.current = [];
    startAudioPlayback.mockReset().mockReturnValue(stopAudioPlayback);
    stopAudioPlayback.mockReset();
  });

  it('updates connected peers independently of the session’s advertised swarm', async () => {
    createSession.mockReturnValue({
      unwrap: async () => ({
        ...session,
        source: { ...session.source, broadcasters: 99, watchers: 45 },
      }),
    });
    const { store } = render(
      <PlayerView playable={playable} title="Movie" onBack={vi.fn()} />,
      true
    );
    const sample = (seeders: number) =>
      act(() => {
        store.dispatch(
          realtimeActions.playbackPiecesReceived({
            type: 'playback-pieces',
            playbackId: session.playbackId,
            ranges: [],
            transfer: {
              seeders,
              leechers: 10 - seeders,
              peers: 10,
              downloadSpeed: 100,
              uploadSpeed: 0,
            },
          })
        );
      });
    sample(7);
    expect(await screen.findByText('7 seeders, 3 leechers')).toBeInTheDocument();
    sample(6);
    expect(screen.getByText('6 seeders, 4 leechers')).toBeInTheDocument();
    expect(screen.queryByText('99 seeders, 45 leechers')).not.toBeInTheDocument();
  });

  it('reuses a single session during StrictMode effect replay', async () => {
    let resolve!: (value: CreatePlaybackSessionResponse) => void;
    const promise = new Promise<CreatePlaybackSessionResponse>(done => {
      resolve = done;
    });
    createSession.mockReturnValue({ unwrap: () => promise });
    render(
      <StrictMode>
        <PlayerView
          playable={playable}
          title="Strict movie"
          onBack={vi.fn()}
          nextEpisode={null}
          onPlayNext={vi.fn()}
        />
      </StrictMode>
    );
    expect(createSession).toHaveBeenCalledTimes(1);
    await act(async () => resolve(session));
    expect(await screen.findByLabelText('Strict movie')).toBeInTheDocument();
    expect(updateProgress).not.toHaveBeenCalled();
  });

  it('saves the old playback snapshot when changing targets and when leaving', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const view = render(
      <PlayerView
        playable={playable}
        title="First movie"
        onBack={vi.fn()}
        nextEpisode={null}
        onPlayNext={vi.fn()}
      />
    );
    const video = (await screen.findByLabelText('First movie')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 100 });
    video.currentTime = 25;
    fireEvent.timeUpdate(video);
    const nextPlayable = { kind: 'movie' as const, mediaId: 124 };
    view.rerender(
      <PlayerView
        playable={nextPlayable}
        title="Next movie"
        onBack={vi.fn()}
        nextEpisode={null}
        onPlayNext={vi.fn()}
      />
    );
    await waitFor(() =>
      expect(updateProgress).toHaveBeenCalledWith({
        playable,
        positionSeconds: 25,
        durationSeconds: 100,
        state: 'paused',
      })
    );
    const nextVideo = (await screen.findByLabelText('Next movie')) as HTMLVideoElement;
    Object.defineProperty(nextVideo, 'duration', { configurable: true, value: 100 });
    nextVideo.currentTime = 40;
    fireEvent.timeUpdate(nextVideo);
    view.unmount();
    await waitFor(() =>
      expect(updateProgress).toHaveBeenCalledWith({
        playable: nextPlayable,
        positionSeconds: 40,
        durationSeconds: 100,
        state: 'paused',
      })
    );
  });

  it('sends device codecs and preferred languages before a video element is mounted', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(<PlayerView playable={playable} title="Movie" onBack={vi.fn()} />);
    await screen.findByLabelText('Movie');
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        preferences: expect.objectContaining({
          audioLanguages: [...navigator.languages],
          supportedAudioCodecs: expect.any(Array),
          nativeAudioTracks: expect.any(Boolean),
        }),
      })
    );
  });

  it('offers to notify once a source is out when no source is left', async () => {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.reject({
          status: 404,
          data: { error: 'Every source found for this title is fake', reason: 'exhausted' },
        }),
    });

    render(<PlayerView playable={playable} title="Clayface" onBack={vi.fn()} />);

    expect(screen.getByText('Preparing “Clayface” for playback…')).toBeInTheDocument();
    expect(
      await screen.findByText(
        "“Clayface” isn't available to watch yet. Select “Notify me” to get an alert when it's ready."
      )
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Notify me' }));

    expect(requestAvailability).toHaveBeenCalledWith(playable);
    expect(
      await screen.findByText("We'll let you know when “Clayface” is available to watch.")
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Notify me' })).not.toBeInTheDocument();
  });

  it('says there is not enough space when no source fits in storage', async () => {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.reject({
          status: 507,
          data: { error: 'Not enough storage', reason: 'insufficient_storage' },
        }),
    });

    render(<PlayerView playable={playable} title="Clayface" onBack={vi.fn()} />);

    expect(
      await screen.findByText(/There isn't enough space to play this movie\./)
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('keeps a remote working while preparing and after a failure', async () => {
    createSession.mockReturnValue({
      unwrap: () => Promise.reject({ status: 500, data: 'Internal server error' }),
    });

    render(<PlayerView playable={playable} title="Clayface" onBack={vi.fn()} />);

    // While preparing, Back holds the focus so a remote's Back works
    expect(screen.getByRole('button', { name: /Back to details/ })).toHaveFocus();
    expect(await screen.findByRole('button', { name: 'Try again' })).toHaveFocus();
  });

  it('gives the focus back to Back when Retry removes its button', async () => {
    createSession
      .mockReturnValueOnce({
        unwrap: () => Promise.reject({ status: 500, data: 'Internal server error' }),
      })
      .mockReturnValueOnce({ unwrap: () => new Promise(() => undefined) });

    render(<PlayerView playable={playable} title="Clayface" onBack={vi.fn()} />);

    const retry = await screen.findByRole('button', { name: 'Try again' });
    retry.focus();
    fireEvent.click(retry);

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: /Back to details/ })).toHaveFocus();
  });

  it('shows which source is being tried while the session is prepared', async () => {
    createSession.mockReturnValue({ unwrap: () => new Promise(() => undefined) });
    const { store } = render(<PlayerView playable={playable} title="Clayface" onBack={vi.fn()} />);

    act(() => {
      store.dispatch(
        realtimeActions.sourceReceived({ type: 'source-attempt', playable, position: 2, total: 4 })
      );
    });

    expect(await screen.findByText('Trying source 2 of 4 for “Clayface”…')).toBeInTheDocument();
  });

  it("tells where a playing session's converted stream is, not which source is tried", async () => {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          sourceAttempt: { position: 4, total: 9 },
          streamUrl: '/api/stream/key/audio',
          delivery: {
            mode: 'audio-transcode',
            audioCodec: 'ac3',
            durationSeconds: 200,
            mimeType: 'video/mp4',
          },
        }),
    });
    const { store } = render(
      <PlayerView playable={playable} title="Seek fixture" onBack={vi.fn()} />
    );
    await waitFor(() => expect(startAudioPlayback).toHaveBeenCalled());

    expect(screen.getByText('Preparing “Seek fixture” for playback…')).toBeInTheDocument();
    expect(screen.queryByText(/Trying source/)).not.toBeInTheDocument();
    act(() => {
      store.dispatch(
        realtimeActions.playbackStageReceived({
          type: 'playback-stage',
          playbackId: session.playbackId,
          stage: 'downloading',
        })
      );
    });
    expect(screen.getByText('Downloading this part of “Seek fixture”…')).toBeInTheDocument();
    act(() => {
      store.dispatch(
        realtimeActions.playbackStageReceived({
          type: 'playback-stage',
          playbackId: session.playbackId,
          stage: 'converting',
        })
      );
    });
    expect(screen.getByText('Converting “Seek fixture” for playback…')).toBeInTheDocument();
  });

  it('retries source preparation and reports when the selected source is ready', async () => {
    createSession
      .mockReturnValueOnce({
        unwrap: () => Promise.reject({ status: 500, data: 'Internal server error' }),
      })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(session) });

    render(<PlayerView playable={playable} title="The Shawshank Redemption" onBack={vi.fn()} />);

    await screen.findByRole('button', { name: 'Try again' });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByText('Ready to play “The Shawshank Redemption”.')
    ).toBeInTheDocument();
    expect(screen.getByLabelText('The Shawshank Redemption')).toBeInTheDocument();
  });

  it('keeps Back available during playback and uses the custom controls', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const onBack = vi.fn();
    render(<PlayerView playable={playable} title="Toy Story 5" onBack={onBack} />);
    const video = await screen.findByLabelText('Toy Story 5');
    expect(video).not.toHaveAttribute('controls');
    expect(screen.getByRole('slider', { name: 'Seek' })).toBeInTheDocument();
    expect(screen.getByAltText('Miauwatch logo')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Back to details/ }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('names what plays in the header, and offers to play it from the beginning', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(
      <PlayerView
        playable={playable}
        title="Severance S1 E3 · In Perpetuity"
        onBack={vi.fn()}
        nextEpisode={null}
        onPlayNext={vi.fn()}
      />
    );
    const video = (await screen.findByLabelText(
      'Severance S1 E3 · In Perpetuity'
    )) as HTMLVideoElement;
    const play = vi.fn().mockResolvedValue(undefined);
    video.play = play;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    fireEvent.durationChange(video);
    video.currentTime = 50;
    fireEvent.timeUpdate(video);
    expect(
      screen.getByRole('heading', { name: 'Severance S1 E3 · In Perpetuity' })
    ).toBeInTheDocument();
    // No next episode: no button for it
    expect(screen.queryByRole('button', { name: /Next episode/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Play from beginning' }));
    // The seek waits for the next paint (AVPlay's blocks the page until its bytes arrive)
    expect(video.currentTime).toBe(50);
    await waitFor(() => expect(video.currentTime).toBe(0));
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('lets a seek made before a restart runs replace it', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(
      <PlayerView
        playable={playable}
        title="Severance S1 E3 · In Perpetuity"
        onBack={vi.fn()}
        nextEpisode={null}
        onPlayNext={vi.fn()}
      />
    );
    const video = (await screen.findByLabelText(
      'Severance S1 E3 · In Perpetuity'
    )) as HTMLVideoElement;
    const play = vi.fn().mockResolvedValue(undefined);
    video.play = play;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    fireEvent.durationChange(video);
    video.currentTime = 50;
    fireEvent.timeUpdate(video);
    fireEvent.click(screen.getByRole('button', { name: 'Play from beginning' }));
    // Before the restart's deferred seek runs
    fireEvent.change(screen.getByRole('slider', { name: 'Seek' }), { target: { value: '90' } });
    expect(video.currentTime).toBe(90);
    // The restart doesn't run after it; the seek plays, as the restart would have
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(video.currentTime).toBe(90);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('moves along the header with the remote and plays the next episode from it', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const onPlayNext = vi.fn();
    const nextEpisode = {
      playable: { kind: 'episode' as const, showMediaId: 9001, seasonNumber: 1, episodeNumber: 4 },
      title: 'The You You Are',
    };
    render(
      <PlayerView
        playable={playable}
        title="Severance S1 E3 · In Perpetuity"
        onBack={vi.fn()}
        nextEpisode={nextEpisode}
        onPlayNext={onPlayNext}
      />
    );
    await screen.findByLabelText('Severance S1 E3 · In Perpetuity');
    const controls = screen.getByLabelText('Playback controls');
    const press = (key: string) =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
    act(() => controls.focus());

    press('ArrowUp');
    expect(screen.getByRole('button', { name: 'Back to details' })).toHaveFocus();
    press('ArrowRight');
    expect(screen.getByRole('button', { name: 'Play from beginning' })).toHaveFocus();
    press('ArrowRight');
    const next = screen.getByRole('button', { name: 'Next episode: S1 E4 · The You You Are' });
    expect(next).toHaveFocus();
    // The focused button's name shows under the buttons, as on the details page
    expect(
      screen.getByText('Next episode: S1 E4 · The You You Are', { selector: 'span' })
    ).toBeVisible();
    fireEvent.click(next);
    expect(onPlayNext).toHaveBeenCalledTimes(1);
  });

  it('seeks and mutes the current video through the custom controls', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    fireEvent.durationChange(video);
    // The session resolves outside act, so the controls may start listening to the video only
    // after it is found; they read its duration when they do.
    const seek = screen.getByRole('slider', { name: 'Seek' });
    await waitFor(() => expect(seek).toBeEnabled());
    fireEvent.change(seek, { target: { value: '45' } });
    expect(video.currentTime).toBe(45);
    expect(screen.getByText('Preparing playback…')).toBeInTheDocument();
    Object.defineProperty(video, 'readyState', { configurable: true, value: 2 });
    fireEvent.loadedData(video);
    fireEvent.timeUpdate(video);
    expect(screen.getByText('00:45')).toBeInTheDocument();
    expect(screen.getByText('02:00')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(video.muted).toBe(true);
    fireEvent.volumeChange(video);
    expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();
  });

  it('moves through the controls with the remote, one level at a time', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    fireEvent.durationChange(video);
    const seek = screen.getByRole('slider', { name: 'Seek' });
    await waitFor(() => expect(seek).toBeEnabled());
    const controls = screen.getByLabelText('Playback controls');
    const press = (key: string) =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
    act(() => controls.focus());

    // Up from the video reaches Back; Down comes back to the video
    press('ArrowUp');
    expect(screen.getByRole('button', { name: /Back to details/ })).toHaveFocus();
    press('ArrowDown');
    expect(controls).toHaveFocus();
    // Down skips the seek bar for play/pause beside it, where Left and Right seek, as on the video
    press('ArrowDown');
    const playButton = screen.getByRole('button', { name: 'Play' });
    expect(playButton).toHaveFocus();
    press('ArrowRight');
    expect(video.currentTime).toBe(10);
    press('ArrowRight');
    expect(video.currentTime).toBe(20);
    fireEvent.timeUpdate(video);
    press('ArrowLeft');
    expect(video.currentTime).toBe(10);
    expect(playButton).toHaveFocus();
    // Down reaches the row under the bar, and Left/Right move along it
    press('ArrowDown');
    expect(screen.getByRole('button', { name: 'Subtitles' })).toHaveFocus();
    press('ArrowRight');
    expect(screen.getByRole('button', { name: 'Audio' })).toHaveFocus();
    press('ArrowRight');
    expect(screen.getByRole('button', { name: 'Toggle fullscreen' })).toHaveFocus();
    press('ArrowUp');
    expect(playButton).toHaveFocus();
    expect(seek).not.toHaveFocus();
  });

  it.each(['Subtitles', 'Audio'])(
    'closes the %s panel on Back, staying in the player, and leaves on the next Back',
    async name => {
      createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
      const onBack = vi.fn();
      render(<PlayerView playable={playable} title="Toy Story 5" onBack={onBack} />);
      await screen.findByLabelText('Toy Story 5');
      const trigger = screen.getByRole('button', { name });
      fireEvent.click(trigger);
      await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'true'));

      // The remote's Back (Tizen Return), wherever the focus is in the panel
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: 'Unidentified',
        keyCode: 10009,
      });
      await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
      expect(onBack).not.toHaveBeenCalled();

      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: 'Unidentified',
        keyCode: 10009,
      });
      expect(onBack).toHaveBeenCalledTimes(1);
    }
  );

  it('includes the seek bar in desktop Tab order and lets its arrows seek', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    fireEvent.durationChange(video);
    const seek = screen.getByRole('slider', { name: 'Seek' });
    await waitFor(() => expect(seek).toBeEnabled());

    const play = screen.getByRole('button', { name: 'Play' });
    act(() => play.focus());
    expect(fireEvent.keyDown(play, { key: 'Tab' })).toBe(false);
    expect(seek).toHaveFocus();
    fireEvent.keyDown(seek, { key: 'ArrowRight' });
    expect(video.currentTime).toBe(10);
    expect(seek).toHaveFocus();

    const subtitles = screen.getByRole('button', { name: 'Subtitles' });
    fireEvent.keyDown(seek, { key: 'Tab' });
    expect(subtitles).toHaveFocus();
    fireEvent.keyDown(subtitles, { key: 'Tab', shiftKey: true });
    expect(seek).toHaveFocus();
    fireEvent.keyDown(seek, { key: 'Tab', shiftKey: true });
    expect(play).toHaveFocus();
  });

  async function renderBeforeIntro() {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          delivery: {
            mode: 'direct' as const,
            audioCodec: null,
            durationSeconds: 1469,
            introStartSeconds: 114,
            introEndSeconds: 204,
            mimeType: 'video/mp4',
          },
        }),
    });
    const view = render(<PlayerView playable={playable} title="Episode 1" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Episode 1')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 1469 });
    fireEvent.durationChange(video);
    const seek = screen.getByRole('slider', { name: 'Seek' });
    await waitFor(() => expect(seek).toBeEnabled());
    const controls = screen.getByLabelText('Playback controls');
    act(() => controls.focus());
    return { video, controls, view };
  }

  it('focuses Skip intro on entry with hidden controls and skips on the first Confirm', async () => {
    const { video, controls, view } = await renderBeforeIntro();
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.play(video);
    vi.useFakeTimers();
    try {
      fireEvent.pointerMove(controls);
      act(() => vi.advanceTimersByTime(3000));
      video.currentTime = 150;
      fireEvent.timeUpdate(video);
      const skip = screen.getByRole('button', { name: 'Skip intro' });
      expect(skip).toHaveFocus();
      expect(screen.getByRole('banner', { hidden: true })).toHaveAttribute('data-hidden');
      fireEvent.keyDown(skip, { key: 'Enter' });
      expect(video.currentTime).toBe(204);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('reaches Skip intro with the arrows, between the video and play/pause', async () => {
    const { video, controls } = await renderBeforeIntro();
    video.currentTime = 150;
    fireEvent.timeUpdate(video);
    expect(controls).toHaveFocus();
    const press = (key: string) =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key });

    press('ArrowDown');
    const skip = screen.getByRole('button', { name: 'Skip intro' });
    expect(skip).toHaveFocus();
    press('ArrowDown');
    expect(screen.getByRole('button', { name: 'Play' })).toHaveFocus();
    press('ArrowUp');
    expect(skip).toHaveFocus();
    fireEvent.click(skip);
    expect(video.currentTime).toBe(204);
    fireEvent.timeUpdate(video);
    // The button is gone; the focus returns to the video so the remote keeps working.
    expect(screen.queryByRole('button', { name: 'Skip intro' })).not.toBeInTheDocument();
    expect(controls).toHaveFocus();
  });

  it('plays and pauses with the remote media keys', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    const play = vi.fn(() => Promise.resolve());
    const pause = vi.fn();
    Object.assign(video, { play, pause });
    // The video can be in the DOM before the controls' effects register the media keys
    await act(async () => {});

    fireEvent.keyDown(document.body, { key: 'MediaPlayPause' });
    expect(play).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: 'MediaPause' });
    expect(pause).not.toHaveBeenCalled();

    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    // Tizen reports its media keys by key code
    fireEvent.keyDown(document.body, { key: 'Unidentified', keyCode: 10252 });
    expect(pause).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: 'MediaPlay' });
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('hides the header with the controls and reveals both on pointer movement', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const view = render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = await screen.findByLabelText('Toy Story 5');
    vi.useFakeTimers();
    try {
      Object.defineProperty(video, 'paused', { configurable: true, value: false });
      fireEvent.play(video);
      act(() => vi.advanceTimersByTime(3000));
      // The header (Back and the logo) fades out with the controls
      expect(screen.getByRole('banner', { hidden: true })).toHaveAttribute('data-hidden');
      expect(screen.queryByRole('slider', { name: 'Seek' })).not.toBeInTheDocument();
      // With the controls hidden, a remote's Up or Down shows them with the focus on play/pause
      const controls = screen.getByLabelText('Playback controls');
      act(() => controls.focus());
      fireEvent.keyDown(controls, { key: 'ArrowDown' });
      expect(screen.getByRole('slider', { name: 'Seek' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Pause' })).toHaveFocus();
      act(() => vi.advanceTimersByTime(3000));
      fireEvent.pointerMove(controls);
      expect(screen.getByRole('banner')).not.toHaveAttribute('data-hidden');
      expect(screen.getByRole('button', { name: /Back to details/ })).toBeInTheDocument();
      expect(screen.getByAltText('Miauwatch logo')).toBeInTheDocument();
      expect(screen.getByRole('slider', { name: 'Seek' })).toBeInTheDocument();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('hides the controls while playing wherever focus is, and the first key only shows them', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const view = render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => {});
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.durationChange(video);
    fireEvent.play(video);
    await waitFor(() => expect(screen.getByRole('slider', { name: 'Seek' })).toBeEnabled());
    const press = (key: string) =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
    act(() => screen.getByLabelText('Playback controls').focus());
    press('ArrowDown');
    const pauseButton = screen.getByRole('button', { name: 'Pause' });
    expect(pauseButton).toHaveFocus();

    vi.useFakeTimers();
    try {
      // The wait starts again from the last input (under the fake clock)
      fireEvent.pointerMove(screen.getByLabelText('Playback controls'));
      act(() => vi.advanceTimersByTime(3000));
      // Focus on a control doesn't keep them up
      expect(screen.getByRole('banner', { hidden: true })).toHaveAttribute('data-hidden');
      // Confirm on the hidden Pause button only shows the controls
      press('Enter');
      expect(pause).not.toHaveBeenCalled();
      expect(screen.getByRole('banner')).not.toHaveAttribute('data-hidden');
      expect(pauseButton).toHaveFocus();
      // Once shown, it acts
      press('Enter');
      expect(pause).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('seeks with Left and Right while the controls are hidden, then focuses play/pause', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const view = render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.durationChange(video);
    fireEvent.play(video);
    await waitFor(() => expect(screen.getByRole('slider', { name: 'Seek' })).toBeEnabled());
    const controls = screen.getByLabelText('Playback controls');
    act(() => controls.focus());
    vi.useFakeTimers();
    try {
      // The wait starts again from the last input (under the fake clock)
      fireEvent.pointerMove(controls);
      act(() => vi.advanceTimersByTime(3000));
      expect(screen.getByRole('banner', { hidden: true })).toHaveAttribute('data-hidden');
      fireEvent.keyDown(controls, { key: 'ArrowRight' });
      expect(video.currentTime).toBe(10);
      const pauseButton = screen.getByRole('button', { name: 'Pause' });
      expect(pauseButton).toHaveFocus();
      // Shown now, play/pause keeps seeking
      fireEvent.timeUpdate(video);
      fireEvent.keyDown(pauseButton, { key: 'ArrowRight' });
      expect(video.currentTime).toBe(20);
      expect(pauseButton).toHaveFocus();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('shows hidden controls before a focused volume slider takes Left or Right', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const view = render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.durationChange(video);
    fireEvent.play(video);
    await waitFor(() => expect(screen.getByRole('slider', { name: 'Seek' })).toBeEnabled());
    const press = (key: string) =>
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
    act(() => screen.getByLabelText('Playback controls').focus());
    // Down to play/pause, Down to the row under the bar, then along it to the volume
    press('ArrowDown');
    press('ArrowDown');
    press('ArrowRight');
    press('ArrowRight');
    press('ArrowRight');
    press('ArrowRight');
    const volume = screen.getByRole('slider', { name: 'Volume' });
    expect(volume.closest('[data-focused]')).not.toBeNull();
    vi.useFakeTimers();
    try {
      fireEvent.pointerMove(screen.getByLabelText('Playback controls'));
      act(() => vi.advanceTimersByTime(3000));
      expect(screen.getByRole('banner', { hidden: true })).toHaveAttribute('data-hidden');
      press('ArrowLeft');
      // The gate took it: the volume stays, and the press shows the controls on play/pause
      expect(video.volume).toBe(1);
      expect(screen.getByRole('banner')).not.toHaveAttribute('data-hidden');
      expect(screen.getByRole('button', { name: 'Pause' })).toHaveFocus();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('moves the focus from Back to the video when the header hides', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const onBack = vi.fn();
    const view = render(<PlayerView playable={playable} title="Toy Story 5" onBack={onBack} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.play(video);
    const controls = screen.getByLabelText('Playback controls');
    act(() => controls.focus());
    fireEvent.keyDown(controls, { key: 'ArrowUp' });
    expect(screen.getByRole('button', { name: /Back to details/ })).toHaveFocus();
    vi.useFakeTimers();
    try {
      fireEvent.pointerMove(controls);
      act(() => vi.advanceTimersByTime(3000));
      expect(screen.getByRole('banner', { hidden: true })).toHaveAttribute('data-hidden');
      expect(controls).toHaveFocus();
      // The remote's Back still leaves the player
      fireEvent.keyDown(controls, { key: 'GoBack' });
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('keeps the controls up while paused', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const view = render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = await screen.findByLabelText('Toy Story 5');
    vi.useFakeTimers();
    try {
      Object.defineProperty(video, 'paused', { configurable: true, value: true });
      fireEvent.pause(video);
      // Arms the hide timer under the fake clock, so the wait below would hide them if it could
      fireEvent.pointerMove(screen.getByLabelText('Playback controls'));
      act(() => vi.advanceTimersByTime(10_000));
      expect(screen.getByRole('banner')).not.toHaveAttribute('data-hidden');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('keeps the controls up while the subtitle panel is open', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const view = render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = await screen.findByLabelText('Toy Story 5');
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.play(video);
    vi.useFakeTimers();
    try {
      fireEvent.pointerMove(screen.getByLabelText('Playback controls'));
      fireEvent.click(screen.getByRole('button', { name: 'Subtitles' }));
      act(() => vi.advanceTimersByTime(10_000));
      expect(screen.getByRole('banner')).not.toHaveAttribute('data-hidden');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('resumes imported percentage progress against the actual video duration', async () => {
    resumeEntry.current = {
      playable,
      state: 'paused',
      positionSeconds: 50,
      durationSeconds: 100,
      updatedAt: '2026-10-04T10:00:00Z',
    };
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 200 });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(100);
    fireEvent.playing(video);
    expect(updateProgress).toHaveBeenLastCalledWith({
      playable,
      state: 'playing',
      positionSeconds: 100,
      durationSeconds: 200,
      streamingKey: 'streaming-key',
    });
  });

  it('does not report playing heartbeats while paused and reports completion once', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const view = render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Toy Story 5')) as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 200 });
    video.currentTime = 50;
    Object.defineProperty(video, 'paused', { configurable: true, value: true });
    fireEvent.loadedMetadata(video);
    fireEvent.pause(video);
    vi.useFakeTimers();
    try {
      act(() => vi.advanceTimersByTime(20_000));
      expect(updateProgress).toHaveBeenCalledTimes(1);
      expect(updateProgress).toHaveBeenLastCalledWith({
        playable,
        state: 'paused',
        positionSeconds: 50,
        durationSeconds: 200,
        streamingKey: 'streaming-key',
      });
      video.currentTime = 200;
      fireEvent.ended(video);
      act(() => vi.advanceTimersByTime(20_000));
      view.unmount();
      expect(updateProgress).toHaveBeenCalledTimes(2);
      expect(updateProgress).toHaveBeenLastCalledWith({
        playable,
        state: 'completed',
        positionSeconds: 200,
        durationSeconds: 200,
        streamingKey: 'streaming-key',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('updates a cold session when the browser can play the source', async () => {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({ ...session, preparation: { ...session.preparation, state: 'cold' } }),
    });
    render(<PlayerView playable={playable} title="Toy Story 5" onBack={vi.fn()} />);

    const video = await screen.findByLabelText('Toy Story 5');
    expect(screen.getByText('Preparing “Toy Story 5” for playback…')).toBeInTheDocument();
    fireEvent.canPlay(video);
    expect(screen.getByText('Ready to play “Toy Story 5”.')).toBeInTheDocument();
  });

  it('starts an unprobed source directly and moves to converted audio when its probe arrives', async () => {
    createSession.mockReturnValue({
      unwrap: () => Promise.resolve({ ...session, deliveryPending: true }),
    });
    const { store } = render(
      <PlayerView playable={playable} title="Optimistic fixture" onBack={vi.fn()} />
    );
    const video = (await screen.findByLabelText('Optimistic fixture')) as HTMLVideoElement;
    await waitFor(() => expect(video.getAttribute('src')).toBe('/api/stream/streaming-key'));
    // The browser rejecting the unprobed audio is not a failure until the delivery is known.
    fireEvent.error(video);
    expect(screen.queryByText(/could not load the selected source/)).not.toBeInTheDocument();
    video.currentTime = 42;
    act(() => {
      store.dispatch(
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: session.playbackId,
          update: {
            type: 'delivery',
            delivery: {
              mode: 'audio-transcode',
              audioCodec: 'ac3',
              durationSeconds: 200,
              mimeType: 'video/mp4',
            },
            streamUrl: '/api/stream/streaming-key/audio',
          },
        })
      );
    });
    await waitFor(() => expect(startAudioPlayback).toHaveBeenCalled());
    expect(startAudioPlayback.mock.lastCall?.[0]).toMatchObject({
      url: '/api/stream/streaming-key/audio',
      startSeconds: 42,
      durationSeconds: 200,
    });
  });

  it('moves to the next source after each failed stream until none is new', async () => {
    const withSource = (id: number, position: number) => ({
      ...session,
      source: { ...session.source, id },
      sourceAttempt: { position, total: 3 },
    });
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(withSource(9, 1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(withSource(10, 2)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(withSource(11, 3)) })
      .mockReturnValue({
        unwrap: () =>
          Promise.reject({
            status: 404,
            data: { error: 'No playable source available', reason: 'not_found' },
          }),
      });
    render(<PlayerView playable={playable} title="Failing fixture" onBack={vi.fn()} />);

    for (const expectedCalls of [2, 3, 4]) {
      const video = (await screen.findByLabelText('Failing fixture')) as HTMLVideoElement;
      fireEvent.error(video);
      await waitFor(() => expect(createSession).toHaveBeenCalledTimes(expectedCalls));
    }

    expect(
      await screen.findByText(
        'None of the sources for “Failing fixture” could be played. Try again.'
      )
    ).toBeInTheDocument();
    expect(createSession).toHaveBeenCalledTimes(4);
    // Each retry tells the backend which sources already failed in this browser.
    expect(createSession.mock.calls.map(([request]) => request.avoidSourceIds)).toEqual([
      undefined,
      [9],
      [9, 10],
      [9, 10, 11],
    ]);
  });

  it('keeps the repeat guard when the backend returns a source that already failed', async () => {
    const withSource = (id: number) => ({ ...session, source: { ...session.source, id } });
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(withSource(9)) })
      .mockReturnValue({ unwrap: () => Promise.resolve(withSource(9)) });
    render(<PlayerView playable={playable} title="Repeat fixture" onBack={vi.fn()} />);

    fireEvent.error(await screen.findByLabelText('Repeat fixture'));

    expect(
      await screen.findByText(
        'None of the sources for “Repeat fixture” could be played. Try again.'
      )
    ).toBeInTheDocument();
    expect(createSession).toHaveBeenCalledTimes(2);
  });

  it('requests a new session when the optimistic source cannot play here', async () => {
    // The new session is another playback: the recreate update was for the first one only
    createSession
      .mockReturnValueOnce({
        unwrap: () => Promise.resolve({ ...session, deliveryPending: true }),
      })
      .mockReturnValue({
        unwrap: () =>
          Promise.resolve({ ...session, playbackId: 'playback-2', deliveryPending: true }),
      });
    const { store } = render(
      <PlayerView playable={playable} title="Recreate fixture" onBack={vi.fn()} />
    );
    await screen.findByLabelText('Recreate fixture');
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    act(() => {
      store.dispatch(
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: session.playbackId,
          update: { type: 'recreate', reason: 'needs H.264' },
        })
      );
    });
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(createSession).toHaveBeenCalledTimes(2);
  });

  it('moves to the next source when a held stream failure is settled by a probe that gave up', async () => {
    createSession.mockReturnValue({
      unwrap: () => Promise.resolve({ ...session, deliveryPending: true }),
    });
    const { store } = render(
      <PlayerView playable={playable} title="Unprobed fixture" onBack={vi.fn()} />
    );
    const video = (await screen.findByLabelText('Unprobed fixture')) as HTMLVideoElement;
    await waitFor(() => expect(video.getAttribute('src')).toBe('/api/stream/streaming-key'));
    // Held: the delivery is not known yet
    fireEvent.error(video);
    expect(createSession).toHaveBeenCalledTimes(1);
    act(() => {
      store.dispatch(
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: session.playbackId,
          update: { type: 'unprobed' },
        })
      );
    });
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
    expect(createSession.mock.lastCall?.[0].avoidSourceIds).toEqual([session.source.id]);
  });

  it('moves to the next source when the stream fails after the probe gave up', async () => {
    createSession.mockReturnValue({
      unwrap: () => Promise.resolve({ ...session, deliveryPending: true }),
    });
    const { store } = render(
      <PlayerView playable={playable} title="Unprobed fixture" onBack={vi.fn()} />
    );
    const video = (await screen.findByLabelText('Unprobed fixture')) as HTMLVideoElement;
    await waitFor(() => expect(video.getAttribute('src')).toBe('/api/stream/streaming-key'));
    act(() => {
      store.dispatch(
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: session.playbackId,
          update: { type: 'unprobed' },
        })
      );
    });
    // No delivery will come: the failure is final at once, not held
    fireEvent.error(video);
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
    expect(createSession.mock.lastCall?.[0].avoidSourceIds).toEqual([session.source.id]);
  });

  it('offers a source found with the viewer audio, and plays it when chosen', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const { store } = render(
      <PlayerView playable={playable} title="Audio offer fixture" onBack={vi.fn()} />
    );
    const video = (await screen.findByLabelText('Audio offer fixture')) as HTMLVideoElement;
    await waitFor(() => expect(video.getAttribute('src')).toBe('/api/stream/streaming-key'));
    act(() => {
      store.dispatch(
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: session.playbackId,
          update: { type: 'audio-found', sourceId: 7, language: 'en' },
        })
      );
    });
    // An offer, not a delivery: the stream plays on
    expect(video.getAttribute('src')).toBe('/api/stream/streaming-key');
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to English audio' }));
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
    expect(createSession.mock.lastCall?.[0].sourceId).toBe(7);
    expect(screen.queryByRole('button', { name: 'Switch to English audio' })).toBeNull();

    // The switch is the viewer's choice: reported with progress, for the next episode
    const playing = (await screen.findByLabelText('Audio offer fixture')) as HTMLVideoElement;
    Object.defineProperty(playing, 'duration', { configurable: true, value: 100 });
    playing.currentTime = 20;
    fireEvent.pause(playing);
    await waitFor(() =>
      expect(updateProgress).toHaveBeenCalledWith(expect.objectContaining({ audioLanguage: 'en' }))
    );
  });

  it('puts away the audio offer when the viewer keeps the audio', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    const { store } = render(
      <PlayerView playable={playable} title="Audio offer fixture" onBack={vi.fn()} />
    );
    await screen.findByLabelText('Audio offer fixture');
    act(() => {
      store.dispatch(
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: session.playbackId,
          update: { type: 'audio-found', sourceId: 7, language: 'en' },
        })
      );
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Keep this audio' }));
    expect(screen.queryByRole('button', { name: 'Switch to English audio' })).toBeNull();
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('resumes converted audio on the full movie timeline and reports original progress', async () => {
    resumeEntry.current = {
      playable,
      state: 'paused',
      positionSeconds: 50,
      durationSeconds: 100,
      updatedAt: '2026-10-07T10:00:00Z',
    };
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          streamUrl: '/api/stream/key/audio',
          delivery: {
            mode: 'audio-transcode',
            audioCodec: 'ac3',
            durationSeconds: 200,
            mimeType: 'video/mp4',
          },
        }),
    });
    render(<PlayerView playable={playable} title="Audio fixture" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Audio fixture')) as HTMLVideoElement;
    await waitFor(() => expect(startAudioPlayback).toHaveBeenCalled());
    expect(startAudioPlayback.mock.lastCall?.[0]).toMatchObject({
      startSeconds: 100,
      durationSeconds: 200,
    });
    video.currentTime = 105;
    act(() => startAudioPlayback.mock.lastCall?.[0].onReady());
    fireEvent.playing(video);
    expect(updateProgress).toHaveBeenLastCalledWith({
      playable,
      state: 'playing',
      positionSeconds: 105,
      durationSeconds: 200,
      streamingKey: 'streaming-key',
    });
  });

  it('switches source audio language at the current position without changing playback intent', async () => {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          delivery: {
            mode: 'audio-transcode',
            audioCodec: 'ac3',
            durationSeconds: 120,
            mimeType: 'video/mp4',
            defaultAudioTrackIndex: 0,
            audioTracks: [
              {
                index: 0,
                language: 'fra',
                title: null,
                codec: 'ac3',
                channels: 6,
                isDefault: true,
              },
              {
                index: 1,
                language: 'eng',
                title: null,
                codec: 'ac3',
                channels: 6,
                isDefault: false,
              },
            ],
          },
        }),
    });
    render(<PlayerView playable={playable} title="Languages" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Languages')) as HTMLVideoElement;
    await waitFor(() => expect(startAudioPlayback).toHaveBeenCalled());
    video.currentTime = 45;
    act(() => startAudioPlayback.mock.lastCall?.[0].onReady());
    fireEvent.timeUpdate(video);
    fireEvent.click(screen.getByRole('button', { name: 'Audio' }));
    expect(screen.getByRole('radio', { name: 'French' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'English' }));
    expect(startAudioPlayback.mock.lastCall?.[0]).toMatchObject({
      startSeconds: 45,
      audioTrackIndex: 1,
      autoplay: false,
    });
    video.currentTime = 0;
    fireEvent.timeUpdate(video);
    expect(screen.getByRole('slider', { name: 'Seek' })).toHaveValue('45');
  });

  it('reports a synced track out of sync and plays the release its audio comes from', async () => {
    const synced = {
      ...session,
      delivery: {
        mode: 'audio-transcode',
        audioCodec: 'aac',
        durationSeconds: 120,
        mimeType: 'video/mp4',
        defaultAudioTrackIndex: 1,
        audioTracks: [
          { index: 0, language: 'eng', title: null, codec: 'aac', channels: 2, isDefault: true },
          {
            index: 1,
            language: 'ita',
            title: null,
            codec: 'aac',
            channels: 2,
            isDefault: false,
            synced: true,
            syncedFrom: 9,
          },
        ],
      },
    };
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(synced) });
    render(<PlayerView playable={playable} title="Synced" onBack={vi.fn()} />);
    await screen.findByLabelText('Synced');
    fireEvent.click(screen.getByRole('button', { name: 'Audio' }));
    fireEvent.click(screen.getByRole('button', { name: 'Italian tracks and sources' }));
    const calls = createSession.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Report out of sync' }));

    expect(reportOutOfSync).toHaveBeenCalledWith({
      playbackId: session.playbackId,
      fromSourceId: 9,
      language: 'it',
    });
    await waitFor(() => expect(createSession.mock.calls.length).toBe(calls + 1));
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ sourceId: 9 });
  });

  it.each([
    ['fra', false],
    ['eng', true],
  ] as const)(
    'turns subtitles on for %s audio only when it differs from the subtitle language',
    async (language, localOnly) => {
      createSession.mockReturnValue({
        unwrap: () =>
          Promise.resolve({
            ...session,
            delivery: {
              mode: 'audio-transcode',
              audioCodec: 'ac3',
              durationSeconds: 120,
              mimeType: 'video/mp4',
              defaultAudioTrackIndex: 0,
              audioTracks: [
                { index: 0, language, title: null, codec: 'ac3', channels: 6, isDefault: true },
              ],
            },
          }),
      });
      render(<PlayerView playable={playable} title="Foreign audio" onBack={vi.fn()} />);
      await waitFor(() => expect(searchSubtitles).toHaveBeenCalled());
      expect(searchSubtitles).toHaveBeenCalledWith(
        localOnly
          ? expect.objectContaining({ language: 'en', localOnly: true })
          : expect.not.objectContaining({ localOnly: true })
      );
    }
  );

  it('plays an episode in the languages chosen for its show, and reports them', async () => {
    const episode = (episodeNumber: number) => ({
      kind: 'episode' as const,
      showMediaId: 9001,
      seasonNumber: 1,
      episodeNumber,
    });
    progressEntries.current = [
      {
        playable: episode(2),
        positionSeconds: 1400,
        durationSeconds: 1400,
        state: 'completed',
        updatedAt: '2026-12-12T10:00:00Z',
        audioLanguage: 'en',
        subtitleLanguage: 'it',
      },
    ];
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    render(<PlayerView playable={episode(3)} title="Episode 3" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Episode 3')) as HTMLVideoElement;
    expect(createSession.mock.calls[0]![0].preferences.audioLanguage).toBe('en');
    // Italian subtitles turned on, from any provider
    await waitFor(() =>
      expect(searchSubtitles).toHaveBeenCalledWith(
        expect.objectContaining({ language: 'it', refresh: false })
      )
    );
    expect(searchSubtitles).toHaveBeenCalledWith(expect.not.objectContaining({ localOnly: true }));

    Object.defineProperty(video, 'duration', { configurable: true, value: 100 });
    video.currentTime = 20;
    fireEvent.pause(video);
    await waitFor(() =>
      expect(updateProgress).toHaveBeenCalledWith(
        expect.objectContaining({
          playable: episode(3),
          audioLanguage: 'en',
          subtitleLanguage: 'it',
        })
      )
    );
  });

  it('carries the audio chosen in an episode to the next one before its report is saved', async () => {
    const episode = (episodeNumber: number) => ({
      kind: 'episode' as const,
      showMediaId: 9001,
      seasonNumber: 1,
      episodeNumber,
    });
    const track = (index: number, language: string) => ({
      index,
      language,
      title: null,
      codec: 'ac3',
      channels: 6,
      isDefault: index === 0,
    });
    progressEntries.current = [];
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          delivery: {
            mode: 'audio-transcode',
            audioCodec: 'ac3',
            durationSeconds: 120,
            mimeType: 'video/mp4',
            defaultAudioTrackIndex: 0,
            audioTracks: [track(0, 'fra'), track(1, 'eng')],
          },
        }),
    });
    const view = render(<PlayerView playable={episode(3)} title="Episode 3" onBack={vi.fn()} />);
    await screen.findByLabelText('Episode 3');
    await waitFor(() => expect(startAudioPlayback).toHaveBeenCalled());
    act(() => startAudioPlayback.mock.lastCall?.[0].onReady());
    fireEvent.click(screen.getByRole('button', { name: 'Audio' }));
    fireEvent.click(screen.getByRole('radio', { name: 'English' }));

    // The cached progress list doesn't have the choice yet
    const requests = createSession.mock.calls.length;
    view.rerender(<PlayerView playable={episode(4)} title="Episode 4" onBack={vi.fn()} />);
    await waitFor(() => expect(createSession.mock.calls.length).toBeGreaterThan(requests));
    expect(createSession.mock.lastCall![0]).toMatchObject({
      playable: episode(4),
      preferences: expect.objectContaining({ audioLanguage: 'en' }),
    });
  });

  it('keeps subtitles off for a show whose subtitles were turned off', async () => {
    const episode = (episodeNumber: number) => ({
      kind: 'episode' as const,
      showMediaId: 9001,
      seasonNumber: 1,
      episodeNumber,
    });
    progressEntries.current = [
      {
        playable: episode(2),
        positionSeconds: 1400,
        durationSeconds: 1400,
        state: 'completed',
        updatedAt: '2026-12-12T10:00:00Z',
        subtitleLanguage: null,
      },
    ];
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          delivery: {
            mode: 'direct',
            durationSeconds: 120,
            mimeType: 'video/mp4',
            defaultAudioTrackIndex: 0,
            audioTracks: [
              {
                index: 0,
                language: 'jpn',
                title: null,
                codec: 'aac',
                channels: 2,
                isDefault: true,
              },
            ],
          },
        }),
    });
    render(<PlayerView playable={episode(3)} title="Episode 3" onBack={vi.fn()} />);
    // Foreign audio would turn them on, but the viewer turned them off for this show
    await waitFor(() =>
      expect(searchSubtitles).toHaveBeenCalledWith(expect.objectContaining({ localOnly: true }))
    );
    expect(searchSubtitles).not.toHaveBeenCalledWith(
      expect.not.objectContaining({ localOnly: true })
    );
  });

  it('turns subtitles on when foreign audio arrives with a delivery after the session', async () => {
    createSession.mockReturnValue({
      unwrap: () => Promise.resolve({ ...session, deliveryPending: true }),
    });
    const { store } = render(
      <PlayerView playable={playable} title="Late delivery" onBack={vi.fn()} />
    );
    await waitFor(() =>
      expect(searchSubtitles).toHaveBeenCalledWith(expect.objectContaining({ localOnly: true }))
    );
    searchSubtitles.mockClear();
    act(() => {
      store.dispatch(
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: session.playbackId,
          update: {
            type: 'delivery',
            delivery: {
              mode: 'direct',
              durationSeconds: 200,
              mimeType: 'video/mp4',
              defaultAudioTrackIndex: 0,
              audioTracks: [
                {
                  index: 0,
                  language: 'jpn',
                  title: null,
                  codec: 'aac',
                  channels: 2,
                  isDefault: true,
                },
              ],
            },
            streamUrl: '/api/stream/streaming-key',
          },
        })
      );
    });
    await waitFor(() =>
      expect(searchSubtitles).toHaveBeenCalledWith(expect.not.objectContaining({ localOnly: true }))
    );
  });

  it.each(['embedded', 'torrent'] as const)(
    'offers %s subtitles without provider setup and loads them on the media clock',
    async provider => {
      createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
      searchSubtitles.mockReturnValue({
        unwrap: () =>
          Promise.resolve({
            configured: false,
            available: true,
            candidates: [
              {
                id: 'local-candidate',
                provider,
                fileId: `9:${provider}:2`,
                language: 'en',
                languageLabel: 'English',
                release: 'Local English',
                hearingImpaired: false,
                trusted: false,
                match: 'file',
                filenameSimilarity: null,
              },
            ],
          }),
      });
      const subtitles = stubSubtitleTrack();
      try {
        const view = render(
          <PlayerView playable={playable} title="Local subtitles" onBack={vi.fn()} />
        );
        const video = (await screen.findByLabelText('Local subtitles')) as HTMLVideoElement;
        await waitFor(() =>
          expect(searchSubtitles).toHaveBeenCalledWith(
            expect.objectContaining({ localOnly: true, refresh: false })
          )
        );
        fireEvent.click(screen.getByRole('button', { name: 'Subtitles' }));
        fireEvent.click(await screen.findByRole('button', { name: 'English tracks' }));
        fireEvent.click(await screen.findByRole('radio', { description: /Local English/ }));
        await waitFor(() => expect(subtitles.subtitleRequests()).toHaveLength(1));
        expect(subtitles.subtitleRequests()[0]).toContain('local-candidate');
        video.currentTime = 70;
        fireEvent.seeked(video);
        if (provider === 'embedded') {
          // The next window is added to the cues already loaded
          await waitFor(() => expect(subtitles.subtitleRequests()).toHaveLength(2));
          expect(subtitles.subtitleRequests()[1]).toContain('&start=60');
        } else {
          // A sidecar arrives whole, once
          expect(subtitles.subtitleRequests()).toHaveLength(1);
          expect(subtitles.subtitleRequests()[0]).not.toContain('start=');
        }
        expect(
          JSON.parse(window.localStorage.getItem('miauwatch.media-subtitles.anonymous.m:123')!)
        ).toMatchObject({ selectedFileId: `9:${provider}:2` });
        view.unmount();
      } finally {
        subtitles.restore();
      }
    }
  );

  it('loads selected subtitles from the API route with their track enabled', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    searchSubtitles.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          configured: true,
          available: true,
          candidates: [
            {
              id: 'candidate-1',
              fileId: 42,
              language: 'en',
              languageLabel: 'English',
              release: 'A long release',
              filenameSimilarity: 94,
              hearingImpaired: false,
              trusted: true,
              match: 'file',
            },
          ],
        }),
    });
    const subtitles = stubSubtitleTrack('WEBVTT\n\n00:10.000 --> 00:12.000\nPreview word\n');
    const view = render(
      <PlayerView playable={playable} title="Subtitles fixture" onBack={vi.fn()} />
    );
    await screen.findByLabelText('Subtitles fixture');
    fireEvent.click(screen.getByRole('button', { name: 'Subtitles' }));
    // A language's tracks, where more are searched for online
    fireEvent.click(await screen.findByRole('button', { name: 'English tracks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Search online' }));
    const select = await screen.findByRole('radio', { description: /A long release/ });
    expect(screen.queryByText(/Filename match/)).not.toBeInTheDocument();
    try {
      fireEvent.click(select);
      await waitFor(() => expect(subtitles.cues).toHaveLength(1));
      expect(subtitles.subtitleRequests()[0]).toMatch(
        /\/api\/subtitles\/tracks\/candidate-1\?streamingKey=streaming-key$/
      );
      // The player draws the cues itself, so the browser's renderer stays hidden
      expect(subtitles.textTrack.mode).toBe('hidden');
      expect(screen.queryByTestId('subtitle-caption')).toBeNull();
      subtitles.textTrack.activeCues = [subtitles.cues[0]];
      subtitles.cueChange();
      expect(screen.getByTestId('subtitle-caption')).toHaveTextContent('Preview word');
      subtitles.textTrack.activeCues = [];
      subtitles.cueChange();
      expect(screen.queryByTestId('subtitle-caption')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      fireEvent.click(screen.getByRole('button', { name: /Synchronize subtitles/ }));
      expect(screen.getByText('Preview word')).toBeInTheDocument();
      expect(screen.getByLabelText('Now')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Subtitles 5 seconds later' }));
      expect(subtitles.cues[0].startTime).toBe(15);
      expect(subtitles.cues[0].endTime).toBe(17);
      expect(screen.getByText('Timing adjustment: +5s')).toBeInTheDocument();
      expect(
        JSON.parse(window.localStorage.getItem('miauwatch.media-subtitles.anonymous.m:123')!)
      ).toMatchObject({
        selectedFileId: 42,
        offset: 5,
        language: 'en',
      });
      view.unmount();
    } finally {
      subtitles.restore();
    }
  });

  it('automatically restores a media subtitle list, selection and sync using stable candidate IDs', async () => {
    window.localStorage.setItem(
      'miauwatch.media-subtitles.anonymous.m:123',
      JSON.stringify({
        language: 'en',
        hearingImpaired: false,
        selectedFileId: 42,
        offset: 10.25,
      })
    );
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(session) });
    searchSubtitles.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          configured: true,
          available: true,
          candidates: [
            {
              id: 'fresh-candidate',
              fileId: 42,
              language: 'en',
              languageLabel: 'English',
              release: 'Remembered release',
              hearingImpaired: false,
              trusted: true,
              match: 'release',
            },
          ],
        }),
    });
    const subtitles = stubSubtitleTrack();
    try {
      const view = render(
        <PlayerView playable={playable} title="Remembered media" onBack={vi.fn()} />
      );
      await waitFor(() =>
        expect(subtitles.subtitleRequests()).toContainEqual(
          expect.stringContaining('fresh-candidate')
        )
      );
      expect(searchSubtitles).toHaveBeenCalledWith({
        streamingKey: session.streamingKey,
        language: 'en',
        refresh: false,
      });
      fireEvent.click(screen.getByRole('button', { name: 'Subtitles' }));
      expect(screen.getByRole('button', { name: /Synchronize subtitles/ })).toHaveTextContent(
        '+10.25s'
      );
      view.unmount();
    } finally {
      subtitles.restore();
    }
  });

  it('restores another media only after its own playback grant is created', async () => {
    window.localStorage.setItem(
      'miauwatch.media-subtitles.anonymous.m:124',
      JSON.stringify({
        language: 'fr',
        hearingImpaired: false,
        selectedFileId: null,
        offset: 0,
      })
    );
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(session) })
      .mockReturnValueOnce({
        unwrap: () => Promise.resolve({ ...session, streamingKey: 'second-media-key' }),
      });
    searchSubtitles.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          configured: true,
          available: true,
          candidates: [],
        }),
    });
    const view = render(<PlayerView playable={playable} title="First media" onBack={vi.fn()} />);
    await screen.findByLabelText('First media');
    view.rerender(
      <PlayerView
        playable={{ kind: 'movie', mediaId: 124 }}
        title="Second media"
        onBack={vi.fn()}
      />
    );
    await waitFor(() => expect(searchSubtitles).toHaveBeenCalledTimes(2));
    expect(searchSubtitles).toHaveBeenCalledWith({
      streamingKey: 'second-media-key',
      language: 'fr',
      refresh: false,
    });
  });

  it('cancels conversion on seeks and keeps playback intent across rapid seeks', async () => {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          delivery: {
            mode: 'audio-transcode',
            audioCodec: 'ac3',
            durationSeconds: 120,
            mimeType: 'video/mp4',
          },
        }),
    });
    const view = render(<PlayerView playable={playable} title="Audio fixture" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Audio fixture')) as HTMLVideoElement;
    await waitFor(() => expect(startAudioPlayback).toHaveBeenCalled());
    act(() => startAudioPlayback.mock.lastCall?.[0].onReady());
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.change(screen.getByRole('slider', { name: 'Seek' }), { target: { value: '45' } });
    expect(stopAudioPlayback).toHaveBeenCalledTimes(1);
    expect(startAudioPlayback.mock.lastCall?.[0]).toMatchObject({
      startSeconds: 45,
      autoplay: true,
    });
    video.currentTime = 0;
    fireEvent.timeUpdate(video);
    fireEvent.durationChange(video);
    expect(screen.getByRole('slider', { name: 'Seek' })).toHaveValue('45');
    Object.defineProperty(video, 'paused', { configurable: true, value: true });
    fireEvent.pause(video);
    expect(screen.getByRole('slider', { name: 'Seek' })).toHaveValue('45');
    fireEvent.change(screen.getByRole('slider', { name: 'Seek' }), { target: { value: '90' } });
    expect(startAudioPlayback.mock.lastCall?.[0]).toMatchObject({
      startSeconds: 90,
      autoplay: true,
    });
    const controls = screen.getByLabelText('Playback controls');
    act(() => controls.focus());
    act(() => {
      fireEvent.keyDown(controls, { key: 'ArrowRight' });
      fireEvent.keyDown(controls, { key: 'ArrowRight' });
    });
    expect(startAudioPlayback.mock.lastCall?.[0]).toMatchObject({
      startSeconds: 110,
      autoplay: true,
    });
    view.unmount();
    expect(stopAudioPlayback).toHaveBeenCalledTimes(4);
  });

  it('searches ahead at playback start and leaves the next episode download to the server', async () => {
    const nextEpisode = {
      playable: { kind: 'episode' as const, showMediaId: 9001, seasonNumber: 1, episodeNumber: 2 },
      title: 'Episode 2',
    };
    const nextSession = { ...session, streamingKey: 'next-key', streamUrl: '/api/stream/next-key' };
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(session) })
      .mockReturnValue({ unwrap: () => Promise.resolve(nextSession) });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      body: { cancel: vi.fn() },
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      render(
        <PlayerView
          playable={playable}
          title="Episode 1"
          onBack={vi.fn()}
          nextEpisode={nextEpisode}
          onPlayNext={vi.fn()}
        />
      );
      const video = (await screen.findByLabelText('Episode 1')) as HTMLVideoElement;
      await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
      expect(createSession).toHaveBeenLastCalledWith(
        expect.objectContaining({ playable: nextEpisode.playable, deferDownload: true })
      );

      Object.defineProperty(video, 'duration', { configurable: true, value: 100 });
      video.currentTime = 90;
      fireEvent.timeUpdate(video);
      await act(async () => {
        await Promise.resolve();
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(createSession).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['Enter', 'ArrowRight'])(
    'focuses the next episode prompt with hidden controls and handles %s',
    async key => {
      const nextEpisode = {
        playable: {
          kind: 'episode' as const,
          showMediaId: 9001,
          seasonNumber: 1,
          episodeNumber: 2,
        },
        title: 'Episode 2',
      };
      createSession.mockReturnValue({
        unwrap: () =>
          Promise.resolve({
            ...session,
            delivery: {
              mode: 'direct',
              durationSeconds: 120,
              creditsStartSeconds: 80,
              mimeType: 'video/mp4',
            },
          }),
      });
      const onPlayNext = vi.fn();
      const view = render(
        <PlayerView
          playable={playable}
          title="Episode 1"
          onBack={vi.fn()}
          nextEpisode={nextEpisode}
          onPlayNext={onPlayNext}
        />
      );
      const video = (await screen.findByLabelText('Episode 1')) as HTMLVideoElement;
      await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
      Object.defineProperty(video, 'paused', { configurable: true, value: false });
      fireEvent.play(video);
      vi.useFakeTimers();
      try {
        fireEvent.pointerMove(screen.getByLabelText('Playback controls'));
        act(() => vi.advanceTimersByTime(3000));
        video.currentTime = 80;
        fireEvent.timeUpdate(video);
        const next = screen.getByRole('button', { name: 'Play next episode (5s)' });
        expect(next).toHaveFocus();
        expect(next).toHaveAttribute('data-progress');
        video.currentTime = 82;
        fireEvent.timeUpdate(video);
        expect(next.querySelector('[aria-hidden="true"]')).toHaveStyle({
          animationDelay: '-2000ms',
        });
        fireEvent.keyDown(next, { key });
        if (key === 'Enter') expect(onPlayNext).toHaveBeenCalledTimes(1);
        else {
          expect(screen.getByRole('button', { name: 'Stay on this episode' })).toHaveFocus();
          expect(next).not.toHaveAttribute('data-progress');
          video.currentTime = 86;
          fireEvent.timeUpdate(video);
          expect(onPlayNext).not.toHaveBeenCalled();
        }
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    }
  );

  it('uses a five-second chapter countdown and suppresses auto-next for combined files', async () => {
    const nextEpisode = {
      playable: { kind: 'episode' as const, showMediaId: 9001, seasonNumber: 1, episodeNumber: 2 },
      title: 'Episode 2',
    };
    const currentSession = {
      ...session,
      episodeMatchKind: 'single' as const,
      delivery: {
        mode: 'direct' as const,
        audioCodec: null,
        durationSeconds: 120,
        creditsStartSeconds: 80,
        mimeType: 'video/mp4',
      },
    };
    const nextSession = { ...session, streamingKey: 'next-key', streamUrl: '/api/stream/next-key' };
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(currentSession) })
      .mockReturnValue({ unwrap: () => Promise.resolve(nextSession) });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      body: { cancel: vi.fn() },
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const onPlayNext = vi.fn();
      const view = render(
        <PlayerView
          playable={playable}
          title="Episode 1"
          onBack={vi.fn()}
          nextEpisode={nextEpisode}
          onPlayNext={onPlayNext}
        />
      );
      const video = (await screen.findByLabelText('Episode 1')) as HTMLVideoElement;
      await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
      video.currentTime = 80;
      fireEvent.timeUpdate(video);
      expect(screen.getByRole('button', { name: 'Play next episode (5s)' })).not.toHaveFocus();
      video.currentTime = 85;
      fireEvent.timeUpdate(video);
      expect(onPlayNext).toHaveBeenCalledTimes(1);
      view.unmount();

      createSession.mockReset().mockReturnValue({
        unwrap: () => Promise.resolve({ ...currentSession, episodeMatchKind: 'combined' }),
      });
      const combinedView = render(
        <PlayerView
          playable={playable}
          title="Combined episode"
          onBack={vi.fn()}
          nextEpisode={nextEpisode}
          onPlayNext={onPlayNext}
        />
      );
      const combinedVideo = (await screen.findByLabelText('Combined episode')) as HTMLVideoElement;
      combinedVideo.currentTime = 115;
      fireEvent.timeUpdate(combinedVideo);
      expect(screen.queryByRole('button', { name: /Play next episode/ })).not.toBeInTheDocument();
      expect(onPlayNext).toHaveBeenCalledTimes(1);
      combinedView.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('skips credits to the scene after them, then counts down to the next episode', async () => {
    const nextEpisode = {
      playable: { kind: 'episode' as const, showMediaId: 9001, seasonNumber: 1, episodeNumber: 2 },
      title: 'Episode 2',
    };
    const currentSession = {
      ...session,
      episodeMatchKind: 'single' as const,
      delivery: {
        mode: 'direct' as const,
        audioCodec: null,
        durationSeconds: 1469,
        creditsStartSeconds: 1331,
        creditsEndSeconds: 1421,
        mimeType: 'video/mp4',
      },
    };
    const nextSession = { ...session, streamingKey: 'next-key', streamUrl: '/api/stream/next-key' };
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(currentSession) })
      .mockReturnValue({ unwrap: () => Promise.resolve(nextSession) });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body: { cancel: vi.fn() } }));
    try {
      const onPlayNext = vi.fn();
      render(
        <PlayerView
          playable={playable}
          title="Episode 1"
          onBack={vi.fn()}
          nextEpisode={nextEpisode}
          onPlayNext={onPlayNext}
        />
      );
      const video = (await screen.findByLabelText('Episode 1')) as HTMLVideoElement;
      await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
      video.currentTime = 1331;
      fireEvent.timeUpdate(video);
      expect(screen.getByRole('button', { name: 'Skip credits (5s)' })).toBeInTheDocument();
      // The credits do not end the episode, and the next-episode prompt waits for the scene.
      expect(screen.queryByRole('button', { name: /Play next episode/ })).not.toBeInTheDocument();
      video.currentTime = 1336;
      fireEvent.timeUpdate(video);
      expect(video.currentTime).toBe(1421);
      expect(onPlayNext).not.toHaveBeenCalled();
      fireEvent.seeked(video);
      fireEvent.timeUpdate(video);
      expect(screen.queryByRole('button', { name: /Skip credits/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Play next episode (48s)' })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers to skip the intro while it plays, without skipping on its own', async () => {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          episodeMatchKind: 'single' as const,
          delivery: {
            mode: 'direct' as const,
            audioCodec: null,
            durationSeconds: 1469,
            introStartSeconds: 114,
            introEndSeconds: 204,
            mimeType: 'video/mp4',
          },
        }),
    });
    render(<PlayerView playable={playable} title="Episode 1" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Episode 1')) as HTMLVideoElement;
    await waitFor(() => expect(video.src).toContain('/api/stream/'));
    video.currentTime = 100;
    fireEvent.timeUpdate(video);
    expect(screen.queryByRole('button', { name: 'Skip intro' })).not.toBeInTheDocument();
    video.currentTime = 150;
    fireEvent.timeUpdate(video);
    video.currentTime = 190;
    fireEvent.timeUpdate(video);
    // No countdown: it stays until pressed or the intro ends.
    expect(video.currentTime).toBe(190);
    fireEvent.click(screen.getByRole('button', { name: 'Skip intro' }));
    expect(video.currentTime).toBe(204);
    fireEvent.timeUpdate(video);
    expect(screen.queryByRole('button', { name: 'Skip intro' })).not.toBeInTheDocument();
  });

  it('lets the credits play when asked', async () => {
    createSession.mockReturnValue({
      unwrap: () =>
        Promise.resolve({
          ...session,
          episodeMatchKind: 'single' as const,
          delivery: {
            mode: 'direct' as const,
            audioCodec: null,
            durationSeconds: 1469,
            creditsStartSeconds: 1331,
            creditsEndSeconds: 1421,
            mimeType: 'video/mp4',
          },
        }),
    });
    render(<PlayerView playable={playable} title="Episode 1" onBack={vi.fn()} />);
    const video = (await screen.findByLabelText('Episode 1')) as HTMLVideoElement;
    await waitFor(() => expect(video.src).toContain('/api/stream/'));
    video.currentTime = 1332;
    fireEvent.timeUpdate(video);
    fireEvent.click(screen.getByRole('button', { name: 'Watch credits' }));
    video.currentTime = 1340;
    fireEvent.timeUpdate(video);
    expect(video.currentTime).toBe(1340);
    expect(screen.queryByRole('button', { name: /Skip credits/ })).not.toBeInTheDocument();
  });
});

describe('playback status copy', () => {
  it('keeps transient and failure states actionable', () => {
    expect(
      describePlaybackFailure(
        { status: 422, data: 'Audio conversion requires an H.264 video source.' },
        'Coyote vs. Acme'
      )
    ).toContain('Audio conversion requires an H.264 video source.');
    expect(getPlaybackStatusMessage('preparing', 'Toy Story 5')).toBe(
      'Preparing “Toy Story 5” for playback…'
    );
    expect(describePlaybackFailure({ status: 429 }, 'Toy Story 5')).toContain('Wait a moment');
    expect(
      describePlaybackFailure(
        { status: 500, data: 'Source metadata could not be resolved' },
        'Toy Story 5'
      )
    ).toContain("Couldn't prepare the source");
    expect(
      describePlaybackFailure(
        { status: 500, data: 'database details must stay hidden' },
        'Toy Story 5'
      )
    ).not.toContain('database details');
    expect(describePlaybackFailure(new Error('Failed to start playback'), 'Toy Story 5')).toContain(
      'Try again'
    );
  });
});
