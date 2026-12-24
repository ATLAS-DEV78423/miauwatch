import { EventEmitter } from 'node:events';

import type { HttpLink } from '@miauwatch/service-contracts';
import { type ResolveHost, resolveHost } from '@miauwatch/vpn-guard';

import type EncryptedChunkStore from '../../chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
import { ErrorWithStatus } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { VPN_REQUIRED_MESSAGE } from './constants';
import { type HlsLayout, HlsReader } from './hls-source';
import {
  bodyChunks,
  contentLength,
  contentRangeStart,
  contentRangeTotal,
  guardedRequest,
  type HttpFetch,
  isWebPage,
  LinkRefusedError,
  type RequestOptions,
} from './http-request';
import { prefixPieces } from './layout';
import type { Download, DownloadFile, SegmentTimeline } from './types';

export type { HttpFetch } from './http-request';

/**
 * An http source driven like a torrent. The rest of the engine (claims, readahead, the file
 * streamer, completion, storage) uses the shared `Download` contract: its selections, critical
 * ranges, bitfield, `verified` events and chunk store. This class offers that same surface for
 * one file fetched with HTTP range requests, written piece by piece into the same encrypted
 * store, so an http source needs no other code path once it is attached.
 *
 * An HLS link (`format: 'hls'`) is the same: its MPEG-TS segments, concatenated, are the file.
 *
 * A piece counts as verified once it is fully written: there is no hash to check it against.
 * A refused link (401, 403, 410) ends the download with `source_link_expired`; the host attaches
 * it again once it has sent a fresh link.
 */

/** How far a file's size may be from the one its provider reported, as a share of it. */
const REPORTED_SIZE_MARGIN = 0.5;

/** Byte length of each piece: small enough for seeks, large enough to keep requests few. */
export const HTTP_PIECE_LENGTH = 2 * 1024 * 1024;
/** Pieces asked for in one range request. */
const RUN_PIECES = 8;
/**
 * Range requests running at once, unless the link's provider allows fewer (`link.connections`):
 * some hosts take parallel ranges of one link for a download manager and revoke it
 * (Altadefinizione's CDN stopped sending after ~590 MB over two connections and ~170 MB over
 * three, then answered 410, while one connection read the whole 1.1 GB file in 76 s).
 */
const CONNECTIONS = 3;
/** Failed requests of a run retried before the download fails. */
const MAX_RETRIES = 5;
const SPEED_WINDOW_MS = 5000;
/** A request that sends nothing for this long is dropped and asked again. */
const STALL_MS = 30_000;

/** How far behind its cap a download may fall and still catch up: chunks take time to arrive. */
const CAP_CATCH_UP_MS = 250;

/**
 * How long, after a start or a seek, background runs stand aside for the pieces a reader waits
 * for: many hosts share one speed among a link's connections. Not for longer, since others limit
 * each connection, and steady playback then needs them all.
 */
const YIELD_MS = 8_000;
const YIELD_POLL_MS = 50;

/** Why a run was aborted when its host stopped sending: retried, unlike a pause or a destroy. */
class StallError extends Error {}

/** Why a background run was aborted: critical pieces need its connection. Not a failure. */
class PreemptedError extends Error {}

export interface HttpTorrentOptions {
  /** The source's key, as `infoHash` is a torrent's. */
  hash: string;
  filename: string;
  /** Bytes the provider reported; 0 when unknown (the host's answer decides). */
  size: number;
  /** Where the store is; `torrentAt` finds the torrent by it. */
  path: string;
  /** Opens the encrypted store for the files' layout (video first, sidecars appended). */
  openStore: (
    pieceLength: number,
    length: number,
    files: Array<{ path: string; length: number; offset: number }>
  ) => EncryptedChunkStore;
  /** The current link; undefined once refused or never sent. */
  link: () => HttpLink | undefined;
  /**
   * `link` was refused: forget it, so the next attach asks the host for another. A newer link
   * the host sent meanwhile is not the one refused, and stays.
   */
  onLinkRefused: (link: HttpLink) => void;
  /** Pieces already in the store (WebTorrent's bitfield bytes). */
  bitfield?: Uint8Array;
  storedFiles?: ReadonlyArray<{ path: string; length: number; offset: number }>;
  priority?: number;
  fetch?: HttpFetch;
  resolve?: ResolveHost;
  /** Allow private addresses (tests, a LAN host the admin trusts). */
  allowInternal?: boolean;
  /** How long a request may send nothing before it is retried (default 30 s). */
  stallMs?: number;
  /** Reads HLS links; shared, so layouts learned once are reused. */
  hls?: HlsReader;
  now?: () => number;
}

