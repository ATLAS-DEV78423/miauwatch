import type { CreatePlaybackSessionResponse } from '@miauwatch/backend';
import { configureStore } from '@reduxjs/toolkit';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { Provider } from 'react-redux';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createSession } = vi.hoisted(() => ({ createSession: vi.fn() }));

vi.mock('@features/player/api/playback.api', async () => {
  const React = await import('react');
  return {
    useCreateSessionMutation: () => {
      const [data, setData] = React.useState<CreatePlaybackSessionResponse | undefined>();
      const reset = React.useCallback(() => setData(undefined), []);
      const trigger = React.useCallback((request: unknown) => {
        const promise = (
          createSession(request) as { unwrap: () => Promise<CreatePlaybackSessionResponse> }
        )
          .unwrap()
          .then(result => {
            setData(result);
            return result;
          });
        return { unwrap: () => promise };
      }, []);
      return [trigger, { data, reset }] as const;
    },
  };
});

import { realtimeActions, realtimeSlice } from '@store/slices/realtime';

import { type PlaybackSessionHandlers, usePlaybackSource } from './usePlaybackSource';

const playable = { kind: 'movie' as const, mediaId: 7 };

function sessionFor(sourceId: number): CreatePlaybackSessionResponse {
  return {
    playbackId: `playback-${sourceId}`,
    streamingKey: `key-${sourceId}`,
    streamUrl: `/api/stream/key-${sourceId}`,
    source: {
      id: sourceId,
      quality: null,
      size: 100,
      videoCodec: null,
      broadcasters: null,
      watchers: null,
    },
    preparation: { state: 'warm', verifiedBytes: 100, allocatedBytes: 100 },
    expiresAt: '2026-01-01T00:00:00.000Z',
  };
}

function renderSource(handlers: PlaybackSessionHandlers, networkKnown = true) {
  const store = configureStore({ reducer: { realtime: realtimeSlice.reducer } });
  // The server reports its connection on connecting; most tests start after it said it is up
  if (networkKnown) store.dispatch(realtimeActions.serverNetworkChanged(true));
  const wrapper = ({ children }: PropsWithChildren) => (
    <Provider store={store}>{children}</Provider>
  );
  const rendered = renderHook(
    ({
      title,
      subtitleKey,
      target = playable,
      audioLanguage,
      audioLanguageKnown,
    }: {
      title: string;
      subtitleKey: string;
      target?: typeof playable;
      audioLanguage?: string;
      audioLanguageKnown?: boolean;
    }) => {
      const source = usePlaybackSource({
        playable: target,
        title,
        avplay: false,
        subtitleKey,
        audioLanguage,
        audioLanguageKnown,
      });
      source.handlers.current = handlers;
      return source;
    },
    {
      wrapper,
      initialProps: { title: 'Film', subtitleKey: 'subtitles' } as {
        title: string;
        subtitleKey: string;
        target?: typeof playable;
        audioLanguage?: string;
        audioLanguageKnown?: boolean;
      },
    }
  );
  return Object.assign(rendered, { store });
}

