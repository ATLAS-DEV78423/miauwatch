import { ErrorWithStatus } from '../../lib/errors';
import { logger } from '../../lib/logger';
import type { StorageService } from '../../storage/storage.service';
import type { EncryptedStorageLayout, PlaybackTarget, Storage } from '../../storage/types';
import {
  encodeRFC5987,
  getContentType,
  isPieceInBitfield,
  parseRangeHeader,
} from '../download.utils';
import { EncryptedFileReader } from '../encrypted-file-reader';
import type { EngineConfig } from '../engine-config';
import type { StartDownload } from './claim-requests';
import {
  DEFAULT_DURATION_SECONDS,
  MATROSKA_TAIL_BYTES,
  PLAYBACK_CLAIM,
  READAHEAD_MAX_BYTES,
  READAHEAD_MIN_BYTES,
  READAHEAD_PRIORITY,
  READAHEAD_SECONDS,
  READER_PRIORITY,
  READER_WINDOW_PIECES,
  RESUME_HEADER_BYTES,
  STREAM_SLICE_BYTES,
} from './constants';
import { assertFileInLayout, isFileStored, withSourceFilenameSalt } from './layout';
import type { PlaybackBandwidth } from './playback-bandwidth';
import type { PlaybackState } from './playback-state';
import type { TorrentAttacher } from './torrent-attacher';
import type { Download } from './types';
import type { GreedyDownload } from './types';

/**
 * Pieces a stream keeps selected from its read position: READAHEAD_SECONDS at the file's average
 * bitrate, clamped so a short or mislabelled file still reads ahead and a huge one cannot select
 * half the disk.
 */
export const readaheadPieceCount = (
  fileLength: number,
  durationSeconds: number,
  pieceLength: number
): number => {
  const bytes = Math.min(
    READAHEAD_MAX_BYTES,
    Math.max(READAHEAD_MIN_BYTES, (fileLength / durationSeconds) * READAHEAD_SECONDS)
  );
  return Math.max(READER_WINDOW_PIECES, Math.ceil(bytes / pieceLength));
};

type ByteRange = { start: number; end: number } | null | undefined;