/** WebTorrent's `bitfield` layout: bit `i` is `0x80 >> (i % 8)` of byte `i >> 3`. */
export class PieceBitfield {
  readonly buffer: Uint8Array;
  constructor(pieces: number, initial?: Uint8Array) {
    this.buffer = new Uint8Array(Math.ceil(pieces / 8));
    // Copy the overlapping prefix (byte-aligned) so a grown layout keeps verified progress.
    if (initial) this.buffer.set(initial.subarray(0, this.buffer.length));
  }
  get length(): number {
    return this.buffer.length << 3;
  }
  get(index: number): boolean {
    const byte = index >> 3;
    return byte < this.buffer.length && (this.buffer[byte]! & (0x80 >> index % 8)) !== 0;
  }
  set(index: number, value = true): void {
    const byte = index >> 3;
    if (byte >= this.buffer.length) return;
    if (value) this.buffer[byte]! |= 0x80 >> index % 8;
    else this.buffer[byte]! &= ~(0x80 >> index % 8);
  }
}

interface Selection {
  from: number;
  to: number;
  priority: number;
  isStreamSelection: boolean;
}

export class HttpTorrent extends EventEmitter implements Download {
  readonly infoHash: string;
  readonly name: string;
  readonly path: string;
  readonly pieceLength = HTTP_PIECE_LENGTH;
  length: number;
  files: DownloadFile[] = [];
  /** A placeholder per piece, null once verified, as WebTorrent keeps them. */
  pieces: Array<object | null> = [];
  bitfield: PieceBitfield = new PieceBitfield(0);
  store: EncryptedChunkStore | null = null;
  ready = false;
  destroyed = false;
  paused = false;
  done = false;
  priority: number;
  downloaded = 0;
  received = 0;
  readonly uploaded = 0;
  readonly uploadSpeed = 0;
  readonly numPeers = 0;
  /** Whether the host honours range requests; without them pieces come in order from the start. */
  rangeSupport = true;

  private readonly selections: Selection[] = [];
  private readonly criticalRanges: Array<[number, number]> = [];
  /** Until when background runs stand aside for the pieces a reader waits for (see `YIELD_MS`). */
  private yieldUntil = 0;
  private yieldTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly inFlight = new Set<number>();
  private readonly requests = new Set<AbortController>();
  /** The runs in flight, and whether each was fetching critical pieces. */
  private readonly runs = new Map<
    AbortController,
    { first: number; last: number; critical: boolean }
  >();
  private readonly samples: Array<[number, number]> = [];
  private readonly requestOptions: RequestOptions;
  private readonly hlsReader: HlsReader;
  /** The HLS stream's layout; null for a plain file. */
  private hls: HlsLayout | null = null;
  /** The link the HLS layout was read with: its segment URLs and credentials belong together. */
  private hlsLink: HttpLink | null = null;
  private readonly now: () => number;
  /** Provider-reported video size, kept apart from `length` (the summed total once started). */
  private readonly providerSize: number;
  private retries = 0;
  private downloadCap = 0;
  /** When the bytes received so far are due at the cap, all runs together. */
  private capDueAt = 0;
  private scheduled = false;