describe('usePlaybackSource', () => {
  const handlers = {
    onRequestStart: vi.fn(),
    onSessionCreated: vi.fn(),
    onTargetLeave: vi.fn(() => null),
  };

  beforeEach(() => {
    createSession.mockReset();
    handlers.onRequestStart.mockClear();
    handlers.onSessionCreated.mockClear();
    handlers.onTargetLeave.mockClear();
  });

  it('waits for the audio language once, and keeps the session when details change after', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const other = { kind: 'movie' as const, mediaId: 8 };
    const { result, rerender } = renderSource(handlers);
    rerender({ title: 'Film', subtitleKey: 'subtitles', audioLanguageKnown: false });
    // The first render already asked; a target that starts unknown is what the player sees
    createSession.mockClear();
    handlers.onRequestStart.mockClear();
    rerender({
      title: 'Film',
      subtitleKey: 'subtitles',
      target: other,
      audioLanguageKnown: false,
    });
    expect(createSession).not.toHaveBeenCalled();
    expect(result.current.status).toBe('checking');

    rerender({
      title: 'Film',
      subtitleKey: 'subtitles',
      target: other,
      audioLanguage: 'ja',
      audioLanguageKnown: true,
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ playable: other }));

    rerender({
      title: 'Film',
      subtitleKey: 'subtitles',
      target: other,
      audioLanguageKnown: false,
    });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(handlers.onRequestStart).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('ready');
  });

  it('creates a session, reports it to the handlers, and marks the subtitle key', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result } = renderSource(handlers);

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.session?.streamingKey).toBe('key-1');
    expect(handlers.onRequestStart).toHaveBeenCalledTimes(1);
    expect(handlers.onSessionCreated).toHaveBeenCalledWith(sessionFor(1), undefined);
    expect(result.current.sessionSubtitleKey.current).toBe('subtitles');
  });

  it('keeps a live session when the title or subtitle key changes', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result, rerender } = renderSource(handlers);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    rerender({ title: 'Film (2026)', subtitleKey: 'user-subtitles' });

    expect(result.current.status).toBe('ready');
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(handlers.onRequestStart).toHaveBeenCalledTimes(1);
    expect(handlers.onSessionCreated).toHaveBeenCalledTimes(1);
    expect(result.current.sessionSubtitleKey.current).toBe('user-subtitles');
  });

  it('lets the replacement of a held session arrive when the held one fails', async () => {
    createSession.mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let replace: (session: CreatePlaybackSessionResponse) => void = () => undefined;
    createSession.mockReturnValueOnce({
      unwrap: () => new Promise<CreatePlaybackSessionResponse>(resolve => (replace = resolve)),
    });
    act(() => result.current.restartSession(true));
    expect(result.current.pictureHeld).toBe(true);

    act(() => result.current.failPlayback('The held stream stopped'));
    expect(result.current.status).not.toBe('error');
    await act(async () => replace(sessionFor(2)));
    expect(result.current.session?.playbackId).toBe('playback-2');
  });

  it('shows nothing of a held session once another title plays', async () => {
    createSession.mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result, rerender } = renderSource(handlers);
    await waitFor(() => expect(result.current.status).toBe('ready'));
    createSession.mockReturnValue({ unwrap: () => new Promise(() => undefined) });
    act(() => result.current.restartSession(true));

    rerender({ title: 'Other', subtitleKey: 'subtitles', target: { kind: 'movie', mediaId: 8 } });
    expect(result.current.pictureHeld).toBe(false);
    expect(result.current.session).toBeNull();
  });

  it('asks for another source after a stream failure, and stops when it repeats', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(2)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));

    act(() => result.current.handleMediaError());
    await waitFor(() => expect(result.current.session?.source.id).toBe(2));
    expect(createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ avoidSourceIds: [1], previousPlaybackId: 'playback-1' })
    );

    act(() => result.current.handleMediaError());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ avoidSourceIds: [1, 2] })
    );
    expect(result.current.error).toContain('None of the sources for “Film” could be played');
    expect(result.current.session).toBeNull();
  });

  it('waits for the server connection instead of moving to another source', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result, store } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));

    act(() => {
      store.dispatch(realtimeActions.serverNetworkChanged(false));
    });
    act(() => result.current.handleMediaError());
    expect(result.current.status).toBe('error');
    expect(result.current.error).toContain("The server's VPN connection is down");
    expect(createSession).toHaveBeenCalledTimes(1);

    // Back online: the same title starts again, with no source ruled out, asking for the
    // source that was playing rather than whatever ranks first by then.
    act(() => {
      store.dispatch(realtimeActions.serverNetworkChanged(true));
    });
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(createSession.mock.lastCall?.[0]).not.toHaveProperty('avoidSourceIds');
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ sourceId: 1 });
  });

  it('rules out no source for a deferred failure that happened during an outage', async () => {
    createSession
      .mockReturnValueOnce({
        unwrap: () => Promise.resolve({ ...sessionFor(1), deliveryPending: true }),
      })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result, store } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));

    act(() => {
      store.dispatch(realtimeActions.serverNetworkChanged(false));
    });
    // Deferred: the probe decides whether the browser's rejection was real
    act(() => result.current.handleMediaError());
    expect(createSession).toHaveBeenCalledTimes(1);
    act(() => {
      store.dispatch(realtimeActions.serverNetworkChanged(true));
    });
    // The probe says direct after the connection is back: the outage explains the failure
    act(() => result.current.settlePendingFailure('direct'));
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
    expect(createSession.mock.lastCall?.[0]).not.toHaveProperty('avoidSourceIds');
  });

  it('rules out a source whose deferred failure happened while connected', async () => {
    createSession
      .mockReturnValueOnce({
        unwrap: () => Promise.resolve({ ...sessionFor(1), deliveryPending: true }),
      })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(2)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));
    act(() => result.current.handleMediaError());
    act(() => result.current.settlePendingFailure('direct'));
    await waitFor(() => expect(result.current.session?.source.id).toBe(2));
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ avoidSourceIds: [1] });
  });

  it('keeps the chosen source when the connection comes back', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(5)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(5)) });
    const { result, store } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));
    act(() => result.current.chooseSource(5, 'lt'));
    await waitFor(() => expect(result.current.session?.source.id).toBe(5));

    act(() => {
      store.dispatch(realtimeActions.serverNetworkChanged(false));
    });
    act(() => result.current.handleMediaError());
    expect(result.current.status).toBe('error');
    act(() => {
      store.dispatch(realtimeActions.serverNetworkChanged(true));
    });
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(3));
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ sourceId: 5 });
  });

  it('rules out no source before the server says whether it is connected', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result, store } = renderSource(handlers, false);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));

    act(() => result.current.handleMediaError());
    expect(result.current.status).toBe('error');
    expect(createSession).toHaveBeenCalledTimes(1);

    // It reports a working connection: the same source is tried again
    act(() => {
      store.dispatch(realtimeActions.serverNetworkChanged(true));
    });
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
    expect(createSession.mock.lastCall?.[0]).not.toHaveProperty('avoidSourceIds');
  });

  it('reloads a source that played for a while once before moving on', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({
        unwrap: () => Promise.resolve({ ...sessionFor(1), playbackId: 'playback-1-reload' }),
      })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(2)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));
    const play = (from: number, seconds: number) =>
      act(() => {
        for (let time = from; time <= from + seconds; time += 0.5)
          result.current.notePlayhead(time);
      });

    // A seek is not playback: only the 30 seconds played around it count.
    play(0, 20);
    play(600, 10);
    act(() => result.current.handleMediaError());
    expect(result.current.pictureHeld).toBe(true);
    // Until the reloaded session arrives, an error is the held stream's and changes nothing.
    await waitFor(() => expect(result.current.replacementReady).toBe(true));
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(createSession).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: 1 }));
    expect(createSession.mock.lastCall?.[0]).not.toHaveProperty('avoidSourceIds');

    // Failing again before it proves itself anew moves on.
    play(610, 5);
    act(() => result.current.handleMediaError());
    await waitFor(() => expect(result.current.session?.source.id).toBe(2));
    expect(createSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ avoidSourceIds: [1] })
    );
    expect(createSession.mock.lastCall?.[0]).not.toHaveProperty('sourceId');
  });

  it('plays the source the viewer chose, in its language, until it fails', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(5)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(2)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));

    act(() => result.current.chooseSource(5, 'lt'));
    // The current session plays on while the chosen one is requested
    expect(result.current.pictureHeld).toBe(true);
    await waitFor(() => expect(result.current.session?.source.id).toBe(5));
    const request = createSession.mock.lastCall?.[0];
    expect(request).toMatchObject({ sourceId: 5 });
    expect(request.preferences.audioLanguages[0]).toBe('lt');

    act(() => result.current.handleMediaError());
    await waitFor(() => expect(result.current.session?.source.id).toBe(2));
    expect(createSession.mock.lastCall?.[0]).not.toHaveProperty('sourceId');
  });

  it("hands the chosen audio track to the chosen source's session only", async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(5)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));
    expect(handlers.onSessionCreated).toHaveBeenLastCalledWith(sessionFor(1), undefined);

    act(() => result.current.chooseSource(5, 'it', 3));
    await waitFor(() => expect(result.current.session?.source.id).toBe(5));
    expect(handlers.onSessionCreated).toHaveBeenLastCalledWith(sessionFor(5), 3);
  });

  it("forgets the chosen track when the server plays another source: it is not that file's", async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValue({ unwrap: () => Promise.resolve(sessionFor(6)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));

    act(() => result.current.chooseSource(5, 'it', 3));
    await waitFor(() => expect(result.current.session?.source.id).toBe(6));
    act(() => result.current.restartSession());
    await waitFor(() => expect(handlers.onSessionCreated).toHaveBeenCalledTimes(3));
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ sourceId: 6 });
    expect(handlers.onSessionCreated).toHaveBeenLastCalledWith(sessionFor(6), undefined);
  });

  it('asks again for a chosen source that failed here before, instead of avoiding it', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(5)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(5)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(5));
    // Source 5 fails: the next session avoids it
    act(() => result.current.handleMediaError());
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ avoidSourceIds: [5] });

    act(() => result.current.chooseSource(5, 'it'));
    await waitFor(() => expect(result.current.session?.source.id).toBe(5));
    const request = createSession.mock.lastCall?.[0];
    expect(request).toMatchObject({ sourceId: 5 });
    expect(request).not.toHaveProperty('avoidSourceIds');
  });

  it('keeps asking for the source the server played instead of the chosen one', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(6)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(6)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));

    act(() => result.current.chooseSource(5, 'it'));
    await waitFor(() => expect(result.current.session?.source.id).toBe(6));
    act(() => result.current.restartSession());
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(3));
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ sourceId: 6 });
  });

  it('gives up a chosen source the server says stopped delivering, keeping its language', async () => {
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(5)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(6)) })
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(6)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));
    act(() => result.current.chooseSource(5, 'it'));
    await waitFor(() => expect(result.current.session?.source.id).toBe(5));

    // The server moves the viewer off source 5: no data reached it
    act(() => result.current.restartSession(false, { sourceFailed: true }));
    await waitFor(() => expect(result.current.session?.source.id).toBe(6));
    const request = createSession.mock.lastCall?.[0];
    expect(request).not.toHaveProperty('sourceId');
    expect(request).toMatchObject({ avoidSourceIds: [5] });
    expect(request.preferences.audioLanguages[0]).toBe('it');
    expect(result.current.sessionAudioLanguage).toBe('it');

    // The source the server played in that language is kept from then on
    act(() => result.current.restartSession());
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(4));
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ sourceId: 6 });
  });

  it('goes back to the source it played when the chosen one is refused', async () => {
    const refused = {
      status: 422,
      data: { error: 'Audio conversion requires an H.264 video source.' },
    };
    createSession
      .mockReturnValueOnce({ unwrap: () => Promise.resolve(sessionFor(1)) })
      .mockReturnValueOnce({ unwrap: () => Promise.reject(refused) })
      .mockReturnValueOnce({
        unwrap: () => Promise.resolve({ ...sessionFor(1), playbackId: 'again' }),
      });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));

    act(() => result.current.chooseSource(5, 'it'));
    await waitFor(() => expect(result.current.session?.playbackId).toBe('again'));
    expect(createSession).toHaveBeenCalledTimes(3);
    expect(createSession.mock.lastCall?.[0]).toMatchObject({ sourceId: 1 });
    expect(result.current.status).not.toBe('error');
    expect(result.current.error).toBeNull();
    expect(result.current.rejectedChoice).toBe('it');

    act(() => result.current.dismissRejectedChoice());
    expect(result.current.rejectedChoice).toBeNull();
  });

  it('starts over from the first source on retry', async () => {
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result } = renderSource(handlers);
    await waitFor(() => expect(result.current.session?.source.id).toBe(1));
    act(() => result.current.failPlayback('Audio failed'));
    expect(result.current.status).toBe('error');
    expect(result.current.error).toBe('Audio failed');

    act(() => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.error).toBeNull();
    expect(createSession).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ avoidSourceIds: expect.anything() })
    );
  });

  it('runs the leave handler for the target when unmounted', async () => {
    const leave = vi.fn();
    handlers.onTargetLeave.mockImplementation(() => leave);
    createSession.mockReturnValue({ unwrap: () => Promise.resolve(sessionFor(1)) });
    const { result, unmount } = renderSource(handlers);
    await waitFor(() => expect(result.current.status).toBe('ready'));

    unmount();
    expect(handlers.onTargetLeave).toHaveBeenCalledWith(playable);
    await Promise.resolve();
    expect(leave).toHaveBeenCalledTimes(1);
  });
});
