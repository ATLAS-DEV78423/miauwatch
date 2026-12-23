import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { setPriority } from 'node:os';
import { join } from 'node:path';

import type {
  RemuxPlan,
  RemuxPriority,
  RemuxSidecar,
  RemuxStatus,
  RemuxSubtitleTrack,
} from '@miauwatch/service-contracts';

import type { Encryption } from '../lib/encryption';
import { ErrorWithStatus } from '../lib/errors';
import { logger } from '../lib/logger';
import { REMUX_DIRECTORY, type Storage } from '../storage/types';
import { PRIORITY_RANK, type RemuxRecord, type RemuxRepository } from './remux.repository';
import {
  ac3Layout,
  buildPlaylist,
  parsePlaylist,
  PLAYLIST_NAME,
  type PlaylistSegment,
  remuxArgs,
  sameSynced,
  SEGMENT_PATTERN,
  sidecarFor,
  syncedSources,
} from './remux-command';

/** Niceness of a remux nobody is waiting for, and of one a viewer is waiting for. */
const BACKGROUND_NICE = 19;
const WATCHING_NICE = 0;
/** How often queued remuxes of files still downloading are looked at again. */
const RETRY_MS = 60_000;
/** Progress events at most this often per remux; state changes always go out. */
const PROGRESS_EVENT_MS = 2_000;
/** A finished remux must last as long as its source, within this many seconds. */
const DURATION_TOLERANCE_SECONDS = 1.5;
/** How long uploads FFmpeg sent before exiting may take to arrive. */
const SETTLE_MS = 5_000;
/** FFmpeg's last error lines kept for a failed remux. */
const STDERR_TAIL = 2_000;
/**
 * A remux's size as a share of its source file: the video is copied, converted audio is usually
 * smaller than the TrueHD/DTS it replaces, and MPEG-TS adds a few percent of packet overhead.
 */
const REMUX_SIZE_RATIO = 1.05;
/**
 * Loopback name of an external subtitle track: `sub<N>` where N is the track's position among
 * the plan's external (file) tracks, in plan order — not its `subtitleIndex`. Index tokens only,
 * never layout paths (which contain `/`, spaces and unicode; the loopback splits on `/`).
 */
const SUBTITLE_TOKEN = /^sub(\d{1,3})$/;

/**
 * A plan's external set, for rebuild invalidation: its file tracks' allocated `subtitleIndex`
 * and layout `path`, in plan order. Absent/`embedded` sources are not external, so an
 * embedded-only plan change never registers here.
 */
const externalSet = (plan: RemuxPlan): string =>
  JSON.stringify(
    plan.subtitles.flatMap(track =>
      track.source?.kind === 'file' ? [[track.subtitleIndex, track.source.path]] : []
    )
  );

export interface RemuxServiceDeps {
  repository: RemuxRepository;
  encryption: Encryption;
  storage: {
    getStorageBySource(sourceId: number): Promise<Storage | null>;
    /** Reserve room for `bytes` more; resolves to the function that gives back what is unused. */
    reserveAdditional(
      sourceId: number,
      bytes: number,
      retained: boolean
    ): Promise<() => Promise<void>>;
    markAsAccessed(sourceId: number): Promise<void>;
    on(event: 'delete', listener: (storage: Storage) => void): unknown;
    on(event: 'filesComplete', listener: (sourceId: number, paths: string[]) => void): unknown;
  };
  isFileComplete(sourceId: number, filePath: string): Promise<boolean>;
  /** The source file's bytes, honouring `Range`, without counting as playback. */
  readSource(sourceId: number, filePath: string, range?: string): Promise<Response>;
  ffmpegPath?: string;
  retryMs?: number;
}

interface Job {
  record: RemuxRecord;
  token: string;
  dir: string;
  child: ChildProcess | null;
  /** Sidecar names the plan expects, with their tracks. */
  sidecars: Map<string, RemuxSidecar>;
  /** The segments FFmpeg's last playlist lists. */
  segments: PlaylistSegment[];
  ended: boolean;
  /** Why the job was stopped by us: it runs again (`requeue`) or its storage is gone (`drop`). */
  stopped: 'requeue' | 'drop' | null;
  stderr: string;
  lastEvent: number;
  /** Playlist and segment uploads, stored one after another in the order they arrived. */
  writes: Promise<unknown>;
  /** Sidecar uploads: each streams for the whole run, so they are not queued with the rest. */
  sidecarWrites: Set<Promise<unknown>>;
  /** Normalization staging uploads captured in memory, keyed by staging name; never stored. */
  staging: Map<string, Uint8Array>;
  stagingWrites: Set<Promise<unknown>>;
}

