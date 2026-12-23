import type { RemuxPlan } from '@miauwatch/service-contracts';
import { syncedFilter, syncedReadStart } from '@miauwatch/service-contracts';
import { describe, expect, it } from 'bun:test';

import {
  buildPlaylist,
  parsePlaylist,
  remuxArgs,
  sameSynced,
  sidecarFor,
  syncedSources,
} from '../../src/remux/remux-command';

const plan: RemuxPlan = {
  videoCodec: 'hevc',
  durationSeconds: 3540,
  audio: [
    {
      audioIndex: 0,
      copy: false,
      channels: 8,
      language: 'eng',
      title: 'TrueHD 7.1',
      isDefault: false,
    },
    { audioIndex: 2, copy: true, channels: 6, language: 'ita', title: null, isDefault: false },
  ],
  subtitles: [
    {
      subtitleIndex: 0,
      kind: 'text',
      codec: 'subrip',
      language: 'eng',
      title: null,
      isDefault: false,
      forced: false,
      hearingImpaired: false,
    },
    {
      subtitleIndex: 1,
      kind: 'styled',
      codec: 'ass',
      language: 'eng',
      title: 'Signs',
      isDefault: false,
      forced: true,
      hearingImpaired: false,
    },
    {
      subtitleIndex: 2,
      kind: 'image',
      codec: 'hdmv_pgs_subtitle',
      language: 'ita',
      title: null,
      isDefault: false,
      forced: false,
      hearingImpaired: false,
    },
    {
      subtitleIndex: 3,
      kind: 'image',
      codec: 'dvd_subtitle',
      language: 'fra',
      title: null,
      isDefault: false,
      forced: false,
      hearingImpaired: false,
    },
  ],
};

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('remuxArgs', () => {
  const args = remuxArgs('http://in/input', 'http://out', plan);

  it('copies the video', () => {
    expect(args.join(' ')).toContain('-map 0:v:0 -c:v copy -map 0:a:0');
  });

  it('converts a 7.1 track to 5.1 AC-3 and copies a compatible one', () => {
    expect(args.join(' ')).toContain('-map 0:a:0 -c:a:0 ac3 -b:a:0 640k -ac:a:0 6');
    expect(args.join(' ')).toContain('-map 0:a:2 -c:a:1 copy');
    expect(after(args, '-metadata:s:a:0')).toBe('language=eng');
    // No default track in the source: the first one is.
    expect(after(args, '-disposition:a:0')).toBe('default');
    expect(after(args, '-disposition:a:1')).toBe('0');
  });

  it('writes MPEG-TS HLS with PUT on one thread', () => {
    expect(after(args, '-threads')).toBe('1');
    expect(after(args, '-hls_segment_type')).toBe('mpegts');
    expect(after(args, '-hls_playlist_type')).toBe('event');
    expect(after(args, '-hls_segment_filename')).toBe('http://out/seg%05d.ts');
    expect(args).toContain('http://out/index.m3u8');
  });

  it('keeps every subtitle track as a sidecar', () => {
    const line = args.join(' ');
    expect(line).toContain('-map 0:s:0 -c:s webvtt -f webvtt -method PUT http://out/s0.vtt');
    expect(line).toContain(
      '-map 0:s:1 -map 0:t? -c copy -f matroska -method PUT http://out/s1.mkv'
    );
    expect(line).toContain('-map 0:s:2 -c:s copy -f sup -method PUT http://out/s2.sup');
    expect(line).toContain('-map 0:s:3 -c copy -f matroska -method PUT http://out/s3.mkv');
  });

  it('names sidecars by track and format', () => {
    expect(plan.subtitles.map(track => sidecarFor(track).name)).toEqual([
      's0.vtt',
      's1.mkv',
      's2.sup',
      's3.mkv',
    ]);
  });
});

