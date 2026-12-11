import { logger } from '@logger';
import type { ClaimRequest, StorageRemovalResult } from '@miauwatch/service-contracts';

import type { ContentSourceRepository } from '@repositories/content-source.repository';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import { isVideoFile } from '@services/source/video-files';

import type { AudioPlaybackService } from './audio-playback.service';
import type { ClamAvService } from './clamav.service';
import type { PlaybackTarget } from './playback-target';

/** A removal's outcome, or `held` when the decision kept the source. */
export type WatchOnceReleaseResult = StorageRemovalResult | { status: 'held' };

/** A file that cannot be admitted for watch-once playback; the caller releases and tries another. */
export class WatchOnceRejectedError extends Error {}

/** A file over the scanner's ceiling: skip the source rather than delete storage another profile keeps. */
export class WatchOnceSizeRejectedError extends WatchOnceRejectedError {}

/** The swarm was too slow to finish in time: skip the source, but keep the (possibly good) bytes. */
export class WatchOnceTimeoutError extends WatchOnceRejectedError {}

/** clamd caps its size directives at 4 GB and streams at 2 GB; keep scans inside that limit. */
export const MAX_CLAMAV_SCAN_BYTES = 2_000_000_000;

export interface WatchOnceServiceOptions {
  mediaLoad: Pick<
    MediaLoadClientService,
    | 'getMediaFiles'
    | 'getStorageState'
    | 'isFileComplete'
    | 'predownload'
    | 'releaseClaims'
    | 'removeStorageWithResult'
  >;
  audio: Pick<AudioPlaybackService, 'probeFresh'>;
  /** The stored sources: a source named to media-load is described in full (with its hash). */
  sources: Pick<ContentSourceRepository, 'findById'>;
  /** Absent when no scanner is configured: extension and ffprobe alone gate playback. */
  clamAv?: Pick<ClamAvService, 'scan'>;
  /** Admit files over the scanner ceiling without a scan instead of skipping their source. */
  skipOversize?: boolean;
  /** Never scan; a complete file that passes ffprobe is the gate. */
  probeOnly?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  intervalMs?: number;
  maxReleaseRetries?: number;
}

/** Waits for a whole, real video before watch-once playback, then releases storage on request. */
export class WatchOnceService {
  private readonly mediaLoad: WatchOnceServiceOptions['mediaLoad'];
  private readonly audio: WatchOnceServiceOptions['audio'];
  private readonly sources: WatchOnceServiceOptions['sources'];
  private readonly clamAv: WatchOnceServiceOptions['clamAv'];
  private readonly skipOversize: boolean;
  private readonly probeOnly: boolean;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;
  private readonly maxReleaseRetries: number;
  /**
   * Source -> claim owner -> claims between `claim` and a grant (or a rejected claim). An owner
   * may claim one source twice at once (two tabs of a session); each settles its own.
   */
  private readonly inFlight = new Map<number, Map<string, number>>();
  /**
   * Watched claims whose release failed, by source and owner, to try again in the sweep. Each
   * keeps what says the claim is still needed.
   */
  private readonly pendingReleases = new Map<
    string,
    { sourceId: number; ownerKey: string; keep?: () => boolean }
  >();
  /** Watched-claim releases on their way to media-load, by source and owner (never rejects). */
  private readonly releasing = new Map<string, Promise<void>>();

  constructor(options: WatchOnceServiceOptions) {
    this.mediaLoad = options.mediaLoad;
    this.audio = options.audio;
    this.sources = options.sources;
    this.clamAv = options.clamAv;
    this.skipOversize = options.skipOversize ?? false;
    this.probeOnly = options.probeOnly ?? false;
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.intervalMs = options.intervalMs ?? 1_000;
    this.maxReleaseRetries = options.maxReleaseRetries ?? 30;
  }

  /**
   * Whether the antivirus scan gates playback, so an oversized source can never pass and is
   * worth filtering out before a session spends its source attempts on it. `skipOversize` admits
   * such files without a scan, so it turns this off.
   */
  get avScanActive(): boolean {
    return this.scannerApplies() && !this.skipOversize;
  }

