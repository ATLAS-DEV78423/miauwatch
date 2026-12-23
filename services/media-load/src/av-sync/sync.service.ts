import { randomBytes } from 'node:crypto';

import {
  syncKey,
  type SyncMeasurement,
  type SyncPriority,
  type SyncRequest,
  type SyncStatus,
  type SyncTrack,
} from '@miauwatch/service-contracts';

import { logger } from '../lib/logger';
import type { DecodeOptions } from './decode';
import { DENSE_MEASURE } from './measure';
import type { SyncResult } from './types';
import { ffmpegVideo } from './video';
import { checkWithVideo } from './video-check';
import { ffmpegTrack, measureWindowed, SparseTrack } from './windowed';

/** FFmpeg's niceness while measuring: nobody waits on a measurement. */
const NICENESS = 19;
/** Finished measurements kept for `syncStatus`, newest last. */
const KEEP_FINISHED = 200;

export interface SyncServiceDeps {
  /** The source file's bytes, honouring `Range`, without counting as playback. */
  readSource(sourceId: number, filePath: string, range?: string): Promise<Response>;
  /**
   * Keeps the source attached for the measurement (a small warmup claim under `ownerKey`), so the
   * pieces FFmpeg reaches are fetched: a source that is not downloading answers reads only from
   * what it has stored. Released with `release` once the measurement ends.
   */
  attach?(sourceId: number, filePath: string, ownerKey: string): Promise<void>;
  release?(sourceId: number, ownerKey: string): Promise<void>;
  ffmpegPath?: string;
}

/** What a measurement does with two readable inputs; replaceable in tests. */
export type Measure = (
  request: SyncRequest,
  inputs: { a: string; b: string },
  options: DecodeOptions
) => Promise<SyncMeasurement>;

/** The wire form of a result: the anchors stay here. */
export function toMeasurement(result: SyncResult): SyncMeasurement {
  return {
    pieces: result.pieces,
    confidence: result.confidence,
    rejected: result.rejected,
    method: result.method,
    version: result.version,
    windows: result.windows,
    inliers: result.inliers,
    ...(result.track ? { track: result.track } : {}),
    ...(result.video ? { video: result.video } : {}),
  };
}

/**
 * The measurement: A's track and B's compared (B's bridge when it has one), reading only the
 * stretches it needs; moved onto B's dub when asked, and checked against the pictures when asked.
 */
export const measure: Measure = async (request, inputs, options) => {
  const a = new SparseTrack(await ffmpegTrack(inputs.a, request.a.audioIndex, options));
  const b = new SparseTrack(await ffmpegTrack(inputs.b, request.b.audioIndex, options));
  const dub =
    request.b.dubIndex === undefined
      ? null
      : new SparseTrack(await ffmpegTrack(inputs.b, request.b.dubIndex, options));
  let result = await measureWindowed(a, b, dub, request.dense ? DENSE_MEASURE : {});
  if (request.video && result.pieces.length)
    result = await checkWithVideo(
      result,
      ffmpegVideo(inputs.a, options),
      ffmpegVideo(inputs.b, options)
    );
  return toMeasurement(result);
};

interface Job {
  status: SyncStatus;
  token: string;
  abort: AbortController;
  /** The first read of either file that failed: a rejection after it may only mean "not heard". */
  readFailure?: string;
}

const RANK: Record<SyncPriority, number> = { next: 0, background: 1 };

/**
 * Sync measurements, one at a time, sooner ones first. FFmpeg reads both files through a loopback
 * server (as the remux does), so a file that is still downloading is read like a stream: its
 * missing pieces are fetched as FFmpeg reaches them. Results are kept in memory only: the backend
 * stores them, and asks again after a restart.
 */
export class SyncService {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly queue: Job[] = [];
  private running: Job | null = null;
  private readonly finished = new Map<string, SyncStatus>();
  private readonly listeners = new Set<(status: SyncStatus) => void>();
  private closed = false;

  constructor(
    private readonly deps: SyncServiceDeps,
    private readonly run: Measure = measure
  ) {}

  /** Queues a measurement, or raises the priority of the queued one; a finished one is returned. */
  request(request: SyncRequest, priority: SyncPriority): SyncStatus {
    if (this.closed) throw new Error('Sync measurements are shut down');
    const key = syncKey(request);
    if (this.running?.status.key === key) return this.running.status;
    const queued = this.queue.find(job => job.status.key === key);
    if (queued) {
      if (RANK[priority] < RANK[queued.status.priority]) queued.status.priority = priority;
      return queued.status;
    }
    // Asked again after finishing: a failure may have been temporary, so it runs again.
    const done = this.finished.get(key);
    if (done?.state === 'complete') return done;
    this.finished.delete(key);
    const job: Job = {
      status: { key, request, state: 'queued', priority },
      token: randomBytes(16).toString('hex'),
      abort: new AbortController(),
    };
    this.queue.push(job);
    this.emit(job.status);
    void this.next();
    return job.status;
  }

