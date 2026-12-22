import { PCM_RATE } from '../../src/av-sync/onsets';
import type { SyncPiece } from '../../src/av-sync/types';
import type { VideoFrame, VideoSource } from '../../src/av-sync/video';

/** Seeded PRNG (mulberry32): the same film every run. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addTone(
  out: Float32Array,
  at: number,
  seconds: number,
  hz: number,
  amplitude: number,
  harmonics = 1
) {
  const start = Math.floor(at * PCM_RATE);
  const length = Math.floor(seconds * PCM_RATE);
  for (let i = 0; i < length && start + i < out.length; i++) {
    const t = i / PCM_RATE;
    const envelope = Math.min(1, t / 0.005) * Math.exp((-4 * t) / seconds);
    let v = 0;
    for (let h = 1; h <= harmonics; h++) v += Math.sin(2 * Math.PI * hz * h * t) / h;
    out[start + i] += amplitude * envelope * v;
  }
}

function addNoise(
  out: Float32Array,
  at: number,
  seconds: number,
  amplitude: number,
  smooth: number,
  rand: () => number
) {
  const start = Math.floor(at * PCM_RATE);
  const length = Math.floor(seconds * PCM_RATE);
  let low = 0;
  for (let i = 0; i < length && start + i < out.length; i++) {
    const t = i / PCM_RATE;
    low = smooth * low + (1 - smooth) * (rand() * 2 - 1);
    out[start + i] += amplitude * Math.exp((-5 * t) / seconds) * low * 3;
  }
}

/** Music and effects: hits, bursts, and music cues of notes. The part a dub keeps. */
export function effects(seconds: number, seed: number): Float32Array {
  const rand = random(seed);
  const out = new Float32Array(Math.round(seconds * PCM_RATE));
  for (let t = 0; t < seconds; t += -Math.log(1 - rand()) / 0.8) {
    if (rand() < 0.5)
      addNoise(out, t, 0.03 + rand() * 0.3, 0.1 + rand() * 0.2, rand() * 0.95, rand);
    else addTone(out, t, 0.05 + rand() * 0.5, 60 + rand() * 1500, 0.05 + rand() * 0.15, 2);
  }
  // Music cues: on for 20–60 s, off for 10–40 s.
  for (let cue = rand() * 20; cue < seconds; ) {
    const end = cue + 20 + rand() * 40;
    for (let t = cue; t < Math.min(end, seconds); t += 0.2 + rand() * 0.5)
      addTone(out, t, 0.2 + rand() * 0.6, 110 * 2 ** (Math.floor(rand() * 24) / 12), 0.08, 3);
    cue = end + 10 + rand() * 30;
  }
  return out;
}

/** Dialogue: syllables (harmonic tones at a voice's pitch) in lines of speech. */
export function dialogue(seconds: number, seed: number): Float32Array {
  const rand = random(seed);
  const out = new Float32Array(Math.round(seconds * PCM_RATE));
  for (let line = rand() * 3; line < seconds; ) {
    const end = line + 2 + rand() * 6;
    const pitch = 100 + rand() * 150;
    for (let t = line; t < Math.min(end, seconds); t += 0.15 + rand() * 0.15)
      addTone(out, t, 0.12 + rand() * 0.1, pitch * (0.9 + rand() * 0.2), 0.3, 5);
    line = end + 1 + rand() * 3;
  }
  return out;
}

export function mix(...tracks: Float32Array[]): Float32Array {
  const out = new Float32Array(Math.max(...tracks.map(t => t.length)));
  for (const track of tracks) for (let i = 0; i < track.length; i++) out[i] += track[i];
  return out;
}

/**
 * B's audio made from A's: each piece of `pieces` places A's `[aStart, aEnd)` at `bStart` in B,
 * resampled by `rate` (a PAL speed-up, pitch and all); the rest of B is `filler` (other material:
 * logos, extra scenes). Plus a little noise and a softer top end, like another encode.
 */
export function edit(
  source: Float32Array,
  pieces: SyncPiece[],
  duration: number,
  filler: Float32Array,
  seed = 7
): Float32Array {
  const rand = random(seed);
  const out = new Float32Array(Math.round(duration * PCM_RATE));
  const covered = new Uint8Array(out.length);
  for (const piece of pieces) {
    const from = Math.max(0, Math.ceil(piece.bStart * PCM_RATE));
    const to = Math.min(
      out.length,
      Math.floor((piece.bStart + (piece.aEnd - piece.aStart) * piece.rate) * PCM_RATE)
    );
    for (let j = from; j < to; j++) {
      const x = (piece.aStart + (j / PCM_RATE - piece.bStart) / piece.rate) * PCM_RATE;
      const i = Math.floor(x);
      if (i < 0 || i + 1 >= source.length) continue;
      out[j] = source[i] * (1 - (x - i)) + source[i + 1] * (x - i);
      covered[j] = 1;
    }
  }
  let low = 0;
  for (let j = 0; j < out.length; j++) {
    const v = covered[j] ? out[j] : filler[j % filler.length];
    low = 0.6 * low + 0.4 * v;
    out[j] = 0.8 * low + 0.005 * (rand() * 2 - 1);
  }
  return out;
}

/** A film's shot changes: shots of 0.5–8 s over `seconds`. */
export function shots(seconds: number, seed: number, longest = 8): number[] {
  const rand = random(seed);
  const out: number[] = [];
  for (let t = 0.5 + rand() * longest; t < seconds; t += 0.5 + rand() * (longest - 0.5))
    out.push(t);
  return out;
}

/**
 * A video at `fps` whose pictures are the film (shot changes `film`) placed by `pieces`, as
 * {@link edit} places the audio, and `filler` (other shots, on the video's own clock) elsewhere.
 * A frame scores 40 where a shot changes or the pictures jump, otherwise a little noise. Counts the
 * seconds it was asked to decode.
 */
export function syntheticVideo(
  film: number[],
  pieces: SyncPiece[],
  fps: number,
  duration: number,
  filler: number[] = []
): VideoSource & { decoded: number } {
  const at = (t: number) => {
    const piece = pieces.find(p => t >= p.bStart && t < p.bStart + (p.aEnd - p.aStart) * p.rate);
    return piece
      ? { source: pieces.indexOf(piece), c: piece.aStart + (t - piece.bStart) / piece.rate }
      : { source: -1, c: t };
  };
  const crosses = (list: number[], from: number, to: number) => list.some(x => x > from && x <= to);
  const video = {
    decoded: 0,
    frames: async (start: number, length: number) => {
      video.decoded += length;
      const frames: VideoFrame[] = [];
      const first = Math.max(1, Math.ceil(start * fps));
      for (let k = first; k / fps < Math.min(start + length, duration); k++) {
        const [now, before] = [at(k / fps), at((k - 1) / fps)];
        const jump =
          now.source !== before.source ||
          (now.source >= 0 &&
            Math.abs(now.c - before.c - 1 / fps / pieces[now.source].rate) > 1e-6);
        const cut = jump || crosses(now.source < 0 ? filler : film, before.c, now.c);
        // Deterministic noise per frame.
        const noise = (((Math.sin(k * 12.9898) * 43758.5453) % 1) + 1) % 1;
        frames.push({ t: k / fps, score: cut ? 40 : noise });
      }
      return frames;
    },
  };
  return video;
}