  /**
   * Claim the whole file before polling, so pieces beyond the warmup range keep downloading. The
   * admission counts as in flight from before the claim is written, so a failed claim settles
   * only its own count (through `releaseClaim`).
   */
  async claim(target: PlaybackTarget, ownerKey: string): Promise<void> {
    // In flight before the claim is written: a release deciding after the write must see it,
    // and one deciding before it is refused by media-load (see `release`).
    const owners = this.inFlight.get(target.source.id) ?? new Map<string, number>();
    owners.set(ownerKey, (owners.get(ownerKey) ?? 0) + 1);
    this.inFlight.set(target.source.id, owners);
    // Claimed again: a release still to retry would take this claim
    const key = releaseKey(target.source.id, ownerKey);
    this.pendingReleases.delete(key);
    // A release already sent deletes the owner's claim, whenever media-load applies it: write
    // this one after it.
    await this.releasing.get(key);
    const claim: ClaimRequest = { kind: 'watched', ownerKey, ttlMs: null };
    await this.mediaLoad.predownload(target, claim);
  }

  /**
   * One admission is over without a grant: settle it, and drop the non-expiring watched claim
   * unless something still uses it. The claim is one per owner and source, shared by the
   * owner's other admissions in flight and by `keep` (their sessions playing it), so it stays
   * for those. A failed release is retried by `retryReleases`, under the same conditions.
   */
  async releaseClaim(
    target: PlaybackTarget,
    ownerKey: string,
    keep?: () => boolean
  ): Promise<void> {
    this.claimSettled(target, ownerKey);
    await this.releaseUnused(target.source.id, ownerKey, keep);
  }

  /** Retry the watched-claim releases that failed; run by the watch-once sweep. */
  async retryReleases(): Promise<void> {
    for (const [key, record] of [...this.pendingReleases]) {
      // Cancelled or replaced while an earlier one was retried (the owner claimed again).
      if (this.pendingReleases.get(key) !== record) continue;
      await this.releaseUnused(record.sourceId, record.ownerKey, record.keep);
    }
  }

  private async releaseUnused(sourceId: number, ownerKey: string, keep?: () => boolean) {
    const key = releaseKey(sourceId, ownerKey);
    if (this.ownerInFlight(sourceId, ownerKey) || keep?.()) {
      this.pendingReleases.delete(key);
      return;
    }
    const request = this.mediaLoad.releaseClaims(sourceId, ownerKey, 'watched');
    const done = request.then(
      () => undefined,
      () => undefined
    );
    this.releasing.set(key, done);
    try {
      await request;
      this.pendingReleases.delete(key);
    } catch (error) {
      // Claimed again meanwhile: that claim is the one to keep, nothing is left to release.
      if (!this.ownerInFlight(sourceId, ownerKey))
        this.pendingReleases.set(key, { sourceId, ownerKey, keep });
      logger.warn('WatchOnce', `Could not release the claim on source ${sourceId}`, error);
    } finally {
      if (this.releasing.get(key) === done) this.releasing.delete(key);
    }
  }

  /** Verification is over and a grant now holds the source; the in-flight flag can go. */
  claimSettled(target: PlaybackTarget, ownerKey: string): void {
    const owners = this.inFlight.get(target.source.id);
    const count = owners?.get(ownerKey);
    if (!owners || !count) return;
    if (count > 1) owners.set(ownerKey, count - 1);
    else owners.delete(ownerKey);
    if (!owners.size) this.inFlight.delete(target.source.id);
  }

  /** A claim is verifying this source; storage must not be reclaimed in that window. */
  hasInFlight(sourceId: number): boolean {
    return this.inFlight.has(sourceId);
  }

  /** One of the owner's admissions of this source is between its claim and its grant. */
  ownerInFlight(sourceId: number, ownerKey: string): boolean {
    return this.inFlight.get(sourceId)?.has(ownerKey) ?? false;
  }

  /** Whether media-load stores the source, asked without creating anything. */
  async isStored(sourceId: number): Promise<boolean> {
    return (await this.mediaLoad.getStorageState(sourceId)) !== null;
  }

  /**
   * A season pack shares one storage record across several video files; keep it intact. A
   * source no longer stored here is kept too: it can't be described to media-load.
   */
  async hasSiblingVideoFiles(sourceId: number): Promise<boolean> {
    const source = await this.sources.findById(sourceId);
    if (!source) return true;
    const layout = await this.mediaLoad.getMediaFiles({
      source,
      filePath: '',
      matchKind: 'movie',
    } as PlaybackTarget);
    return layout.files.filter(file => isVideoFile(file.path)).length > 1;
  }

