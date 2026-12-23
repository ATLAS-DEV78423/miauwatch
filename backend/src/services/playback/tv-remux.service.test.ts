import type { RemuxStatus, RemuxSyncedTrack } from '@miauwatch/service-contracts';

import type { PlaybackDelivery, ProbeResult } from './audio-playback.service';
import {
  codecsPlayable,
  OpenedPlaylists,
  playlistStartingAt,
  remuxCodecs,
  remuxDelivery,
  remuxPlan,
  remuxPlayable,
  TvRemuxService,
} from './tv-remux.service';

const stream = (
  codec_type: string,
  codec_name: string,
  extra: Partial<NonNullable<ProbeResult['streams']>[number]> = {}
) => ({ codec_type, codec_name, ...extra });

/** Italian laid in from another release. */
const italian: RemuxSyncedTrack = {
  source: { sourceId: 8, filePath: 'film.ita.mkv', matchKind: 'movie' },
  audioIndex: 0,
  pieces: [{ aStart: 0, aEnd: 60, bStart: 9.08, rate: 1 }],
  channels: 6,
  language: 'ita',
  title: null,
};

const mobland: ProbeResult = {
  format: { duration: '3539.5', format_name: 'matroska,webm' },
  streams: [
    stream('video', 'hevc'),
    stream('audio', 'truehd', {
      channels: 8,
      tags: { language: 'eng', title: 'TrueHD 7.1' },
      disposition: { default: 1 },
    }),
    stream('audio', 'aac', { channels: 2, tags: { language: 'eng', title: 'Commentary' } }),
    stream('audio', 'dts', { channels: 6, tags: { language: 'ita' } }),
    stream('audio', 'aac', { channels: 2, tags: { language: 'ita', title: 'Stereo' } }),
    stream('audio', 'truehd', { channels: 6, tags: { language: 'fra' } }),
    stream('audio', 'dts', { channels: 8, tags: { language: 'fr' } }),
    stream('subtitle', 'subrip', { tags: { language: 'eng' }, disposition: { forced: 1 } }),
    stream('subtitle', 'hdmv_pgs_subtitle', {
      tags: { language: 'eng' },
      disposition: { hearing_impaired: 1 },
    }),
    stream('subtitle', 'ass', { tags: { language: 'jpn', title: 'Signs' } }),
    stream('subtitle', 'eia_608'),
    stream('attachment', 'ttf'),
  ],
};

