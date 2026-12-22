import { spawn } from 'node:child_process';
import { setPriority } from 'node:os';

import { OnsetExtractor, PCM_RATE } from './onsets';

const STDERR_TAIL = 4000;

/** How a decode runs: FFmpeg's CPU priority (niceness) and a signal that stops it. */
export interface DecodeOptions {
  ffmpegPath?: string;
  niceness?: number;
  signal?: AbortSignal;
}

/** Starts FFmpeg with `args`, at `options.niceness`, killed when `options.signal` aborts. */
export function startFfmpeg(args: string[], options: DecodeOptions = {}) {
  const child = spawn(options.ffmpegPath ?? (process.env.FFMPEG_PATH || 'ffmpeg'), args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (options.niceness !== undefined && child.pid) {
    try {
      setPriority(child.pid, options.niceness);
    } catch {
      // Not allowed here (a container without the capability): it runs at the normal priority.
    }
  }
  return child;
}

/**
 * FFmpeg arguments that write one audio track of `input` as mono 16-bit PCM at 8 kHz. The first
 * sample is the file's start (its earliest stream): a track that starts later is padded with
 * silence and gaps are filled, so sample times are the file's own timeline, as the video's are.
 */
export function decodeArgs(
  input: string,
  audioIndex: number,
  span?: { start: number; duration: number }
): string[] {
  return [
    '-nostdin',
    '-v',
    'error',
    ...(span ? ['-ss', span.start.toFixed(3), '-t', span.duration.toFixed(3)] : []),
    '-i',
    input,
    '-map',
    `0:a:${audioIndex}`,
    '-vn',
    '-sn',
    '-dn',
    '-af',
    'aresample=async=1:first_pts=0',
    '-ac',
    '1',
    '-ar',
    String(PCM_RATE),
    '-f',
    's16le',
    'pipe:1',
  ];
}

/**
 * The onset envelope of one audio track of `input` (a path or URL FFmpeg can read), decoded as it
 * streams: the PCM is never held whole.
 */
export function onsetEnvelopeOf(
  input: string,
  audioIndex = 0,
  options: DecodeOptions | string = {},
  span?: { start: number; duration: number }
): Promise<Float32Array> {
  const opts = typeof options === 'string' ? { ffmpegPath: options } : options;
  return new Promise((resolve, reject) => {
    const extractor = new OnsetExtractor();
    const child = startFfmpeg(decodeArgs(input, audioIndex, span), opts);
    let carry: Buffer | null = null;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      const bytes = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = bytes.length - (bytes.length % 2);
      carry = usable < bytes.length ? bytes.subarray(usable) : null;
      const samples = new Float32Array(usable / 2);
      for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768;
      extractor.push(samples);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
    });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(extractor.finish());
      else reject(new Error(`FFmpeg exited with ${code}: ${stderr.trim()}`));
    });
  });
}

/** `input`'s duration in seconds, from FFprobe (beside FFmpeg, or on the path). */
export function probeDuration(input: string, options: DecodeOptions = {}): Promise<number> {
  const ffmpeg = options.ffmpegPath ?? (process.env.FFMPEG_PATH || 'ffmpeg');
  const ffprobe = /ffmpeg$/.test(ffmpeg) ? ffmpeg.replace(/ffmpeg$/, 'ffprobe') : 'ffprobe';
  return new Promise((resolve, reject) => {
    const child = startFfmpeg(
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input],
      { ...options, ffmpegPath: ffprobe }
    );
    let out = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
    });
    child.on('error', reject);
    child.on('close', code => {
      const duration = Number(out.trim());
      if (code === 0 && duration > 0) resolve(duration);
      else reject(new Error(`FFprobe found no duration (${code}): ${stderr.trim() || out.trim()}`));
    });
  });
}