const contentType = (name: string): string =>
  name === PLAYLIST_NAME
    ? 'application/vnd.apple.mpegurl'
    : name.endsWith('.vtt')
      ? 'text/vtt; charset=utf-8'
      : name.endsWith('.mkv')
        ? 'video/x-matroska'
        : name.endsWith('.sup')
          ? 'application/octet-stream'
          : 'video/mp2t';

/** Seconds of a WebVTT timestamp (`00:01.000` or `00:00:01.000`), or null when unparseable. */
const parseTimestamp = (token: string): number | null => {
  const parts = token.split(':');
  const seconds = Number(parts.at(-1));
  if (!parts.length || !Number.isFinite(seconds)) return null;
  let total = 0;
  for (const part of parts.slice(0, -1)) {
    const value = Number(part);
    if (!Number.isFinite(value)) return null;
    total = (total + value) * 60;
  }
  return total + seconds;
};

/**
 * A repeated boundary cue is normal. Reset-style segments restart LOCAL at zero
 * and repeat or regress cue times under a different timestamp mapping.
 */
const isResetStyleWebVtt = (text: string): boolean => {
  const segments: Array<{ local: number | null; mpeg: number | null; firstCue: number | null }> =
    [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('WEBVTT')) {
      segments.push({ local: null, mpeg: null, firstCue: null });
      continue;
    }
    const segment = segments.at(-1);
    if (!segment) continue;
    if (segment.local === null) {
      const map = line.match(/X-TIMESTAMP-MAP.*LOCAL:([0-9:.]+)/);
      if (map) {
        segment.local = parseTimestamp(map[1]);
        const mpeg = line.match(/MPEGTS:(\d+)/);
        if (mpeg) segment.mpeg = Number(mpeg[1]);
      }
    }
    if (segment.firstCue === null) {
      const cue = line.match(/^([0-9:.]+)\s*-->/);
      if (cue) segment.firstCue = parseTimestamp(cue[1]);
    }
  }
  let previous: (typeof segments)[number] | undefined;
  for (const segment of segments) {
    if (segment.firstCue === null) continue;
    if (
      previous &&
      previous.firstCue !== null &&
      segment.local === 0 &&
      segment.firstCue <= previous.firstCue &&
      (previous.local !== segment.local || previous.mpeg !== segment.mpeg)
    )
      return true;
    previous = segment;
  }
  return false;
};

/** A byte range of `size` bytes, or null for the whole file; throws on an unsatisfiable one. */
const parseRange = (header: string | undefined, size: number): [number, number] | null => {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  const [start, end] = match[1]
    ? [Number(match[1]), match[2] ? Math.min(Number(match[2]), size - 1) : size - 1]
    : [Math.max(0, size - Number(match[2])), size - 1];
  if (start > end || start >= size) throw new RangeError('unsatisfiable');
  return [start, end];
};

/**
 * TV remuxes of stored files, one at a time, highest priority first: FFmpeg reads the source
 * through a loopback server and uploads HLS segments, the playlist and subtitle sidecars back to
 * it with `PUT`; each file is stored encrypted under the source's storage directory, so it is
 * measured and removed with the source.
 */
export class RemuxService {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private job: Job | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduling = false;
  /** The queue pass in progress, which a shutdown waits for. */
  private draining: Promise<void> = Promise.resolve();
  private rescan = false;
  private closed = false;
  private readonly listeners = new Set<(status: RemuxStatus) => void>();

  constructor(private readonly deps: RemuxServiceDeps) {
    deps.storage.on('delete', storage => this.storageRemoved(storage));
    // A remux waiting for its file runs as soon as the file is complete, not at the next retry.
    deps.storage.on('filesComplete', () => this.filesCompleted());
  }

  private filesCompleted(): void {
    if (this.closed) return;
    const job = this.job;
    if (job)
      void this.preemptForWaiting(job).catch(error =>
        logger.warn('Remux', 'Could not check the waiting remuxes', error)
      );
    else this.schedule();
  }

  /** Requeue remuxes a previous process left running, and start the queue. */
  async start(): Promise<void> {
    for (const record of this.deps.repository.running()) await this.discard(record);
    this.schedule();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const job = this.job;
    if (job) {
      job.stopped = 'requeue';
      job.child?.kill('SIGKILL');
    }
    this.server?.stop(true);
    this.server = null;
    // The stopped job still puts its remux back in the queue: the database must stay open for it.
    await this.draining;
  }

