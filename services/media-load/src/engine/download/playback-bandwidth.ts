import { raceSizeOf, UPGRADE_CLAIM_PREFIX } from '@miauwatch/service-contracts';

import { logger } from '../../lib/logger';
import type { StorageService } from '../../storage/storage.service';
import type { ClaimKind } from '../../storage/types';
import { isFileCompleteInBitfield, isPieceInBitfield } from '../download.utils';
import type { EngineConfig } from '../engine-config';
import { torrentDownloadCap, torrentPriority } from '../torrent-priority';
import type { ClaimSelection } from './claim-selection';
import { HttpTorrent } from './http-torrent';
import type { PlaybackState } from './playback-state';
import type { TorrentAttacher } from './torrent-attacher';
import type { Download } from './types';

/**
 * A read of a direct link waiting this long is held up: a 2 MB piece from a host sending 1 MB/s
 * takes up to 6 s beside two others.
 */
const DIRECT_STALL_MS = 15_000;

/**
 * Bandwidth goes to whoever is watching: each torrent's connection priority and download cap
 * follow its streams and claims, and speculative downloads pause while a stream is buffering and
 * resume once it has its file. A better picture for whoever is watching may download earlier: once
 * the stream has its read-ahead, for as long as it keeps it. Beside a direct link it needn't wait.
 */
export class PlaybackBandwidth {
  /** Sources paused so a stream could buffer; only these are resumed afterwards. */
  private readonly pausedForPlayback = new Set<number>();
  /** Connection priority and download cap last applied to each torrent. */
  private readonly appliedTorrentLimits = new WeakMap<
    Download,
    { priority: number; downloadCap: number }
  >();
  private priorityRefresh: Promise<void> | null = null;
  private priorityRefreshAgain = false;
  private balancing: Promise<void> | null = null;
  private balanceAgain = false;
  /** Looks again when a waiting read of a direct link will have waited too long. */
  private stallCheck: ReturnType<typeof setTimeout> | undefined;
  /** Whether the last priority pass capped torrents because a stream was buffering. */
  private bufferingCapsApplied = false;

  constructor(
    private readonly storageService: StorageService,
    private readonly config: EngineConfig,
    private readonly torrents: TorrentAttacher,
    private readonly playback: PlaybackState,
    private readonly selection: ClaimSelection,
    /** Sources tracked on a torrent; a torrent without any keeps the priority it was added with. */
    private readonly sourcesOf: (torrent: Download) => ReadonlySet<number> | undefined
  ) {}

  /** Forget that a source was paused for playback (it was removed or detached). */
  forget(sourceId: number): void {
    this.pausedForPlayback.delete(sourceId);
  }

  /**
   * Pause a background source while another source's stream is still buffering; it resumes with
   * the other speculative downloads once that stream has its file.
   */
  async yieldToBufferingPlayback(sourceId: number): Promise<void> {
    const shouldYield = async () =>
      this.playback.streamCount > 0 &&
      !this.playback.sourceStreamCount(sourceId) &&
      (await this.hasIncompleteActivePlayback(sourceId)) &&
      !(await this.maySharePlayback(sourceId));
    if (await shouldYield()) await this.pauseForPlayback(sourceId, shouldYield);
  }