// Embedded {0, 2} (gap at 1) plus two file tracks the backend allocated subtitleIndices 3 and 4.
// Their loopback tokens are their positions among the file tracks alone: sub0, sub1.
const externalPlan: RemuxPlan = {
  videoCodec: 'hevc',
  durationSeconds: 12,
  audio: [
    { audioIndex: 1, copy: true, channels: 2, language: 'eng', title: null, isDefault: true },
  ],
  subtitles: [
    {
      subtitleIndex: 0,
      kind: 'text',
      codec: 'subrip',
      language: 'eng',
      title: null,
      isDefault: false,
      forced: false,
      hearingImpaired: false,
    },
    {
      subtitleIndex: 2,
      kind: 'image',
      codec: 'hdmv_pgs_subtitle',
      language: 'ita',
      title: null,
      isDefault: false,
      forced: false,
      hearingImpaired: false,
    },
    {
      subtitleIndex: 3,
      kind: 'text',
      codec: 'webvtt',
      language: 'eng',
      title: 'Forced',
      isDefault: false,
      forced: true,
      hearingImpaired: false,
      source: { kind: 'file', path: 'subs/en.vtt' },
    },
    {
      subtitleIndex: 4,
      kind: 'text',
      codec: 'subrip',
      language: 'fra',
      title: null,
      isDefault: false,
      forced: false,
      hearingImpaired: false,
      source: { kind: 'file', path: 'subs/fr.srt' },
    },
  ],
};

const base = 'http://127.0.0.1:999/token';
const externalInputs = [`${base}/sub0`, `${base}/sub1`];

const hlsArgs = [
  '-map',
  '0:v:0',
  '-c:v',
  'copy',
  '-map',
  '0:a:1',
  '-c:a:0',
  'copy',
  '-metadata:s:a:0',
  'language=eng',
  '-disposition:a:0',
  'default',
  '-map_metadata',
  '-1',
  '-map_chapters',
  '-1',
  '-threads',
  '1',
  '-max_muxing_queue_size',
  '4096',
  '-f',
  'hls',
  '-hls_time',
  '6',
  '-hls_list_size',
  '0',
  '-hls_playlist_type',
  'event',
  '-hls_segment_type',
  'mpegts',
  '-hls_segment_filename',
  `${base}/seg%05d.ts`,
  '-method',
  'PUT',
  `${base}/index.m3u8`,
];

describe('remuxArgs with external subtitle inputs', () => {
  it('adds one -i per external after the main input and maps 1:s:0/2:s:0 to the allocated names', () => {
    expect(remuxArgs(`${base}/input`, base, externalPlan, externalInputs)).toEqual([
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '1',
      '-i',
      `${base}/input`,
      '-i',
      `${base}/sub0`,
      '-i',
      `${base}/sub1`,
      ...hlsArgs,
      // Embedded tracks keep mapping the main input by stream index, gaps and all.
      '-map',
      '0:s:0',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      '-method',
      'PUT',
      `${base}/s0.vtt`,
      '-map',
      '0:s:2',
      '-c:s',
      'copy',
      '-f',
      'sup',
      '-method',
      'PUT',
      `${base}/s2.sup`,
      // Externals map the only subtitle stream of their own input to webvtt under the
      // plan-allocated subtitleIndex — collision-free past the embedded maximum (2).
      '-map',
      '1:s:0',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      '-method',
      'PUT',
      `${base}/s3.vtt`,
      '-map',
      '2:s:0',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      '-method',
      'PUT',
      `${base}/s4.vtt`,
    ]);
  });

  it('leaves embedded-only argv byte-identical when no external inputs are given', () => {
    const embeddedOnly: RemuxPlan = {
      ...externalPlan,
      subtitles: externalPlan.subtitles.filter(track => track.source?.kind !== 'file'),
    };
    expect(remuxArgs(`${base}/input`, base, embeddedOnly)).toEqual([
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '1',
      '-i',
      `${base}/input`,
      ...hlsArgs,
      '-map',
      '0:s:0',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      '-method',
      'PUT',
      `${base}/s0.vtt`,
      '-map',
      '0:s:2',
      '-c:s',
      'copy',
      '-f',
      'sup',
      '-method',
      'PUT',
      `${base}/s2.sup`,
    ]);
  });

  it('refuses file tracks without a matching external input', () => {
    expect(() => remuxArgs(`${base}/input`, base, externalPlan)).toThrow(
      'Expected 2 external inputs, got 0'
    );
  });
});

