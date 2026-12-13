import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TvPrebuffer } from './TvPrebuffer';

const { request, start, retain } = vi.hoisted(() => ({
  request: vi.fn(),
  start: vi.fn(),
  retain: vi.fn(),
}));
vi.mock('@features/player/api/playback.api', () => ({ usePrebufferMutation: () => [request] }));
vi.mock('@features/player/lib/playback-request', () => ({
  backendUrl: (s: string) => s,
  playbackPreferences: () => ({}),
}));
vi.mock('@features/player/lib/tv-prebuffer', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/tv-prebuffer')>()),
  startPrebuffer: start,
  retainPrebuffer: retain,
}));
const movie = { kind: 'movie' as const, mediaId: 42 };
const episode = { kind: 'episode' as const, showMediaId: 5, seasonNumber: 1, episodeNumber: 6 };
const buffer = { key: 'key', streamUrl: '/stream/key', lifetime: 60000, startSeconds: 0 };
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe('TV prebuffer focus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it('ignores a late response from a previous selection and waits for verified data', async () => {
    let finish!: (value: unknown) => void;
    request
      .mockReturnValueOnce({
        unwrap: () =>
          new Promise(resolve => {
            finish = resolve;
          }),
      })
      .mockReturnValueOnce({ unwrap: async () => ({ buffer: null }) })
      .mockReturnValueOnce({ unwrap: async () => ({ buffer }) });
    const view = render(<TvPrebuffer session="tv" playable={movie} />);
    await advance(0);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ playable: movie }));
    view.rerender(<TvPrebuffer session="tv" playable={episode} />);
    finish({ buffer });
    await advance(400);
    expect(start).not.toHaveBeenCalled();
    await advance(10000);
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ playable: episode }));
    expect(start).toHaveBeenCalledTimes(1);
    view.unmount();
  });
  it('checks again after a transient failure, but not after a 4xx', async () => {
    request
      .mockReturnValueOnce({ unwrap: async () => Promise.reject({ status: 500 }) })
      .mockReturnValueOnce({ unwrap: async () => ({ buffer }) });
    const view = render(<TvPrebuffer session="tv" playable={movie} />);
    await advance(0);
    expect(request).toHaveBeenCalledTimes(1);
    await advance(30000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(1);
    view.unmount();

    request.mockReset();
    request.mockReturnValue({ unwrap: async () => Promise.reject({ status: 404 }) });
    const older = render(<TvPrebuffer session="tv" playable={episode} />);
    await advance(0);
    await advance(120000);
    expect(request).toHaveBeenCalledTimes(1);
    older.unmount();
  });
  it('asks again soon for a buffer the TV could not prepare', async () => {
    request.mockReturnValue({ unwrap: async () => ({ buffer }) });
    const view = render(<TvPrebuffer session="tv" playable={movie} />);
    await advance(0);
    expect(start).toHaveBeenCalledTimes(1);
    const failed = start.mock.calls[0]![3] as () => void;
    act(() => failed());
    // Not at the end of its 60 s lifetime: 10 s after the failure.
    await advance(10000);
    expect(request).toHaveBeenCalledTimes(2);
    // A failure heard from a buffer since replaced schedules nothing more.
    act(() => failed());
    await advance(10000);
    expect(request).toHaveBeenCalledTimes(2);
    view.unmount();
  });
  it('asks again soon for a retained buffer the TV could not prepare', async () => {
    retain.mockReturnValue({ release: vi.fn(), lifetime: 60000 });
    request.mockReturnValue({ unwrap: async () => ({ buffer }) });
    const view = render(<TvPrebuffer session="tv" playable={movie} />);
    expect(retain).toHaveBeenCalledWith(expect.any(String), expect.any(Function));
    const failed = retain.mock.calls[0]![1] as () => void;
    act(() => failed());
    // Not near the end of its 60 s lifetime: 10 s after the failure.
    await advance(10000);
    expect(request).toHaveBeenCalledTimes(1);
    view.unmount();
    // Heard after the view left, it schedules nothing.
    act(() => failed());
    await advance(60000);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('leaves a failure of a check since superseded without a retry of its own', async () => {
    let fail!: (error: unknown) => void;
    request
      .mockReturnValueOnce({
        unwrap: () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      })
      .mockReturnValue({ unwrap: async () => ({ buffer: null }) });
    const view = render(<TvPrebuffer session="tv" playable={movie} />);
    await advance(0);
    // Back in view: a new check starts while the first is still waiting.
    document.dispatchEvent(new Event('visibilitychange'));
    await advance(500);
    expect(request).toHaveBeenCalledTimes(2);
    fail({ status: 500 });
    // Only the latest check's chain runs: one request every 10 s.
    await advance(30000);
    expect(request).toHaveBeenCalledTimes(5);
    view.unmount();
  });
  it('leaves the focused movie silent and releases its player when the page is hidden', async () => {
    const release = vi.fn();
    request.mockReturnValue({ unwrap: async () => ({ buffer }) });
    start.mockReturnValue(release);
    const view = render(<TvPrebuffer session="tv" playable={movie} />);
    await advance(400);
    expect(start).toHaveBeenCalledWith(expect.any(String), buffer, undefined, expect.any(Function));
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      hidden.mockRestore();
      view.unmount();
    }
  });
});