  constructor(private readonly options: HttpTorrentOptions) {
    super();
    this.infoHash = options.hash.toLowerCase();
    this.name = options.filename;
    this.path = options.path;
    this.length = options.size;
    this.providerSize = options.size;
    this.priority = options.priority ?? 1;
    this.requestOptions = {
      fetch: options.fetch ?? ((url, init) => fetch(url, init as RequestInit)),
      resolve: options.resolve ?? resolveHost,
      allowInternal: options.allowInternal,
    };
    this.hlsReader = options.hls ?? new HlsReader(this.requestOptions);
    this.now = options.now ?? Date.now;
  }

  /**
   * Checks the link and the file's size with a one-byte range request (an HLS stream: reads its
   * playlist and every segment's size), then opens the store.
   * @throws ErrorWithStatus `source_link_expired` without a working link, `source_changed` when
   * the host's file is not the size the provider reported.
   */
  async start(signal?: AbortSignal): Promise<this> {
    const link = this.currentLink();
    // Registered with the runs, so a fence (`pause`) stops the probe too.
    const controller = new AbortController();
    this.requests.add(controller);
    const probe = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let videoLength: number;
    try {
      if (link.format === 'hls') {
        this.hls = await this.hlsReader.layout(link, videoStem(this.name), probe);
        this.hlsLink = link;
        videoLength = this.hls.length;
        this.rangeSupport = true;
      } else {
        const response = await this.request(link, 0, 0, probe);
        void response.body?.cancel().catch(() => undefined);
        // A download page, a login or an error dressed as a 200: stored, it would pass for a
        // tiny film that is complete at once.
        if (isWebPage(response))
          throw new ErrorWithStatus('The http source is a web page, not a video', 'add_error');
        videoLength =
          response.status === 206 ? contentRangeTotal(response) : contentLength(response);
        this.rangeSupport = response.status === 206;
      }
    } catch (error) {
      if (this.paused && controller.signal.aborted) throw fenced();
      // The code the host refreshes links on.
      if (error instanceof LinkRefusedError) {
        this.refused(link);
        throw new ErrorWithStatus(error.message, 'source_link_expired');
      }
      throw error;
    } finally {
      this.requests.delete(controller);
    }
    probe.throwIfAborted();
    if (!videoLength)
      throw new ErrorWithStatus('The http source did not report its size', 'add_error');
    // Sidecars appended below are not part of the video's size. Pieces already stored are of a
    // file of one exact size, and so is the one an earlier start() found (`length` holds the
    // summed total since then). A provider's figure is often rounded ("48.1 GB"), so it only
    // tells another file (a sample, an error) from the video, unless there are pieces of a file
    // whose size nobody recorded.
    const known =
      this.options.storedFiles?.[0]?.length ??
      this.files[0]?.length ??
      (this.options.bitfield?.some(Boolean) ? this.providerSize : undefined);
    if (
      known
        ? videoLength !== known
        : this.providerSize &&
          Math.abs(videoLength - this.providerSize) > this.providerSize * REPORTED_SIZE_MARGIN
    )
      throw new ErrorWithStatus(
        `The http source is ${videoLength} bytes, not the ${known ?? this.providerSize} expected`,
        'source_changed'
      );
    // HLS subtitle renditions append after the video in the same piece space.
    const specs = [{ path: this.name, length: videoLength, offset: 0 }];
    let previousLength = videoLength;
    if (this.hls) {
      // Keep persisted offsets even when the master inserts a new language first.
      // Never mutate the reader's shared cached layout.
      const stored = this.options.storedFiles ?? [];
      const remaining = new Map(this.hls.subtitles.map(file => [file.name, file]));
      const ordered = [];
      for (const file of stored.slice(1)) {
        const match = remaining.get(file.path);
        if (!match || match.length !== file.length || file.offset !== previousLength)
          throw new ErrorWithStatus('Stored HLS subtitle layout changed', 'source_changed');
        ordered.push(match);
        remaining.delete(file.path);
        previousLength += file.length;
      }
      if (
        stored.length &&
        (stored[0]!.path !== this.name ||
          stored[0]!.length !== videoLength ||
          stored[0]!.offset !== 0)
      )
        throw new ErrorWithStatus('Stored HLS video layout changed', 'source_changed');
      this.hls = { ...this.hls, subtitles: [...ordered, ...remaining.values()] };
      let offset = videoLength;
      for (const subtitle of this.hls.subtitles) {
        specs.push({ path: subtitle.name, length: subtitle.length, offset });
        offset += subtitle.length;
      }
    }
    const total = specs.reduce((sum, spec) => sum + spec.length, 0);
    this.length = total;
    const pieceCount = Math.ceil(total / this.pieceLength);
    this.bitfield = new PieceBitfield(pieceCount, this.options.bitfield);
    if (total > previousLength && previousLength % this.pieceLength)
      this.bitfield.set(Math.floor(previousLength / this.pieceLength), false);
    this.pieces = Array.from({ length: pieceCount }, (_, index) =>
      this.bitfield.get(index) ? null : {}
    );
    this.store = this.options.openStore(this.pieceLength, total, specs);
    this.files = specs.map((spec): DownloadFile => {
      const { firstPiece, lastPiece } = prefixPieces(
        spec.offset,
        spec.length,
        this.pieceLength,
        pieceCount
      );
      return {
        path: spec.path,
        name: spec.path,
        length: spec.length,
        offset: spec.offset,
        select: (priority = 0) => this.select(firstPiece, lastPiece, priority),
        deselect: () => this.deselect(firstPiece, lastPiece),
      };
    });
    this.ready = true;
    this.done = this.missing() === 0;
    this.emit('metadata');
    this.emit('ready');
    return this;
  }