  onChange(listener: (status: RemuxStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Queue a remux of a stored file, or raise the priority of the queued or running one. It stops
   * a running remux of lower priority (which runs again later); a viewer's runs at normal
   * niceness.
   */
  async request(
    sourceId: number,
    filePath: string,
    plan: RemuxPlan,
    priority: RemuxPriority
  ): Promise<RemuxStatus> {
    const storage = await this.deps.storage.getStorageBySource(sourceId);
    if (!storage?.encryptedLayout?.files.some(file => file.path === filePath))
      throw new ErrorWithStatus(
        `Source ${sourceId} does not store this file`,
        'source_file_unavailable'
      );
    const existing = this.deps.repository.find(sourceId, filePath);
    if (
      existing &&
      existing.state !== 'failed' &&
      externalSet(existing.plan) !== externalSet(plan)
    ) {
      // A job owns its plan even while preparing its directory, before it reports running.
      if (
        existing.state === 'running' ||
        (existing.state === 'queued' && this.job?.record.id === existing.id)
      ) {
        this.deps.repository.upsert(storage.id, filePath, existing.plan, priority);
        const active = this.deps.repository.findById(existing.id)!;
        this.promote(active);
        return { ...this.status(active), planAccepted: false };
      }

      // Keep playable media when the original or a synced source has been evicted.
      if (existing.state === 'complete') {
        const ready = await this.fileComplete({ ...existing, plan });
        const current = this.deps.repository.findById(existing.id);
        if (
          !current ||
          current.state !== 'complete' ||
          externalSet(current.plan) !== externalSet(existing.plan) ||
          !sameSynced(current.plan, existing.plan)
        )
          return this.request(sourceId, filePath, plan, priority);
        if (current.protectedUntil > Date.now() || !ready)
          return { ...this.status(current), planAccepted: false };
      }

      // Invalidate the playlist and file index durably first. run() removes the old
      // directory before writing, including when a restart picks up this queued row.
      this.deps.repository.requeueWithPlan(existing.id, plan, priority);
      this.emit(existing.id);
    }
    this.deps.repository.upsert(storage.id, filePath, plan, priority);
    let record = this.deps.repository.find(sourceId, filePath)!;
    // Other synced tracks (a new map, a better source for a language): built again, unless a
    // file it reads is gone (an evicted original): the remux it has is all there is.
    if (!sameSynced(record.plan, plan) && (await this.fileComplete({ ...record, plan })))
      record = this.replan(record, plan);
    const job = this.job;
    if (job?.record.id === record.id) {
      this.promote(record);
    } else if (job && record.state === 'queued') {
      await this.preempt(job, record);
    }
    this.schedule();
    return this.status(record);
  }

  private promote(record: RemuxRecord): void {
    const job = this.job;
    if (job?.record.id !== record.id) return;
    job.record.priority = record.priority;
    if (record.priority === 'watching' && job.child?.pid) this.renice(job.child.pid, WATCHING_NICE);
  }

  /**
   * Give a remux a new plan and build it again. It is queued with nothing ready at once, so its
   * new tracks are never reported over media built without them; the old files go when it runs
   * (or, for a running build, as that stops).
   */
  private replan(record: RemuxRecord, plan: RemuxPlan): RemuxRecord {
    const current = this.deps.repository.findById(record.id);
    // Given this plan by another request, while this one checked the files
    if (
      current &&
      (current.protectedUntil > Date.now() ||
        sameSynced(current.plan, plan) ||
        externalSet(current.plan) !== externalSet(record.plan))
    )
      return current;
    logger.info('Remux', `Remux ${record.id} gets other synced tracks: building it again`);
    const job = this.job;
    if (job?.record.id === record.id) {
      job.stopped ??= 'requeue';
      job.child?.kill('SIGKILL');
    }
    this.deps.repository.replan(record.id, plan);
    this.emit(record.id);
    return this.deps.repository.findById(record.id)!;
  }

  find(sourceId: number, filePath: string): RemuxStatus | null {
    const record = this.deps.repository.find(sourceId, filePath);
    return record ? this.status(record) : null;
  }

  /** A file of a remux: the playlist of the segments stored so far, a segment or a sidecar. */
  async read(
    sourceId: number,
    filePath: string,
    name: string,
    range?: string,
    grantExpiresAt?: number
  ): Promise<Response> {
    const record = this.deps.repository.find(sourceId, filePath);
    if (!record || record.state === 'failed')
      throw new ErrorWithStatus('This file has no remux', 'remux_not_found');
    // Older backends omit the expiry. Use the default six-hour streaming lifetime.
    const until = grantExpiresAt ?? Date.now() + 6 * 60 * 60_000;
    if (name === PLAYLIST_NAME) {
      this.deps.repository.protect(record, until);
      void this.deps.storage.markAsAccessed(sourceId).catch(() => undefined);
      return new Response(this.playlist(record), {
        headers: { 'content-type': contentType(name), 'cache-control': 'no-cache' },
      });
    }
    const file = this.deps.repository.file(record.id, name);
    if (!file) throw new ErrorWithStatus('The remux has no such file', 'remux_not_found');
    this.deps.repository.protect(record, until);
    const data = new Uint8Array(
      this.deps.encryption.decryptBuffer(
        await readFile(join(this.dirOf(record), this.diskName(name)))
      )
    );
    const headers: Record<string, string> = {
      'content-type': contentType(name),
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=86400',
    };
    let bounds: [number, number] | null;
    try {
      bounds = parseRange(range, data.length);
    } catch {
      return new Response(null, {
        status: 416,
        headers: { ...headers, 'content-range': `bytes */${data.length}` },
      });
    }
    if (!bounds) return new Response(data, { headers });
    const [start, end] = bounds;
    return new Response(data.subarray(start, end + 1), {
      status: 206,
      headers: { ...headers, 'content-range': `bytes ${start}-${end}/${data.length}` },
    });
  }

  private playlist(record: RemuxRecord): string {
    const segments = this.deps.repository
      .files(record.id)
      .filter(file => file.kind === 'segment' && file.seq !== null && file.duration !== null)
      .sort((a, b) => a.seq! - b.seq!)
      .map(file => ({ name: file.name, duration: file.duration! }));
    return buildPlaylist(segments, record.state === 'complete');
  }

  private status(record: RemuxRecord): RemuxStatus {
    const subtitles = this.deps.repository
      .files(record.id)
      .flatMap(file => (file.kind === 'sidecar' && file.sidecar ? [file.sidecar] : []));
    return {
      sourceId: record.sourceId,
      filePath: record.filePath,
      state: record.state,
      priority: record.priority,
      readySeconds: record.readySeconds,
      durationSeconds: record.plan.durationSeconds,
      bytes: record.bytes,
      subtitles,
      ...(record.plan.synced?.length ? { synced: record.plan.synced } : {}),
      ...(record.error ? { error: record.error } : {}),
    };
  }

  private emit(recordId: number): void {
    const record = this.deps.repository.findById(recordId);
    if (!record) return;
    const status = this.status(record);
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch (error) {
        logger.warn('Remux', 'Remux listener failed', error);
      }
    }
  }

  private dirOf(record: Pick<RemuxRecord, 'location' | 'id'>): string {
    return join(record.location, REMUX_DIRECTORY, String(record.id));
  }

  /** A file's name on disk: keyed, so names say nothing about what the directory holds. */
  private diskName(name: string): string {
    return createHash('sha256')
      .update(this.deps.encryption.encryptString(name, true))
      .digest('hex')
      .slice(0, 32);
  }

  private renice(pid: number, nice: number): void {
    try {
      setPriority(pid, nice);
    } catch (error) {
      logger.debug('Remux', `Could not set the remux's priority to ${nice}`, error);
    }
  }

  /** Start the next runnable remux when none runs. */
  private schedule(): void {
    if (this.closed) return;
    // A request while the queue is being looked at is picked up when the current pass ends.
    this.rescan = true;
    if (this.scheduling) return;
    this.scheduling = true;
    this.draining = this.drain()
      .catch(error => logger.error('Remux', 'Remux scheduling failed', error))
      .finally(() => {
        this.scheduling = false;
        // A request can arrive after drain returned but before this callback ran.
        if (this.rescan) this.schedule();
      });
  }

  /** Run remuxes, one after another, until none is runnable. */
  private async drain(): Promise<void> {
    while (this.rescan && !this.closed) {
      this.rescan = false;
      if (await this.next()) this.rescan = true;
    }
  }

  /** Run the first runnable remux; false when there is none. */
  private async next(): Promise<boolean> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const queued = this.deps.repository.queued();
    for (const record of queued) {
      if (!(await this.fileComplete(record))) continue;
      // Shut down while the file was checked: nothing is left to stop a remux started now.
      if (this.closed) return false;
      const current = this.deps.repository.findById(record.id);
      if (current?.state !== 'queued') continue;
      // Given another plan meanwhile, whose files were not checked: look at the queue again.
      if (sameSynced(current.plan, record.plan)) await this.run(current);
      return true;
    }
    // Files still downloading are looked at again later.
    if (queued.length && !this.closed)
      this.retryTimer = setTimeout(() => this.schedule(), this.deps.retryMs ?? RETRY_MS);
    return false;
  }

