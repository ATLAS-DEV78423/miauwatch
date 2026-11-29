import os from 'node:os';

/**
 * When video the client cannot decode (H.265 it cannot play, 10-bit H.264) is converted to
 * H.264: `auto` when another source cannot stand in and the CPU has room for it, `always`
 * whatever the load, `never` not at all.
 */
export type VideoConversionMode = 'always' | 'auto' | 'never';

/** The probed fields a conversion's cost depends on. */
export interface ConvertedVideo {
  codec_name?: string;
  pix_fmt?: string;
  profile?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
}

/** How a video is converted. */
export interface VideoConversionPlan {
  /** The output fits 1920×1080, or 1280×720 when the CPU has no room for 1080p. */
  maxHeight: 720 | 1080;
  /** Set when the source runs faster than the output's 30 fps limit. */
  frameRate?: number;
  /** Encoder threads: enough to keep up with playback. */
  threads: number;
  /** Estimated CPU cores the conversion keeps busy. */
  cores: number;
}

/** Output frame rate limit (the advertised H.264 level 4.1 allows 1080p30). */
export const MAX_OUTPUT_FPS = 30;
/** The share of the machine's cores conversions may take, with everything else running. */
export const CONVERSION_CPU_SHARE = 0.75;
/** A conversion started this long ago shows in the 1-minute load average. */
const SETTLED_MS = 60_000;
const MAX_THREADS = 4;

/*
 * Cost model, measured on an 8-vCPU AMD EPYC 9354P VPS with libx264 `veryfast`: 1080p24 took
 * about 1 core, 704×480 Hi10P about 0.26. The estimates err a little high (1080p24 H.265 comes
 * to ~1.2): one core encodes ~60 output megapixels a second and decodes ~200 of H.265 or 10-bit
 * H.264 (~300 of 8-bit H.264).
 */
const ENCODE_MPX_PER_CORE = 60;
const DECODE_MPX_PER_CORE_HEAVY = 200;
const DECODE_MPX_PER_CORE = 300;
const BASE_CORES = 0.1;

function rate(value: string | undefined): number | null {
  const [num, den = '1'] = (value ?? '').split('/');
  const fps = Number(num) / Number(den);
  return Number.isFinite(fps) && fps > 0 && fps < 500 ? fps : null;
}

/** The source's frame rate: its average (r_frame_rate overstates mixed-rate files), else 24. */
export function sourceFrameRate(video: ConvertedVideo): number {
  return rate(video.avg_frame_rate) ?? rate(video.r_frame_rate) ?? 24;
}

/** The source's frame size; 1080p when it is unknown. */
function sourceSize(video: ConvertedVideo): { width: number; height: number } {
  return video.width && video.height
    ? { width: video.width, height: video.height }
    : { width: 1920, height: 1080 };
}

/** The output's frame size, as the scale filter fits it (never upscaled). */
export function outputSize(
  video: ConvertedVideo,
  maxHeight: 720 | 1080
): { width: number; height: number } {
  const { width, height } = sourceSize(video);
  const maxWidth = maxHeight === 1080 ? 1920 : 1280;
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: width * scale, height: height * scale };
}

/** Estimated CPU cores converting `video` to `maxHeight` keeps busy. */
export function conversionCores(video: ConvertedVideo, maxHeight: 720 | 1080): number {
  const fps = sourceFrameRate(video);
  const source = sourceSize(video);
  const output = outputSize(video, maxHeight);
  const heavy =
    video.codec_name === 'hevc' ||
    /1[0-6](?:le|be)$/.test(video.pix_fmt ?? '') ||
    /^High (?:10|4:2:2|4:4:4)/i.test(video.profile ?? '');
  const decoded = (source.width * source.height * fps) / 1e6;
  const encoded = (output.width * output.height * Math.min(fps, MAX_OUTPUT_FPS)) / 1e6;
  return (
    BASE_CORES +
    encoded / ENCODE_MPX_PER_CORE +
    decoded / (heavy ? DECODE_MPX_PER_CORE_HEAVY : DECODE_MPX_PER_CORE)
  );
}

/** The plan for converting `video` to `maxHeight`, whatever the load. */
export function conversionPlan(
  video: ConvertedVideo,
  maxHeight: 720 | 1080 = 1080
): VideoConversionPlan {
  const cores = conversionCores(video, maxHeight);
  const fps = sourceFrameRate(video);
  return {
    maxHeight,
    ...(fps > MAX_OUTPUT_FPS ? { frameRate: MAX_OUTPUT_FPS } : {}),
    threads: Math.min(MAX_THREADS, Math.max(1, Math.ceil(cores))),
    cores,
  };
}

export interface SystemLoad {
  cores(): number;
  /** The 1-minute load average. */
  load(): number;
  now(): number;
}

const systemLoad: SystemLoad = {
  cores: () => os.availableParallelism(),
  load: () => os.loadavg()[0] ?? 0,
  now: () => Date.now(),
};

/**
 * The CPU conversions may use: `CONVERSION_CPU_SHARE` of the cores, less the load and the
 * conversions running. A conversion counts by its estimate until the load average shows it.
 */
export class ConversionBudget {
  private readonly running = new Map<symbol, { owner: string; cores: number; since: number }>();
  /**
   * Settled conversions stopped within `SETTLED_MS`, which the load average still shows: a seek's
   * new conversion doesn't count its own stopped one again through the load.
   */
  private readonly stopped: { owner: string; cores: number; at: number }[] = [];

  constructor(private readonly system: SystemLoad = systemLoad) {}

  /** Spare cores, not counting `replacing`'s conversion (a seek restarts it), running or just stopped. */
  spare(replacing?: string): number {
    let reserved = 0;
    let settled = 0;
    const now = this.system.now();
    for (const job of this.running.values()) {
      if (now - job.since >= SETTLED_MS) settled += job.cores;
      if (job.owner !== replacing) reserved += job.cores;
    }
    while (this.stopped.length && now - this.stopped[0]!.at >= SETTLED_MS) this.stopped.shift();
    for (const job of this.stopped) if (job.owner === replacing) settled += job.cores;
    const others = Math.max(0, this.system.load() - settled);
    return this.system.cores() * CONVERSION_CPU_SHARE - others - reserved;
  }

  /** The largest output that fits the spare CPU (1080p, then 720p); null when none does. */
  plan(video: ConvertedVideo, replacing?: string): VideoConversionPlan | null {
    const spare = this.spare(replacing);
    for (const maxHeight of [1080, 720] as const) {
      const plan = conversionPlan(video, maxHeight);
      if (plan.cores <= spare) return plan;
    }
    return null;
  }

  /** Count a running conversion; the returned function releases it. */
  reserve(owner: string, cores: number): () => void {
    const key = Symbol(owner);
    const since = this.system.now();
    this.running.set(key, { owner, cores, since });
    return () => {
      if (!this.running.delete(key)) return;
      const at = this.system.now();
      if (at - since >= SETTLED_MS) this.stopped.push({ owner, cores, at });
    };
  }
}