  /**
   * Reject a file the scanner can never read before it is claimed, so an oversized movie or
   * episode is skipped before anything downloads. Accepts files when no scan will run.
   */
  async checkSize(target: PlaybackTarget): Promise<void> {
    if (!this.scannerApplies() || this.skipOversize) return;
    const length = (await this.fileLength(target)) ?? 0;
    if (length > MAX_CLAMAV_SCAN_BYTES) throw this.oversize(target);
  }

  /** Reject unless the file is a complete, probed video. */
  async verify(target: PlaybackTarget): Promise<void> {
    if (!isVideoFile(target.filePath))
      throw new WatchOnceRejectedError(`Not a video file: ${target.filePath}`);
    // An unknown length (0 here) still waits for the complete file; only a known oversize need
    // never be downloaded or scanned.
    const oversize =
      this.scannerApplies() && ((await this.fileLength(target)) ?? 0) > MAX_CLAMAV_SCAN_BYTES;
    if (oversize && !this.skipOversize) throw this.oversize(target);
    const deadline = this.now() + this.timeoutMs;
    for (;;) {
      if (this.now() >= deadline) throw new WatchOnceTimeoutError('File download timed out.');
      if (await this.mediaLoad.isFileComplete(target.source.id, target.filePath)) break;
      await this.sleep(this.intervalMs);
    }
    const probe = await this.audio.probeFresh(target);
    if (!probe.streams?.some(stream => stream.codec_type === 'video'))
      throw new WatchOnceRejectedError(`No video stream: ${target.filePath}`);
    if (this.scannerApplies() && !oversize && (await this.clamAv!.scan(target)) === 'found')
      throw new WatchOnceRejectedError(`Malware found in ${target.filePath}`);
  }

  /** Whether a configured scanner will run; `probeOnly` turns it off even when it is reachable. */
  private scannerApplies(): boolean {
    return !!this.clamAv && !this.probeOnly;
  }

  private async fileLength(target: PlaybackTarget): Promise<number | null> {
    const layout = await this.mediaLoad.getMediaFiles(target);
    return layout.files.find(file => file.path === target.filePath)?.length ?? null;
  }

  private oversize(target: PlaybackTarget): WatchOnceSizeRejectedError {
    return new WatchOnceSizeRejectedError(
      `File exceeds the antivirus scan limit of ${MAX_CLAMAV_SCAN_BYTES} bytes: ${target.filePath}`
    );
  }

  /**
   * Remove source storage once viewers stop streaming it, or give up with the last outcome.
   *
   * With `decide`, every attempt first decides from the current playback state whether the source
   * may go (`held` when not), and media-load then refuses (`claimed`) if the storage was created
   * or claimed after that decision: an admission that started in between always wins. Admission
   * marks a claim in flight before it is written, and settles it only once its grant exists, so
   * one that claimed before the decision is seen by it. A refused removal is not retried here.
   */
  async release(
    sourceId: number,
    decide?: () => Promise<boolean>
  ): Promise<WatchOnceReleaseResult> {
    // ponytail: bounded wait — at most maxReleaseRetries sleeps (30 s at defaults), then return
    // the last result; add a stream-close notification if release ever must wait longer.
    for (let attempt = 0; ; attempt++) {
      let unclaimedSince: string | undefined;
      if (decide) {
        // Taken before anything is read, so whatever the decision missed is newer than it.
        unclaimedSince = new Date(this.now()).toISOString();
        // Checked again after the decision: an admission that began while it read is held too.
        if (this.hasInFlight(sourceId) || !(await decide()) || this.hasInFlight(sourceId))
          return { status: 'held' };
      }
      const result = await this.mediaLoad.removeStorageWithResult(
        sourceId,
        unclaimedSince ? { unclaimedSince } : {}
      );
      if (result.status !== 'active_playback' || attempt >= this.maxReleaseRetries) return result;
      await this.sleep(this.intervalMs);
    }
  }
}

const releaseKey = (sourceId: number, ownerKey: string) => `${sourceId}\u0000${ownerKey}`;