/** Status and headers of a (possibly partial) response for a file. */
export const streamHeaders = (
  file: { name: string; length: number },
  range: ByteRange
): { status: number; headers: Record<string, string> } => {
  const headers: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
    'Content-Disposition': `inline; filename*=UTF-8''${encodeRFC5987(file.name)}`,
    'Content-Type': getContentType(file.name),
    Expires: '0',
    'transferMode.dlna.org': 'Streaming',
    'contentFeatures.dlna.org':
      'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
    // CORS headers
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range',
  };
  if (range) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.length}`;
    headers['Content-Length'] = String(range.end - range.start + 1);
    return { status: 206, headers };
  }
  headers['Content-Length'] = String(file.length);
  return { status: 200, headers };
};

/**
 * The pieces a viewer's stream keeps selected ahead of its read position, as one WebTorrent
 * stream selection that moves with the reader. Zero pieces (inspection reads) selects nothing.
 *
 * It follows whichever torrent the source has attached, so a torrent attached in the background
 * after the stream opened starts filling the window. When that happens, or when the network comes
 * back after an outage, the window is also marked critical: its missing pieces, the ones the
 * viewer reaches next, are fetched before the rest of the file.
 */
export class ReadaheadWindow {
  private range: [number, number] | null = null;
  /** The torrent the current range is selected on. */
  private applied: Download | null = null;
  /** A move found no torrent, or the network fenced: the next selection is prioritized. */
  private behind = false;
  private readonly torrent: () => Download | null | undefined;

  constructor(
    torrent: Download | null | (() => Download | null | undefined),
    private readonly pieces: number,
    /** Last piece of the file; the window never selects past it. */
    private readonly lastPiece: number,
    private readonly networkAllowed: () => boolean = () => true
  ) {
    this.torrent = typeof torrent === 'function' ? torrent : () => torrent;
  }

  move(pieceIndex: number): void {
    if (!this.pieces) return;
    const torrent = this.torrent();
    const online = this.networkAllowed();
    if (!torrent || torrent.destroyed || !online) {
      this.behind = true;
      if (!torrent || torrent.destroyed) {
        // Deselected from the torrent it was on, unless that one is gone
        this.clear();
        return;
      }
    }
    const catchUp = online && this.behind;
    if (!catchUp && this.applied === torrent && this.range?.[0] === pieceIndex) return;
    this.clear();
    this.range = [pieceIndex, Math.min(pieceIndex + this.pieces - 1, this.lastPiece)];
    this.applied = torrent;
    torrent._select(this.range[0], this.range[1], READAHEAD_PRIORITY, undefined, true);
    if (catchUp) {
      this.behind = false;
      torrent.critical(this.range[0], this.range[1]);
    }
  }

  clear(): void {
    if (this.range && this.applied && !this.applied.destroyed)
      this.applied._deselect(this.range[0], this.range[1], true);
    this.range = null;
    this.applied = null;
  }
}

/** Wait until the response wants more bytes, the stream is cancelled, or the read aborts. */
const waitForDemand = async (
  controller: ReadableStreamDefaultController<Uint8Array>,
  signal: AbortSignal,
  isCancelled: () => boolean
): Promise<void> => {
  while (!isCancelled() && controller.desiredSize !== null && controller.desiredSize <= 0) {
    await new Promise<void>(resolveWait => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolveWait();
      };
      const timer = setTimeout(finish, 10);
      signal.addEventListener('abort', finish, { once: true });
    });
  }
};

/** The file a stream reads, with its display name. */
type StreamedFile = EncryptedStorageLayout['files'][number] & { name: string };

/** Everything one response body reads from. */
interface StreamContext {
  /** Tells it from the other streams of its file (see `PlaybackState.addReader`). */
  id: symbol;
  target: PlaybackTarget;
  sourceId: number;
  file: StreamedFile;
  layout: EncryptedStorageLayout;
  /** Refreshed while no torrent is attached, so pieces verified meanwhile are seen. */
  storage: Storage;
  /** The whole file was stored when the stream opened, so every piece of it reads from disk. */
  fileStored: boolean;
  reader: EncryptedFileReader;
  firstByte: number;
  lastByte: number;
  /** Inspection reads: no playback activity, health or readahead. */
  speculative: boolean;
  readahead: ReadaheadWindow;
  release: PlaybackRelease;
}

/**
 * Ends a stream's playback activity once, from whichever of body end or client cancel comes
 * first. Inspection reads hold no activity, so releasing them does nothing.
 */
interface PlaybackRelease {
  /** Whether the activity was released (never true for inspection reads). */
  readonly released: boolean;
  release(): Promise<void>;
}

/**
 * Serves byte ranges of a source's file as an HTTP response, decrypting stored pieces and
 * waiting on the torrent for missing ones. A viewer's stream counts as playback (claims,
 * bandwidth, health); a speculative inspection read does not.
 */
export class FileStreamer {
  /** Background claims by file; see `ensureFetch`. */
  private readonly fetches = new Map<string, SourceFetch>();

  constructor(
    private readonly storageService: StorageService,
    private readonly config: EngineConfig,
    private readonly torrents: TorrentAttacher,
    private readonly playback: PlaybackState,
    private readonly bandwidth: PlaybackBandwidth,
    private readonly startDownload: StartDownload
  ) {}

  /**
   * Stream a file from a torrent with range request support
   * Based on WebTorrent server implementation
   */
  streamFile(target: PlaybackTarget, rangeHeader?: string, speculative = false): Promise<Response> {
    return new Promise((resolve, reject) => {
      const handleRequest = async () => {
        resolve(await this.openStream(target, rangeHeader, speculative));
      };

      if (this.torrents.client.ready) {
        handleRequest().catch(reject);
      } else {
        this.torrents.client.once('ready', () => handleRequest().catch(reject));
      }
    });
  }

  private async openStream(
    target: PlaybackTarget,
    rangeHeader: string | undefined,
    speculative: boolean
  ): Promise<Response> {
    const sourceId = target.source.id;
    const opened = speculative
      ? await this.resolveInspection(target)
      : await this.resolvePlayback(target);
    let { storage, layout } = opened;
    const range = parseRangeHeader(this.fileOf(layout, target.filePath).length, rangeHeader || '');
    const firstPieceOf = (file: StreamedFile) =>
      Math.floor((file.offset + (range?.start ?? 0)) / layout.pieceLength);
    // Refuse an inspection read before responding if its first piece cannot be fetched.
    // Later missing pieces can still cut the body short after the headers are sent. A local-only
    // source is checked too: it only stores the files it was completed with.
    if (
      speculative &&
      !this.torrents.torrentAt(storage.location) &&
      !isPieceInBitfield(
        storage.downloadedPieces,
        firstPieceOf(this.fileOf(layout, target.filePath))
      )
    ) {
      throw new ErrorWithStatus(
        'Requested range is not stored and the source is not downloading',
        'local_media_incomplete'
      );
    }
    let fileStored = await this.isFileStored(storage, layout, target.filePath);
    if (!speculative) {
      // Counted against removal under the admission lock, then read again: the record the
      // stream opened from may have been removed, recreated or reclaimed meanwhile. Pieces it no
      // longer has go through the missing-piece wait.
      storage = await this.admitPlayback(sourceId, target.filePath);
    }
    const id = Symbol('stream');
    const release = this.playbackRelease(id, sourceId, target.filePath, speculative);
    try {
      if (!speculative) {
        if (storage.encryptedLayout)
          layout = withSourceFilenameSalt(storage.encryptedLayout, target.source.hash);
        assertFileInLayout(layout, target.filePath);
        fileStored = await this.isFileStored(storage, layout, target.filePath);
        // A viewer starting on a missing piece (by the admitted record: a reclaim may have just
        // dropped it) waits for the claim and attach, so their failure is reported before any
        // byte is sent, as it was when every open attached. A stored range doesn't wait.
        const firstPiece = firstPieceOf(this.fileOf(layout, target.filePath));
        if (!this.isStored(storage, firstPiece, fileStored)) {
          let fetch = this.ensureFetch(target);
          await fetch.done;
          // It ran fenced but the network is back now: wait for a claim made since instead
          if (fetch.waitingForNetwork && this.torrents.isNetworkAllowed) {
            fetch = this.ensureFetch(target, false, true);
            await fetch.done;
          }
          // Fenced off the network with no torrent to wait on: refused like an attach, rather
          // than headers followed by a body that stalls until the connection is back.
          if (fetch.waitingForNetwork && !this.isStored(storage, firstPiece, fileStored))
            throw new ErrorWithStatus(
              'Requested range is not stored and the connection is not protected',
              'vpn_required'
            );
        }
      }
    } catch (error) {
      await release.release();
      throw error;
    }
    const file = this.fileOf(layout, target.filePath);
    const firstByte = range?.start ?? 0;
    const lastByte = range?.end ?? file.length - 1;
    const reader = new EncryptedFileReader(
      storage.location,
      layout,
      file.path,
      this.config.getOrThrow('SOURCE_SECURITY_KEY')
    );

    const { status, headers } = streamHeaders(file, range);
    const readaheadPieces = readaheadPieceCount(
      file.length,
      this.durationOf(target),
      layout.pieceLength
    );
    if (!speculative) this.playback.addReader(id, sourceId, file.path, readaheadPieces);
    const stream: StreamContext = {
      id,
      target,
      sourceId,
      file,
      layout,
      storage,
      fileStored,
      reader,
      firstByte,
      lastByte,
      speculative,
      // Viewers keep the next READAHEAD_SECONDS selected; inspection reads only want headers.
      readahead: new ReadaheadWindow(
        () => this.readyTorrent(stream.storage),
        speculative ? 0 : readaheadPieces,
        Math.floor((file.offset + file.length - 1) / layout.pieceLength),
        () => this.torrents.isNetworkAllowed
      ),
      release,
    };
    return new Response(this.createBody(stream), { status, headers });
  }

  /** The file a stream reads from `layout`, with its display name. */
  private fileOf(layout: EncryptedStorageLayout, path: string): StreamedFile {
    const selected = layout.files.find(file => file.path === path);
    if (!selected) throw new Error('Requested torrent file is unavailable');
    return { ...selected, name: selected.path.split('/').pop() || selected.path };
  }

  /**
   * Whether the whole file is stored: complete in the bitfield, or recorded complete. A local-only
   * pack keeps only the files it was completed with, so that alone says nothing about this one.
   */
  private async isFileStored(
    storage: Storage,
    layout: EncryptedStorageLayout,
    path: string
  ): Promise<boolean> {
    return isFileStored(
      storage,
      layout,
      path,
      await this.storageService.getFiles(storage.sourceId)
    );
  }

  /**
   * A viewer's stream. When the source's storage and layout are known, the stream opens from them
   * and claims and attaches in the background (`ensureFetch`): stored pieces are served at once,
   * whether or not the torrent can be attached, and the torrent comes up meanwhile to fetch the
   * rest. A source never stored before has no layout yet, so its open claims and attaches first.
   */
  private async resolvePlayback(
    target: PlaybackTarget
  ): Promise<{ storage: Storage; layout: EncryptedStorageLayout }> {
    const existing = await this.storageService.getStorageBySource(target.source.id);
    if (!existing?.encryptedLayout) {
      const started = await this.startDownload(target, PLAYBACK_CLAIM);
      this.recordFetch(target, Promise.resolve(started));
      return { storage: started.storage, layout: started.layout };
    }
    const layout = withSourceFilenameSalt(existing.encryptedLayout, target.source.hash);
    assertFileInLayout(layout, target.filePath);
    // A new open retries a claim that failed; reads of an open stream keep its failure
    this.ensureFetch(target, true);
    return { storage: existing, layout };
  }

  /** An inspection read only looks at a source that is already warming, without claiming it. */
  private async resolveInspection(
    target: PlaybackTarget
  ): Promise<{ storage: Storage; layout: EncryptedStorageLayout }> {
    const existing = await this.storageService.getStorageBySource(target.source.id);
    if (!existing?.encryptedLayout)
      throw new Error('Speculative media source is no longer available');
    return { storage: existing, layout: existing.encryptedLayout };
  }

  /**
   * Whether a piece can be read from disk now: its file is stored, or the piece is verified by the
   * torrent or recorded stored.
   */
  private isStored(storage: Storage, pieceIndex: number, fileStored: boolean): boolean {
    return (
      fileStored ||
      Boolean(this.readyTorrent(storage)?.bitfield?.get(pieceIndex)) ||
      isPieceInBitfield(storage.downloadedPieces, pieceIndex)
    );
  }

  /**
   * The source's attached torrent once it is ready. One still starting has no pieces to select or
   * verify yet: reads wait for the background claim meanwhile, which settles once it is ready.
   */
  private readyTorrent(storage: Storage): Download | undefined {
    const torrent = this.torrents.torrentAt(storage.location);
    return torrent?.ready && !torrent.destroyed ? torrent : undefined;
  }

  /**
   * The viewer's claim on the file and its torrent, made in the background and shared by every
   * stream of the file: AVPlay's many range requests join one instead of each claiming again.
   * It is made again once `FETCH_REFRESH_MS` old (renewing the claim), or as soon as the network
   * is back when it ran fenced and attached nothing. A claim that failed stays, whatever its age,
   * so the streams reading meanwhile report its failure; only a new stream opening
   * (`retryFailed`) makes it again, so a cleared failure doesn't outlive its request. With
   * `networkBack` (a stream about to be refused for the fence), a fenced claim is made again as
   * soon as the network is allowed, without the recheck delay.
   */
  private ensureFetch(
    target: PlaybackTarget,
    retryFailed = false,
    networkBack = false
  ): SourceFetch {
    const key = fetchKey(target);
    const current = this.fetches.get(key);
    if (current?.failure !== undefined) {
      if (!retryFailed) return current;
    } else if (
      current &&
      (!current.settled ||
        (Date.now() - current.startedAt < FETCH_REFRESH_MS &&
          !(
            current.waitingForNetwork &&
            this.torrents.isNetworkAllowed &&
            // A claim fenced again while the network flaps is retried once a recheck, not in a loop
            (networkBack || Date.now() - current.startedAt >= NO_TORRENT_RECHECK_MS)
          )))
    )
      return current;
    return this.recordFetch(target, this.startDownload(target, PLAYBACK_CLAIM));
  }

  private recordFetch(target: PlaybackTarget, started: Promise<GreedyDownload>): SourceFetch {
    const key = fetchKey(target);
    const fetch: SourceFetch = {
      startedAt: Date.now(),
      settled: false,
      waitingForNetwork: false,
      done: Promise.resolve(),
    };
    // Forgotten a while after it settles: a pending claim stays joinable however long it takes.
    const forgetLater = () => {
      const forget = setTimeout(() => {
        if (this.fetches.get(key) === fetch) this.fetches.delete(key);
      }, FETCH_REFRESH_MS * 2);
      (forget as { unref?: () => void }).unref?.();
    };
    fetch.done = started.then(
      start => {
        fetch.settled = true;
        forgetLater();
        // Only a claim the network fence kept from attaching is made again once it is back; one
        // served from disk (the file is stored) needs no torrent.
        fetch.waitingForNetwork = !start.torrent && Boolean(start.fenced);
      },
      (error: unknown) => {
        fetch.settled = true;
        forgetLater();
        // Fenced off the network: tried again once it is back, like an attach that never ran.
        if (error instanceof ErrorWithStatus && error.status === 'vpn_required') {
          fetch.waitingForNetwork = true;
          return;
        }
        fetch.failure = error;
        throw error;
      }
    );
    // Nobody may be waiting on a background fetch; its failure reaches the next missing piece.
    fetch.done.catch(error =>
      logger.warn(
        'DownloadService',
        `Background claim failed for source ${target.source.id}`,
        error
      )
    );
    this.fetches.set(key, fetch);
    return fetch;
  }

  private durationOf(target: PlaybackTarget): number {
    return (
      target.durationSeconds ??
      (target.matchKind === 'movie'
        ? DEFAULT_DURATION_SECONDS.movie
        : DEFAULT_DURATION_SECONDS.episode)
    );
  }

  /**
   * Count a viewer's stream as playback. The first stream pauses speculative downloads; if that
   * fails the stream is uncounted again before the error propagates, since it has no release
   * callback yet and leftover counts would wedge future playback.
   */
  private async admitPlayback(sourceId: number, path: string): Promise<Storage> {
    return this.storageService.withAdmissionLock(sourceId, async () => {
      const current = await this.storageService.getStorageBySource(sourceId);
      if (!current || !(await this.storageService.setPlaybackActive(sourceId, true))) {
        throw new ErrorWithStatus('Storage record is unavailable', 'local_media_unavailable');
      }
      this.playback.openStream(sourceId, path);
      this.bandwidth.refreshTorrentPriorities();
      this.playback.notifyPlaybackChange();
      if (this.playback.streamCount === 1) {
        try {
          await this.bandwidth.pauseSpeculativeDownloads(sourceId);
        } catch (error) {
          this.playback.closeStream(sourceId, path);
          // Sources paused before the failure must not stay paused with no stream to wait for.
          // (Another source's stream may have opened while pausing.)
          const openStreams: number = this.playback.streamCount;
          if (openStreams === 0) await this.bandwidth.resumeSpeculativeDownloads();
          else this.bandwidth.refreshTorrentPriorities();
          this.playback.notifyPlaybackChange();
          await this.storageService.setPlaybackActive(sourceId, false);
          throw error;
        }
      }
      return current;
    });
  }

  private playbackRelease(
    id: symbol,
    sourceId: number,
    path: string,
    speculative: boolean
  ): PlaybackRelease {
    let releasePromise: Promise<void> | undefined;
    return {
      get released() {
        return releasePromise !== undefined;
      },
      release: () => {
        if (speculative) return Promise.resolve();
        if (releasePromise) return releasePromise;
        this.playback.removeReader(id);
        this.playback.closeStream(sourceId, path);
        this.bandwidth.refreshTorrentPriorities();
        this.playback.notifyPlaybackChange();
        releasePromise = this.storageService.withAdmissionLock(sourceId, async () => {
          await this.storageService.setPlaybackActive(sourceId, false);
          if (this.playback.streamCount === 0) await this.bandwidth.resumeSpeculativeDownloads();
        });
        return releasePromise;
      },
    };
  }

  private createBody(stream: StreamContext): ReadableStream<Uint8Array> {
    let cancelled = false;
    const abortController = new AbortController();
    const isCancelled = () => cancelled;
    return new ReadableStream<Uint8Array>({
      start: async controller => {
        try {
          await this.pump(stream, controller, abortController.signal, isCancelled);
          if (!cancelled) controller.close();
        } catch (error) {
          if (!cancelled) controller.error(error);
        } finally {
          stream.readahead.clear();
          await stream.reader
            .close()
            .catch(error =>
              logger.warn('DownloadService', 'Failed to close encrypted file reader', error)
            );
          if (!stream.release.released) await stream.release.release();
        }
      },

      async cancel() {
        cancelled = true;
        abortController.abort();
        logger.debug('DownloadService', 'Stream cancelled by client');
        await stream.release.release();
      },
    });
  }

  /** Read the requested range piece by piece and hand it to the response as it wants bytes. */
  private async pump(
    stream: StreamContext,
    controller: ReadableStreamDefaultController<Uint8Array>,
    signal: AbortSignal,
    isCancelled: () => boolean
  ): Promise<void> {
    const { file, layout, sourceId, speculative } = stream;
    // Reads are slices of one piece; decrypt each piece once, not once per slice.
    let current = null as { index: number; piece: Buffer } | null;
    let cursor = stream.firstByte;
    while (!isCancelled() && cursor <= stream.lastByte) {
      // Header and index reads say nothing about where the viewer is.
      if (
        !speculative &&
        cursor >= RESUME_HEADER_BYTES &&
        cursor < file.length - MATROSKA_TAIL_BYTES
      ) {
        this.playback.moveReader(stream.id, cursor / file.length);
      }
      const torrentOffset = file.offset + cursor;
      const pieceIndex = Math.floor(torrentOffset / layout.pieceLength);
      const pieceOffset = torrentOffset % layout.pieceLength;
      if (current?.index !== pieceIndex) {
        current = null;
        // Keeps the claim fresh, and attaches as soon as the network is back after an outage.
        if (!speculative) this.ensureFetch(stream.target);
        stream.readahead.move(pieceIndex);
        current = {
          index: pieceIndex,
          piece: await this.readVerifiedPiece(stream, pieceIndex, signal),
        };
      }
      const { piece } = current;
      const bytes = piece.subarray(
        pieceOffset,
        Math.min(
          piece.length,
          layout.pieceLength,
          pieceOffset + STREAM_SLICE_BYTES,
          pieceOffset + stream.lastByte - cursor + 1
        )
      );
      if (!bytes.length)
        throw new ErrorWithStatus(
          'Encrypted media ended before the requested range',
          'local_media_incomplete'
        );
      await waitForDemand(controller, signal, isCancelled);
      if (isCancelled()) break;
      controller.enqueue(bytes);
      if (!speculative) this.playback.markDelivered(sourceId);
      cursor += bytes.length;
    }
  }

  /**
   * Read a piece once it is stored, fetching it first if needed. With a torrent attached, the
   * reader's window is selected above every claim and marked critical until the piece arrives,
   * the torrent closes, or the read is aborted. Without one, a viewer's read waits for the
   * background claim to attach it (after a network outage, until the network is back) and looks
   * at the stored pieces again meanwhile; an inspection read fails instead.
   */
  private async readVerifiedPiece(
    stream: StreamContext,
    pieceIndex: number,
    signal: AbortSignal
  ): Promise<Buffer> {
    if (this.isStored(stream.storage, pieceIndex, stream.fileStored))
      return stream.reader.readPiece(pieceIndex);
    // Inspection reads are not playback; only viewers count toward source health.
    const playback = !stream.speculative;
    const { sourceId } = stream;
    const waitStart = Date.now();
    // A viewer waiting on bytes is what source health judges (see getPlaybackHealth).
    const blocked = Symbol('blocked read');
    if (playback) {
      this.playback.blockedReads(sourceId).set(blocked, waitStart);
      // A stalled viewer gets the line back at once
      this.bandwidth.balanceUpgrades();
    }
    const stopLog = playback
      ? this.logPieceWait(
          () => this.torrents.torrentAt(stream.storage.location),
          sourceId,
          pieceIndex,
          waitStart
        )
      : undefined;
    try {
      while (!signal.aborted) {
        if (this.isStored(stream.storage, pieceIndex, stream.fileStored))
          return await stream.reader.readPiece(pieceIndex);
        const torrent = this.readyTorrent(stream.storage);
        if (torrent) {
          await this.waitForPiece(torrent, pieceIndex, signal);
          continue;
        }
        if (!playback) {
          if (!this.torrents.torrentAt(stream.storage.location))
            throw new ErrorWithStatus(
              'Media piece is unavailable after torrent removal',
              'local_media_incomplete'
            );
          // Still starting: an inspection read claims nothing, it only waits for it
          await waitFor(null, NO_TORRENT_RECHECK_MS, signal);
          continue;
        }
        const fetch = this.ensureFetch(stream.target);
        if (fetch.failure) throw fetch.failure;
        // A settled claim attached nothing yet (fenced, or a sibling source still attaching): look
        // again after a pause rather than spinning.
        await waitFor(
          fetch.settled ? null : fetch.done.catch(() => undefined),
          NO_TORRENT_RECHECK_MS,
          signal
        );
        stream.storage = (await this.storageService.getStorageBySource(sourceId)) ?? stream.storage;
      }
    } finally {
      stopLog?.();
      if (playback) {
        this.playback.blockedReads(sourceId).delete(blocked);
        // It may spare the line again
        this.bandwidth.balanceUpgrades();
      }
    }
    throw new Error('Playback cancelled');
  }

  /**
   * Fetch what this reader needs now, even outside claimed ranges (an index at the end of the
   * file): a stream selection survives selection rebuilds, and critical pieces let faster peers
   * take over slow requests. Resolves once the piece is verified or the read aborts.
   */
  private waitForPiece(torrent: Download, pieceIndex: number, signal: AbortSignal): Promise<void> {
    const lastPiece = Math.min(pieceIndex + READER_WINDOW_PIECES - 1, torrent.pieces.length - 1);
    torrent._select(pieceIndex, lastPiece, READER_PRIORITY, undefined, true);
    torrent.critical(pieceIndex, lastPiece);
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        torrent.removeListener('verified', onVerified);
        torrent.removeListener('close', onClose);
        signal.removeEventListener('abort', onAbort);
        if (!torrent.destroyed) torrent._deselect(pieceIndex, lastPiece, true);
      };
      const onVerified = () => {
        if (torrent.bitfield?.get(pieceIndex)) {
          cleanup();
          resolve();
        }
      };
      const onClose = () => {
        cleanup();
        reject(new ErrorWithStatus('Torrent closed before media was downloaded', 'torrent_closed'));
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      torrent.on('verified', onVerified);
      torrent.once('close', onClose);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Logs a viewer's read that waits on a missing piece: once it has waited
   * `PIECE_WAIT_LOG_AFTER_MS`, then every `PIECE_WAIT_LOG_EVERY_MS` with the swarm's state, and
   * when it ends. A stall in the player can then be matched to the piece it waited for. Returns
   * the function that stops it.
   */
  private logPieceWait(
    torrentOf: () => Download | undefined,
    sourceId: number,
    pieceIndex: number,
    waitStart: number
  ): () => void {
    let logged = false;
    const state = () => {
      const torrent = torrentOf();
      if (!torrent)
        return {
          sourceId,
          piece: pieceIndex,
          waitedMs: Date.now() - waitStart,
          torrent: 'not attached',
          networkAllowed: this.torrents.isNetworkAllowed,
        };
      const wires = torrent.wires ?? [];
      const requesting = wires.filter(wire =>
        wire.requests?.some(request => request?.piece === pieceIndex)
      ).length;
      return {
        sourceId,
        piece: pieceIndex,
        waitedMs: Date.now() - waitStart,
        verifiedPieces: `${torrent.pieces.filter(piece => piece === null).length}/${torrent.pieces.length}`,
        peers: torrent.numPeers,
        wires: wires.length,
        wiresRequestingPiece: requesting,
        downloadBytesPerSecond: Math.round(torrent.downloadSpeed),
        networkAllowed: this.torrents.isNetworkAllowed,
      };
    };
    const report = () => {
      logged = true;
      logger.warn('DownloadService', 'Playback read is waiting for a piece', state());
    };
    const first = setTimeout(() => {
      report();
      repeat = setInterval(report, PIECE_WAIT_LOG_EVERY_MS);
    }, PIECE_WAIT_LOG_AFTER_MS);
    let repeat: ReturnType<typeof setInterval> | undefined;
    return () => {
      clearTimeout(first);
      clearInterval(repeat);
      if (!logged) return;
      logger.info('DownloadService', 'Playback read stopped waiting for a piece', {
        ...state(),
        arrived: !!torrentOf()?.bitfield?.get(pieceIndex),
      });
    };
  }
}

/** A viewer's read waiting this long for a piece is logged; shorter waits are normal fetching. */
const PIECE_WAIT_LOG_AFTER_MS = 1_000;
/** How often a still-waiting read logs the swarm's state. */
const PIECE_WAIT_LOG_EVERY_MS = 5_000;

/** How often a viewer's read with no torrent attached looks again at what is stored. */
const NO_TORRENT_RECHECK_MS = 1_000;
/** A background claim is renewed after this long, while a viewer keeps reading the file. */
const FETCH_REFRESH_MS = 30_000;

/** A viewer's claim and attach of one file, made in the background; see `ensureFetch`. */
interface SourceFetch {
  startedAt: number;
  settled: boolean;
  /** It ran fenced off the network and attached nothing: make it again once the network is back. */
  waitingForNetwork: boolean;
  /** A failure other than the network fence, raised at the next missing piece. */
  failure?: unknown;
  /** Settles with the claim; rejects with `failure`. */
  done: Promise<void>;
}

const fetchKey = (target: PlaybackTarget): string => `${target.source.id}:${target.filePath}`;

/** Wait for `promise` (none: the whole `ms`), at most `ms`, or until `signal` aborts. */
const waitFor = (
  promise: Promise<unknown> | null,
  ms: number,
  signal: AbortSignal
): Promise<void> =>
  new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    void promise?.then(finish, finish);
  });