  get downloadSpeed(): number {
    const since = this.now() - SPEED_WINDOW_MS;
    while (this.samples.length && this.samples[0]![0] < since) this.samples.shift();
    return this.samples.reduce((total, [, bytes]) => total + bytes, 0) / (SPEED_WINDOW_MS / 1000);
  }

  /** Where each HLS segment starts; null without every segment's length. */
  get timeline(): SegmentTimeline | null {
    const segments = this.hls?.segments;
    if (!segments?.length) return null;
    const points: Array<{ time: number; offset: number }> = [];
    let duration = 0;
    for (const segment of segments) {
      if (segment.duration === undefined) return null;
      points.push({ time: duration, offset: segment.offset });
      duration += segment.duration;
    }
    return { points, duration, independent: this.hls!.independent === true };
  }

  get progress(): number {
    return this.pieces.length ? 1 - this.missing() / this.pieces.length : 0;
  }

  // ---- WebTorrent's selection API ----

  select(from: number, to: number, priority = 0, _notify?: unknown, isStreamSelection = false) {
    if (from > to || to < 0) return;
    this.selections.push({ from: Math.max(0, from), to, priority, isStreamSelection });
    this.selections.sort((a, b) => b.priority - a.priority);
    this.schedule();
  }

  _select(from: number, to: number, priority = 0, notify?: unknown, isStreamSelection = false) {
    this.select(from, to, priority, notify, isStreamSelection);
  }

  /** Removes `[from, to]` from every selection of the same kind, splitting ones it cuts. */
  deselect(from: number, to: number, isStreamSelection = false) {
    for (let index = this.selections.length - 1; index >= 0; index--) {
      const selection = this.selections[index]!;
      if (selection.isStreamSelection !== isStreamSelection) continue;
      if (selection.to < from || selection.from > to) continue;
      this.selections.splice(index, 1);
      if (selection.from < from) this.selections.push({ ...selection, to: from - 1 });
      if (selection.to > to) this.selections.push({ ...selection, from: to + 1 });
    }
    this.selections.sort((a, b) => b.priority - a.priority);
  }

  _deselect(from: number, to: number, isStreamSelection = false) {
    this.deselect(from, to, isStreamSelection);
  }

