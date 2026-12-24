import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useBetterVideoSwitch } from './useBetterVideoSwitch';

const offer = {
  sourceId: 9,
  filePath: 'film.4k.mkv',
  audioTrackIndex: 2,
  video: { quality: '4K', language: 'en' },
  audio: { quality: '720p', language: 'it' },
};

type Props = {
  playbackId: string | null;
  ready: boolean;
  found: typeof offer | null;
  blocked: boolean;
};

const setup = (initial: Props) => {
  const play = vi.fn();
  const hook = renderHook(
    ({ playbackId, ready, found, blocked }: Props) =>
      useBetterVideoSwitch(playbackId, ready, found, blocked, play),
    { initialProps: initial }
  );
  return { ...hook, play };
};

describe('useBetterVideoSwitch', () => {
  it('switches once an offer arrives, and says so until the new playback is ready', () => {
    const { result, rerender, play } = setup({
      playbackId: 'p1',
      ready: true,
      found: null,
      blocked: false,
    });
    expect(result.current).toBe(false);
    rerender({ playbackId: 'p1', ready: true, found: offer, blocked: false });
    expect(play).toHaveBeenCalledWith(9, 'it', 2);
    expect(result.current).toBe(true);
    rerender({ playbackId: null, ready: false, found: null, blocked: false });
    expect(result.current).toBe(true);
    rerender({ playbackId: 'p2', ready: false, found: null, blocked: false });
    expect(result.current).toBe(true);
    rerender({ playbackId: 'p2', ready: true, found: null, blocked: false });
    expect(result.current).toBe(false);
    // A later wait on the new playback is not the switch
    rerender({ playbackId: 'p2', ready: false, found: null, blocked: false });
    expect(result.current).toBe(false);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('waits while an end-of-title countdown runs', () => {
    const { rerender, play } = setup({
      playbackId: 'p1',
      ready: true,
      found: offer,
      blocked: true,
    });
    expect(play).not.toHaveBeenCalled();
    rerender({ playbackId: 'p1', ready: true, found: offer, blocked: false });
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('switches once per playback', () => {
    const { rerender, play } = setup({
      playbackId: 'p1',
      ready: true,
      found: offer,
      blocked: false,
    });
    rerender({ playbackId: 'p1', ready: true, found: { ...offer }, blocked: false });
    expect(play).toHaveBeenCalledTimes(1);
  });
});
