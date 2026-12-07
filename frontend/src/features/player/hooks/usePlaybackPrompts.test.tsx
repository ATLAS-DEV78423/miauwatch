import type { PlayerMedia } from '@features/player/lib/avplay-media';
import type { PlayableRef, PlaybackDelivery } from '@miauwatch/backend';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createNextSession } = vi.hoisted(() => ({ createNextSession: vi.fn() }));

vi.mock('@features/player/api/playback.api', () => ({
  useCreateSessionMutation: () => [createNextSession],
}));

import { nextEpisodeKeyOf, usePlaybackPrompts } from './usePlaybackPrompts';
import type { PlaybackSource } from './usePlaybackSource';

const playable = {
  kind: 'episode' as const,
  showMediaId: 1,
  seasonNumber: 1,
  episodeNumber: 1,
};
const nextEpisode = {
  playable: { ...playable, episodeNumber: 2 },
  title: 'Episode 2',
};

function sessionWith(delivery: Partial<PlaybackDelivery>) {
  return {
    streamingKey: 'key',
    delivery: { mode: 'direct', durationSeconds: 1000, ...delivery },
  } as unknown as PlaybackSource['session'];
}

function renderPrompts(
  session: PlaybackSource['session'],
  currentTime: number,
  next: { playable: PlayableRef; title: string } | null = null,
  audioLanguage?: string
) {
  const videoRef = { current: { currentTime, duration: 1000 } as PlayerMedia };
  const seekTo = vi.fn();
  const completeOnce = vi.fn();
  const onPlayNext = vi.fn();
  const view = renderHook(() =>
    usePlaybackPrompts({
      playable,
      nextEpisode: next,
      session,
      avplay: false,
      audioLanguage,
      videoRef,
      seekTo,
      completeOnce,
      onPlayNext,
    })
  );
  return { ...view, videoRef, seekTo, completeOnce, onPlayNext };
}

describe('nextEpisodeKeyOf', () => {
  it('identifies movies and episodes', () => {
    expect(nextEpisodeKeyOf(null)).toBeNull();
    expect(nextEpisodeKeyOf({ playable: { kind: 'movie', mediaId: 4 }, title: '' })).toBe('m:4');
    expect(nextEpisodeKeyOf(nextEpisode)).toBe('e:1:1:2');
  });
});