describe('remuxPlan', () => {
  it('keeps one TV audio track per language, copying a compatible one or converting the fullest', () => {
    const plan = remuxPlan(mobland)!;
    expect(plan.videoCodec).toBe('hevc');
    expect(plan.durationSeconds).toBe(3539.5);
    // English and Italian have AAC (copied); French has none, so the 7.1 DTS is converted.
    expect(plan.audio).toEqual([
      expect.objectContaining({ audioIndex: 1, copy: true, language: 'eng', isDefault: true }),
      expect.objectContaining({ audioIndex: 3, copy: true, language: 'ita', isDefault: false }),
      expect.objectContaining({ audioIndex: 5, copy: false, channels: 8, language: 'fr' }),
    ]);
  });

  it('converts E-AC-3 to AC-3, which AVPlay plays in MPEG-TS, unless the language has more', () => {
    const plan = remuxPlan({
      format: { duration: '60' },
      streams: [
        stream('video', 'hevc'),
        stream('audio', 'eac3', { channels: 6, tags: { language: 'eng' } }),
        stream('audio', 'truehd', { channels: 8, tags: { language: 'ita' } }),
        stream('audio', 'eac3', { channels: 6, tags: { language: 'fra' } }),
        stream('audio', 'ac3', { channels: 2, tags: { language: 'fra' } }),
      ],
    })!;
    expect(plan.audio.map(track => [track.audioIndex, track.copy])).toEqual([
      [0, false],
      [1, false],
      [3, true],
    ]);
  });

  it('keeps every subtitle track it can, with its flags', () => {
    expect(remuxPlan(mobland)!.subtitles).toEqual([
      expect.objectContaining({ subtitleIndex: 0, kind: 'text', forced: true }),
      expect.objectContaining({ subtitleIndex: 1, kind: 'image', hearingImpaired: true }),
      expect.objectContaining({ subtitleIndex: 2, kind: 'styled', title: 'Signs' }),
    ]);
  });

  it('merges sidecars past the embedded indices, mapped by extension with their flags', () => {
    const plan = remuxPlan(
      mobland,
      [],
      [
        { path: 'S01E02.en.vtt', language: 'en', release: 'S01E02.en.vtt', hearingImpaired: false },
        {
          path: 'S01E02.fr.forced.srt',
          language: 'fr',
          release: 'S01E02.fr.forced.srt',
          hearingImpaired: true,
          forced: true,
        },
        {
          path: 'S01E02.ja.ass',
          language: 'ja',
          release: 'S01E02.ja.ass',
          hearingImpaired: false,
          styled: true,
        },
        {
          path: 'S01E02.de.ssa',
          language: 'de',
          release: 'S01E02.de.ssa',
          hearingImpaired: false,
          styled: true,
        },
        { path: 'S01E02.es.txt', language: 'es', release: 'S01E02.es.txt', hearingImpaired: false },
      ]
    )!;
    // mobland has 4 subtitle streams (eia_608 at 3 is dropped, trailing): allocation
    // starts past every embedded stream index, dropped kinds included, at 4.
    expect(plan.subtitles).toHaveLength(7);
    expect(plan.subtitles.slice(3)).toEqual([
      {
        subtitleIndex: 4,
        kind: 'text',
        codec: 'webvtt',
        language: 'en',
        title: 'S01E02.en.vtt',
        isDefault: false,
        forced: false,
        hearingImpaired: false,
        source: { kind: 'file', path: 'S01E02.en.vtt' },
      },
      {
        subtitleIndex: 5,
        kind: 'text',
        codec: 'subrip',
        language: 'fr',
        title: 'S01E02.fr.forced.srt',
        isDefault: false,
        forced: true,
        hearingImpaired: true,
        source: { kind: 'file', path: 'S01E02.fr.forced.srt' },
      },
      {
        subtitleIndex: 6,
        kind: 'styled',
        codec: 'ass',
        language: 'ja',
        title: 'S01E02.ja.ass',
        isDefault: false,
        forced: false,
        hearingImpaired: false,
        source: { kind: 'file', path: 'S01E02.ja.ass' },
      },
      {
        subtitleIndex: 7,
        kind: 'styled',
        codec: 'ass',
        language: 'de',
        title: 'S01E02.de.ssa',
        isDefault: false,
        forced: false,
        hearingImpaired: false,
        source: { kind: 'file', path: 'S01E02.de.ssa' },
      },
    ]);
    // Embedded tracks stay source-less (absent means embedded).
    expect(plan.subtitles[0]).not.toHaveProperty('source');
  });

  it('starts externals past every embedded subtitle stream, dropped kinds included', () => {
    const sidecar = {
      path: 'a.en.vtt',
      language: 'en',
      release: 'a.en.vtt',
      hearingImpaired: false,
    };
    const indices = (codecs: string[]) =>
      remuxPlan(
        {
          format: { duration: '60' },
          streams: [
            stream('video', 'h264'),
            stream('audio', 'truehd', { channels: 6 }),
            ...codecs.map(codec => stream('subtitle', codec)),
          ],
        },
        [],
        [sidecar]
      )!.subtitles.map(track => track.subtitleIndex);
    // Dropped kind in the middle: kept 0 and 2, allocation at the stream count, 3.
    expect(indices(['subrip', 'eia_608', 'ass'])).toEqual([0, 2, 3]);
    // Dropped kind trailing: allocation still starts after it, at 3, never reusing 2.
    expect(indices(['subrip', 'ass', 'eia_608'])).toEqual([0, 1, 3]);
    // Every embedded stream dropped: allocation starts at the stream count, not 0.
    expect(indices(['eia_608', 'eia_708'])).toEqual([2]);
    // No subtitle streams at all: allocation starts at 0.
    expect(indices([])).toEqual([0]);
  });

  it('never lets sidecars cause a remux the audio gate rejected', () => {
    const playable: ProbeResult = {
      format: { duration: '60' },
      streams: [stream('video', 'h264'), stream('audio', 'eac3'), stream('audio', 'truehd')],
    };
    const sidecar = {
      path: 'a.en.vtt',
      language: 'en',
      release: 'a.en.vtt',
      hearingImpaired: false,
    };
    expect(remuxPlan(playable, [], [sidecar])).toBeNull();
  });

  it('caps embedded plus external tracks at 999, dropping later sidecars', () => {
    const sidecars = Array.from({ length: 1005 }, (_, index) => ({
      path: `a.${index}.vtt`,
      language: 'en',
      release: `a.${index}.vtt`,
      hearingImpaired: false,
    }));
    const subtitles = remuxPlan(mobland, [], sidecars)!.subtitles;
    expect(subtitles).toHaveLength(999);
    // 3 embedded kept (indices 0-2, eia_608@3 dropped), externals take 4..999.
    expect(subtitles.at(-1)).toMatchObject({
      subtitleIndex: 999,
      source: { kind: 'file', path: 'a.995.vtt' },
    });
  });

  it('needs no remux when every language has audio the TV decodes, or for other video', () => {
    const playable: ProbeResult = {
      format: { duration: '60' },
      streams: [stream('video', 'h264'), stream('audio', 'eac3'), stream('audio', 'truehd')],
    };
    expect(remuxPlan(playable)).toBeNull();
    expect(
      remuxPlan({
        format: { duration: '60' },
        streams: [stream('video', 'av1'), stream('audio', 'truehd')],
      })
    ).toBeNull();
    expect(
      remuxPlan({ format: { duration: '60' }, streams: [stream('video', 'h264')] })
    ).toBeNull();
  });
});

