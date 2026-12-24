import type { RemuxSyncedTrack } from '@miauwatch/service-contracts';

import {
  audioConversionArgs,
  AudioPlaybackService,
  type ProbeResult,
} from './audio-playback.service';
import type { PlaybackTarget } from './playback-target';

const at = (args: string[], flag: string, from = 0) => args[args.indexOf(flag, from) + 1];

/** Italian from another release: B 9 s ahead of A for the first 100 s, then a 10 s scene B lacks. */
const italian: RemuxSyncedTrack = {
  source: { sourceId: 8, filePath: 'film.ita.mkv', matchKind: 'movie' },
  audioIndex: 2,
  pieces: [
    { aStart: 0, aEnd: 100, bStart: 9, rate: 1 },
    { aStart: 110, aEnd: 600, bStart: 109, rate: 1 },
  ],
  channels: 6,
  language: 'ita',
  title: 'Italiano',
};

describe('a synced track in a live conversion', () => {
  const synced = { input: 'http://localhost/b', track: italian, durationSeconds: 600 };

  it('reads B from where the map puts the start, and plays its track as AAC', () => {
    const args = audioConversionArgs(
      'http://localhost/a',
      60,
      0,
      true,
      'copy',
      undefined,
      'aac',
      synced
    );
    // A first, seeked as before; B second, from 50 s of A (10 s early) mapped to B, 2 s early
    expect(at(args, '-i')).toBe('http://localhost/a');
    expect(args.slice(args.indexOf('-i') + 2, args.indexOf('-i') + 6)).toEqual([
      '-ss',
      '57',
      '-i',
      'http://localhost/b',
    ]);
    const graph = at(args, '-filter_complex');
    expect(graph).toContain('[1:a:2]aresample=async=1,');
    expect(graph).toContain('asetpts=PTS+50.000000/TB[synced]');
    expect(args.join(' ')).toContain('-map 0:v:0 -map [synced]');
    // Converted, never copied: the track is built
    expect(args.join(' ')).toContain('-c:a aac -ac 2 -b:a 192k');
    expect(args).not.toContain('aac_adtstoasc');
    expect(args.join(' ')).toContain('-copyts -start_at_zero');
  });

  it('needs no B input where B has nothing left', () => {
    const late = {
      ...synced,
      track: { ...italian, pieces: [{ aStart: 0, aEnd: 30, bStart: 0, rate: 1 }] },
    };
    const args = audioConversionArgs(
      'http://localhost/a',
      300,
      0,
      false,
      'copy',
      undefined,
      null,
      late
    );
    expect(args.filter(arg => arg === '-i')).toHaveLength(1);
    expect(at(args, '-filter_complex')).not.toContain('[1:a');
  });

  it('leaves a conversion of the file’s own track as it was', () => {
    const args = audioConversionArgs('http://localhost/a', 60, 1);
    expect(args).not.toContain('-filter_complex');
    expect(args.join(' ')).toContain('-map 0:a:1');
  });
});

describe('synced tracks in a delivery', () => {
  const target = { source: { id: 1 }, filePath: 'film.mkv', matchKind: 'movie' } as PlaybackTarget;
  const probe = (extradata?: string): ProbeResult => ({
    format: { duration: '600' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', ...(extradata ? { extradata } : {}) },
      { codec_type: 'audio', codec_name: 'ac3', channels: 6, tags: { language: 'eng' } },
    ],
  });
  const setup = (result: ProbeResult) => {
    const forFile = jest.fn(async () => [italian]);
    const service = new AudioPlaybackService(
      {} as never,
      undefined,
      { find: async () => JSON.stringify(result), save: async () => undefined },
      undefined,
      { tracks: { forFile }, sources: { findById: async () => ({ id: 8 }) as never } }
    );
    return { service, forFile };
  };

  it('lists them after the file’s own tracks, played by converting', async () => {
    const { service, forFile } = setup(probe('\n00000000: 0164 0028 ffe1 00ab'));
    const delivery = await service.knownDelivery(target);
    expect(delivery?.audioTracks).toEqual([
      expect.objectContaining({ index: 0, language: 'eng' }),
      {
        index: 1,
        language: 'ita',
        title: 'Italiano',
        codec: 'aac',
        channels: 2,
        isDefault: false,
        canPlayDirect: false,
        copyAudio: false,
        mimeType: 'video/mp4; codecs="avc1.640028, mp4a.40.2"',
        synced: true,
        syncedFrom: 8,
      },
    ]);
    // Asked for a live conversion: no remux support needed
    expect(forFile).toHaveBeenCalledWith(target, expect.anything(), [], false);
    expect(delivery?.defaultAudioTrackIndex).toBe(0);
  });

  it('refuses a synced track withdrawn since it was listed, rather than play the next one', async () => {
    const german = { ...italian, language: 'ger', audioIndex: 1 };
    const { service, forFile } = setup(probe('\n00000000: 0164 0028 ffe1 00ab'));
    forFile.mockResolvedValueOnce([german, italian]).mockResolvedValue([italian]);
    await expect(
      service.stream(
        target,
        'viewer',
        0,
        new Date(Date.now() + 60_000),
        new AbortController().signal,
        1
      )
    ).rejects.toThrow('The requested audio track is unavailable.');
    expect(forFile).toHaveBeenCalledTimes(2);
  });

  it('lists none when the video cannot go through Media Source Extensions', async () => {
    const { service } = setup(probe());
    const delivery = await service.knownDelivery(target, {}).catch(() => null);
    expect(delivery?.audioTracks?.some(track => track.synced) ?? false).toBe(false);
  });
});
