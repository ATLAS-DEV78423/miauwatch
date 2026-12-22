import { describe, expect, it } from 'vitest';

import {
  realtimeActions,
  realtimeSlice,
  selectPlaybackAudioFound,
  selectPlaybackBetterVideo,
  selectPlaybackDelivered,
  selectPlaybackDelivery,
  selectServerNetworkProtected,
  selectServerNetworkStatus,
  selectSourceAttempt,
  selectSourceAvailability,
} from './realtime';

describe('realtime state', () => {
  it('replaces connected peer counts and clears missing or invalid samples', () => {
    const transfer = { peers: 4, downloadSpeed: 10, uploadSpeed: 0, seeders: 3, leechers: 1 };
    const receive = (sample?: typeof transfer) =>
      realtimeActions.playbackPiecesReceived({
        type: 'playback-pieces',
        playbackId: 'p',
        ranges: [],
        transfer: sample,
      });
    const state = realtimeSlice.reducer(undefined, receive(transfer));
    expect(state.playbackTransfers.p).toEqual(transfer);
    expect(
      realtimeSlice.reducer(state, receive({ ...transfer, seeders: -1 })).playbackTransfers.p
    ).toBeUndefined();
    expect(realtimeSlice.reducer(state, receive()).playbackTransfers.p).toBeUndefined();
  });

  it('stores socket preparation updates for subscribed views', () => {
    let state = realtimeSlice.reducer(undefined, { type: '@@test/init' });
    state = realtimeSlice.reducer(state, realtimeActions.connectionChanged(true));
    state = realtimeSlice.reducer(
      state,
      realtimeActions.statusReceived({
        type: 'source-status',
        mediaId: 7,
        media: { kind: 'movie', mediaId: 7 },
        status: 'source_found',
        sourceId: 12,
        quality: '1080p',
        source: 'torrent',
        focusSequence: 3,
      })
    );
    state = realtimeSlice.reducer(
      state,
      realtimeActions.statusReceived({
        type: 'warmup',
        mediaId: 7,
        media: { kind: 'movie', mediaId: 7 },
        playable: { kind: 'movie', mediaId: 7 },
        status: 'warming',
        loaded: 50,
        verifiedBytes: 40,
        targetBytes: 100,
        statusDescription: 'Warming',
        focusSequence: 3,
      })
    );

    expect(state.ready).toBe(true);
    expect(state.preparationByMediaId[7]).toMatchObject({
      state: 'source_found',
      source: { id: 12, quality: '1080p', sourceType: 'torrent' },
      warmup: { state: 'warming', progress: 50, verifiedBytes: 40, targetBytes: 100 },
    });

    state = realtimeSlice.reducer(state, realtimeActions.resetRealtimeState());
    expect(state).toEqual({
      ready: false,
      preparationByMediaId: {},
      playbackDeliveries: {},
      playbackBetterVideo: {},
      playbackDelivered: {},
      playbackAudioFound: {},
      playbackPieces: {},
      playbackTransfers: {},
      playbackStages: {},
      availabilityByPlayable: {},
      sourceAttempts: {},
      serverNetworkProtected: null,
    });
  });

  it('keeps pushed availability and the current source attempt per playable', () => {
    const episode = { kind: 'episode' as const, showMediaId: 9, seasonNumber: 1, episodeNumber: 2 };
    let state = realtimeSlice.reducer(undefined, { type: '@@test/init' });
    state = realtimeSlice.reducer(
      state,
      realtimeActions.sourceReceived({
        type: 'source-availability',
        playable: episode,
        mediaId: 9,
        availability: 'unavailable',
      })
    );
    state = realtimeSlice.reducer(
      state,
      realtimeActions.sourceReceived({
        type: 'source-attempt',
        playable: episode,
        position: 2,
        total: 3,
      })
    );

    expect(selectSourceAvailability(episode)({ realtime: state })).toBe('unavailable');
    expect(selectSourceAttempt(episode)({ realtime: state })).toEqual({ position: 2, total: 3 });

    state = realtimeSlice.reducer(state, realtimeActions.sourceAttemptCleared(episode));
    expect(selectSourceAttempt(episode)({ realtime: state })).toBeNull();
  });

  it('tracks whether the server can reach peers, connected until told otherwise', () => {
    let state = realtimeSlice.reducer(undefined, { type: 'init' });
    expect(selectServerNetworkProtected({ realtime: state })).toBe(true);
    expect(selectServerNetworkStatus({ realtime: state })).toBeNull();
    state = realtimeSlice.reducer(state, realtimeActions.serverNetworkChanged(false));
    expect(selectServerNetworkProtected({ realtime: state })).toBe(false);
    expect(selectServerNetworkStatus({ realtime: state })).toBe(false);
  });

  it('keeps the confirmed server connection across a session reset', () => {
    let state = realtimeSlice.reducer(undefined, { type: 'init' });
    state = realtimeSlice.reducer(state, realtimeActions.serverNetworkChanged(false));
    state = realtimeSlice.reducer(state, realtimeActions.resetRealtimeState());
    expect(selectServerNetworkStatus({ realtime: state })).toBe(false);
  });

  it('keeps a playback delivery when a recreate follows it', () => {
    const delivery = {
      type: 'delivery' as const,
      delivery: { mode: 'audio-transcode' as const, durationSeconds: 60 },
      streamUrl: '/api/stream/key/audio',
    };
    let state = realtimeSlice.reducer(undefined, { type: '@@test/init' });
    state = realtimeSlice.reducer(
      state,
      realtimeActions.playbackDeliveryReceived({
        type: 'playback-delivery',
        playbackId: 'playback-1',
        update: delivery as never,
      })
    );
    state = realtimeSlice.reducer(
      state,
      realtimeActions.playbackDeliveryReceived({
        type: 'playback-delivery',
        playbackId: 'playback-1',
        update: { type: 'recreate', reason: 'A TV version of this file is ready.' },
      })
    );
    const root = { realtime: state };
    expect(selectPlaybackDelivery('playback-1')(root)?.type).toBe('recreate');
    expect(selectPlaybackDelivered('playback-1')(root)).toEqual(delivery);
  });

  it('keeps an audio offer apart from the probe result it follows', () => {
    let state = realtimeSlice.reducer(undefined, { type: '@@test/init' });
    for (const update of [
      { type: 'unprobed' as const },
      { type: 'audio-found' as const, sourceId: 7, language: 'en' },
    ])
      state = realtimeSlice.reducer(
        state,
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: 'playback-1',
          update,
        })
      );
    const root = { realtime: state };
    expect(selectPlaybackDelivery('playback-1')(root)?.type).toBe('unprobed');
    expect(selectPlaybackAudioFound('playback-1')(root)).toEqual({ sourceId: 7, language: 'en' });
  });

  it('keeps a pushed better-video offer apart from the probe result', () => {
    const offer = {
      sourceId: 9,
      filePath: 'film.4k.mkv',
      audioTrackIndex: 1,
      video: { quality: '4K', language: 'en' },
      audio: { quality: '720p', language: 'it' },
    };
    let state = realtimeSlice.reducer(undefined, { type: '@@test/init' });
    for (const update of [{ type: 'unprobed' as const }, { type: 'better-video' as const, offer }])
      state = realtimeSlice.reducer(
        state,
        realtimeActions.playbackDeliveryReceived({
          type: 'playback-delivery',
          playbackId: 'playback-1',
          update,
        })
      );
    const root = { realtime: state };
    expect(selectPlaybackDelivery('playback-1')(root)?.type).toBe('unprobed');
    expect(selectPlaybackBetterVideo('playback-1')(root)).toEqual(offer);
    expect(selectPlaybackBetterVideo('playback-2')(root)).toBeNull();
  });

  it('keeps the state unchanged when the backend repeats a status', () => {
    const status = {
      type: 'warmup' as const,
      mediaId: 7,
      media: { kind: 'movie' as const, mediaId: 7 },
      playable: { kind: 'movie' as const, mediaId: 7 },
      status: 'warming',
      loaded: 50,
      verifiedBytes: 40,
      targetBytes: 100,
      statusDescription: 'Warming',
      focusSequence: 3,
    };
    const state = realtimeSlice.reducer(undefined, realtimeActions.statusReceived(status));

    expect(realtimeSlice.reducer(state, realtimeActions.statusReceived({ ...status }))).toBe(state);
    expect(
      realtimeSlice.reducer(state, realtimeActions.statusReceived({ ...status, loaded: 60 }))
        .preparationByMediaId[7]?.warmup.progress
    ).toBe(60);
  });
});