describe('synced tracks in the plan', () => {
  const playable: ProbeResult = {
    format: { duration: '60' },
    streams: [stream('video', 'h264'), stream('audio', 'aac', { tags: { language: 'eng' } })],
  };

  it('makes a remux worth building for a file the TV already plays', () => {
    const plan = remuxPlan(playable, [italian])!;
    expect(plan.audio).toEqual([expect.objectContaining({ audioIndex: 0, copy: true })]);
    expect(plan.synced).toEqual([italian]);
    expect(remuxPlan(playable, [])).toBeNull();
    expect(remuxPlan(mobland)!.synced).toBeUndefined();
  });

  it('lists them after the file’s own tracks, as AC-3, never the default', () => {
    const plan = remuxPlan(playable, [italian, { ...italian, channels: 2, language: 'fra' }])!;
    expect(remuxCodecs(plan, playable).audioCodecs).toEqual(['aac', 'ac3', 'ac3']);
    const delivery = remuxDelivery(
      { mode: 'audio-transcode', durationSeconds: 60 } as PlaybackDelivery,
      plan,
      playable
    );
    expect(
      delivery.audioTracks?.map(track => [
        track.index,
        track.language,
        track.codec,
        track.channels,
        track.synced ?? false,
        track.syncedFrom ?? null,
        track.isDefault,
      ])
    ).toEqual([
      [0, 'eng', 'aac', null, false, null, true],
      [1, 'ita', 'ac3', 6, true, 8, false],
      [2, 'fra', 'ac3', 2, true, 8, false],
    ]);
  });
});

describe('remuxDelivery', () => {
  it('lists the remux audio tracks, converted ones as AC-3 5.1', () => {
    const base = {
      mode: 'audio-transcode',
      durationSeconds: 3539.5,
      audioCodec: 'truehd',
      mimeType: 'video/mp4',
    } as PlaybackDelivery;
    const delivery = remuxDelivery(base, remuxPlan(mobland)!, mobland);
    expect(delivery).toMatchObject({
      mode: 'remux',
      audioCodec: 'aac',
      defaultAudioTrackIndex: 0,
      mimeType: 'application/vnd.apple.mpegurl',
    });
    expect(delivery.audioTracks?.map(track => [track.index, track.codec, track.channels])).toEqual([
      [0, 'aac', 2],
      [1, 'aac', 2],
      [2, 'ac3', 6],
    ]);
  });

  it('defaults to a track the client decodes', () => {
    const base = { mode: 'audio-transcode', durationSeconds: 3539.5 } as PlaybackDelivery;
    const delivery = remuxDelivery(base, remuxPlan(mobland)!, mobland, ['ac3']);
    expect(delivery).toMatchObject({ audioCodec: 'ac3', defaultAudioTrackIndex: 2 });
    expect(delivery.audioTracks?.map(track => track.canPlayDirect)).toEqual([false, false, true]);
  });
});

describe('remuxPlayable', () => {
  const status = (state: RemuxStatus['state'], readySeconds: number): RemuxStatus => ({
    sourceId: 1,
    filePath: 'a.mkv',
    state,
    priority: 'watching',
    readySeconds,
    durationSeconds: 600,
    bytes: 0,
    subtitles: [],
  });

  it('plays a finished remux, or one built a minute past the start', () => {
    expect(remuxPlayable(status('complete', 600), 500)).toBe(true);
    expect(remuxPlayable(status('running', 90))).toBe(true);
    expect(remuxPlayable(status('running', 90), 60)).toBe(false);
    expect(remuxPlayable(status('queued', 0))).toBe(false);
    expect(remuxPlayable(status('failed', 0))).toBe(false);
  });
});