  /**
   * A piece whose data was deleted (storage reclaimed its file): missing again, so it is fetched
   * again while something selects it. WebTorrent's own method of the same name.
   */
  _markUnverified(index: number) {
    if (index < 0 || index >= this.pieces.length || this.pieces[index] !== null) return;
    this.pieces[index] = {};
    this.bitfield.set(index, false);
    this.done = false;
    this.schedule();
  }

  /** Fetch these pieces before anything else, until they are verified. */
  critical(from: number, to: number) {
    if (from > to) return;
    this.criticalRanges.push([from, to]);
    // A start, or a jump: reading on follows a stored piece
    if (!this.yieldUntil || (from > 0 && this.pieces[from - 1] !== null))
      this.yieldUntil = this.now() + YIELD_MS;
    // Every connection busy (as soon as one is, for a provider allowing one): a background run
    // gives its connection up rather than make a seek wait for its remaining pieces, unless it is
    // already fetching these. The pieces it stored are kept. Without ranges nothing is gained, nor
    // when every piece asked for is stored or on its way.
    if (this.rangeSupport && this.requests.size >= this.connections() && this.anyWanted(from, to)) {
      for (const [controller, run] of this.runs)
        if (
          !run.critical &&
          (run.last < from || run.first > to) &&
          !this.awaited(run.first, run.last)
        ) {
          controller.abort(new PreemptedError('preempted'));
          break;
        }
    }
    this.schedule();
  }

  /** The current link's limit; a link expired meanwhile keeps the default. */
  private connections(): number {
    const allowed = this.options.link()?.connections;
    return allowed && allowed >= 1 ? Math.min(Math.floor(allowed), CONNECTIONS) : CONNECTIONS;
  }

  private isCritical(index: number): boolean {
    return this.criticalRanges.some(([from, to]) => index >= from && index <= to);
  }

  setPriority(priority: number) {
    this.priority = priority;
  }

  /** Bytes per second; 0 or less lifts the cap. */
  throttleDownloadSpeed(bytesPerSecond: number) {
    this.downloadCap = bytesPerSecond > 0 ? bytesPerSecond : 0;
    this.capDueAt = performance.now();
  }

  /** Fenced: requests stop and nothing new starts until `resume`. */
  pause() {
    this.paused = true;
    for (const controller of this.requests) controller.abort(new Error('paused'));
  }

  resume() {
    this.paused = false;
    this.schedule();
  }

  destroy(opts?: unknown, cb?: (error?: Error | null) => void): void {
    const callback = typeof opts === 'function' ? (opts as typeof cb) : cb;
    if (this.destroyed) {
      callback?.(null);
      return;
    }
    this.destroyed = true;
    clearTimeout(this.yieldTimer);
    for (const controller of this.requests) controller.abort(new Error('destroyed'));
    const destroyStore =
      typeof opts === 'object' && opts !== null && 'destroyStore' in opts && opts.destroyStore;
    const store = this.store;
    const finish = (error?: Error | null) => {
      this.emit('close');
      this.removeAllListeners();
      callback?.(error ?? null);
    };
    if (!store) return finish();
    if (destroyStore) store.destroy(error => finish(error));
    else store.close(error => finish(error));
  }

  // ---- download loop ----

  private missing(): number {
    return this.pieces.reduce<number>((count, piece) => count + (piece === null ? 0 : 1), 0);
  }

  private wanted(index: number): boolean {
    if (this.pieces[index] === null || this.inFlight.has(index)) return false;
    return this.isCritical(index) || this.selections.some(s => index >= s.from && index <= s.to);
  }

  private anyWanted(from: number, to: number): boolean {
    for (let index = Math.max(0, from); index <= to && index < this.pieces.length; index++)
      if (this.wanted(index)) return true;
    return false;
  }

  /** Whether a reader waits for the first piece of a critical range among these. */
  private awaited(from: number, to: number): boolean {
    return this.criticalRanges.some(
      ([head]) =>
        head >= from && head <= to && head < this.pieces.length && this.pieces[head] !== null
    );
  }

