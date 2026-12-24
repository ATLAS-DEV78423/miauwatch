import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

// CP0.1 spike (outcome a for continuing-style, c for reset-style): an external WebVTT
// mapped as a second input (proposed remux argv `-i video -i sub.vtt -map 1:s:0
// -c:s webvtt -f webvtt`) and the standalone normalization spawn
// (`ffmpeg -i sub.vtt -c:s webvtt -f webvtt`) both preserve continuing-style cue
// timestamps unchanged against a TS video whose start_time is 1.440s — no shift by
// the input start_time, so no `-output_ts_offset`/`-itsoffset` correction. Reset-style
// cues (per-segment LOCAL:00:00:00.000 + rising MPEGTS) collapse to their written
// segment-relative times in both shapes: X-TIMESTAMP-MAP is ignored by the WebVTT
// demuxer and no constant shift can separate the per-segment offsets (0s/6s/12s).
// Real ffmpeg only (fake-ffmpeg harness cannot measure timestamps); skipped when absent.
const ffmpegAvailable =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 ? describe : describe.skip;

const continuing =
  'WEBVTT\n' +
  'REGION id:fred\n' +
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n' +
  '\n' +
  'cue-1\n' +
  '00:00:01.000 --> 00:00:02.500\n' +
  'First segment cue\n' +
  '\n' +
  '00:00:03.000 --> 00:00:04.000\n' +
  'Opening continues\n' +
  '\n' +
  'WEBVTT\n' +
  'X-TIMESTAMP-MAP=LOCAL:00:00:06.000,MPEGTS:1440000\n' +
  '\n' +
  '00:00:07.000 --> 00:00:08.500\n' +
  'Second segment cue\n' +
  '\n' +
  'WEBVTT\n' +
  'NOTE encoder segment\n' +
  'X-TIMESTAMP-MAP=LOCAL:00:00:12.000,MPEGTS:1980000\n' +
  '\n' +
  '00:00:13.000 --> 00:00:14.500\n' +
  'Third segment cue\n' +
  '\n';

// Same cues in reset style: every segment restarts at LOCAL 00:00:00.000 with
// segment-relative cue times; only MPEGTS rises (+540000 per 6s segment).
const reset =
  'WEBVTT\n' +
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n' +
  '\n' +
  'cue-1\n' +
  '00:00:01.000 --> 00:00:02.500\n' +
  'First segment cue\n' +
  '\n' +
  '00:00:03.000 --> 00:00:04.000\n' +
  'Opening continues\n' +
  '\n' +
  'WEBVTT\n' +
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:1440000\n' +
  '\n' +
  '00:00:01.000 --> 00:00:02.500\n' +
  'Second segment cue\n' +
  '\n' +
  'WEBVTT\n' +
  'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:1980000\n' +
  '\n' +
  '00:00:01.000 --> 00:00:02.500\n' +
  'Third segment cue\n' +
  '\n';

const cueLines = (vtt: string) => vtt.split('\n').filter(line => line.includes('-->'));

ffmpegAvailable('remux external WebVTT timestamp alignment (CP0.1 spike)', () => {
  let root = '';
  let video = '';

  const run = (args: string[]) => {
    const result = spawnSync('ffmpeg', args, { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  };

  // The exact proposed multi-input shape: TS video as HLS input 0, external VTT as
  // input 1 mapped to its own webvtt sidecar output.
  const multiInput = async (sub: string, out: string) => {
    const dir = join(root, out.replace('.vtt', ''));
    await mkdir(dir, { recursive: true });
    run([
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-threads',
      '1',
      '-i',
      video,
      '-i',
      sub,
      '-map',
      '0:v:0',
      '-c:v',
      'copy',
      '-map_metadata',
      '-1',
      '-map_chapters',
      '-1',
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
      `${dir}/seg%05d.ts`,
      `${dir}/index.m3u8`,
      '-map',
      '1:s:0',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      join(root, out),
    ]);
    return readFile(join(root, out), 'utf8');
  };

  const standalone = async (sub: string, out: string) => {
    run([
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      sub,
      '-map',
      '0:s:0',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      join(root, out),
    ]);
    return readFile(join(root, out), 'utf8');
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'remux-spike-'));
    video = join(root, 'video.ts');
    // 18s TS whose start_time is 1.440s (measured with ffprobe, ffmpeg 9.0.2).
    run([
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=18:size=128x96:rate=25',
      '-c:v',
      'mpeg2video',
      '-f',
      'mpegts',
      video,
    ]);
    await writeFile(join(root, 'continuing.vtt'), continuing);
    await writeFile(join(root, 'reset.vtt'), reset);
  }, 60_000);

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('continuing-style cues keep written timestamps in both shapes', async () => {
    const expected = [
      '00:01.000 --> 00:02.500',
      '00:03.000 --> 00:04.000',
      '00:07.000 --> 00:08.500',
      '00:13.000 --> 00:14.500',
    ];
    expect(
      cueLines(await multiInput(join(root, 'continuing.vtt'), 'multi-continuing.vtt'))
    ).toEqual(expected);
    expect(
      cueLines(await standalone(join(root, 'continuing.vtt'), 'standalone-continuing.vtt'))
    ).toEqual(expected);
  }, 60_000);

  it('reset-style cues collapse to segment-relative times in both shapes', async () => {
    const expected = [
      '00:01.000 --> 00:02.500',
      '00:01.000 --> 00:02.500',
      '00:01.000 --> 00:02.500',
      '00:03.000 --> 00:04.000',
    ];
    expect(cueLines(await multiInput(join(root, 'reset.vtt'), 'multi-reset.vtt'))).toEqual(
      expected
    );
    expect(cueLines(await standalone(join(root, 'reset.vtt'), 'standalone-reset.vtt'))).toEqual(
      expected
    );
  }, 60_000);
});