describe('synced tracks', () => {
  const b = { sourceId: 9, filePath: 'b.mkv', matchKind: 'movie' as const };
  const track = {
    source: b,
    audioIndex: 1,
    pieces: [{ aStart: 0, aEnd: 3540, bStart: 2.5, rate: 1 }],
    channels: 6,
    language: 'ita',
    title: 'Italiano · synced',
  };
  const synced: RemuxPlan = { ...plan, synced: [track, { ...track, audioIndex: 2 }] };

  it('maps file subtitles after the deduplicated synced audio inputs', () => {
    const args = remuxArgs(
      'main',
      'out',
      { ...externalPlan, synced: synced.synced },
      ['sub0', 'sub1'],
      ['audio']
    );
    expect(args.join(' ')).toContain('-i main -i audio -i sub0 -i sub1');
    expect(after(args, '-filter_complex')).toContain('[1:a:2]');
    expect(args).toContain('2:s:0');
    expect(args).toContain('3:s:0');
  });

  it('reads each other file once, as input 1 on', () => {
    expect(syncedSources(synced)).toEqual([b]);
    const args = remuxArgs('http://in/input', 'http://out', synced, [], ['http://in/input-1']);
    const line = args.join(' ');
    expect(line).toContain('-i http://in/input -i http://in/input-1 -filter_complex_threads 1');
    expect(after(args, '-filter_complex')).toContain('[1:a:1]');
    expect(after(args, '-filter_complex')).toContain('[1:a:2]');
    // After the file's own two tracks, converted, never the default
    expect(line).toContain('-map [s0] -c:a:2 ac3 -b:a:2 640k -ac:a:2 6');
    expect(line).toContain('-map [s1] -c:a:3 ac3');
    expect(after(args, '-metadata:s:a:2')).toBe('language=ita');
    expect(after(args, '-disposition:a:2')).toBe('0');
    expect(() => remuxArgs('http://in/input', 'http://out', synced)).toThrow();
  });

  it('leaves a plan without synced tracks as it was', () => {
    const args = remuxArgs('http://in/input', 'http://out', plan);
    expect(args).not.toContain('-filter_complex');
    expect(args.filter(arg => arg === '-i')).toHaveLength(1);
  });

  it('tells plans apart by their synced tracks only', () => {
    expect(sameSynced(plan, { ...plan, synced: [] })).toBe(true);
    expect(sameSynced(plan, synced)).toBe(false);
    expect(sameSynced(synced, { ...synced, durationSeconds: 1 })).toBe(true);
    const moved = { ...track, pieces: [{ ...track.pieces[0]!, bStart: 2.6 }] };
    expect(sameSynced(synced, { ...synced, synced: [moved, synced.synced![1]!] })).toBe(false);
  });

  it('trims, re-times and pads each piece to its exact length', () => {
    const graph = syncedFilter(
      {
        ...track,
        channels: 2,
        pieces: [
          { aStart: 0, aEnd: 100, bStart: 5, rate: 1 },
          // A has 10 s B lacks, then B runs 4% fast
          { aStart: 110, aEnd: 200, bStart: 105, rate: 25 / 24 },
        ],
      },
      1,
      200,
      's0'
    );
    expect(graph).toContain('aresample=async=1:first_pts=0');
    expect(graph).toContain('channel_layouts=stereo,asplit=2[s0b0][s0b1]');
    expect(graph).toContain(
      '[s0b0]atrim=start=5.000000:end=105.000000,asetpts=PTS-STARTPTS,apad=whole_dur=100.000000,atrim=end=100.000000[s0p0]'
    );
    expect(graph).toContain('anullsrc=r=48000:cl=stereo,atrim=duration=10.000000');
    expect(graph).toContain(
      '[s0b1]atrim=start=105.000000:end=198.750000,asetpts=PTS-STARTPTS,atempo=1.041666667,apad=whole_dur=90.000000'
    );
    expect(graph).toContain(
      '[s0p0][s0p1][s0p2]concat=n=3:v=0:a=1,apad=whole_dur=200.000000,atrim=end=200.000000[s0]'
    );
  });

  it('starts with silence where B begins after A', () => {
    const graph = syncedFilter(
      { ...track, pieces: [{ aStart: 0, aEnd: 100, bStart: -4, rate: 1 }] },
      1,
      100,
      's0'
    );
    expect(graph).toContain('anullsrc=r=48000:cl=5.1,atrim=duration=4.000000');
    expect(graph).toContain('atrim=start=0.000000:end=96.000000');
    expect(graph).toContain('[s0p0][s0p1]concat=n=2');
  });

  it('lays the track from a later start for a live conversion', () => {
    const map = {
      ...track,
      channels: 2,
      pieces: [
        { aStart: 0, aEnd: 100, bStart: 5, rate: 1 },
        { aStart: 110, aEnd: 200, bStart: 105, rate: 1 },
      ],
    };
    // From 50 s: B read from 55 s (2 s early), its own times kept, the track placed at 50 s
    expect(syncedReadStart(map, 200, 50)).toBe(53);
    const graph = syncedFilter(map, 1, 200, 's0', 50);
    expect(graph).toContain('[1:a:1]aresample=async=1,aformat');
    expect(graph).toContain('[s0b0]atrim=start=55.000000:end=105.000000');
    expect(graph).toContain('anullsrc=r=48000:cl=stereo,atrim=duration=10.000000');
    expect(graph).toContain(
      'apad=whole_dur=150.000000,atrim=end=150.000000,asetpts=PTS+50.000000/TB[s0]'
    );
    // Inside the scene B lacks: silence first
    expect(syncedFilter(map, 1, 200, 's0', 105)).toContain('atrim=duration=5.000000');
    expect(syncedReadStart(map, 200, 105)).toBe(103);
    expect(syncedReadStart(map, 200, 199.5)).toBe(192.5);
    expect(syncedReadStart({ pieces: [] }, 200, 10)).toBeNull();
  });

  it('is silence when the map has nothing on A’s timeline', () => {
    const graph = syncedFilter({ ...track, pieces: [] }, 1, 50, 's0');
    expect(graph).not.toContain('[1:a:1]');
    expect(graph).toContain('[s0p0]concat=n=1:v=0:a=1,apad=whole_dur=50.000000');
  });
});