describe('usePlaybackPrompts', () => {
  beforeEach(() => {
    createNextSession.mockReset().mockReturnValue({ unwrap: () => new Promise(() => undefined) });
  });

  it('offers to skip the intro until its last second, and seeks past it', () => {
    const { result, videoRef, seekTo } = renderPrompts(
      sessionWith({ introStartSeconds: 10, introEndSeconds: 60 }),
      20
    );
    act(() => result.current.updatePrompts());
    expect(result.current.inIntro).toBe(true);

    videoRef.current.currentTime = 59.5;
    act(() => result.current.updatePrompts());
    expect(result.current.inIntro).toBe(false);

    act(() => result.current.skipIntro());
    expect(seekTo).toHaveBeenCalledWith(60);
  });

  it('counts down over credits followed by a scene, then skips to it', () => {
    const { result, videoRef, seekTo } = renderPrompts(
      sessionWith({ creditsStartSeconds: 900, creditsEndSeconds: 950 }),
      901
    );
    act(() => result.current.updatePrompts());
    expect(result.current.skipCountdown).toBe(4);

    videoRef.current.currentTime = 905;
    act(() => result.current.updatePrompts());
    expect(seekTo).toHaveBeenCalledWith(950);
    expect(result.current.skipCountdown).toBeNull();
  });

  it('stops offering the credits skip once watched, until a seek before them', () => {
    const { result, videoRef } = renderPrompts(
      sessionWith({ creditsStartSeconds: 900, creditsEndSeconds: 950 }),
      901
    );
    act(() => result.current.watchCredits());
    act(() => result.current.updatePrompts());
    expect(result.current.skipCountdown).toBeNull();

    videoRef.current.currentTime = 800;
    act(() => {
      result.current.handleSeeked(800);
      result.current.updatePrompts();
    });
    videoRef.current.currentTime = 902;
    act(() => result.current.updatePrompts());
    expect(result.current.skipCountdown).toBe(3);
  });

  it("prepares the next episode of the same show in the viewer's audio language", async () => {
    renderPrompts(sessionWith({}), 950, nextEpisode, 'en');
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    expect(createNextSession.mock.calls[0]![0].preferences.audioLanguage).toBe('en');

    createNextSession.mockClear();
    // Another show's choice may differ: the next one follows its device languages.
    renderPrompts(
      sessionWith({}),
      950,
      { playable: { ...nextEpisode.playable, showMediaId: 2 }, title: 'Other' },
      'en'
    );
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    expect(createNextSession.mock.calls[0]![0].preferences).not.toHaveProperty('audioLanguage');
  });

  it('asks again for a next episode prepared in an audio language before downloading it', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    createNextSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve({ streamUrl: '/api/stream/first' }) })
      .mockReturnValue({ unwrap: () => Promise.resolve({ streamUrl: '/api/stream/found' }) });
    const { result } = renderPrompts(sessionWith({}), 100, nextEpisode, 'en');
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });

    // Past 70%: the server may have found a source with the audio meanwhile.
    act(() => result.current.handleTimeUpdate({ currentTime: 720, duration: 1000 } as PlayerMedia));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(createNextSession).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/stream/found/prefetch');

    // Once only.
    act(() => result.current.handleTimeUpdate({ currentTime: 730, duration: 1000 } as PlayerMedia));
    expect(createNextSession).toHaveBeenCalledTimes(2);
    fetchMock.mockRestore();
  });

  it('refreshes a request still in flight at 70% once it is answered', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    let answer!: (value: unknown) => void;
    createNextSession
      .mockReturnValueOnce({ unwrap: () => new Promise(resolve => (answer = resolve)) })
      .mockReturnValue({ unwrap: () => Promise.resolve({ streamUrl: '/api/stream/found' }) });
    const { result } = renderPrompts(sessionWith({}), 100, nextEpisode, 'en');
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));

    // Seeked past 70% before the first answer came
    act(() => result.current.handleTimeUpdate({ currentTime: 720, duration: 1000 } as PlayerMedia));
    await act(async () => {
      answer({ streamUrl: '/api/stream/first' });
      await Promise.resolve();
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(createNextSession).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/stream/found/prefetch');
    fetchMock.mockRestore();
  });

  it('refreshes the next episode again on each playback', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    createNextSession.mockReturnValue({
      unwrap: () => Promise.resolve({ streamUrl: '/api/stream/next' }),
    });
    const other = { ...playable, episodeNumber: 5 };
    const otherNext = { playable: { ...playable, episodeNumber: 6 }, title: 'Episode 6' };
    const videoRef = { current: { currentTime: 100, duration: 1000 } as PlayerMedia };
    const view = renderHook(
      ({ current, next }) =>
        usePlaybackPrompts({
          playable: current,
          nextEpisode: next,
          session: sessionWith({}),
          avplay: false,
          audioLanguage: 'en',
          videoRef,
          seekTo: vi.fn(),
          completeOnce: vi.fn(),
          onPlayNext: vi.fn(),
        }),
      { initialProps: { current: playable, next: nextEpisode } }
    );
    const reach70 = async () => {
      act(() =>
        view.result.current.handleTimeUpdate({ currentTime: 720, duration: 1000 } as PlayerMedia)
      );
      await act(async () => {
        await Promise.resolve();
      });
    };
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    await reach70();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(createNextSession).toHaveBeenCalledTimes(2);

    // Another episode, then back before 70%: its next one is asked for, then refreshed again
    view.rerender({ current: other, next: otherNext });
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(3));
    view.rerender({ current: playable, next: nextEpisode });
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(4));
    await act(async () => {
      await Promise.resolve();
    });
    await reach70();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(createNextSession).toHaveBeenCalledTimes(5);
    fetchMock.mockRestore();
  });

  it('takes a retry at 70% as the refresh, and never asks again once downloading', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    createNextSession
      .mockReturnValueOnce({ unwrap: () => Promise.reject(new Error('no source yet')) })
      .mockReturnValue({ unwrap: () => Promise.resolve({ streamUrl: '/api/stream/retried' }) });
    const { result } = renderPrompts(sessionWith({}), 100, nextEpisode, 'en');
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });

    act(() => result.current.handleTimeUpdate({ currentTime: 720, duration: 1000 } as PlayerMedia));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/stream/retried/prefetch');

    act(() => result.current.handleTimeUpdate({ currentTime: 730, duration: 1000 } as PlayerMedia));
    await act(async () => {
      await Promise.resolve();
    });
    expect(createNextSession).toHaveBeenCalledTimes(2);
    fetchMock.mockRestore();
  });

  const renderWithProps = (initialProps: { current: PlayableRef; audioLanguage?: string }) =>
    renderHook(
      ({ current, audioLanguage }) =>
        usePlaybackPrompts({
          playable: current,
          nextEpisode,
          session: sessionWith({}),
          avplay: false,
          audioLanguage,
          videoRef: { current: { currentTime: 100, duration: 1000 } as PlayerMedia },
          seekTo: vi.fn(),
          completeOnce: vi.fn(),
          onPlayNext: vi.fn(),
        }),
      { initialProps }
    );

  it('asks again at 70% in an audio language chosen after the early request', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    createNextSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve({ streamUrl: '/api/stream/first' }) })
      .mockReturnValue({ unwrap: () => Promise.resolve({ streamUrl: '/api/stream/lt' }) });
    const view = renderWithProps({ current: playable });
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(createNextSession.mock.calls[0]![0].preferences).not.toHaveProperty('audioLanguage');

    view.rerender({ current: playable, audioLanguage: 'lt' });
    act(() =>
      view.result.current.handleTimeUpdate({ currentTime: 720, duration: 1000 } as PlayerMedia)
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(createNextSession).toHaveBeenCalledTimes(2);
    expect(createNextSession.mock.calls[1]![0].preferences.audioLanguage).toBe('lt');
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/stream/lt/prefetch');
    fetchMock.mockRestore();
  });

  it("doesn't join or take a request an earlier playback of the same episode made", async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    let answerOld!: (session: { streamUrl: string }) => void;
    createNextSession
      .mockReturnValueOnce({ unwrap: () => new Promise(resolve => (answerOld = resolve)) })
      .mockReturnValue({ unwrap: () => Promise.resolve({ streamUrl: '/api/stream/new' }) });
    const view = renderWithProps({ current: playable, audioLanguage: 'en' });
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));

    // Played again from the start, now in Lithuanian; the old request is still pending
    view.rerender({ current: { ...playable }, audioLanguage: 'lt' });
    act(() =>
      view.result.current.handleTimeUpdate({ currentTime: 720, duration: 1000 } as PlayerMedia)
    );
    expect(createNextSession).toHaveBeenCalledTimes(2);
    expect(createNextSession.mock.calls[1]![0].preferences.audioLanguage).toBe('lt');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      answerOld({ streamUrl: '/api/stream/old' });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/stream/new/prefetch');
    fetchMock.mockRestore();
  });

  it('starts no download for a next episode answered after the player closed', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));
    let answer!: (session: { streamUrl: string }) => void;
    createNextSession
      .mockReturnValueOnce({ unwrap: () => Promise.reject(new Error('no source yet')) })
      .mockReturnValue({
        unwrap: () => new Promise(resolve => (answer = resolve)),
      });
    const { result, unmount } = renderPrompts(sessionWith({}), 100, nextEpisode);
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    act(() => result.current.handleTimeUpdate({ currentTime: 720, duration: 1000 } as PlayerMedia));
    expect(createNextSession).toHaveBeenCalledTimes(2);

    unmount();
    answer({ streamUrl: '/api/stream/late' });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });

  it('refreshes no next episode once the player closed while its request was pending', async () => {
    let answer!: (session: { streamUrl: string }) => void;
    createNextSession.mockReturnValue({
      unwrap: () => new Promise(resolve => (answer = resolve)),
    });
    const { result, unmount } = renderPrompts(sessionWith({}), 100, nextEpisode, 'en');
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    // Reached 70% while the first request (made with the audio language) is pending
    act(() => result.current.handleTimeUpdate({ currentTime: 720, duration: 1000 } as PlayerMedia));
    expect(createNextSession).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => {
      answer({ streamUrl: '/api/stream/late' });
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(createNextSession).toHaveBeenCalledTimes(1);
  });

  it('prepares the next episode, counts down near the end and plays it', async () => {
    createNextSession.mockReturnValue({
      unwrap: () => Promise.resolve({ streamUrl: '/api/stream/next' }),
    });
    const { result, videoRef, completeOnce, onPlayNext } = renderPrompts(
      sessionWith({}),
      950,
      nextEpisode
    );
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));
    expect(createNextSession).toHaveBeenCalledWith(
      expect.objectContaining({ playable: nextEpisode.playable, deferDownload: true })
    );
    await act(async () => {
      await Promise.resolve();
    });

    act(() => result.current.updatePrompts());
    expect(result.current.nextCountdown).toBe(50);

    videoRef.current.currentTime = 1000;
    act(() => result.current.updatePrompts());
    expect(completeOnce).toHaveBeenCalledTimes(1);
    expect(onPlayNext).toHaveBeenCalledTimes(1);
  });

  it('prepares a new next episode while the previous one is still being prepared', async () => {
    createNextSession.mockReturnValue({ unwrap: () => new Promise(() => {}) });
    const session = sessionWith({});
    const videoRef = { current: { currentTime: 950, duration: 1000 } as PlayerMedia };
    const episode3 = { playable: { ...playable, episodeNumber: 3 }, title: 'Episode 3' };
    const { rerender } = renderHook(
      ({ next }) =>
        usePlaybackPrompts({
          playable,
          nextEpisode: next,
          session,
          avplay: false,
          videoRef,
          seekTo: vi.fn(),
          completeOnce: vi.fn(),
          onPlayNext: vi.fn(),
        }),
      { initialProps: { next: nextEpisode } }
    );
    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(1));

    rerender({ next: episode3 });

    await waitFor(() => expect(createNextSession).toHaveBeenCalledTimes(2));
    expect(createNextSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ playable: episode3.playable })
    );
  });

  it('does not offer the next episode again after Stay', async () => {
    createNextSession.mockReturnValue({
      unwrap: () => Promise.resolve({ streamUrl: '/api/stream/next' }),
    });
    const { result } = renderPrompts(sessionWith({}), 950, nextEpisode);
    await waitFor(() => expect(createNextSession).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    act(() => result.current.stay());
    act(() => result.current.updatePrompts());
    expect(result.current.nextCountdown).toBeNull();
  });
});
