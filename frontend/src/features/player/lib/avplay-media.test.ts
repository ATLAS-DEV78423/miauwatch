import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AVPLAY_CAPABILITIES, avplayCapabilities, AvplayMedia } from './avplay-media';
import {
  bufferOwner,
  leavePrebuffer,
  prebufferDelay,
  prebufferKey,
  retainPrebuffer,
  startPrebuffer,
} from './tv-prebuffer';

import type { AVPlay, AVPlayListeners, TrackInfo } from '@/types/tizen';

const EVENTS = [
  'loadstart',
  'loadedmetadata',
  'canplay',
  'play',
  'playing',
  'pause',
  'seeking',
  'seeked',
  'timeupdate',
  'waiting',
  'ended',
  'error',
  'emptied',
];

const setupTest = () => {
  let listener: AVPlayListeners = {};
  let prepared: (() => void) | undefined;
  let failed: ((error: unknown) => void) | undefined;
  const avplay = {
    open: vi.fn(),
    close: vi.fn(),
    stop: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    suspend: vi.fn(),
    restore: vi.fn(),
    prepareAsync: vi.fn((onSuccess?: () => void, onError?: (error: unknown) => void) => {
      prepared = onSuccess;
      failed = onError;
    }),
    seekTo: vi.fn((_milliseconds: number, onSuccess?: () => void) => onSuccess?.()),
    getState: vi.fn(() => 'READY' as const),
    getDuration: vi.fn(() => 120_000),
    getCurrentTime: vi.fn(() => 0),
    setDisplayRect: vi.fn(),
    setDisplayMethod: vi.fn(),
    setListener: vi.fn((value: AVPlayListeners) => {
      listener = value;
    }),
    setStreamingProperty: vi.fn(),
    setBufferingParam: vi.fn(),
    getTotalTrackInfo: vi.fn((): TrackInfo[] => [
      { type: 'VIDEO', index: 0, extra_info: '' },
      { type: 'AUDIO', index: 1, extra_info: '' },
      { type: 'AUDIO', index: 2, extra_info: '' },
    ]),
    setSelectTrack: vi.fn(),
  } satisfies AVPlay;
  const media = new AvplayMedia(avplay);
  const events: string[] = [];
  EVENTS.forEach((type: string) => media.addEventListener(type, () => events.push(type)));
  const element = document.createElement('object');
  document.body.appendChild(element);
  return {
    avplay,
    media,
    events,
    element,
    listener: () => listener,
    prepare: () => prepared?.(),
    failPrepare: () => failed?.(new Error('unsupported')),
  };
};