  /**
   * Stop the running remux for a queued one of higher priority (a viewer waiting, or the next
   * episode over a background remux), once that one's file is downloaded (a remux that cannot run
   * yet would leave the stopped one waiting for nothing). True when it was stopped.
   */
  private async preempt(job: Job, waiting: RemuxRecord): Promise<boolean> {
    const lower = () => PRIORITY_RANK[job.record.priority] > PRIORITY_RANK[waiting.priority];
    if (!lower() || !(await this.fileComplete(waiting))) return false;
    // Promoted, finished or stopped while the file was checked.
    if (!lower() || this.job !== job || job.stopped) return false;
    logger.info(
      'Remux',
      `Pausing remux ${job.record.id} (${job.record.priority}) for a ${waiting.priority} one`
    );
    job.stopped = 'requeue';
    job.child?.kill('SIGKILL');
    return true;
  }

  /**
   * Stop the running remux for a queued one of higher priority whose file finished downloading
   * since it asked.
   */
  private async preemptForWaiting(job: Job): Promise<void> {
    // Highest priority first: past the running one's rank, none would stop it.
    for (const record of this.deps.repository.queued()) {
      if (PRIORITY_RANK[record.priority] >= PRIORITY_RANK[job.record.priority]) break;
      if (this.job !== job || job.stopped || (await this.preempt(job, record))) return;
    }
  }