  /**
   * Pause only speculative torrents while the first active stream is consuming bandwidth. A race
   * goes on at its share of the line: someone waits for its winner.
   */
  async pauseSpeculativeDownloads(excludeSourceId: number): Promise<void> {
    if (!(await this.hasIncompleteActivePlayback())) return;
    const sourceIds: number[] = [];
    for (const sourceId of (await this.storageService.getSpeculativeSourceIds()) ?? [])
      if (!(await this.isRacing(sourceId))) sourceIds.push(sourceId);
    // Every pause settles before a failure is reported, so the caller can resume all that paused.
    const results = await Promise.allSettled(
      sourceIds
        .filter(
          sourceId => sourceId !== excludeSourceId && !this.playback.isPlaybackActive(sourceId)
        )
        .map(sourceId =>
          this.pauseForPlayback(
            sourceId,
            async () =>
              !this.playback.isPlaybackActive(sourceId) &&
              (await this.hasIncompleteActivePlayback()) &&
              !(await this.maySharePlayback(sourceId))
          )
        )
    );
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  /**
   * Pause a source for a buffering stream. The source is tracked before the pause starts, so a
   * readiness check that runs meanwhile takes and resumes it. If the reason went away (the stream
   * buffered or ended, or this source started streaming), it is resumed here instead of tracked.
   */
  private async pauseForPlayback(
    sourceId: number,
    stillQualifies: () => Promise<boolean>
  ): Promise<void> {
    // An earlier pause may already track it; a failed pause here must not drop that tracking.
    const trackedBefore = this.pausedForPlayback.has(sourceId);
    this.pausedForPlayback.add(sourceId);
    let paused = false;
    try {
      paused = await this.selection.pauseDownload(sourceId);
    } finally {
      if (!paused && !trackedBefore) this.pausedForPlayback.delete(sourceId);
    }
    if (!paused) return;
    // A resume ran while pausing and may have landed first: resume again so it is not left paused.
    if (!this.pausedForPlayback.has(sourceId)) return this.resumeOrKeep([sourceId]);
    const qualifies = await stillQualifies().catch(error => {
      logger.warn('DownloadService', `Failed to recheck the pause of source ${sourceId}`, error);
      return false;
    });
    if (qualifies) return;
    // A readiness check that ran during the recheck already resumed it.
    if (this.pausedForPlayback.delete(sourceId)) await this.resumeOrKeep([sourceId]);
  }

  /** Resume sources; one whose resume failed or did nothing stays tracked for the next check. */
  private async resumeOrKeep(sourceIds: number[]): Promise<void> {
    const results = await Promise.allSettled(
      sourceIds.map(sourceId => this.selection.resumeDownload(sourceId))
    );
    results.forEach((result, index) => {
      if (result.status === 'rejected' || !result.value)
        this.pausedForPlayback.add(sourceIds[index]);
    });
  }

  /** Resume only torrents paused by playback admission; unrelated pauses remain untouched. */
  async resumeSpeculativeDownloads(): Promise<void> {
    const sourceIds = [...this.pausedForPlayback];
    this.pausedForPlayback.clear();
    // A resume that failed keeps its source, so the next readiness check retries it.
    await this.resumeOrKeep(sourceIds);
    // The stream has buffered its file (or ended): lift the caps on the other torrents.
    this.refreshTorrentPriorities();
  }

  async resumeSpeculativeDownloadsWhenPlaybackReady(): Promise<void> {
    if (!this.pausedForPlayback.size && !this.bufferingCapsApplied) return;
    if (await this.hasIncompleteActivePlayback()) {
      this.balanceUpgrades();
      return;
    }
    // Resuming refreshes priorities too; without paused sources the caps still have to go.
    if (this.pausedForPlayback.size) await this.resumeSpeculativeDownloads();
    else this.refreshTorrentPriorities();
  }

  /**
   * Let better pictures download while every stream has its read-ahead, and stop them as soon as
   * one hasn't. Pieces verify in bursts: calls made meanwhile share one more pass.
   */
  balanceUpgrades(): void {
    if (this.balancing) {
      this.balanceAgain = true;
      return;
    }
    this.balancing = (async () => {
      try {
        do {
          this.balanceAgain = false;
          await this.applyUpgradeBalance();
        } while (this.balanceAgain);
      } catch (error) {
        logger.warn('DownloadService', 'Failed to balance upgrade downloads', error);
      } finally {
        this.balancing = null;
      }
    })();
  }

  private async applyUpgradeBalance(): Promise<void> {
    clearTimeout(this.stallCheck);
    for (const sourceId of (await this.storageService.getSpeculativeSourceIds()) ?? []) {
      if (this.playback.isPlaybackActive(sourceId) || !(await this.isUpgrade(sourceId))) continue;
      const mustWait = async () =>
        !this.playback.isPlaybackActive(sourceId) &&
        (await this.hasIncompleteActivePlayback(sourceId)) &&
        !(await this.maySharePlayback(sourceId));
      if (await mustWait()) {
        if (!this.selection.isPaused(sourceId)) await this.pauseForPlayback(sourceId, mustWait);
      } else if (this.pausedForPlayback.delete(sourceId)) await this.resumeOrKeep([sourceId]);
    }
  }

  /** Whether a source may download beside a stream that still misses part of its file. */
  private async maySharePlayback(sourceId: number): Promise<boolean> {
    return (
      (await this.isRacing(sourceId)) ||
      ((await this.isUpgrade(sourceId)) && (await this.isPlaybackBuffered()))
    );
  }

  /** Whether a source races others to start a playback: a viewer waits for it. */
  private async isRacing(sourceId: number): Promise<boolean> {
    return ((await this.storageService.getLiveClaims(sourceId)) ?? []).some(
      claim => claim.kind === 'warmup' && raceSizeOf(claim.ownerKey) !== null
    );
  }

  /** Whether a source is being fetched as a better picture for someone watching another one. */
  private async isUpgrade(sourceId: number): Promise<boolean> {
    return ((await this.storageService.getLiveClaims(sourceId)) ?? []).some(
      claim => claim.kind === 'warmup' && claim.ownerKey.startsWith(UPGRADE_CLAIM_PREFIX)
    );
  }

  /** Balance the upgrades again once a read waiting since `blockedSince` is held up. */
  private checkStall(blockedSince: number): void {
    clearTimeout(this.stallCheck);
    this.stallCheck = setTimeout(
      () => this.balanceUpgrades(),
      Math.max(0, blockedSince + DIRECT_STALL_MS - Date.now())
    );
    this.stallCheck.unref?.();
  }

  /**
   * Whether every stream can spare the line: its whole read-ahead is stored past its reader, and
   * no read waits. A direct link's host sets its speed, so its read-ahead may never fill while the
   * line is idle: it only must not keep its reader waiting, as the download beside it is capped.
   */
  private async isPlaybackBuffered(): Promise<boolean> {
    const limit = Number(this.config.getOrThrow('CONTENT_DOWNLOAD_LIMIT'));
    const capped = Number.isFinite(limit) && limit > 0;
    let waitingSince = Infinity;
    for (const sourceId of this.playback.activeSourceIds()) {
      const blockedSince = this.playback.blockedSince(sourceId);
      const storage = await this.storageService.getStorageBySource(sourceId);
      if (!storage) return false;
      if (capped && this.torrents.torrentAt(storage.location) instanceof HttpTorrent) {
        if (blockedSince === null) continue;
        if (Date.now() - blockedSince >= DIRECT_STALL_MS) return false;
        waitingSince = Math.min(waitingSince, blockedSince);
        continue;
      }
      if (blockedSince !== null) return false;
      if (storage.videoCompletedAt || storage.localOnly) continue;
      const layout = storage.encryptedLayout;
      const paths = this.playback.activeFiles(sourceId);
      if (!layout || !paths?.size) return false;
      const bitfield =
        this.torrents.torrentAt(storage.location)?.bitfield?.buffer ?? storage.downloadedPieces;
      for (const path of paths.keys()) {
        if (isFileCompleteInBitfield(layout, path, bitfield)) continue;
        const file = layout.files.find(candidate => candidate.path === path);
        const readers = this.playback.mediaReaders(sourceId, path);
        if (!file || !readers.length) return false;
        for (const { fraction, readahead } of readers) {
          const first = Math.floor((file.offset + fraction * file.length) / layout.pieceLength);
          const last = Math.min(
            first + readahead - 1,
            Math.floor((file.offset + file.length - 1) / layout.pieceLength)
          );
          for (let piece = first; piece <= last; piece++)
            if (!isPieceInBitfield(bitfield, piece)) return false;
        }
      }
    }
    if (waitingSince !== Infinity) this.checkStall(waitingSince);
    return true;
  }

  /**
   * Recompute every attached torrent's connection priority and download cap. Calls made while a
   * refresh runs coalesce into one more pass, since claims and streams change in bursts.
   */
  refreshTorrentPriorities(): void {
    if (this.priorityRefresh) {
      this.priorityRefreshAgain = true;
      return;
    }
    this.priorityRefresh = (async () => {
      try {
        do {
          this.priorityRefreshAgain = false;
          try {
            await this.applyTorrentPriorities();
          } catch (error) {
            logger.warn('DownloadService', 'Failed to update torrent priorities', error);
          }
        } while (this.priorityRefreshAgain);
      } finally {
        // Cleared in the same step as the last check, so no later call is left without a pass.
        this.priorityRefresh = null;
      }
    })();
  }

  private async applyTorrentPriorities(): Promise<void> {
    const streamBuffering =
      this.playback.streamCount > 0 && (await this.hasIncompleteActivePlayback());
    this.bufferingCapsApplied = streamBuffering;
    const downloadLimit = Number(this.config.getOrThrow('CONTENT_DOWNLOAD_LIMIT'));
    const wanted: Array<{
      torrent: Download;
      streams: number;
      raceSize: number;
      claimKinds: Set<ClaimKind>;
    }> = [];
    for (const torrent of this.torrents.all()) {
      if (torrent.destroyed) continue;
      const sourceIds = this.sourcesOf(torrent);
      // Until its files are known a torrent keeps the priority it was added with.
      if (!sourceIds?.size) continue;
      let streams = 0;
      let raceSize = 0;
      const claimKinds = new Set<ClaimKind>();
      for (const sourceId of sourceIds) {
        streams += this.playback.sourceStreamCount(sourceId);
        for (const claim of await this.storageService.getLiveClaims(sourceId)) {
          claimKinds.add(claim.kind);
          if (claim.kind === 'warmup')
            raceSize = Math.max(raceSize, raceSizeOf(claim.ownerKey) ?? 0);
        }
      }
      wanted.push({ torrent, streams, raceSize, claimKinds });
    }
    // A race is a viewer waiting for a start: other downloads leave it the line already, not only
    // once its winner's stream is open.
    const racing = wanted.some(({ raceSize }) => raceSize > 0);
    for (const { torrent, streams, raceSize, claimKinds } of wanted) {
      if (torrent.destroyed) continue;
      const priority = torrentPriority({ streams, claimKinds });
      const downloadCap = torrentDownloadCap({
        streams,
        streamBuffering,
        downloadLimit,
        racing,
        ...(raceSize ? { raceSize } : {}),
      });
      const applied = this.appliedTorrentLimits.get(torrent);
      if (applied?.priority !== priority) torrent.setPriority?.(priority);
      if ((applied?.downloadCap ?? -1) !== downloadCap)
        torrent.throttleDownloadSpeed?.(downloadCap);
      this.appliedTorrentLimits.set(torrent, { priority, downloadCap });
    }
  }

  /** Whether a stream (of another source than `excludeSourceId`) still misses part of its file. */
  async hasIncompleteActivePlayback(excludeSourceId?: number): Promise<boolean> {
    for (const [sourceId, streamCount] of this.playback.sourceStreamCounts()) {
      if (!streamCount || sourceId === excludeSourceId) continue;
      const storage = await this.storageService.getStorageBySource(sourceId);
      if (!storage) return true;
      if (storage.videoCompletedAt || storage.localOnly) continue;
      const layout = storage.encryptedLayout;
      if (!layout) return true;
      const torrent = this.torrents.torrentAt(storage.location);
      const bitfield = torrent?.bitfield?.buffer ?? storage.downloadedPieces;
      const paths = this.playback.activeFiles(sourceId);
      if (!paths?.size) return true;
      for (const path of paths.keys()) {
        if (!isFileCompleteInBitfield(layout, path, bitfield)) return true;
      }
    }
    return false;
  }
}