  find(key: string): SyncStatus | null {
    if (this.running?.status.key === key) return this.running.status;
    return this.queue.find(job => job.status.key === key)?.status ?? this.finished.get(key) ?? null;
  }

  onChange(listener: (status: SyncStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Stops the running measurement and drops the queue. */
  async close(): Promise<void> {
    this.closed = true;
    this.queue.length = 0;
    this.running?.abort.abort();
    await this.server?.stop(true);
    this.server = null;
  }

  private emit(status: SyncStatus): void {
    const copy = { ...status };
    for (const listener of this.listeners) {
      try {
        listener(copy);
      } catch (error) {
        logger.warn('Sync', 'Sync listener failed', error);
      }
    }
  }

  private loopback(): ReturnType<typeof Bun.serve> {
    this.server ??= Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: request => this.serve(request),
    });
    return this.server;
  }

  /** `/<token>/a` and `/<token>/b`: the running measurement's two files. */
  private async serve(request: Request): Promise<Response> {
    const [, token, which] = new URL(request.url).pathname.split('/');
    const job = this.running;
    if (!job || token !== job.token || (which !== 'a' && which !== 'b'))
      return new Response(null, { status: 404 });
    const track: SyncTrack = job.status.request[which];
    try {
      return await this.deps.readSource(
        track.target.sourceId,
        track.target.filePath,
        request.headers.get('range') ?? undefined
      );
    } catch (error) {
      logger.warn('Sync', `Reading source ${track.target.sourceId} failed`, error);
      job.readFailure ??=
        `Reading source ${track.target.sourceId} failed: ` +
        (error instanceof Error ? error.message : String(error));
      return new Response(null, { status: 503 });
    }
  }

  private async next(): Promise<void> {
    if (this.running || this.closed || !this.queue.length) return;
    this.queue.sort((x, y) => RANK[x.status.priority] - RANK[y.status.priority]);
    const job = this.queue.shift()!;
    this.running = job;
    job.status.state = 'running';
    this.emit(job.status);
    const { a, b } = job.status.request;
    const base = `http://127.0.0.1:${this.loopback().port}/${job.token}`;
    const started = Date.now();
    const ownerKey = `sync:${job.token}`;
    const attached: number[] = [];
    let outcome: Pick<SyncStatus, 'error' | 'result' | 'state'>;
    try {
      for (const track of [a, b]) {
        if (!this.deps.attach || attached.includes(track.target.sourceId)) continue;
        await this.deps.attach(track.target.sourceId, track.target.filePath, ownerKey);
        attached.push(track.target.sourceId);
      }
      const result = await this.run(
        job.status.request,
        { a: `${base}/a`, b: `${base}/b` },
        { ffmpegPath: this.deps.ffmpegPath, niceness: NICENESS, signal: job.abort.signal }
      );
      // A pair rejected while a file could not be read was not measured: it may match.
      if (result.rejected && job.readFailure) throw new Error(job.readFailure);
      outcome = { state: 'complete', result };
      logger.info(
        'Sync',
        `Measured source ${a.target.sourceId} against ${b.target.sourceId} in ` +
          `${Math.round((Date.now() - started) / 1000)}s: ` +
          (result.rejected ??
            `${result.pieces.length} pieces, confidence ${result.confidence.toFixed(2)}`)
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome = { state: 'failed', error: message };
      logger.warn(
        'Sync',
        `Measuring source ${a.target.sourceId} against ${b.target.sourceId} failed: ${message}`
      );
    }
    // Still running until its sources are released, so a request meanwhile joins it instead of
    // measuring the pair again.
    for (const sourceId of attached) {
      try {
        await this.deps.release?.(sourceId, ownerKey);
      } catch (error) {
        logger.warn('Sync', `Releasing source ${sourceId} failed`, error);
      }
    }
    Object.assign(job.status, outcome);
    this.running = null;
    if (this.closed) return;
    this.finished.delete(job.status.key);
    this.finished.set(job.status.key, job.status);
    while (this.finished.size > KEEP_FINISHED)
      this.finished.delete(this.finished.keys().next().value!);
    this.emit(job.status);
    void this.next();
  }
}
