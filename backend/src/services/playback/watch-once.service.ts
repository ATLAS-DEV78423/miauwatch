import type { ClaimRequest, StorageRemovalResult } from '@miauwatch/service-contracts';

import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import { isVideoFile } from '@services/source/video-files';

import type { AudioPlaybackService } from './audio-playback.service';
import type { ClamAvService } from './clamav.service';
import type { PlaybackTarget } from './playback-target';

/** A file that cannot be admitted for watch-once playback; the caller releases and tries another. */
export class WatchOnceRejectedError extends Error {}

/** clamd caps its size directives at 4 GB and streams at 2 GB; keep scans inside that limit. */
export const MAX_CLAMAV_SCAN_BYTES = 2_000_000_000;

export interface WatchOnceServiceOptions {
  mediaLoad: Pick<
    MediaLoadClientService,
    'getMediaFiles' | 'isFileComplete' | 'predownload' | 'releaseClaims' | 'removeStorageWithResult'
  >;
  audio: Pick<AudioPlaybackService, 'probeFresh'>;
  clamAv: Pick<ClamAvService, 'scan'>;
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
  private readonly clamAv: WatchOnceServiceOptions['clamAv'];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;
  private readonly maxReleaseRetries: number;
  /** Source -> claim owners between `claim` and a grant (or a rejected claim). */
  private readonly inFlight = new Map<number, Set<string>>();

  constructor(options: WatchOnceServiceOptions) {
    this.mediaLoad = options.mediaLoad;
    this.audio = options.audio;
    this.clamAv = options.clamAv;
    this.sleep =
      options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.intervalMs = options.intervalMs ?? 1_000;
    this.maxReleaseRetries = options.maxReleaseRetries ?? 30;
  }

  /** Claim the whole file before polling, so pieces beyond the warmup range keep downloading. */
  async claim(target: PlaybackTarget, ownerKey: string): Promise<void> {
    const claim: ClaimRequest = { kind: 'watched', ownerKey, ttlMs: null };
    await this.mediaLoad.predownload(target, claim);
    const owners = this.inFlight.get(target.source.id) ?? new Set<string>();
    owners.add(ownerKey);
    this.inFlight.set(target.source.id, owners);
  }

  /** Drop a non-expiring claim when the source was skipped without a scan verdict. */
  async releaseClaim(target: PlaybackTarget, ownerKey: string): Promise<void> {
    await this.mediaLoad.releaseClaims(target.source.id, ownerKey, 'watched');
    this.claimSettled(target, ownerKey);
  }

  /** Verification is over and a grant now holds the source; the in-flight flag can go. */
  claimSettled(target: PlaybackTarget, ownerKey: string): void {
    const owners = this.inFlight.get(target.source.id);
    if (!owners) return;
    owners.delete(ownerKey);
    if (!owners.size) this.inFlight.delete(target.source.id);
  }

  /** A claim is verifying this source; storage must not be reclaimed in that window. */
  hasInFlight(sourceId: number): boolean {
    return this.inFlight.has(sourceId);
  }

  /** A season pack shares one storage record across several video files; keep it intact. */
  async hasSiblingVideoFiles(sourceId: number): Promise<boolean> {
    const layout = await this.mediaLoad.getMediaFiles({
      source: { id: sourceId },
      filePath: '',
      matchKind: 'movie',
    } as PlaybackTarget);
    return layout.files.filter(file => isVideoFile(file.path)).length > 1;
  }

  /** Reject unless the file is a complete, probed video. */
  async verify(target: PlaybackTarget): Promise<void> {
    if (!isVideoFile(target.filePath))
      throw new WatchOnceRejectedError(`Not a video file: ${target.filePath}`);
    const layout = await this.mediaLoad.getMediaFiles(target);
    const file = layout.files.find(entry => entry.path === target.filePath);
    if (file && file.length > MAX_CLAMAV_SCAN_BYTES)
      throw new WatchOnceRejectedError(
        `File exceeds the antivirus scan limit of ${MAX_CLAMAV_SCAN_BYTES} bytes: ${target.filePath}`
      );
    const deadline = this.now() + this.timeoutMs;
    for (;;) {
      if (this.now() >= deadline) throw new WatchOnceRejectedError('File download timed out.');
      if (await this.mediaLoad.isFileComplete(target.source.id, target.filePath)) break;
      await this.sleep(this.intervalMs);
    }
    const probe = await this.audio.probeFresh(target);
    if (!probe.streams?.some(stream => stream.codec_type === 'video'))
      throw new WatchOnceRejectedError(`No video stream: ${target.filePath}`);
    if ((await this.clamAv.scan(target)) === 'found')
      throw new WatchOnceRejectedError(`Malware found in ${target.filePath}`);
  }

  /** Remove source storage once viewers stop streaming it, or give up with the last outcome. */
  async release(sourceId: number): Promise<StorageRemovalResult> {
    // ponytail: bounded wait — at most maxReleaseRetries sleeps (30 s at defaults), then return
    // the last result; add a stream-close notification if release ever must wait longer.
    for (let attempt = 0; ; attempt++) {
      const result = await this.mediaLoad.removeStorageWithResult(sourceId);
      if (result.status !== 'active_playback' || attempt >= this.maxReleaseRetries) return result;
      await this.sleep(this.intervalMs);
    }
  }
}
