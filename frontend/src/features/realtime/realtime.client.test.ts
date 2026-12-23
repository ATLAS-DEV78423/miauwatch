import { API_URL } from '@shared/config/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RealtimeClient } from './realtime.client';

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
}

describe('RealtimeClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reconciles hidden-tab removals before new subscriptions and resets on reconnect', () => {
    const client = new RealtimeClient('session-1', 'tab-1', vi.fn());
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message({ type: 'ready' });
    client.setArtworkSubscriptions([{ mediaType: 'movie', mediaId: 1 }]);
    client.setVisible(false);
    client.setArtworkSubscriptions([{ mediaType: 'movie', mediaId: 2 }]);
    client.setArtworkSubscriptions([{ mediaType: 'movie', mediaId: 3 }]);
    socket.sent = [];
    client.setVisible(true);
    expect(
      socket.sent.map(frame => JSON.parse(frame)).filter(frame => frame.type.startsWith('artwork-'))
    ).toEqual([
      { type: 'artwork-unsubscribe', items: [{ mediaType: 'movie', mediaId: 1 }] },
      { type: 'artwork-subscribe', items: [{ mediaType: 'movie', mediaId: 3 }] },
    ]);
    socket.close();
    client.setArtworkSubscriptions([{ mediaType: 'tv', mediaId: 4 }]);
    vi.advanceTimersByTime(1000);
    const replacement = FakeWebSocket.instances[1]!;
    replacement.open();
    replacement.message({ type: 'ready' });
    expect(
      replacement.sent
        .map(frame => JSON.parse(frame))
        .filter(frame => frame.type.startsWith('artwork-'))
    ).toEqual([{ type: 'artwork-subscribe', items: [{ mediaType: 'tv', mediaId: 4 }] }]);
    client.stop();
  });

  it('authenticates and coalesces rapid map updates to the latest frame', () => {
    const client = new RealtimeClient('session-1', 'tab-1', vi.fn());
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message({ type: 'ready', v: 1 });

    client.publishFocus({
      navigationRevision: 1,
      view: 'browse',
      media: { kind: 'movie', mediaId: 10 },
    });
    client.publishMap({
      navigationRevision: 1,
      center: [0, 0],
      mediaIds: [[{ kind: 'movie', mediaId: 10 }]],
    });
    client.publishMap({
      navigationRevision: 2,
      center: [0, 0],
      mediaIds: [[{ kind: 'movie', mediaId: 11 }]],
    });

    vi.advanceTimersByTime(49);
    expect(socket.sent.filter(frame => JSON.parse(frame).type === 'map')).toHaveLength(0);
    vi.advanceTimersByTime(1);
    const maps = socket.sent
      .map(frame => JSON.parse(frame))
      .filter((frame: { type: string }) => frame.type === 'map');
    expect(maps).toHaveLength(1);
    expect(maps[0].mediaIds[0][0].mediaId).toBe(11);
  });

  it('drops status from before the current focus sequence', () => {
    const onStatus = vi.fn();
    const client = new RealtimeClient('session-1', 'tab-1', onStatus);
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message({ type: 'ready', v: 1 });
    client.publishFocus({
      navigationRevision: 1,
      view: 'browse',
      media: { kind: 'movie', mediaId: 10 },
    });
    client.publishFocus({
      navigationRevision: 2,
      view: 'browse',
      media: { kind: 'movie', mediaId: 11 },
    });
    socket.message({
      type: 'source-status',
      focusSequence: 1,
      mediaId: 10,
      media: { kind: 'movie', mediaId: 10 },
      status: 'source_found',
      sourceId: 2,
      quality: 'FHD',
      source: 'WEB',
    });
    expect(onStatus).not.toHaveBeenCalled();
  });

  it('sends playback progress over the authenticated socket and falls back while offline', () => {
    const client = new RealtimeClient('session-1', 'tab-1', vi.fn());
    const progress = {
      playable: { kind: 'movie' as const, mediaId: 10 },
      positionSeconds: 12,
      durationSeconds: 120,
      state: 'playing' as const,
    };

    expect(client.publishProgress(progress)).toBe(false);
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message({ type: 'ready', v: 1 });

    expect(client.publishProgress(progress)).toBe(true);
    const frame = JSON.parse(socket.sent.at(-1)!);
    expect(frame).toMatchObject({ type: 'progress', ...progress });
    expect(frame.clientSequence).toEqual(expect.any(Number));
  });

  it('delivers playback pieces and ignores malformed ones', () => {
    const onPieces = vi.fn();
    const client = new RealtimeClient(
      'session-1',
      'tab-1',
      vi.fn(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      onPieces
    );
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    socket.message({ type: 'playback-pieces', playbackId: 'p1', ranges: [[0, 120]] });
    socket.message({ type: 'playback-pieces', playbackId: 'p1', ranges: [[0]] });
    socket.message({ type: 'playback-pieces', ranges: [] });
    expect(onPieces).toHaveBeenCalledTimes(1);
    expect(onPieces).toHaveBeenCalledWith({
      type: 'playback-pieces',
      playbackId: 'p1',
      ranges: [[0, 120]],
    });
    client.stop();
  });

  it('batches artwork subscriptions, replays them after reconnect, and delivers artwork updates', () => {
    const onArtwork = vi.fn();
    const client = new RealtimeClient('session-1', 'tab-1', vi.fn(), undefined, onArtwork);
    client.setArtworkSubscriptions(
      Array.from({ length: 60 }, (_, index) => ({
        mediaType: 'movie' as const,
        mediaId: index + 1,
      }))
    );
    client.start();
    const firstSocket = FakeWebSocket.instances[0]!;
    firstSocket.open();
    firstSocket.message({ type: 'ready', v: 1 });
    const firstBatches = firstSocket.sent
      .map(frame => JSON.parse(frame))
      .filter(frame => frame.type === 'artwork-subscribe');
    expect(firstBatches.map(frame => frame.items.length)).toEqual([50, 10]);

    firstSocket.message({
      type: 'artwork-update',
      mediaType: 'movie',
      mediaId: 1,
      backdrop: 'backdrop.jpg',
      logo: 'card.png',
      heroLogo: 'hero.png',
      artworkRevision: 2,
      cardLogoStatus: 'ready',
      heroLogoStatus: 'ready',
    });
    expect(onArtwork).toHaveBeenCalledWith(
      expect.objectContaining({ mediaId: 1, artworkRevision: 2, heroLogo: 'hero.png' })
    );

    firstSocket.close();
    vi.advanceTimersByTime(1_000);
    const secondSocket = FakeWebSocket.instances[1]!;
    secondSocket.open();
    secondSocket.message({ type: 'ready', v: 1 });
    const replayed = secondSocket.sent
      .map(frame => JSON.parse(frame))
      .filter(frame => frame.type === 'artwork-subscribe');
    expect(replayed.map(frame => frame.items.length)).toEqual([50, 10]);
    client.stop();
  });

  it('queues search messages until ready, delivers replies and replays the latest search', () => {
    const onSearch = vi.fn();
    const client = new RealtimeClient(
      'session-1',
      'tab-1',
      vi.fn(),
      undefined,
      undefined,
      undefined,
      onSearch
    );
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    client.sendSearch({ type: 'search', requestId: 1, query: 'du', page: 1 });
    client.sendSearch({ type: 'search', requestId: 2, query: 'dune', page: 1, commit: true });
    client.sendSearch({ type: 'search-recents' });
    socket.open();
    socket.sent = [];

    socket.message({ type: 'ready' });

    expect(socket.sent.map(data => JSON.parse(data))).toEqual(
      expect.arrayContaining([
        { type: 'search', requestId: 2, query: 'dune', page: 1, commit: true },
        { type: 'search-recents' },
      ])
    );
    expect(socket.sent.filter(data => data.includes('"requestId":1'))).toEqual([]);

    socket.message({
      type: 'search-results',
      requestId: 2,
      page: 1,
      totalPages: 1,
      totalResults: 0,
      results: [],
    });
    socket.message({ type: 'search-recents', items: [] });
    socket.message({ type: 'search-genres', items: [{ key: '18', name: 'Drama' }] });
    socket.message({ type: 'search-results' });
    socket.message({ type: 'search-genres' });
    expect(onSearch).toHaveBeenCalledTimes(3);
    expect(onSearch).toHaveBeenCalledWith({
      type: 'search-genres',
      items: [{ key: '18', name: 'Drama' }],
    });

    socket.close();
    vi.advanceTimersByTime(1_000);
    const reconnected = FakeWebSocket.instances[1]!;
    reconnected.open();
    reconnected.sent = [];
    reconnected.message({ type: 'ready' });
    expect(reconnected.sent.map(data => JSON.parse(data))).toContainEqual({
      type: 'search',
      requestId: 2,
      query: 'dune',
      page: 1,
      commit: false,
    });
    client.stop();
  });

  it('accepts only backend-origin playback deliveries', () => {
    const onDelivery = vi.fn();
    const client = new RealtimeClient(
      'session-1',
      'tab-1',
      vi.fn(),
      undefined,
      undefined,
      onDelivery
    );
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();

    const delivery = {
      mode: 'direct',
      audioCodec: null,
      durationSeconds: 120,
      mimeType: 'video/mp4',
    };
    const frame = (streamUrl: string, value = delivery) => ({
      type: 'playback-delivery',
      playbackId: 'p1',
      update: { type: 'delivery', delivery: value, streamUrl },
    });
    const absolute = new URL('/api/stream/key', new URL(API_URL, window.location.href)).href;
    socket.message(frame('/api/stream/key'));
    socket.message(frame(absolute));
    socket.message(frame('https://evil.example/api/stream/key'));
    socket.message(frame('javascript:alert(1)'));
    socket.message(frame('/api/stream/key', { ...delivery, durationSeconds: '120' }));
    socket.message(frame('/api/stream/key', { ...delivery, mode: 'unknown' }));
    socket.message({
      type: 'playback-delivery',
      playbackId: 'p1',
      update: { type: 'recreate', reason: 'stale' },
    });
    socket.message({ type: 'playback-delivery', playbackId: 'p1', update: { type: 'unprobed' } });

    expect(onDelivery).toHaveBeenCalledTimes(4);
    expect(onDelivery).toHaveBeenNthCalledWith(1, frame('/api/stream/key'));
    expect(onDelivery).toHaveBeenNthCalledWith(2, frame(absolute));
    expect(onDelivery).toHaveBeenNthCalledWith(3, {
      type: 'playback-delivery',
      playbackId: 'p1',
      update: { type: 'recreate', reason: 'stale' },
    });
    expect(onDelivery).toHaveBeenNthCalledWith(4, {
      type: 'playback-delivery',
      playbackId: 'p1',
      update: { type: 'unprobed' },
    });
    client.stop();
  });

  it('keeps which release a synced track comes from', () => {
    const onDelivery = vi.fn();
    const client = new RealtimeClient(
      'session-1',
      'tab-1',
      vi.fn(),
      undefined,
      undefined,
      onDelivery
    );
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    const frame = {
      type: 'playback-delivery',
      playbackId: 'p1',
      update: {
        type: 'delivery',
        streamUrl: '/api/stream/key',
        delivery: {
          mode: 'direct',
          audioCodec: null,
          durationSeconds: 120,
          mimeType: 'video/mp4',
          audioTracks: [
            {
              index: 1,
              language: 'ita',
              title: null,
              codec: 'aac',
              channels: 2,
              isDefault: false,
              synced: true,
              syncedFrom: 42,
            },
          ],
        },
      },
    };
    socket.message(frame);
    expect(onDelivery).toHaveBeenCalledWith(frame);
    client.stop();
  });

  it('ignores malformed search frames before dispatch', () => {
    const onSearch = vi.fn();
    const client = new RealtimeClient(
      'session-1',
      'tab-1',
      vi.fn(),
      undefined,
      undefined,
      undefined,
      onSearch
    );
    client.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();

    const result = {
      _type: 'movie',
      mediaId: 1,
      title: 'Dune',
      overview: 'Desert planet',
      poster: 'poster.jpg',
      backdrop: 'backdrop.jpg',
      releaseDate: '2021-10-22',
      rating: 8,
    };
    const results = (page: unknown, items: unknown = [result]) => ({
      type: 'search-results',
      requestId: 1,
      page,
      totalPages: 1,
      totalResults: 1,
      results: items,
    });
    socket.message(results(1));
    socket.message(results('1'));
    socket.message(results(1, [{ ...result, releaseDate: undefined }]));
    socket.message(results(1, [{ ...result, rating: '8' }]));
    socket.message(results(1, [{ ...result, mediaId: '1' }]));
    socket.message({
      type: 'search-details',
      requestId: 1,
      items: [{ _type: 'movie', mediaId: 1, runtime: 155 }],
    });
    socket.message({ type: 'search-details', requestId: 1, items: [{ _type: 'movie' }] });
    socket.message({ type: 'search-genres', items: [{ key: '18', name: 'Drama' }] });
    socket.message({ type: 'search-genres', items: [{ key: '18' }] });
    const recent = { kind: 'query', query: 'dune', label: 'Dune', searchedAt: '2026-01-01' };
    socket.message({ type: 'search-recents', items: [recent] });
    socket.message({ type: 'search-recents', items: [{ kind: 'query', query: 'dune' }] });
    socket.message({ type: 'search-error', requestId: 1, message: 'rate-limited' });

    expect(onSearch).toHaveBeenCalledTimes(5);
    expect(onSearch).toHaveBeenNthCalledWith(1, results(1));
    expect(onSearch).toHaveBeenNthCalledWith(2, {
      type: 'search-details',
      requestId: 1,
      items: [{ _type: 'movie', mediaId: 1, runtime: 155 }],
    });
    expect(onSearch).toHaveBeenNthCalledWith(3, {
      type: 'search-genres',
      items: [{ key: '18', name: 'Drama' }],
    });
    expect(onSearch).toHaveBeenNthCalledWith(4, { type: 'search-recents', items: [recent] });
    expect(onSearch).toHaveBeenNthCalledWith(5, {
      type: 'search-error',
      requestId: 1,
      message: 'rate-limited',
    });
    client.stop();
  });
});