describe('playlists', () => {
  it('reads segment names and lengths from FFmpeg playlist', () => {
    const parsed = parsePlaylist(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXTINF:6.006000,',
        'seg00000.ts',
        '#EXTINF:4.170833,',
        'http://127.0.0.1:1/t/seg00001.ts',
      ].join('\n')
    );
    expect(parsed).toEqual({
      segments: [
        { name: 'seg00000.ts', duration: 6.006 },
        { name: 'seg00001.ts', duration: 4.170833 },
      ],
      ended: false,
    });
    expect(parsePlaylist('#EXTINF:1,\nseg00000.ts\n#EXT-X-ENDLIST\n').ended).toBe(true);
  });

  it('builds an EVENT playlist, closed once complete', () => {
    const segments = [
      { name: 'seg00000.ts', duration: 6.006 },
      { name: 'seg00001.ts', duration: 7.2 },
    ];
    const open = buildPlaylist(segments, false);
    expect(open).toContain('#EXT-X-PLAYLIST-TYPE:EVENT');
    expect(open).toContain('#EXT-X-TARGETDURATION:8');
    expect(open).not.toContain('#EXT-X-MAP');
    expect(open).toContain('#EXTINF:7.200000,\nseg00001.ts');
    expect(open).not.toContain('ENDLIST');
    expect(buildPlaylist(segments, true)).toContain('#EXT-X-ENDLIST');
  });
});