describe('TvRemuxService', () => {
  const target = { source: { id: 4 }, filePath: 'S01E02.mkv', matchKind: 'single' } as never;
  const setupTest = (
    options: {
      probe?: ProbeResult | null;
      discovered?: Array<Record<string, unknown>>;
    } = {}
  ) => {
    // A fake media-load in miniature: it keeps the plan it was asked for, and once
    // `finishRemux` flips it, reports the sidecars it would have written from that
    // plan (named as media-load's `sidecarFor` names them) and serves their bytes.
    type CapturedTrack = Record<string, unknown> & {
      subtitleIndex: number;
      kind: string;
      codec: string;
    };
    let captured: { durationSeconds: number; subtitles: CapturedTrack[] } | null = null;
    let finished = false;
    const formatOf = (track: CapturedTrack) =>
      track.kind === 'text' ? 'vtt' : track.codec === 'hdmv_pgs_subtitle' ? 'sup' : 'mkv';
    const written = () =>
      finished && captured
        ? captured.subtitles.map(track => ({
            ...track,
            name: `s${track.subtitleIndex}.${formatOf(track)}`,
            format: formatOf(track),
          }))
        : [];
    const mediaLoad = {
      requestRemux: jest.fn(
        async (
          _target: unknown,
          plan: { durationSeconds: number; subtitles: CapturedTrack[] },
          priority: string
        ) => {
          captured = plan;
          return {
            sourceId: 4,
            filePath: 'S01E02.mkv',
            state: 'queued',
            priority,
            readySeconds: 0,
            durationSeconds: plan.durationSeconds,
            bytes: 0,
            subtitles: [],
          };
        }
      ),
      getRemuxStatus: jest.fn(async () =>
        captured
          ? {
              sourceId: 4,
              filePath: 'S01E02.mkv',
              state: finished ? 'complete' : 'queued',
              priority: 'watching',
              readySeconds: finished ? captured.durationSeconds : 0,
              durationSeconds: captured.durationSeconds,
              bytes: 0,
              subtitles: written(),
            }
          : null
      ),
      readRemux: jest.fn(async (_target: unknown, name: string) => {
        const sidecar = written().find(entry => entry.name === name);
        if (!sidecar) throw new Error(`no such remux file: ${name}`);
        const contentType =
          sidecar.format === 'vtt'
            ? 'text/vtt; charset=utf-8'
            : sidecar.format === 'mkv'
              ? 'video/x-matroska'
              : 'application/octet-stream';
        return new Response(`WEBVTT\n\n00:00.000 --> 00:01.000\n${name}\n`, {
          headers: { 'Content-Type': contentType },
        });
      }),
      onRemuxChanged: jest.fn(() => () => undefined),
    };
    const audio = {
      knownProbe: jest.fn(async () => (options.probe === undefined ? mobland : options.probe)),
      probeFile: jest.fn(async () => mobland),
    };
    const subtitles = {
      discover: jest.fn(async () => options.discovered ?? []),
    };
    return {
      service: new TvRemuxService(
        mediaLoad as never,
        audio as never,
        undefined,
        undefined,
        undefined,
        subtitles as never
      ),
      mediaLoad,
      audio,
      subtitles,
      finishRemux: () => {
        finished = true;
      },
      capturedPlan: () => captured,
    };
  };

  describe('with synced tracks', () => {
    const setupSynced = (built?: RemuxSyncedTrack[]) => {
      const { mediaLoad, audio } = setupTest();
      mediaLoad.getRemuxStatus.mockImplementation(async () =>
        built ? ({ state: 'complete', synced: built } as never) : null
      );
      mediaLoad.requestRemux.mockImplementation(
        async (_target: unknown, plan: { durationSeconds: number }, priority: string) =>
          ({ state: 'queued', priority, synced: built }) as never
      );
      const synced = { forFile: jest.fn(async () => [italian]) };
      const variants = {
        find: jest.fn(async () => null),
        save: jest.fn(),
        setState: jest.fn(),
        remove: jest.fn(),
      };
      const service = new TvRemuxService(
        mediaLoad as never,
        audio as never,
        variants as never,
        undefined,
        synced
      );
      return { service, mediaLoad, synced, variants };
    };

    it('asks for the tracks available now, keeping the ones it was built with', async () => {
      const kept = { ...italian, audioIndex: 3 };
      const { service, mediaLoad, synced } = setupSynced([kept]);
      await service.request(target, 'watching');
      expect(synced.forFile).toHaveBeenCalledWith(target, mobland, [kept]);
      expect(mediaLoad.requestRemux).toHaveBeenCalledWith(
        target,
        expect.objectContaining({ synced: [italian] }),
        'watching'
      );
    });

    it('describes a remux by the synced tracks it was built with', async () => {
      const { service } = setupSynced([{ ...italian, audioIndex: 3 }]);
      expect((await service.existing(target))?.plan.synced).toEqual([
        { ...italian, audioIndex: 3 },
      ]);
      // A media-load that kept its remux (its original gone) answers with what it has
      expect((await service.request(target, 'next'))?.plan.synced).toEqual([
        { ...italian, audioIndex: 3 },
      ]);
    });

    it('builds a new map’s track into a file that has a TV version, only then', async () => {
      const { service, mediaLoad, variants } = setupSynced();
      await service.refresh(target);
      expect(mediaLoad.requestRemux).not.toHaveBeenCalled();
      variants.find.mockResolvedValue({ state: 'ready' } as never);
      await service.refresh(target);
      expect(mediaLoad.requestRemux).toHaveBeenCalledWith(target, expect.anything(), 'background');
    });
  });

  it('asks for a remux of a probed file that needs one', async () => {
    const { service, mediaLoad } = setupTest();
    const requested = await service.request(target, 'watching');
    expect(requested?.status).toMatchObject({ state: 'queued', priority: 'watching' });
    expect(mediaLoad.requestRemux).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ videoCodec: 'hevc' }),
      'watching'
    );
  });

  it('discovers sidecars non-speculatively and merges the torrent tracks into the plan', async () => {
    const { service, mediaLoad, subtitles } = setupTest({
      discovered: [
        // Embedded tracks from the same discovery are not carried as files.
        {
          provider: 'embedded',
          streamIndex: 7,
          language: 'en',
          release: 'Embedded',
          hearingImpaired: false,
        },
        {
          provider: 'torrent',
          path: 'S01E02.en.forced.vtt',
          language: 'en',
          release: 'S01E02.en.forced.vtt',
          hearingImpaired: false,
          forced: true,
        },
      ],
    });
    const requested = await service.request(target, 'watching');
    // Non-speculative: called with the target alone, so sidecar bytes are prepared.
    expect(subtitles.discover).toHaveBeenCalledWith(target);
    expect(requested?.plan.subtitles).toHaveLength(4);
    expect(requested?.plan.subtitles.at(-1)).toEqual({
      subtitleIndex: 4,
      kind: 'text',
      codec: 'webvtt',
      language: 'en',
      title: 'S01E02.en.forced.vtt',
      isDefault: false,
      forced: true,
      hearingImpaired: false,
      source: { kind: 'file', path: 'S01E02.en.forced.vtt' },
    });
    expect(mediaLoad.requestRemux).toHaveBeenCalledWith(
      target,
      expect.objectContaining({ subtitles: requested?.plan.subtitles }),
      'watching'
    );
  });

  it('carries a layout sidecar from the requested plan through status to its served bytes', async () => {
    const { service, mediaLoad, finishRemux, capturedPlan } = setupTest({
      discovered: [
        {
          provider: 'torrent',
          path: 'S01E02.en.forced.vtt',
          language: 'en',
          release: 'S01E02.en.forced.vtt',
          hearingImpaired: false,
          forced: true,
        },
      ],
    });
    await service.request(target, 'watching');
    // (1) The plan media-load was asked for carries the external track past the embedded
    // ones (mobland's dropped eia_608 holds index 3, so the sidecar is allocated 4).
    expect(capturedPlan()?.subtitles).toHaveLength(4);
    expect(capturedPlan()?.subtitles.at(-1)).toEqual({
      subtitleIndex: 4,
      kind: 'text',
      codec: 'webvtt',
      language: 'en',
      title: 'S01E02.en.forced.vtt',
      isDefault: false,
      forced: true,
      hearingImpaired: false,
      source: { kind: 'file', path: 'S01E02.en.forced.vtt' },
    });
    // Nothing is written yet.
    expect(await service.status(4, 'S01E02.mkv')).toMatchObject({
      state: 'queued',
      subtitles: [],
    });
    finishRemux();
    // (2) Status lists every written sidecar, the external under its allocated name.
    const status = await service.status(4, 'S01E02.mkv');
    expect(status?.state).toBe('complete');
    expect(status?.subtitles.map(sidecar => sidecar.name)).toEqual([
      's0.vtt',
      's1.sup',
      's2.mkv',
      's4.vtt',
    ]);
    expect(status?.subtitles.at(-1)).toMatchObject({
      subtitleIndex: 4,
      format: 'vtt',
      source: { kind: 'file', path: 'S01E02.en.forced.vtt' },
    });
    // (3) The allocated name reads back its bytes; the gap at 3 was never written.
    const bytes = await mediaLoad.readRemux(target, 's4.vtt');
    expect(bytes.headers.get('content-type')).toBe('text/vtt; charset=utf-8');
    expect(await bytes.text()).toBe('WEBVTT\n\n00:00.000 --> 00:01.000\ns4.vtt\n');
    await expect(mediaLoad.readRemux(target, 's3.vtt')).rejects.toThrow('no such remux file');
  });

  it('requests the embedded-only plan byte for byte when no sidecars are discovered', async () => {
    const { service, mediaLoad } = setupTest();
    await service.request(target, 'watching');
    const plan = mediaLoad.requestRemux.mock.calls[0]?.[1] as unknown as {
      subtitles: unknown[];
    };
    // Serialized: embedded tracks carry no `source`, and nothing else changed.
    expect(JSON.stringify(plan.subtitles)).toBe(
      JSON.stringify([
        {
          subtitleIndex: 0,
          kind: 'text',
          codec: 'subrip',
          language: 'eng',
          title: null,
          isDefault: false,
          forced: true,
          hearingImpaired: false,
        },
        {
          subtitleIndex: 1,
          kind: 'image',
          codec: 'hdmv_pgs_subtitle',
          language: 'eng',
          title: null,
          isDefault: false,
          forced: false,
          hearingImpaired: true,
        },
        {
          subtitleIndex: 2,
          kind: 'styled',
          codec: 'ass',
          language: 'jpn',
          title: 'Signs',
          isDefault: false,
          forced: false,
          hearingImpaired: false,
        },
      ])
    );
  });

  it('does not replace a remux when sidecar discovery fails', async () => {
    const { service, subtitles, mediaLoad } = setupTest();
    subtitles.discover.mockRejectedValue(new Error('layout unavailable'));
    expect(await service.request(target, 'watching')).toBeNull();
    expect(mediaLoad.requestRemux).not.toHaveBeenCalled();
  });

  it('asks for nothing when audio needs no conversion, even with sidecars present', async () => {
    const playable: ProbeResult = {
      format: { duration: '60' },
      streams: [stream('video', 'h264'), stream('audio', 'eac3')],
    };
    const { service, mediaLoad } = setupTest({
      probe: playable,
      discovered: [
        {
          provider: 'torrent',
          path: 'S01E02.en.vtt',
          language: 'en',
          release: 'S01E02.en.vtt',
          hearingImpaired: false,
        },
      ],
    });
    expect(await service.request(target, 'watching')).toBeNull();
    expect(mediaLoad.requestRemux).not.toHaveBeenCalled();
  });

  it('asks for nothing for a file not probed yet, and survives an older media-load', async () => {
    expect(await setupTest({ probe: null }).service.request(target, 'watching')).toBeNull();
    const { service, mediaLoad } = setupTest();
    mediaLoad.requestRemux.mockRejectedValueOnce(new Error('unsupported'));
    expect(await service.request(target, 'watching')).toBeNull();
  });

  it('queues a prefetched episode’s remux at once, while it still downloads', async () => {
    jest.useFakeTimers();
    try {
      const { service, mediaLoad, audio } = setupTest();
      service.requestAhead(target);
      service.requestAhead(target);
      await jest.advanceTimersByTimeAsync(0);
      expect(audio.probeFile).toHaveBeenCalledTimes(1);
      expect(audio.probeFile).toHaveBeenCalledWith(target);
      expect(mediaLoad.requestRemux.mock.calls).toEqual([[target, expect.anything(), 'next']]);
      await jest.advanceTimersByTimeAsync(600_000);
      expect(mediaLoad.requestRemux).toHaveBeenCalledTimes(1);
      service.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('makes a call joining a prefetch remux under way wait for its first request', async () => {
    const { service, mediaLoad } = setupTest();
    let answer!: () => void;
    const answered = new Promise<void>(resolve => (answer = resolve));
    mediaLoad.requestRemux.mockImplementationOnce(async (_target, plan, priority) => {
      await answered;
      return {
        sourceId: 4,
        filePath: 'S01E02.mkv',
        state: 'queued',
        priority,
        readySeconds: 0,
        durationSeconds: plan.durationSeconds,
        bytes: 0,
        subtitles: [],
      };
    });
    let joinedDone = false;
    const first = service.requestAhead(target);
    const joined = service.requestAhead(target).then(() => (joinedDone = true));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mediaLoad.requestRemux).toHaveBeenCalledTimes(1);
    expect(joinedDone).toBe(false);
    answer();
    await Promise.all([first, joined]);
    expect(joinedDone).toBe(true);
    service.close();
  });

  it('merges sidecars into a prefetched episode remux requested ahead', async () => {
    jest.useFakeTimers();
    try {
      const { service, mediaLoad } = setupTest({
        discovered: [
          {
            provider: 'torrent',
            path: 'S01E02.en.srt',
            language: 'en',
            release: 'S01E02.en.srt',
            hearingImpaired: true,
          },
        ],
      });
      void service.requestAhead(target);
      await jest.advanceTimersByTimeAsync(0);
      const plan = mediaLoad.requestRemux.mock.calls[0]?.[1] as unknown as {
        subtitles: Array<{ subtitleIndex: number }>;
      };
      expect(plan.subtitles).toHaveLength(4);
      expect(plan.subtitles.at(-1)).toMatchObject({
        subtitleIndex: 4,
        codec: 'subrip',
        hearingImpaired: true,
        source: { kind: 'file', path: 'S01E02.en.srt' },
      });
      service.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps foreground readiness tied to the active remux when a plan is deferred', async () => {
    const { service, mediaLoad } = setupTest();
    mediaLoad.requestRemux.mockResolvedValueOnce({
      state: 'running',
      planAccepted: false,
      readySeconds: 15,
      subtitles: [],
    } as never);
    const active = await service.request(target, 'watching');
    expect(active?.status.readySeconds).toBe(15);
    expect(active?.plan.subtitles).toEqual([]);
  });

  it.each(['failed', 'busy'])('retries a %s prefetch request', async reason => {
    jest.useFakeTimers();
    try {
      const { service, mediaLoad } = setupTest();
      if (reason === 'busy')
        mediaLoad.requestRemux.mockResolvedValueOnce({
          state: 'running',
          planAccepted: false,
        } as never);
      else mediaLoad.requestRemux.mockRejectedValueOnce(new Error('media-load restarting'));
      service.requestAhead(target);
      await jest.advanceTimersByTimeAsync(0);
      expect(mediaLoad.requestRemux).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mediaLoad.requestRemux).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(600_000);
      expect(mediaLoad.requestRemux).toHaveBeenCalledTimes(2);
      service.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops retrying a failed prefetch remux after 180 checks', async () => {
    jest.useFakeTimers();
    try {
      const { service, mediaLoad } = setupTest();
      mediaLoad.requestRemux.mockRejectedValue(new Error('media-load unavailable'));
      service.requestAhead(target);
      await jest.advanceTimersByTimeAsync(4 * 60 * 60_000);
      expect(mediaLoad.requestRemux).toHaveBeenCalledTimes(180);
      service.close();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('playlistStartingAt', () => {
  const playlist = (count: number, ended = false) =>
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:EVENT',
      ...Array.from({ length: count }, (_, index) => [
        '#EXTINF:6.000000,',
        `seg${String(index).padStart(5, '0')}.ts`,
      ]).flat(),
      ...(ended ? ['#EXT-X-ENDLIST'] : []),
      '',
    ].join('\n');
  const segments = (text: string) => text.split('\n').filter(line => line.endsWith('.ts'));

  it('ends two segments past the one at the start, where AVPlay then starts', () => {
    // 1194.3 s is in segment 199 (1194 to 1200 s).
    const cut = playlistStartingAt(playlist(250), 1194.3);
    expect(segments(cut)).toHaveLength(202);
    expect(segments(cut).slice(-3)).toEqual(['seg00199.ts', 'seg00200.ts', 'seg00201.ts']);
    expect(cut).toMatch(/^#EXTM3U\n#EXT-X-VERSION:3\n/);
    expect(cut).toMatch(/seg00201\.ts\n$/);
    expect(cut).not.toContain('ENDLIST');
  });

  it('starts at the first segments from the beginning', () => {
    expect(segments(playlistStartingAt(playlist(250), 0))).toEqual([
      'seg00000.ts',
      'seg00001.ts',
      'seg00002.ts',
    ]);
  });

  it('leaves a finished playlist, or a start past what is listed, as it is', () => {
    expect(playlistStartingAt(playlist(250, true), 600)).toBe(playlist(250, true));
    expect(playlistStartingAt(playlist(10), 600)).toBe(playlist(10));
  });
});

describe('OpenedPlaylists', () => {
  it('cuts the playlist until the playback asks for a segment, and again six hours later', () => {
    let now = 0;
    const opened = new OpenedPlaylists(() => now);
    expect(opened.cut('key')).toBe(true);
    // AVPlay reads it a second time as it opens, however long the first read took.
    now = 5_000;
    expect(opened.cut('key')).toBe(true);
    opened.segmentRequested('key');
    expect(opened.cut('key')).toBe(false);
    expect(opened.cut('other')).toBe(true);
    now = 6 * 60 * 60_000;
    expect(opened.cut('key')).toBe(true);
  });
});

describe('TV versions recorded as versions of their file', () => {
  const target = { source: { id: 4 }, filePath: 'S01E02.mkv', matchKind: 'single' } as never;
  const setupTest = (discovered: Array<Record<string, unknown>> = []) => {
    const rows = new Map<
      string,
      { state: string; videoCodec: string | null; audioCodecs: string[] }
    >();
    const key = (sourceId: number, filePath: string, kind: string) =>
      `${sourceId}:${filePath}:${kind}`;
    const variants = {
      find: jest.fn(
        async (sourceId: number, filePath: string, kind: string) =>
          rows.get(key(sourceId, filePath, kind)) ?? null
      ),
      save: jest.fn(
        async (
          sourceId: number,
          filePath: string,
          kind: string,
          state: string,
          codecs: { videoCodec: string | null; audioCodecs: string[] }
        ) => {
          rows.set(key(sourceId, filePath, kind), { state, ...codecs });
        }
      ),
      setState: jest.fn(async (sourceId: number, filePath: string, kind: string, state: string) => {
        const row = rows.get(key(sourceId, filePath, kind));
        if (row) row.state = state;
        return !!row;
      }),
      remove: jest.fn(async (sourceId: number, filePath: string, kind: string) => {
        rows.delete(key(sourceId, filePath, kind));
      }),
    };
    let changed: ((status: RemuxStatus) => void) | undefined;
    const mediaLoad = {
      requestRemux: jest.fn(async () => ({ state: 'running', readySeconds: 600 })),
      getRemuxStatus: jest.fn(async () => null),
      isFileComplete: jest.fn(async () => true),
      onRemuxChanged: jest.fn((listener: (status: RemuxStatus) => void) => {
        changed = listener;
        return () => undefined;
      }),
    };
    const audio = { knownProbe: jest.fn(async () => mobland), probeFile: jest.fn() };
    const subtitles = { discover: jest.fn(async () => discovered) };
    const lookups: Array<() => void> = [];
    let slowProbes = false;
    const probes = {
      find: jest.fn(async () => {
        if (slowProbes) await new Promise<void>(resolve => lookups.push(resolve));
        return JSON.stringify(mobland);
      }),
    };
    const service = new TvRemuxService(
      mediaLoad as never,
      audio as never,
      variants as never,
      probes as never,
      undefined,
      subtitles as never
    );
    const report = async (state: string, sourceId = 4) => {
      changed?.({ sourceId, filePath: 'S01E02.mkv', state } as RemuxStatus);
      await new Promise(resolve => setTimeout(resolve, 0));
    };
    const row = (sourceId = 4) => rows.get(key(sourceId, 'S01E02.mkv', 'remux'));
    const holdProbes = () => {
      slowProbes = true;
      return () => lookups.splice(0).forEach(release => release());
    };
    return { service, report, row, holdProbes, mediaLoad, subtitles };
  };
  const tv = { supportedAudioCodecs: ['aac', 'ac3', 'eac3'], allowHevc: true };

  it('records a requested TV version with its own codecs, and follows it until ready', async () => {
    const { service, report, row } = setupTest();
    await service.request(target, 'watching');
    const codecs = remuxCodecs(remuxPlan(mobland)!, mobland);
    expect(codecs.audioCodecs).not.toContain('truehd');
    expect(row()).toEqual({ state: 'building', ...codecs, container: 'mpegts' });
    // Usable while it is built: its source plays natively soon.
    expect(await service.usable(target, tv)).toBe(true);
    await report('complete');
    expect(row()?.state).toBe('ready');
    await report('failed');
    expect(row()).toBeUndefined();
    expect(await service.usable(target, tv)).toBe(false);
  });

  it('merges sidecars into the plan of an existing remux lookup', async () => {
    const { service, mediaLoad, subtitles } = setupTest([
      {
        provider: 'torrent',
        path: 'S01E02.en.vtt',
        language: 'en',
        release: 'S01E02.en.vtt',
        hearingImpaired: false,
      },
    ]);
    mediaLoad.getRemuxStatus.mockResolvedValueOnce({
      sourceId: 4,
      filePath: 'S01E02.mkv',
      state: 'complete',
    } as never);
    const found = await service.existing(target);
    expect(subtitles.discover).toHaveBeenCalledWith(target);
    expect(found?.status.state).toBe('running');
    expect(mediaLoad.requestRemux).toHaveBeenCalledWith(target, found?.plan, 'watching');
    expect(found?.plan.subtitles).toHaveLength(4);
    expect(found?.plan.subtitles.at(-1)).toMatchObject({
      subtitleIndex: 4,
      codec: 'webvtt',
      source: { kind: 'file', path: 'S01E02.en.vtt' },
    });
  });

  it('records a TV version media-load reports from the stored probe', async () => {
    const { report, row } = setupTest();
    await report('running', 9);
    expect(row(9)).toMatchObject({ state: 'building', videoCodec: 'hevc' });
  });

  it('keeps a failure heard while an earlier status was still being recorded', async () => {
    const { report, row, holdProbes } = setupTest();
    const release = holdProbes();
    await report('running', 9);
    await report('failed', 9);
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(row(9)).toBeUndefined();
  });

  it.each(['lookup', 'request'] as const)(
    'keeps a failure heard during a pending %s',
    async operation => {
      const { service, report, row, mediaLoad } = setupTest();
      let answer: (status: RemuxStatus) => void = () => undefined;
      const rpc = operation === 'lookup' ? mediaLoad.getRemuxStatus : mediaLoad.requestRemux;
      rpc.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)) as never);
      const pending =
        operation === 'lookup' ? service.existing(target) : service.request(target, 'watching');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(rpc).toHaveBeenCalledTimes(1);
      await report('failed');
      // The RPC answers with the status from before the failure.
      answer({ sourceId: 4, filePath: 'S01E02.mkv', state: 'running' } as RemuxStatus);
      await pending;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(row()).toBeUndefined();
      expect(await service.usable(target, tv)).toBe(false);
    }
  );

  it('counts a version usable only when the client plays its codecs', () => {
    const version = { videoCodec: 'hevc', audioCodecs: ['ac3'] };
    expect(codecsPlayable(version, tv)).toBe(true);
    expect(codecsPlayable(version, { ...tv, allowHevc: false })).toBe(false);
    expect(codecsPlayable(version, { ...tv, supportedVideoCodecs: ['h264'] })).toBe(false);
    expect(codecsPlayable(version, { ...tv, supportedAudioCodecs: ['aac'] })).toBe(false);
  });
});