describe('AvplayMedia', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete window.webapis;
    document.body.innerHTML = '';
  });

  it('opens full screen, prepares and autoplays', () => {
    const { avplay, media, events, element, prepare } = setupTest();
    media.autoplay = true;
    media.open('https://miauwatch.example/api/stream/key', element);

    expect(avplay.open).toHaveBeenCalledWith('https://miauwatch.example/api/stream/key');
    expect(avplay.setDisplayRect).toHaveBeenCalledWith(0, 0, 1920, 1080);
    expect(media.readyState).toBe(0);
    expect(Number.isNaN(media.duration)).toBe(true);

    prepare();
    expect(media.duration).toBe(120);
    expect(media.readyState).toBe(4);
    expect(avplay.play).toHaveBeenCalled();
    expect(media.paused).toBe(false);
    expect(events).toEqual(['loadstart', 'loadedmetadata', 'canplay', 'play', 'playing']);
  });

  it("doesn't carry an error detail over to the next stream", () => {
    const { media, element, listener } = setupTest();
    media.open('https://miauwatch.example/first', element);
    listener().onerrormsg?.('PLAYER_ERROR_CONNECTION_FAILED', 'first stream refused');
    listener().onerror?.('PLAYER_ERROR_CONNECTION_FAILED');
    expect(media.errorDetail).toBe('PLAYER_ERROR_CONNECTION_FAILED: first stream refused');

    media.open('https://miauwatch.example/second', element);
    expect(media.errorDetail).toBeNull();
    listener().onerror?.('PLAYER_ERROR_CONNECTION_FAILED');
    expect(media.errorDetail).toBe('PLAYER_ERROR_CONNECTION_FAILED');
  });

  it('waits for play() without autoplay, and pauses', async () => {
    const { avplay, media, events, element, prepare } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    expect(avplay.play).not.toHaveBeenCalled();
    expect(media.paused).toBe(true);

    await media.play();
    media.pause();
    expect(avplay.pause).toHaveBeenCalled();
    expect(media.paused).toBe(true);
    expect(events.slice(-3)).toEqual(['play', 'playing', 'pause']);
  });

  it('pauses once a seek lands when AVPlay refuses to pause during it', async () => {
    const { avplay, media, element, prepare } = setupTest();
    let landed: (() => void) | undefined;
    avplay.seekTo.mockImplementation((_milliseconds: number, onSuccess?: () => void) => {
      landed = onSuccess;
    });
    media.open('https://miauwatch.example/stream', element);
    prepare();
    await media.play();
    media.currentTime = 60;
    avplay.pause.mockImplementationOnce(() => {
      throw new Error('PLAYER_ERROR_INVALID_OPERATION');
    });

    media.pause();
    expect(media.paused).toBe(true);
    expect(avplay.pause).toHaveBeenCalledTimes(1);

    landed?.();
    expect(avplay.pause).toHaveBeenCalledTimes(2);
    expect(media.paused).toBe(true);
  });

  it('still reports playing when AVPlay refuses a pause outside a seek', async () => {
    const { avplay, media, element, prepare } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    await media.play();
    avplay.pause.mockImplementationOnce(() => {
      throw new Error('PLAYER_ERROR_INVALID_OPERATION');
    });

    media.pause();

    expect(media.paused).toBe(false);
    // A later pause is not skipped as already done
    media.pause();
    expect(avplay.pause).toHaveBeenCalledTimes(2);
    expect(media.paused).toBe(true);
  });

  it('applies a seek made before preparing once prepared', () => {
    const { avplay, media, element, prepare } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    media.currentTime = 42.5;
    expect(avplay.seekTo).not.toHaveBeenCalled();
    prepare();
    expect(avplay.seekTo).toHaveBeenCalledWith(42_500, expect.any(Function), expect.any(Function));
    expect(media.currentTime).toBe(42.5);
  });

  it('plays a playlist still being written from the start, at the length it was given', () => {
    const { avplay, media, element, prepare } = setupTest();
    // AVPlay plays an HLS playlist without its end as live: no length, starting near its end.
    avplay.getDuration.mockReturnValue(0);
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5);
    prepare();
    expect(media.duration).toBe(3539.5);
    expect(avplay.seekTo).toHaveBeenCalledWith(0, expect.any(Function), expect.any(Function));
  });

  it('resumes a playlist still being written where it was asked to', () => {
    const { avplay, media, element, prepare } = setupTest();
    avplay.getDuration.mockReturnValue(0);
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5);
    media.currentTime = 409.3;
    prepare();
    expect(avplay.seekTo).toHaveBeenCalledTimes(1);
    expect(avplay.seekTo).toHaveBeenCalledWith(409_300, expect.any(Function), expect.any(Function));
  });

  it('plays a playlist still being written only once the resume seek has landed', () => {
    const { avplay, media, element, prepare } = setupTest();
    avplay.getDuration.mockReturnValue(0);
    let landed: (() => void) | undefined;
    avplay.seekTo.mockImplementation((_milliseconds: number, onSuccess?: () => void) => {
      landed = onSuccess;
    });
    media.autoplay = true;
    // The player resumes when the metadata loads, as usePlaybackProgress does.
    media.addEventListener('loadedmetadata', () => {
      media.currentTime = 851.5;
    });
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5);
    prepare();
    expect(avplay.seekTo).toHaveBeenCalledTimes(1);
    expect(avplay.seekTo).toHaveBeenCalledWith(851_500, expect.any(Function), expect.any(Function));
    expect(avplay.play).not.toHaveBeenCalled();
    landed?.();
    expect(avplay.play).toHaveBeenCalledTimes(1);
  });

  it('opens at the start it is given, seeking before preparing, and plays once prepared', () => {
    const { avplay, media, element, prepare } = setupTest();
    avplay.getDuration.mockReturnValue(0);
    media.autoplay = true;
    // The player resumes at the same place when the metadata loads: nothing left to seek.
    media.addEventListener('loadedmetadata', () => {
      media.currentTime = 851.5;
    });
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5, 851.2);
    expect(avplay.seekTo).toHaveBeenCalledWith(851_200, expect.any(Function), expect.any(Function));
    expect(avplay.seekTo.mock.invocationCallOrder[0]).toBeLessThan(
      avplay.prepareAsync.mock.invocationCallOrder[0]
    );
    expect(media.currentTime).toBe(851.2);
    prepare();
    expect(avplay.seekTo).toHaveBeenCalledTimes(1);
    expect(avplay.play).toHaveBeenCalledTimes(1);
    // A later seek to the same place is a real one.
    media.currentTime = 851.5;
    expect(avplay.seekTo).toHaveBeenCalledTimes(2);
  });

  it('seeks back to where it opened after moving elsewhere before preparing', () => {
    const { avplay, media, element, prepare } = setupTest();
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5, 851.2);
    media.currentTime = 100;
    media.currentTime = 851.2;
    expect(media.currentTime).toBe(851.2);
    prepare();
    expect(avplay.seekTo).toHaveBeenLastCalledWith(
      851_200,
      expect.any(Function),
      expect.any(Function)
    );
  });

  it('seeks to the start once prepared when AVPlay cannot seek before', () => {
    const { avplay, media, element, prepare } = setupTest();
    avplay.getDuration.mockReturnValue(0);
    avplay.seekTo.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5, 600);
    prepare();
    expect(avplay.seekTo).toHaveBeenLastCalledWith(
      600_000,
      expect.any(Function),
      expect.any(Function)
    );
  });

  it('seeks to the start once prepared when AVPlay reports the early seek failed', () => {
    const { avplay, media, element, prepare } = setupTest();
    avplay.getDuration.mockReturnValue(0);
    let refused: (() => void) | undefined;
    avplay.seekTo.mockImplementationOnce(
      (_milliseconds: number, _onSuccess?: () => void, onError?: () => void) => {
        refused = onError;
      }
    );
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5, 600);
    refused?.();
    prepare();
    expect(avplay.seekTo).toHaveBeenLastCalledWith(
      600_000,
      expect.any(Function),
      expect.any(Function)
    );
  });

  it('prepares once the opening seek lands when AVPlay refuses to prepare during it', () => {
    const { avplay, media, events, element, prepare } = setupTest();
    media.autoplay = true;
    let landed: (() => void) | undefined;
    avplay.seekTo.mockImplementationOnce((_milliseconds: number, onSuccess?: () => void) => {
      landed = onSuccess;
    });
    avplay.prepareAsync.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5, 600);
    expect(avplay.prepareAsync).toHaveBeenCalledTimes(1);
    expect(events).not.toContain('error');
    landed?.();
    expect(avplay.prepareAsync).toHaveBeenCalledTimes(2);
    prepare();
    expect(avplay.seekTo).toHaveBeenCalledTimes(1);
    expect(avplay.play).toHaveBeenCalledTimes(1);
    expect(media.currentTime).toBe(600);
  });

  it('keeps the file length when AVPlay reports only the part built so far', () => {
    const { avplay, media, element, prepare } = setupTest();
    avplay.getDuration.mockReturnValue(2_000_000);
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3600, 1800);
    prepare();
    expect(media.duration).toBe(3600);
  });

  it('keeps a seek asked for before the opening seek reported its failure', () => {
    const { avplay, media, element, prepare } = setupTest();
    avplay.getDuration.mockReturnValue(0);
    let refused: (() => void) | undefined;
    avplay.seekTo.mockImplementationOnce(
      (_milliseconds: number, _onSuccess?: () => void, onError?: () => void) => {
        refused = onError;
      }
    );
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8', element, 3539.5, 600);
    media.currentTime = 900;
    refused?.();
    prepare();
    expect(avplay.seekTo).toHaveBeenLastCalledWith(
      900_000,
      expect.any(Function),
      expect.any(Function)
    );
  });

  it('keeps the length AVPlay reports, and its start, for a finished file', () => {
    const { avplay, media, element, prepare } = setupTest();
    media.open('https://miauwatch.example/api/stream/key', element, 3539.5);
    prepare();
    expect(media.duration).toBe(120);
    expect(avplay.seekTo).not.toHaveBeenCalled();
  });

  it('buffers a second before playing a TV version, and the default for other streams', () => {
    const { avplay, media, element } = setupTest();
    media.open('https://miauwatch.example/api/stream/key/remux/index.m3u8?start=1355', element);
    expect(avplay.setBufferingParam).toHaveBeenCalledWith(
      'PLAYER_BUFFER_FOR_PLAY',
      'PLAYER_BUFFER_SIZE_IN_SECOND',
      1
    );
    expect(avplay.setBufferingParam).toHaveBeenCalledWith(
      'PLAYER_BUFFER_FOR_RESUME',
      'PLAYER_BUFFER_SIZE_IN_SECOND',
      1
    );
    avplay.setBufferingParam.mockClear();
    media.open('https://miauwatch.example/api/stream/key', element);
    expect(avplay.setBufferingParam).not.toHaveBeenCalled();
  });

  it('takes an admitted second player only after preparation and buffering, without reopening', () => {
    const active = setupTest(),
      next = setupTest();
    const playable = {
      kind: 'episode' as const,
      showMediaId: 1,
      seasonNumber: 1,
      episodeNumber: 6,
    };
    window.webapis = { avplay: active.avplay, avplaystore: { getPlayer: () => next.avplay } };
    const owner = bufferOwner('tv', playable, 'en');
    const cancel = startPrebuffer(owner, {
      key: 'next',
      streamUrl: '/next',
      startSeconds: 12,
      lifetime: 60000,
    });
    expect(next.avplay.setStreamingProperty).toHaveBeenCalledWith('PREBUFFER_MODE', '12000');
    expect(active.avplay.stop).not.toHaveBeenCalled();
    next.prepare();
    expect(prebufferKey('tv', playable, 'en')).toBe('next');
    next.listener().onbufferingcomplete?.();
    expect(prebufferKey('tv', playable, 'en')).toBe('next');
    expect(prebufferKey('other', playable, 'en')).toBeUndefined();
    expect(prebufferKey('tv', playable, 'ja')).toBeUndefined();
    expect(next.avplay.play).not.toHaveBeenCalled();
    leavePrebuffer(owner);
    active.media.autoplay = true;
    active.media.open('/next', active.element);
    cancel?.();
    expect(next.avplay.play).toHaveBeenCalledTimes(1);
    expect(next.avplay.open).toHaveBeenCalledTimes(1);
    expect(next.avplay.close).not.toHaveBeenCalled();
    next.listener().oncurrentplaytime?.(12500);
    expect(active.media.currentTime).toBe(12.5);
    expect(active.media.duration).toBe(120);
    expect(active.events).toContain('playing');
    active.media.close();
    expect(next.avplay.close).toHaveBeenCalledTimes(1);
  });

  it('reopens a handoff that never started as the viewer left it, paused or playing', () => {
    const handOff = (pause: boolean) => {
      const active = setupTest(),
        next = setupTest();
      window.webapis = { avplay: active.avplay, avplaystore: { getPlayer: () => next.avplay } };
      startPrebuffer('six', { key: 'six', streamUrl: '/six', startSeconds: 0, lifetime: 60000 });
      next.prepare();
      next.listener().onbufferingcomplete?.();
      active.media.autoplay = true;
      active.media.open('/six', active.element);
      expect(next.avplay.play).toHaveBeenCalledTimes(1);
      if (pause) active.media.pause();
      // Its clock never starts: the file is opened again on the TV's own player.
      vi.advanceTimersByTime(3000);
      expect(active.avplay.open).toHaveBeenCalledWith('/six');
      active.prepare();
      return active;
    };

    const paused = handOff(true);
    expect(paused.avplay.play).not.toHaveBeenCalled();
    expect(paused.media.paused).toBe(true);
    // Played again, it plays.
    void paused.media.play();
    expect(paused.avplay.play).toHaveBeenCalledTimes(1);

    const playing = handOff(false);
    expect(playing.avplay.play).toHaveBeenCalledTimes(1);
    expect(playing.media.paused).toBe(false);
  });

  it("tells a prebuffer's owner when the TV fails to prepare it, or takes too long", () => {
    const active = setupTest(),
      next = setupTest();
    window.webapis = { avplay: active.avplay, avplaystore: { getPlayer: () => next.avplay } };
    const buffer = { key: 'six', streamUrl: '/six', startSeconds: 0, lifetime: 60000 };

    const failed = vi.fn();
    startPrebuffer('six', buffer, undefined, failed);
    next.failPrepare();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(next.avplay.close).toHaveBeenCalledTimes(1);

    const slow = vi.fn();
    startPrebuffer('six', buffer, undefined, slow);
    vi.advanceTimersByTime(30000);
    expect(slow).toHaveBeenCalledTimes(1);

    // Released by its owner, or replaced, it is no failure.
    const released = vi.fn();
    startPrebuffer('six', buffer, undefined, released)?.();
    startPrebuffer('six', buffer, undefined, released);
    startPrebuffer('seven', { ...buffer, key: 'seven', streamUrl: '/seven' });
    vi.advanceTimersByTime(30000);
    expect(released).not.toHaveBeenCalled();
  });

  it('tells the owner that retained a prebuffer, not the one that left, when it fails', () => {
    const active = setupTest(),
      next = setupTest();
    window.webapis = { avplay: active.avplay, avplaystore: { getPlayer: () => next.avplay } };
    const left = vi.fn();
    startPrebuffer(
      'six',
      { key: 'six', streamUrl: '/six', startSeconds: 0, lifetime: 60000 },
      undefined,
      left
    );
    leavePrebuffer('six');
    const retained = vi.fn();
    expect(retainPrebuffer('six', retained)).toBeDefined();
    next.failPrepare();
    expect(retained).toHaveBeenCalledTimes(1);
    expect(left).not.toHaveBeenCalled();
  });

  it('retains the next episode across Back and joins native preparation on Play', () => {
    const active = setupTest(),
      next = setupTest();
    window.webapis = { avplay: active.avplay, avplaystore: { getPlayer: () => next.avplay } };
    startPrebuffer(
      'six',
      { key: 'six', streamUrl: '/six', startSeconds: 0, lifetime: 60000 },
      'five'
    );
    leavePrebuffer('six');
    vi.advanceTimersByTime(1400);
    expect(prebufferDelay('five')).toBe(3600);
    expect(prebufferDelay('seven')).toBe(0);
    expect(retainPrebuffer('six')).toBeDefined();
    vi.advanceTimersByTime(4000);
    expect(next.avplay.close).not.toHaveBeenCalled();
    active.media.autoplay = true;
    active.media.open('/six', active.element);
    next.listener().oncurrentplaytime?.(0);
    expect(active.events).not.toContain('playing');
    next.listener().onbufferingcomplete?.();
    vi.advanceTimersByTime(4000);
    expect(next.avplay.play).not.toHaveBeenCalled();
    next.prepare();
    expect(next.avplay.play).toHaveBeenCalledTimes(1);
    expect(active.avplay.open).not.toHaveBeenCalled();
    next.listener().oncurrentplaytime?.(100);
    expect(active.events).toContain('playing');
    active.media.close();
  });

  it('reopens immediately if the joined player fails preparation', () => {
    const active = setupTest(),
      next = setupTest();
    window.webapis = { avplay: active.avplay, avplaystore: { getPlayer: () => next.avplay } };
    startPrebuffer('movie', {
      key: 'movie',
      streamUrl: '/movie',
      startSeconds: 0,
      lifetime: 60000,
    });
    active.media.autoplay = true;
    active.media.open('/movie', active.element);
    next.failPrepare();
    expect(active.avplay.open).toHaveBeenCalledWith('/movie');
    expect(next.avplay.close).toHaveBeenCalledTimes(1);
    active.media.close();
  });

  it('falls back when preparation stalls and ignores late readiness', () => {
    const active = setupTest(),
      next = setupTest();
    window.webapis = { avplay: active.avplay, avplaystore: { getPlayer: () => next.avplay } };
    startPrebuffer('movie', {
      key: 'movie',
      streamUrl: '/movie',
      startSeconds: 0,
      lifetime: 60000,
    });
    active.media.autoplay = true;
    active.media.open('/movie', active.element);
    vi.advanceTimersByTime(8100);
    expect(active.avplay.open).toHaveBeenCalledWith('/movie');
    next.prepare();
    next.listener().onbufferingcomplete?.();
    expect(next.avplay.play).not.toHaveBeenCalled();
    active.media.close();
  });

  it('falls back to the main player if a prepared movie never starts', () => {
    const active = setupTest(),
      next = setupTest();
    window.webapis = { avplay: active.avplay, avplaystore: { getPlayer: () => next.avplay } };
    startPrebuffer('movie', {
      key: 'movie',
      streamUrl: '/movie',
      startSeconds: 0,
      lifetime: 60000,
    });
    next.listener().onbufferingcomplete?.();
    next.prepare();
    active.media.autoplay = true;
    active.media.open('/movie', active.element);
    vi.advanceTimersByTime(3100);
    expect(next.avplay.close).toHaveBeenCalledTimes(1);
    expect(active.avplay.open).toHaveBeenCalledWith('/movie');
    active.prepare();
    expect(active.avplay.play).toHaveBeenCalledTimes(1);
    next.listener().oncurrentplaytime?.(10000);
    expect(active.media.currentTime).toBe(0);
  });

  it('ignores the old position while a seek is in flight', () => {
    const { avplay, media, events, element, prepare, listener } = setupTest();
    let finishSeek: (() => void) | undefined;
    avplay.seekTo.mockImplementation((_milliseconds: number, onSuccess?: () => void) => {
      finishSeek = onSuccess;
    });
    media.open('https://miauwatch.example/stream', element);
    prepare();
    media.currentTime = 60;
    vi.advanceTimersByTime(1000);
    listener().oncurrentplaytime?.(5_000);
    expect(media.currentTime).toBe(60);
    finishSeek?.();
    expect(events.slice(-3)).toEqual(['seeking', 'seeked', 'timeupdate']);
    listener().oncurrentplaytime?.(61_000);
    expect(media.currentTime).toBe(61);
  });

  it('throttles timeupdate like a video element', () => {
    const { media, events, element, prepare, listener } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    vi.advanceTimersByTime(1000);
    listener().oncurrentplaytime?.(1_000);
    listener().oncurrentplaytime?.(1_100);
    expect(events.filter((type: string) => type === 'timeupdate')).toHaveLength(1);
    expect(media.currentTime).toBe(1.1);
    vi.advanceTimersByTime(250);
    listener().oncurrentplaytime?.(1_350);
    expect(events.filter((type: string) => type === 'timeupdate')).toHaveLength(2);
  });

  it('ends at the end of the file', async () => {
    const { media, events, element, prepare, listener } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    await media.play();
    vi.advanceTimersByTime(1000);
    listener().oncurrentplaytime?.(119_000);
    listener().onstreamcompleted?.();
    expect(media.currentTime).toBe(120);
    expect(media.paused).toBe(true);
    expect(events.slice(-3)).toEqual(['timeupdate', 'pause', 'ended']);
  });

  it('reloads a stream that ends early, when the source ran dry', async () => {
    const { avplay, media, events, element, prepare, listener } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    await media.play();
    vi.advanceTimersByTime(1000);
    listener().oncurrentplaytime?.(30_000);
    listener().onstreamcompleted?.();
    expect(avplay.suspend).toHaveBeenCalled();
    expect(avplay.restore).toHaveBeenCalled();
    expect(events).not.toContain('ended');
  });

  it('switches to an audio track by its AVPlay index', () => {
    const { avplay, media, element, prepare } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    expect(media.audioTracks).toHaveLength(2);
    media.audioTracks[0].enabled = false;
    media.audioTracks[1].enabled = true;
    expect(avplay.setSelectTrack).toHaveBeenCalledWith('AUDIO', 2);
    expect(media.audioTracks[1].enabled).toBe(true);
  });

  it("names each audio track's language from AVPlay's track info", () => {
    const { avplay, media, element, prepare } = setupTest();
    avplay.getTotalTrackInfo.mockReturnValue([
      { type: 'VIDEO', index: 0, extra_info: '{"fourCC":"h264"}' },
      { type: 'AUDIO', index: 1, extra_info: '{"language":"jpn","channels":"2"}' },
      { type: 'AUDIO', index: 2, extra_info: '{"language":"eng ","channels":"2"}' },
      { type: 'AUDIO', index: 3, extra_info: 'not json' },
    ]);
    media.open('https://miauwatch.example/stream', element);
    prepare();
    expect(media.audioTracks.map(track => track.language)).toEqual(['jpn', 'eng', '']);
  });

  it('switches audio chosen while paused once playback starts', async () => {
    const { avplay, media, element, prepare } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    // AVPlay switches audio tracks only while playing.
    avplay.setSelectTrack.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    media.audioTracks[1].enabled = true;
    expect(media.audioTracks[1].enabled).toBe(true);
    expect(avplay.setSelectTrack).toHaveBeenCalledTimes(1);
    await media.play();
    expect(avplay.setSelectTrack).toHaveBeenCalledTimes(2);
    expect(avplay.setSelectTrack).toHaveBeenLastCalledWith('AUDIO', 2);
  });

  it('drops audio chosen while paused when it is turned off before playback starts', async () => {
    const { avplay, media, element, prepare } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    avplay.setSelectTrack.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    media.audioTracks[1].enabled = true;
    media.audioTracks[1].enabled = false;
    await media.play();
    expect(avplay.setSelectTrack).toHaveBeenCalledTimes(1);
  });

  it('switches audio refused while playing once buffering ends', async () => {
    const { avplay, media, element, prepare, listener } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    await media.play();
    // A late probe's default track arrives while AVPlay buffers a weak source
    avplay.setSelectTrack.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    listener()?.onbufferingstart?.();
    media.audioTracks[1].enabled = true;
    expect(media.audioTracks[1].enabled).toBe(true);
    listener()?.onbufferingcomplete?.();
    expect(avplay.setSelectTrack).toHaveBeenCalledTimes(2);
    expect(avplay.setSelectTrack).toHaveBeenLastCalledWith('AUDIO', 2);
    // Selected: the next buffering leaves it alone
    listener()?.onbufferingcomplete?.();
    expect(avplay.setSelectTrack).toHaveBeenCalledTimes(2);
  });

  it('keeps trying audio AVPlay refuses on play until it switches', async () => {
    const { avplay, media, element, prepare, listener } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    prepare();
    avplay.setSelectTrack
      .mockImplementationOnce(() => {
        throw new Error('InvalidStateError');
      })
      .mockImplementationOnce(() => {
        throw new Error('InvalidStateError');
      });
    media.audioTracks[1].enabled = true;
    await media.play();
    expect(avplay.setSelectTrack).toHaveBeenCalledTimes(2);
    listener()?.onbufferingcomplete?.();
    expect(avplay.setSelectTrack).toHaveBeenCalledTimes(3);
    expect(avplay.setSelectTrack).toHaveBeenLastCalledWith('AUDIO', 2);
    expect(media.audioTracks[1].enabled).toBe(true);
  });

  it('reports a file AVPlay cannot prepare', () => {
    const { media, events, element, failPrepare } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    failPrepare();
    expect(events).toContain('error');
  });

  it('reports a file AVPlay refuses to prepare', () => {
    const { avplay, media, events, element } = setupTest();
    avplay.prepareAsync.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    media.open('https://miauwatch.example/stream', element);
    expect(events).toContain('error');
  });

  it('ignores the callbacks of a closed file', () => {
    const { avplay, media, events, element, prepare } = setupTest();
    media.open('https://miauwatch.example/stream', element);
    media.close();
    prepare();
    expect(avplay.stop).toHaveBeenCalled();
    expect(avplay.close).toHaveBeenCalled();
    expect(events).not.toContain('loadedmetadata');
    expect(events).toContain('emptied');
  });

  it('plays 4K on a UHD panel', () => {
    const { avplay, media, element } = setupTest();
    window.webapis = { avplay, productinfo: { isUdPanelSupported: () => true } };
    media.open('https://miauwatch.example/stream', element);
    expect(avplay.setStreamingProperty).toHaveBeenCalledWith('SET_MODE_4K', 'TRUE');
  });
});