  /** Whether pieces nobody waits for yet leave the line to one being fetched that is waited for. */
  private standsAside(from: number, to: number): boolean {
    return (
      this.now() < this.yieldUntil &&
      !this.awaited(from, to) &&
      [...this.inFlight].some(index => this.awaited(index, index))
    );
  }

  /** The first piece to fetch next: critical ranges first, then selections by priority. */
  private nextPiece(): number | undefined {
    for (const [from, to] of this.criticalRanges)
      for (let index = from; index <= to && index < this.pieces.length; index++)
        if (this.wanted(index)) return index;
    for (const selection of this.selections)
      for (let index = selection.from; index <= selection.to && index < this.pieces.length; index++)
        if (this.wanted(index)) return index;
    return undefined;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.fill();
    });
  }

  private fill(): void {
    if (!this.ready || this.destroyed || this.paused) return;
    // Pieces verified meanwhile leave the critical list.
    for (let index = this.criticalRanges.length - 1; index >= 0; index--) {
      const [from, to] = this.criticalRanges[index]!;
      let complete = true;
      for (let piece = from; piece <= to && piece < this.pieces.length; piece++)
        if (this.pieces[piece] !== null) complete = false;
      if (complete) this.criticalRanges.splice(index, 1);
    }
    const limit = this.rangeSupport ? this.connections() : 1;
    // A run can fail before its first wait (no current link) and destroy the download, freeing
    // its slot at once: without this check the loop would start it again forever.
    while (this.requests.size < limit && !this.destroyed && !this.paused) {
      const first = this.rangeSupport ? this.nextPiece() : this.firstMissingFromStart();
      if (first === undefined) return;
      let last = first;
      if (this.rangeSupport)
        while (
          last + 1 < this.pieces.length &&
          last - first + 1 < RUN_PIECES &&
          this.wanted(last + 1)
        )
          last++;
      else last = this.pieces.length - 1;
      if (this.standsAside(first, last)) {
        // Asked again as pieces are stored, or once the time is up
        this.yieldTimer ??= setTimeout(() => {
          this.yieldTimer = undefined;
          this.schedule();
        }, this.yieldUntil - this.now());
        return;
      }
      void this.fetchRun(first, last);
    }
  }

  /** Without range support the file is read from its start; stored pieces are skipped over. */
  private firstMissingFromStart(): number | undefined {
    return this.nextPiece() === undefined ? undefined : 0;
  }

  private async fetchRun(first: number, last: number): Promise<void> {
    const controller = new AbortController();
    this.requests.add(controller);
    this.runs.set(controller, { first, last, critical: this.isCritical(first) });
    for (let index = first; index <= last; index++) this.inFlight.add(index);
    let piece = first;
    // A host that keeps the connection open but sends nothing would hold this run's slot forever.
    let stall: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      clearTimeout(stall);
      stall = setTimeout(
        () => controller.abort(new StallError('The http source stalled')),
        this.options.stallMs ?? STALL_MS
      );
    };
    watch();
    // The link this run asks with: only it is forgotten if its host refuses it.
    let link: HttpLink | undefined;
    try {
      const current = this.currentLink();
      // An HLS run reads the segments its layout lists, so with the link that layout came from:
      // a newer link has its own segment URLs, read when the download attaches again.
      link = this.hlsLink ?? current;
      const start = first * this.pieceLength;
      const end = Math.min(this.length, (last + 1) * this.pieceLength) - 1;
      const chunks = this.hls
        ? this.hlsChunks(link, start, end, controller.signal)
        : await this.fileChunks(link, first, start, end, controller.signal);
      // Joined once a piece is whole: joining at every chunk copies a piece hundreds of times.
      let held: Uint8Array[] = [];
      let heldBytes = 0;
      for await (const value of chunks) {
        // Writing to the store and waiting on the download cap are not the host stalling.
        clearTimeout(stall);
        this.received += value.length;
        this.samples.push([this.now(), value.length]);
        held.push(value);
        heldBytes += value.length;
        if (piece <= last && heldBytes >= this.pieceSize(piece)) {
          let buffer = held.length === 1 ? value : Buffer.concat(held, heldBytes);
          while (piece <= last && buffer.length >= this.pieceSize(piece)) {
            const size = this.pieceSize(piece);
            await this.storePiece(piece, buffer.subarray(0, size));
            buffer = buffer.subarray(size);
            piece++;
            this.schedule();
          }
          // Copied: a view would keep the whole piece it is the end of in memory
          held = buffer.length ? [buffer.slice()] : [];
          heldBytes = buffer.length;
        }
        if (this.downloadCap) await this.throttle(value.length);
        // Left unread, its connection stops taking part of the link's speed
        while (piece <= last && !controller.signal.aborted && this.standsAside(piece, last))
          await new Promise(resolve => setTimeout(resolve, YIELD_POLL_MS));
        if (piece > last || controller.signal.aborted) break;
        watch();
      }
      const stalled = controller.signal.reason instanceof StallError;
      if (piece <= last && (stalled || !controller.signal.aborted))
        throw stalled ? controller.signal.reason : new Error('Response ended early');
      this.retries = 0;
    } catch (error) {
      if (this.destroyed) return;
      // Paused, destroyed or preempted: not a failure. A stall is, and is retried.
      if (controller.signal.aborted && !(controller.signal.reason instanceof StallError)) return;
      if (error instanceof LinkRefusedError) return this.fail(error, 'source_link_expired', link);
      if (error instanceof ErrorWithStatus) return this.fail(error);
      if (++this.retries > MAX_RETRIES) return this.fail(error, 'add_error');
      logger.debug('HttpSource', `Request for pieces ${piece}-${last} failed, retrying`, error);
      await new Promise(resolve => setTimeout(resolve, 250 * 2 ** this.retries));
    } finally {
      clearTimeout(stall);
      this.requests.delete(controller);
      this.runs.delete(controller);
      for (let index = first; index <= last; index++) this.inFlight.delete(index);
      if (!this.destroyed) this.schedule();
    }
  }

  /**
   * The bytes `start`-`end` of the HLS piece space, split at file boundaries: the video (its
   * audio renditions interleaved, when it has any), then each subtitle sidecar through its own
   * segment list, with offsets rebased within that file, so a piece crossing a boundary
   * assembles from both. Failures (expiry included) propagate to fetchRun's retry/`fail()`
   * handling unchanged.
   */
  private async *hlsChunks(
    link: HttpLink,
    start: number,
    end: number,
    signal: AbortSignal
  ): AsyncGenerator<Uint8Array> {
    const layout = this.hls!;
    if (start < layout.length)
      yield* this.hlsReader.read(layout, link, start, Math.min(end, layout.length - 1), signal);
    let fileStart = layout.length;
    for (const subtitle of layout.subtitles) {
      const from = Math.max(start, fileStart);
      const to = Math.min(end, fileStart + subtitle.length - 1);
      if (from <= to)
        yield* this.hlsReader.readSegments(
          subtitle.segments,
          link,
          from - fileStart,
          to - fileStart,
          signal
        );
      fileStart += subtitle.length;
    }
  }

  private pieceSize(index: number): number {
    return Math.min(this.pieceLength, this.length - index * this.pieceLength);
  }

  private async storePiece(index: number, data: Uint8Array): Promise<void> {
    if (this.pieces[index] === null) return;
    const store = this.store;
    if (!store) throw new Error('Store is not open');
    await new Promise<void>((resolve, reject) =>
      store.put(index, Buffer.from(data), error => (error ? reject(error) : resolve()))
    );
    if (this.destroyed) return;
    this.pieces[index] = null;
    this.bitfield.set(index);
    this.downloaded += data.length;
    this.emit('download', data.length);
    this.emit('verified', index);
    if (!this.done && this.missing() === 0) {
      this.done = true;
      this.emit('done');
    }
  }

  /**
   * Hold the download to its cap: wait until these bytes are due. The runs share one clock, so a
   * run waiting for its host leaves its part to the others, and the time bytes took to arrive
   * counts.
   */
  private async throttle(bytes: number): Promise<void> {
    const now = performance.now();
    this.capDueAt =
      Math.max(this.capDueAt, now - CAP_CATCH_UP_MS) + (bytes / this.downloadCap) * 1000;
    const wait = this.capDueAt - now;
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  }

  private fail(error: unknown, status?: ErrorWithStatus['status'], link?: HttpLink): void {
    if (status === 'source_link_expired' && link) this.refused(link);
    const failure =
      error instanceof ErrorWithStatus
        ? error
        : new ErrorWithStatus(error instanceof Error ? error.message : String(error), status!);
    logger.warn('HttpSource', `Download of ${this.name} stopped: ${failure.message}`);
    // Emitted only to listeners: an unheard 'error' would throw out of the download loop. The
    // listeners stay until the store has closed, after this.
    const heard = this.listenerCount('error') > 0;
    this.destroy({ destroyStore: false });
    if (heard) this.emit('error', failure);
  }

  /** Its host refused `link`: neither it nor the HLS layout read with it is used again. */
  private refused(link: HttpLink): void {
    if (link.format === 'hls') this.hlsReader.forget(link);
    this.options.onLinkRefused(link);
  }

  /** A plain file's bytes from `start` (from its first byte without range support). */
  private async fileChunks(
    link: HttpLink,
    first: number,
    start: number,
    end: number,
    signal: AbortSignal
  ): Promise<AsyncIterable<Uint8Array>> {
    const response = await this.request(link, this.rangeSupport ? start : undefined, end, signal);
    const offset = response.status === 206 ? contentRangeStart(response) : 0;
    if (response.status === 206 && offset !== start)
      throw new Error(`Range answered from byte ${offset}, not ${start}`);
    if (response.status === 206 && contentRangeTotal(response) !== this.length)
      throw new ErrorWithStatus('The http source changed size', 'source_changed');
    // The whole file: one of another length is another file, whose bytes must not be stored.
    const wholeLength = response.status === 200 ? contentLength(response) : 0;
    if (wholeLength && wholeLength !== this.length) {
      void response.body?.cancel().catch(() => undefined);
      throw new ErrorWithStatus('The http source changed size', 'source_changed');
    }
    if (response.status === 200 && this.rangeSupport) {
      // A host that stops honouring ranges: read in order from here on.
      this.rangeSupport = false;
      if (first !== 0) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error('Range request answered with the whole file');
      }
    }
    return bodyChunks(response, 0, signal);
  }

  private currentLink(): HttpLink {
    if (this.paused) throw fenced();
    const link = this.options.link();
    if (!link)
      throw new ErrorWithStatus('The http source has no current link', 'source_link_expired');
    return link;
  }

  /** One request for bytes `start`-`end` of a plain file (`start` undefined: no Range header). */
  private async request(
    link: HttpLink,
    start: number | undefined,
    end: number,
    signal?: AbortSignal
  ): Promise<Response> {
    const headers = new Headers(link.headers);
    if (start !== undefined) headers.set('range', `bytes=${start}-${end}`);
    const { response } = await guardedRequest(
      new URL(link.url),
      headers,
      this.requestOptions,
      signal
    );
    return response;
  }

  /** Starts; a refused link fails with the code the host refreshes links on (see `start`). */
  attach(signal?: AbortSignal): Promise<this> {
    return this.start(signal);
  }
}

const fenced = () => new ErrorWithStatus(VPN_REQUIRED_MESSAGE, 'vpn_required');

/** The filename stem naming HLS subtitle sidecars: basename without its last extension. */
function videoStem(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}
