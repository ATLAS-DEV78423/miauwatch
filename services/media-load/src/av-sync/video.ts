import { type DecodeOptions, startFfmpeg } from './decode';
import { ENVELOPE_RATE } from './onsets';

/** One decoded frame: its time in the file (seconds from the file's start) and how much it changed. */
export interface VideoFrame {
  t: number;
  /** FFmpeg `scdet` score, 0–100: high when the frame differs sharply from the one before. */
  score: number;
}

/** Frames of a stretch of one video, decoded on demand. */
export interface VideoSource {
  frames(start: number, duration: number): Promise<VideoFrame[]>;
}

/** A score at or above this is a shot change. */
export const SHOT_SCORE = 5;

const STDERR_TAIL = 4000;

/**
 * FFmpeg arguments that decode `duration` seconds of `input`'s first video stream from `start`,
 * shrunk to 64×36 grey (crop, HDR and grading matter little at that size and FFmpeg does the
 * scaling cheaply), and print each frame's time and scene-change score. `-copyts -start_at_zero`
 * keep the file's own timeline, which the audio is decoded on too: some containers (MPEG-TS)
 * don't start at zero.
 */
export function videoArgs(input: string, start: number, duration: number): string[] {
  return [
    '-nostdin',
    '-v',
    'error',
    '-copyts',
    '-start_at_zero',
    '-ss',
    start.toFixed(3),
    '-t',
    duration.toFixed(3),
    '-i',
    input,
    '-map',
    '0:v:0',
    '-an',
    '-sn',
    '-dn',
    '-vf',
    'scale=64:36:flags=area,format=gray,scdet=threshold=100,metadata=mode=print:file=-',
    '-f',
    'null',
    '-',
  ];
}

/** Frames from FFmpeg's `metadata=mode=print` output of `scdet`. */
export function parseFrames(text: string): VideoFrame[] {
  const frames: VideoFrame[] = [];
  let t: number | null = null;
  for (const line of text.split('\n')) {
    const time = /pts_time:(-?[\d.]+)/.exec(line);
    if (time) {
      t = Number(time[1]);
      continue;
    }
    const score = /^lavfi\.scd\.score=([\d.]+)/.exec(line.trim());
    if (score && t !== null) {
      frames.push({ t, score: Number(score[1]) });
      t = null;
    }
  }
  return frames;
}

/** A video read with FFmpeg (a path or URL), one window at a time. */
export function ffmpegVideo(input: string, options: DecodeOptions = {}): VideoSource {
  return {
    frames: (start, duration) =>
      new Promise((resolve, reject) => {
        const child = startFfmpeg(videoArgs(input, Math.max(0, start), duration), options);
        const chunks: Buffer[] = [];
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => {
          stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
        });
        child.on('error', reject);
        child.on('close', code => {
          if (code === 0) resolve(parseFrames(Buffer.concat(chunks).toString()));
          else reject(new Error(`FFmpeg exited with ${code}: ${stderr.trim()}`));
        });
      }),
  };
}

/** Shot changes among `frames`. */
export const shotChanges = (frames: VideoFrame[]) =>
  frames.filter(frame => frame.score >= SHOT_SCORE).map(frame => frame.t);

/** Spread of each frame's score over neighbouring samples: 24 and 25 fps frames fall ±20 ms apart. */
const SPREAD = [0.25, 0.5, 1, 0.5, 0.25];

/**
 * The frames from `start` for `duration` seconds as a series at {@link ENVELOPE_RATE}, like the
 * audio's onset envelope: each frame's change score at its time. Shot changes dominate it, so it
 * says when the picture cuts, whatever the frame rate, crop or grading.
 */
export function videoEnvelope(frames: VideoFrame[], start: number, duration: number): Float32Array {
  const out = new Float32Array(Math.max(1, Math.round(duration * ENVELOPE_RATE)));
  const half = (SPREAD.length - 1) / 2;
  for (const frame of frames) {
    const at = Math.round((frame.t - start) * ENVELOPE_RATE);
    for (let k = 0; k < SPREAD.length; k++) {
      const i = at + k - half;
      if (i >= 0 && i < out.length) out[i] += frame.score * SPREAD[k];
    }
  }
  return out;
}