describe('avplayCapabilities', () => {
  afterEach(() => {
    delete window.webapis;
  });

  it('keeps the fixed codec list on a TV that cannot be asked (Tizen 5.5)', () => {
    window.webapis = { avplay: {} as AVPlay };
    expect(avplayCapabilities()).toEqual(AVPLAY_CAPABILITIES);
  });

  it('keeps the fixed codec list when the TV cannot answer for a kind of codec', () => {
    window.webapis = {
      avplay: {} as AVPlay,
      systeminfo: {
        isSupportedAudioCodec: codec => codec === 'AAC',
        isSupportedVideoCodec: () => {
          throw new Error('NotSupportedError');
        },
      },
    };
    expect(avplayCapabilities()).toEqual(AVPLAY_CAPABILITIES);
  });

  it('sends every codec the TV reports, in ffprobe names', () => {
    const supported = new Set(['AAC', 'AC3', 'E-AC3', 'TrueHD', 'H264', 'HEVC', 'AV1']);
    window.webapis = {
      avplay: {} as AVPlay,
      systeminfo: {
        isSupportedAudioCodec: codec => supported.has(codec),
        isSupportedVideoCodec: codec => {
          if (codec === 'HEIC') throw new Error('TypeMismatchError');
          return supported.has(codec);
        },
      },
    };
    expect(avplayCapabilities()).toEqual({
      ...AVPLAY_CAPABILITIES,
      supportedAudioCodecs: ['aac', 'mp3', 'ac3', 'eac3', 'flac', 'truehd', 'mlp'],
      supportedVideoCodecs: ['h264', 'hevc', 'av1'],
    });
  });

  it('drops H.265 for a TV that does not report HEVC', () => {
    window.webapis = {
      avplay: {} as AVPlay,
      systeminfo: {
        isSupportedAudioCodec: codec => codec === 'AAC',
        isSupportedVideoCodec: codec => codec === 'H264',
      },
    };
    expect(avplayCapabilities()).toMatchObject({
      allowHevc: false,
      nativeHevcContainers: [],
      supportedVideoCodecs: ['h264'],
    });
  });
});