  /**
   * Whether a remux's video, synced audio files and sidecars are downloaded; a failed
   * check counts as not yet, and is retried by the queue's retry loop.
   */
  private async fileComplete(record: RemuxRecord): Promise<boolean> {
    try {
      if (!(await this.deps.isFileComplete(record.sourceId, record.filePath))) return false;
      for (const track of record.plan.subtitles)
        if (
          track.source?.kind === 'file' &&
          !(await this.deps.isFileComplete(record.sourceId, track.source.path))
        )
          return false;
      for (const source of syncedSources(record.plan))
        if (!(await this.deps.isFileComplete(source.sourceId, source.filePath))) return false;
      return true;
    } catch (error) {
      logger.warn('Remux', `Could not check whether remux ${record.id} can run`, error);
      return false;
    }
  }

  private loopback(): ReturnType<typeof Bun.serve> {
    this.server ??= Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      // Off: FFmpeg streams each sidecar as one upload for the whole run, and a sparse track
      // (PGS) sends nothing for minutes.
      idleTimeout: 0,
      maxRequestBodySize: 512 * 1024 * 1024,
      fetch: request => this.handle(request),
    });
    return this.server;
  }

  private async handle(request: Request): Promise<Response> {
    const [, token, name] = new URL(request.url).pathname.split('/');
    const job = this.job;
    if (!job || !token || token !== job.token || !name) return new Response(null, { status: 404 });
    if (request.method === 'GET' || request.method === 'HEAD') {
      const range = request.headers.get('range') ?? undefined;
      if (name === 'input')
        return this.deps.readSource(job.record.sourceId, job.record.filePath, range);
      if (name.startsWith('input-')) {
        // `input-N`: the Nth other file the synced tracks come from
        const other = /^input-(\d+)$/.exec(name);
        const source = other ? syncedSources(job.record.plan)[Number(other[1]) - 1] : undefined;
        if (!source) return new Response(null, { status: 404 });
        return this.deps.readSource(source.sourceId, source.filePath, range);
      }
      const index = SUBTITLE_TOKEN.exec(name)?.[1];
      if (index === undefined) return new Response(null, { status: 404 });
      // The token resolves only through this job's plan: the Nth external track's layout path.
      const path = job.record.plan.subtitles.flatMap(track =>
        track.source?.kind === 'file' ? [track.source.path] : []
      )[Number(index)];
      if (path === undefined) return new Response(null, { status: 404 });
      return this.deps.readSource(job.record.sourceId, path, range);
    }
    if (request.method !== 'PUT' && request.method !== 'POST')
      return new Response(null, { status: 405 });
    const body = request.arrayBuffer();
    // Read later, after the uploads ahead of it: a failed read must not go unhandled meanwhile.
    body.catch(() => undefined);
    let write: Promise<void>;
    if (job.staging.has(name)) {
      // A normalization staging upload: captured in memory for the pre-pass check, never stored.
      write = body.then(async data => {
        job.staging.set(name, new Uint8Array(data));
      });
      const settled = write.catch(() => undefined);
      job.stagingWrites.add(settled);
      void settled.then(() => job.stagingWrites.delete(settled));
    } else if (job.sidecars.has(name)) {
      // A sidecar upload lasts until FFmpeg ends: queued, it would hold back every segment.
      write = body.then(async data => this.store(job, name, new Uint8Array(data)));
      const settled = write.catch(() => undefined);
      job.sidecarWrites.add(settled);
      void settled.then(() => job.sidecarWrites.delete(settled));
    } else {
      // Queued before the body is read, so uploads are stored in the order they arrived.
      write = job.writes.then(async () => this.store(job, name, new Uint8Array(await body)));
      job.writes = write.catch(() => undefined);
    }
    try {
      await write;
      return new Response(null, { status: 201 });
    } catch (error) {
      logger.warn('Remux', `Could not store remux file ${name}`, error);
      return new Response(null, { status: 500 });
    }
  }

  /** Keep an uploaded file: segments and sidecars encrypted; the playlist read. */
  private async store(job: Job, name: string, body: Uint8Array): Promise<void> {
    if (job.stopped) return;
    const { repository } = this.deps;
    if (name === PLAYLIST_NAME) {
      const { segments, ended } = parsePlaylist(new TextDecoder().decode(body));
      job.segments = segments;
      job.ended ||= ended;
      this.place(job);
      return;
    }
    const sidecar = job.sidecars.get(name);
    const kind = SEGMENT_PATTERN.test(name) ? 'segment' : sidecar ? 'sidecar' : null;
    if (!kind) throw new Error(`Unexpected remux file ${name}`);
    const path = join(job.dir, this.diskName(name));
    const encrypted = this.deps.encryption.encryptBuffer(body);
    await writeFile(`${path}.part`, encrypted);
    await rename(`${path}.part`, path);
    // Stopped while it was written: the remux may be queued again already, with nothing ready.
    // The stopped job deletes the file once its uploads end.
    if (job.stopped) return;
    repository.addFile(job.record.id, {
      name,
      kind,
      size: encrypted.length,
      ...(sidecar ? { sidecar } : {}),
    });
    // FFmpeg uploads the playlist before the segment it adds: place it once both are here.
    if (kind === 'segment') this.place(job);
    if (kind === 'sidecar') this.emit(job.record.id);
  }

  /**
   * Give the playlist's segments their place, up to the first one not stored yet, so the served
   * playlist only lists stored segments, and record how many seconds are ready.
   */
  private place(job: Job): void {
    const { repository } = this.deps;
    let ready = 0;
    for (const [seq, segment] of job.segments.entries()) {
      const file = repository.file(job.record.id, segment.name);
      if (!file) break;
      if (file.seq !== seq || file.duration !== segment.duration)
        repository.placeSegment(job.record.id, segment.name, seq, segment.duration);
      ready += segment.duration;
    }
    repository.setProgress(job.record.id, ready);
    if (Date.now() - job.lastEvent >= PROGRESS_EVENT_MS) {
      job.lastEvent = Date.now();
      this.emit(job.record.id);
    }
  }

  /**
   * The plan the main spawn runs: embedded tracks plus the external tracks that survive the
   * per-file pre-pass, with one loopback URL per survivor. A dropped track leaves the plan and
   * the input list together (remuxArgs refuses a count mismatch), while its token stays the
   * plan-order position handle() resolves — survivors keep their original sub<N> URLs. Fills
   * the job's sidecar map, which verify() and settle() read as the expected written set.
   */
  private async prepareExternals(
    job: Job,
    base: string
  ): Promise<{ plan: RemuxPlan; externalInputs: string[] }> {
    const tracks: RemuxSubtitleTrack[] = [];
    const externalInputs: string[] = [];
    let position = 0;
    for (const track of job.record.plan.subtitles) {
      if (job.stopped) break;
      if (track.source?.kind !== 'file') {
        tracks.push(track);
        continue;
      }
      const externalPosition = position++;
      if (await this.normalizeExternal(job, base, track, externalPosition)) {
        tracks.push(track);
        externalInputs.push(`${base}/sub${externalPosition}`);
      }
    }
    for (const track of tracks) {
      const sidecar = sidecarFor(track);
      job.sidecars.set(sidecar.name, sidecar);
    }
    return { plan: { ...job.record.plan, subtitles: tracks }, externalInputs };
  }

  /**
   * Whether one external track may enter the main spawn. Reset-style WebVTT (CP0.1 outcome c,
   * unfixable by any constant shift) is policy-dropped from the local bytes before any spawn;
   * then a standalone normalization spawn converts it to WebVTT through the loopback — the
   * backend extraction shape, staged to `norm<N>.vtt` and captured in memory. A nonzero exit
   * or garbage staged output drops only this track; a spawn failure (FFmpeg missing) throws,
   * following the main spawn's precedent of failing the whole job.
   */
  private async normalizeExternal(
    job: Job,
    base: string,
    track: RemuxSubtitleTrack,
    position: number
  ): Promise<boolean> {
    const source = track.source?.kind === 'file' ? track.source : null;
    if (!source) return false;
    if (track.codec === 'webvtt') {
      let text: string;
      try {
        text = await (await this.deps.readSource(job.record.sourceId, source.path)).text();
      } catch (error) {
        logger.warn(
          'Remux',
          `Dropping external subtitle ${source.path}: it could not be read`,
          error
        );
        return false;
      }
      if (job.stopped) return false;
      if (isResetStyleWebVtt(text)) {
        logger.warn(
          'Remux',
          `Dropping external subtitle ${source.path}: reset-style WebVTT cues cannot be retimed`
        );
        return false;
      }
    }
    // ponytail: every external (styled included) is validated by this one webvtt conversion;
    // the main spawn still carries styled tracks through its copy-to-mkv path (no fonts).
    const staging = `norm${position}.vtt`;
    job.staging.set(staging, new Uint8Array());
    let stderr = '';
    let code: number | null;
    try {
      code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(
          this.deps.ffmpegPath ?? 'ffmpeg',
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-i',
            `${base}/sub${position}`,
            '-map',
            '0:s:0',
            '-vn',
            '-an',
            '-c:s',
            'webvtt',
            '-f',
            'webvtt',
            '-method',
            'PUT',
            `${base}/${staging}`,
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] }
        );
        job.child = child;
        if (child.pid)
          this.renice(
            child.pid,
            job.record.priority === 'watching' ? WATCHING_NICE : BACKGROUND_NICE
          );
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL);
        });
        child.on('error', reject);
        child.on('close', resolve);
      });
    } finally {
      job.child = null;
    }
    await Promise.allSettled([...job.stagingWrites]);
    const staged = job.staging.get(staging) ?? new Uint8Array();
    job.staging.delete(staging);
    if (job.stopped) return false;
    if (code !== 0) {
      logger.warn(
        'Remux',
        `Dropping external subtitle ${source.path}: normalization exited with ${code}: ${stderr.trim()}`
      );
      return false;
    }
    // The WebVTT demuxer is lenient: empty or garbage input still exits 0 with a bare
    // `WEBVTT\n` header, so exit code and header alone would carry a cue-less track that the
    // main spawn writes as an empty sidecar listed in status. Require at least one cue.
    const stagedText = new TextDecoder().decode(staged).replace(/^\uFEFF/, '');
    if (!stagedText.startsWith('WEBVTT') || !stagedText.includes('-->')) {
      logger.warn(
        'Remux',
        `Dropping external subtitle ${source.path}: normalization produced no WebVTT cues`
      );
      return false;
    }
    return true;
  }

  private async run(record: RemuxRecord): Promise<void> {
    const { repository } = this.deps;
    // A plan adopted in request() while the queue was checking this remux's file left this
    // snapshot stale: stay queued and let the next pass pick the row up with its new plan,
    // rather than building the old external set under it.
    const stored = repository.findById(record.id);
    if (!stored || JSON.stringify(stored.plan) !== JSON.stringify(record.plan)) return;
    const server = this.loopback();
    const job: Job = {
      record,
      token: randomBytes(16).toString('hex'),
      dir: this.dirOf(record),
      child: null,
      // Filled by the pre-pass (embedded tracks plus surviving externals) before the main spawn.
      sidecars: new Map(),
      staging: new Map(),
      stagingWrites: new Set(),
      segments: [],
      ended: false,
      stopped: null,
      stderr: '',
      lastEvent: 0,
      writes: Promise.resolve(),
      sidecarWrites: new Set(),
    };
    this.job = job;
    let release: (() => Promise<void>) | null = null;
    // A viewer may be waiting for a remux whose file was still downloading when they asked.
    let checking = false;
    const watcher = setInterval(() => {
      if (checking) return;
      checking = true;
      void this.preemptForWaiting(job)
        .catch(error => logger.warn('Remux', 'Could not check the waiting remuxes', error))
        .finally(() => {
          checking = false;
        });
    }, this.deps.retryMs ?? RETRY_MS);
    try {
      // What an earlier run left goes first, so it is not charged next to its replacement.
      await rm(job.dir, { recursive: true, force: true });
      // Room for the remux beside its source, before anything is written (it fails without).
      release = await this.deps.storage.reserveAdditional(
        record.sourceId,
        await this.estimatedBytes(record),
        record.priority === 'watching'
      );
      await mkdir(job.dir, { recursive: true });
      // Stopped while its directory was prepared (a viewer's remux, a removal, a shutdown): the
      // kill above found no FFmpeg to stop.
      if (job.stopped === 'drop') return;
      if (job.stopped === 'requeue') {
        await this.discard(record);
        return;
      }
      repository.setState(record.id, 'running');
      this.emit(record.id);
      const base = `http://127.0.0.1:${server.port}/${job.token}`;
      // Pre-pass: surviving externals only reach the main spawn, its sidecar map and verify().
      const { plan: effectivePlan, externalInputs } = await this.prepareExternals(job, base);
      if (job.stopped === 'drop') return;
      if (job.stopped === 'requeue') {
        await this.discard(record);
        return;
      }
      const started = Date.now();
      logger.info('Remux', `Remuxing source ${record.sourceId} for the TV (${record.priority})`);
      const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(
          this.deps.ffmpegPath ?? 'ffmpeg',
          remuxArgs(
            `${base}/input`,
            base,
            effectivePlan,
            externalInputs,
            syncedSources(record.plan).map((_, index) => `${base}/input-${index + 1}`)
          ),
          { stdio: ['ignore', 'ignore', 'pipe'] }
        );
        job.child = child;
        if (child.pid)
          this.renice(child.pid, record.priority === 'watching' ? WATCHING_NICE : BACKGROUND_NICE);
        child.stderr?.on('data', (chunk: Buffer) => {
          job.stderr = (job.stderr + chunk.toString()).slice(-STDERR_TAIL);
        });
        child.on('error', reject);
        child.on('close', resolve);
      });
      await this.settle(job, code === 0);
      if (job.stopped === 'drop') return;
      if (job.stopped === 'requeue') {
        await this.discard(record);
        return;
      }
      const problem =
        code === 0 ? this.verify(job) : `FFmpeg exited with ${code}: ${job.stderr.trim()}`;
      if (problem) {
        logger.warn('Remux', `Remux of source ${record.sourceId} failed: ${problem}`);
        await this.discard(record, problem);
      } else {
        repository.complete(record.id);
        logger.info(
          'Remux',
          `Remuxed source ${record.sourceId} in ${Math.round((Date.now() - started) / 1000)}s`
        );
        this.emit(record.id);
      }
    } catch (error) {
      if (!job.stopped) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn('Remux', `Remux of source ${record.sourceId} failed: ${message}`);
        await this.discard(record, message).catch(() => undefined);
      }
    } finally {
      clearInterval(watcher);
      // Charge what the remux wrote (or nothing, once discarded) instead of the estimate.
      await release?.().catch(() => undefined);
      this.job = null;
    }
  }

  /**
   * The room a remux of this file needs: its source file's size with some headroom, plus every
   * converted track at its AC-3 bitrate (counted on top: the source audio it replaces is not
   * known, and converting can make a track larger, E-AC-3 at 384 kbit/s to AC-3 at 640).
   */
  private async estimatedBytes(record: RemuxRecord): Promise<number> {
    const storage = await this.deps.storage.getStorageBySource(record.sourceId);
    const file = storage?.encryptedLayout?.files.find(entry => entry.path === record.filePath);
    const { audio, durationSeconds } = record.plan;
    const convertedKbps = [...audio.filter(track => !track.copy), ...(record.plan.synced ?? [])]
      .map(track => ac3Layout(track).kbps)
      .reduce((total, kbps) => total + kbps, 0);
    const convertedBytes = (convertedKbps * 1000 * Math.max(0, durationSeconds)) / 8;
    return Math.ceil((file?.length ?? 0) * REMUX_SIZE_RATIO + convertedBytes);
  }

  /**
   * Wait for the uploads FFmpeg sent before exiting: it does not wait for the last ones to be
   * received, so they can reach the loopback server after the process is gone. After a clean
   * exit that includes the closing playlist.
   */
  private async settle(job: Job, succeeded: boolean): Promise<void> {
    const deadline = Date.now() + SETTLE_MS;
    for (;;) {
      await Promise.all([job.writes, ...job.sidecarWrites]);
      if (job.stopped || Date.now() >= deadline) return;
      const names = new Set(this.deps.repository.files(job.record.id).map(file => file.name));
      const expected = [...job.segments.map(segment => segment.name), ...job.sidecars.keys()];
      if ((job.ended || !succeeded) && expected.every(name => names.has(name))) return;
      await Bun.sleep(50);
    }
  }

  /** Why a finished remux is not complete, or null when it is. */
  private verify(job: Job): string | null {
    const files = this.deps.repository.files(job.record.id);
    const names = new Set(files.map(file => file.name));
    if (!job.ended) return 'The playlist was not closed';
    const missing = [...job.sidecars.keys()].filter(name => !names.has(name));
    if (missing.length) return `Missing subtitle files: ${missing.join(', ')}`;
    const segments = files.filter(file => file.kind === 'segment');
    if (!segments.length || segments.some(file => file.seq === null))
      return 'A segment is missing from the playlist';
    // Every segment the closing playlist lists, stored: a lost last one still passes the length.
    const lost = job.segments.filter(segment => !names.has(segment.name));
    if (lost.length) return `Missing segments: ${lost.map(segment => segment.name).join(', ')}`;
    const record = this.deps.repository.findById(job.record.id);
    const expected = job.record.plan.durationSeconds;
    if (
      record &&
      expected > 0 &&
      Math.abs(record.readySeconds - expected) > DURATION_TOLERANCE_SECONDS
    )
      return `It lasts ${record.readySeconds.toFixed(1)}s instead of ${expected.toFixed(1)}s`;
    return null;
  }

  /** Delete a remux's files: queued again, or failed with `error`. */
  private async discard(record: RemuxRecord, error?: string): Promise<void> {
    await rm(this.dirOf(record), { recursive: true, force: true });
    if (!this.deps.repository.findById(record.id)) return;
    this.deps.repository.reset(record.id);
    if (error) this.deps.repository.setState(record.id, 'failed', error);
    this.emit(record.id);
  }

  /** A removed source takes its remuxes (rows cascade, files go with its directory). */
  private storageRemoved(storage: Storage): void {
    const job = this.job;
    if (job?.record.storageId !== storage.id) return;
    job.stopped = 'drop';
    job.child?.kill('SIGKILL');
  }
}
