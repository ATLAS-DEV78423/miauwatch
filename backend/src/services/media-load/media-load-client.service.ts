import { logger } from '@logger';
import { ContractError } from '@miauwatch/contract';
import {
  type ClaimKind,
  type ClaimRequest,
  type EncryptedStorageLayout,
  type HttpLink,
  type ImportedSource,
  mediaLoad,
  type MediaLoadError,
  type PiecesUpdate,
  type PlaybackHealth,
  type RemuxPlan,
  type RemuxPriority,
  type RemuxStatus,
  type SourceDescriptor,
  type StorageBitfield,
  type StorageInventory,
  type StorageRemovalResult,
  type StorageState,
  type SyncPriority,
  type SyncRequest,
  type SyncStatus,
  type TargetRef,
  type TransferBucket,
  type TransferSample,
  type VpnHour,
  type WarmupRangeProgress,
  type WarmupResult,
} from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';
import { ErrorWithStatus } from '@errors/error-with-status.error';
import type { ConfigurationService } from '@services/configuration/configuration.service';
import type { PlaybackTarget } from '@services/playback/playback-target';
import { RemoteService } from '@services/remote/remote-service';
import { isTorrentFile } from '@utils/torrent-file.util';

/** Contract codes that keep meaning the backend's `ErrorWithStatus` codes. */
const ENGINE_ERRORS = new Set<string>([
  'add_error',
  'add_torrent_timeout',
  'added_but_no_file',
  'greedy_download_failed',
  'invalid_torrent_metadata',
  'local_media_incomplete',
  'local_media_unavailable',
  'source_file_unavailable',
  'timeout',
  'torrent_closed',
  'torrent_not_ready',
  'unknown_source',
  'scrape_timeout',
  'scrape_unavailable',
  'invalid_hash',
  'source_link_expired',
  'source_changed',
] satisfies Array<MediaLoadError | 'invalid_hash' | 'scrape_timeout' | 'scrape_unavailable'>);

const toEngineError = (error: unknown): unknown =>
  error instanceof ContractError && ENGINE_ERRORS.has(error.code)
    ? new ErrorWithStatus(error.message, error.code)
    : error;

const isUnknownSource = (error: unknown) =>
  error instanceof ContractError && error.code === 'unknown_source';

/** What the service needs to fetch a source. */
export const sourceDescriptor = (source: ContentSource): SourceDescriptor => ({
  id: source.id,
  hash: source.hash,
  magnetLink: source.magnetLink,
  size: Number(source.size) || 0,
  ...(source.file?.length ? { file: Buffer.from(source.file).toString('base64') } : {}),
  ...(source.transport === 'http'
    ? { transport: 'http' as const, filename: source.filename ?? undefined }
    : {}),
});

const isExpiredLink = (error: unknown) =>
  error instanceof ContractError && error.code === 'source_link_expired';

/** Fetches an http source's current link (from the sources service). */
/**
 * An http source's link: `renew` when one was already handed over, so the service lost or was
 * refused it, and the stored link (the one it had) would be refused again.
 */
export type LinkResolver = (source: ContentSource, renew: boolean) => Promise<HttpLink>;
/** Sources a link was handed over for, remembered for this many sources. */
const MAX_LINKED_SOURCES = 1000;

/** Hands the backend's recorded storage to the service; see `setStorageHandoff`. */
export type StorageHandoff = (client: MediaLoadClientService) => Promise<void>;

/** The same legacy data cannot be sent again until the operator addresses the reported issue. */
export class StorageHandoffBlockedError extends Error {}

const HANDOFF_RETRY_MS = 30_000;
/**
 * How long a direct link's file table may take: an HLS stream's is learned by sizing each of its
 * segments, thousands of requests for a long episode with its audio languages (20 s is common).
 */
const HTTP_LAYOUT_TIMEOUT_MS = 90_000;

/** The contract minor whose `removeStorage` honours its conditions. */
const MIN_GUARDED_REMOVAL = 4;
/** The contract minor that builds `RemuxPlan.synced`; an older one ignores the field. */
const MIN_SYNCED_REMUX = 6;

const targetRef = (target: PlaybackTarget): TargetRef => ({
  sourceId: target.source.id,
  filePath: target.filePath,
  matchKind: target.matchKind,
  ...(target.durationSeconds !== undefined ? { durationSeconds: target.durationSeconds } : {}),
});

/**
 * The torrent engine in the media-load service: downloads, claims, encrypted storage, verified
 * byte ranges and tracker scrapes. Methods keep the names the backend's callers used when the
 * engine ran in process; failures reject with `ErrorWithStatus` carrying the engine's code, and
 * with `ServiceNotConfiguredError` while the service is not ready.
 *
 * Sources are named by id: each one's descriptor (hash, magnet, `.torrent` file) is sent once,
 * and again when the service reports it does not know the source.
 */
export class MediaLoadClientService extends RemoteService<typeof mediaLoad> {
  /** Sources the service has a descriptor for, and whether that descriptor had the file. */
  private readonly described = new Map<number, boolean>();
  /** Sources with an open stream, mirrored from the service for synchronous checks. */
  private activePlayback = new Set<number>();

  constructor(private readonly config: ConfigurationService) {
    super(config, {
      serviceName: 'MEDIA_LOAD',
      urlKey: 'MEDIA_LOAD_SERVICE_URL',
      timeoutKey: 'MEDIA_LOAD_SERVICE_TIMEOUT_MS',
      contract: mediaLoad,
    });
    this.client.playbackChanged.on(({ activeSourceIds }) => this.setPlayback(activeSourceIds), {
      onResync: () => void this.resyncPlayback(),
    });
    // A service that is gone has no open streams.
    this.subscribeStatus(status => {
      if (status.status !== 'ready') this.setPlayback([]);
    });
  }

  /** The service encrypts media and its records with the backend's key; it needs it first. */
  protected override async beforeConfigure(): Promise<void> {
    await this.client.attach({
      securityKey: this.config.getOrThrow('SOURCE_SECURITY_KEY'),
    });
  }

  private linkResolver: LinkResolver | null = null;
  /** Sources a link was handed to the service for (oldest first). */
  private linked = new Set<number>();

  /** How an http source's link is fetched when the service has none or its host refused it. */
  setLinkResolver(resolver: LinkResolver): void {
    this.linkResolver = resolver;
  }

  /** Fetches an http source's current link and hands it to the service. */
  private async sendLink(source: ContentSource, renew: boolean): Promise<void> {
    if (!this.linkResolver)
      throw new ErrorWithStatus('No link resolver for http sources', 'source_link_expired');
    const link = await this.linkResolver(source, renew);
    // The service may forget the source while the link is resolved: describe it again then.
    await this.withDescribed(source, () => this.client.putLink({ sourceId: source.id, link }));
    this.linked.delete(source.id);
    this.linked.add(source.id);
    if (this.linked.size > MAX_LINKED_SOURCES)
      this.linked.delete(this.linked.values().next().value!);
  }

  private handoff: StorageHandoff | null = null;
  private handoffRun: Promise<void> | null = null;
  private handoffRetry: ReturnType<typeof setTimeout> | null = null;
  private handoffQueued = false;
  private stopped = false;
  /** A configuration was accepted (each reconnection delivers it, and runs the handoff, again). */
  private configured = false;

  /**
   * The service reports ready only once the storage the backend recorded is imported. The
   * handoff runs after each accepted configuration (and at once if one already was), and again
   * every 30 seconds while it fails.
   */
  setStorageHandoff(handoff: StorageHandoff): void {
    this.handoff = handoff;
    if (this.configured) this.runHandoff();
  }

  protected override async afterConfigure(): Promise<void> {
    this.configured = true;
    // A (re)connected service keeps links in memory only: a restarted one has none of them.
    this.linked.clear();
    this.runHandoff();
  }

  private runHandoff(): void {
    if (this.stopped || !this.handoff) return;
    if (this.handoffRun) {
      this.handoffQueued = true;
      return;
    }
    if (this.handoffRetry) clearTimeout(this.handoffRetry);
    this.handoffRetry = null;
    const handoff = this.handoff;
    this.handoffRun = Promise.resolve()
      .then(() => {
        if (!this.stopped) return handoff(this);
      })
      .catch(error => {
        if (this.stopped) return;
        if (error instanceof StorageHandoffBlockedError) {
          logger.error('MediaLoad', error.message);
          return;
        }
        if (this.handoffQueued) return;
        logger.warn('MediaLoad', 'Storage handoff failed; retrying in 30 seconds', error);
        this.handoffRetry = setTimeout(() => this.runHandoff(), HANDOFF_RETRY_MS);
        this.handoffRetry.unref?.();
      })
      .finally(() => {
        this.handoffRun = null;
        if (this.handoffQueued) {
          this.handoffQueued = false;
          this.runHandoff();
        }
      });
  }

  /** Whether to send records, retry adoption, or leave the completed import alone. */
  importStatus(): Promise<{ imported: boolean; sealed?: boolean }> {
    return this.client.importStatus();
  }

  importStorage(items: ImportedSource[]): Promise<{ imported: number; skipped: number }> {
    return this.client.importStorage({ items });
  }

  async completeImport(): Promise<number> {
    return (await this.client.completeImport()).imported;
  }

  override stop(): void {
    this.stopped = true;
    this.handoffQueued = false;
    if (this.handoffRetry) clearTimeout(this.handoffRetry);
    this.handoffRetry = null;
    super.stop();
  }

  private setPlayback(activeSourceIds: number[]): void {
    this.activePlayback = new Set(activeSourceIds);
  }

  private async resyncPlayback(): Promise<void> {
    try {
      this.setPlayback((await this.client.playbackActivity()).activeSourceIds);
    } catch (error) {
      logger.debug('MediaLoad', 'Could not read the open streams', error);
    }
  }

  private async describe(source: ContentSource, force = false): Promise<void> {
    const hasFile = Boolean(source.file?.length);
    const known = this.described.get(source.id);
    if (!force && known !== undefined && (known || !hasFile)) return;
    await this.client.putSource({ source: sourceDescriptor(source) });
    this.described.set(source.id, hasFile || (!force && Boolean(known)));
  }

  /**
   * Run a call that names `source`, describing it first (and again if the service forgot it). An
   * HTTP source may need both its stored link and, if already expired, one provider renewal.
   */
  private async withSource<T>(source: ContentSource, run: () => Promise<T>): Promise<T> {
    let nextLink: 'renew' | 'stored' | undefined = this.linked.has(source.id) ? 'renew' : 'stored';
    // An http source the service has no link for gets its stored one first. A call that is
    // served from stored bytes doesn't fail without it, but the download it starts in the
    // background would, with nobody to hand it a link, and stop where the stored bytes end.
    if (source.transport === 'http' && nextLink === 'stored') {
      try {
        await this.describe(source);
        await this.sendLink(source, false);
        nextLink = 'renew';
      } catch (error) {
        logger.debug('MediaLoad', `No link for http source ${source.id} yet`, error);
      }
    }
    try {
      for (;;) {
        try {
          return await this.withDescribed(source, run);
        } catch (error) {
          if (source.transport !== 'http' || !nextLink || !isExpiredLink(error)) throw error;
          await this.sendLink(source, nextLink === 'renew');
          nextLink = nextLink === 'stored' ? 'renew' : undefined;
        }
      }
    } catch (error) {
      throw toEngineError(error);
    }
  }

  private async withDescribed<T>(source: ContentSource, run: () => Promise<T>): Promise<T> {
    try {
      await this.describe(source);
      return await run();
    } catch (error) {
      if (!isUnknownSource(error)) throw error;
      await this.describe(source, true);
      return await run();
    }
  }

  private async engine<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw toEngineError(error);
    }
  }

  /* ---------- tracker scrapes ---------- */

  /**
   * Seeders (`broadcasters`) and leechers (`watchers`) for an info hash, from the configured
   * trackers and `trackers` (the source's own). When no tracker reports anyone, the peers the DHT
   * found count as seeders: the DHT can't tell them apart, and what ranks a source is whether
   * anyone shares it. Scrape failures reject with `ErrorWithStatus` carrying the contract code
   * (`scrape_timeout`, `scrape_unavailable`, `invalid_hash`).
   */
  async swarmStats(
    hash: string,
    trackers: string[] = []
  ): Promise<{ broadcasters: number; watchers: number }> {
    const { complete, incomplete, dhtPeers } = await this.engine(() =>
      this.client.swarmStats({ hash, ...(trackers.length ? { trackers } : {}) })
    );
    if (!complete && !incomplete && dhtPeers) return { broadcasters: dhtPeers, watchers: 0 };
    return { broadcasters: complete || 0, watchers: incomplete || 0 };
  }

  /* ---------- downloads ---------- */

  /** A source's `.torrent` file, fetched from the swarm. */
  async getSourceMetadataFile(link: string, hash: string, timeout: number): Promise<Buffer> {
    const { file } = await this.engine(() =>
      this.client.sourceMetadataFile({ link, hash, timeoutMs: timeout })
    );
    const bytes = Buffer.from(file, 'base64');
    if (!isTorrentFile(bytes))
      throw new ErrorWithStatus('Media load sent no valid torrent file', 'invalid_torrent_file');
    return bytes;
  }

  predownload(target: PlaybackTarget, claim: ClaimRequest): Promise<boolean> {
    return this.withSource(target.source, () =>
      this.client.predownload({ target: targetRef(target), claim })
    );
  }

  isFileComplete(sourceId: number, filePath: string): Promise<boolean> {
    return this.engine(() => this.client.isFileComplete({ sourceId, filePath }));
  }

  resolveLayout(source: ContentSource): Promise<EncryptedStorageLayout> {
    return this.withSource(source, () =>
      this.client.resolveLayout(
        { sourceId: source.id },
        source.transport === 'http' ? { timeoutMs: HTTP_LAYOUT_TIMEOUT_MS } : undefined
      )
    );
  }

  getMediaFiles(target: PlaybackTarget): Promise<EncryptedStorageLayout> {
    return this.withSource(target.source, () =>
      this.client.mediaFiles({ target: targetRef(target) })
    );
  }

  prepareSubtitleFiles(target: PlaybackTarget, paths: string[]): Promise<void> {
    return this.withSource(target.source, () =>
      this.client.prepareSubtitleFiles({ target: targetRef(target), paths })
    );
  }

  getPlaybackHealth(
    sourceId: number,
    filePath?: string,
    includeTransfer = false
  ): Promise<PlaybackHealth | null> {
    return this.engine(() =>
      this.client.playbackHealth({
        sourceId,
        ...(includeTransfer ? { includeTransfer } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
      })
    );
  }

  releaseClaims(sourceId: number, ownerKey: string, kind?: ClaimKind): Promise<void> {
    return this.engine(() =>
      this.client.releaseClaims({ sourceId, ownerKey, ...(kind ? { kind } : {}) })
    );
  }

  /* ---------- warmup ---------- */

  /** How much of a video a warmup fetches before it is ready (`PRELOAD_WARM_TARGET`). */
  getWarmupTargetBytes(): number {
    return Number(this.config.getOrThrow('PRELOAD_WARM_TARGET'));
  }

  warmSource(
    target: PlaybackTarget,
    targetBytes: number,
    leaseKey: string,
    startFraction?: number
  ): Promise<WarmupResult> {
    return this.withSource(target.source, () =>
      this.client.warmSource({
        target: targetRef(target),
        targetBytes,
        leaseKey,
        ...(startFraction !== undefined ? { startFraction } : {}),
      })
    );
  }

  pauseSource(sourceId: number): Promise<boolean> {
    return this.engine(() => this.client.pauseSource({ sourceId }));
  }

  promoteSource(target: PlaybackTarget, ownerKey: string): Promise<boolean> {
    return this.withSource(target.source, () =>
      this.client.promoteSource({ target: targetRef(target), ownerKey })
    );
  }

  isRangeVerified(
    sourceId: number,
    filePath: string,
    firstPiece: number,
    lastPiece: number
  ): Promise<boolean> {
    return this.engine(() =>
      this.client.isRangeVerified({ sourceId, filePath, firstPiece, lastPiece })
    );
  }

  getRangeProgress(
    sourceId: number,
    filePath: string,
    firstPiece: number,
    lastPiece: number
  ): Promise<WarmupRangeProgress> {
    return this.engine(() =>
      this.client.rangeProgress({ sourceId, filePath, firstPiece, lastPiece })
    );
  }

  hasActivePlayback(): boolean {
    return this.activePlayback.size > 0;
  }

  isPlaybackActive(sourceId: number): boolean {
    return this.activePlayback.has(sourceId);
  }

  /* ---------- storage ---------- */

  /** Download state of the stored sources among `sourceIds`; others are omitted. */
  getStorageStates(sourceIds: number[]): Promise<StorageState[]> {
    if (!sourceIds.length) return Promise.resolve([]);
    return this.engine(() => this.client.storageStates({ sourceIds }));
  }

  async getStorageState(sourceId: number): Promise<StorageState | null> {
    return (await this.getStorageStates([sourceId]))[0] ?? null;
  }

  /**
   * Whether streaming each item's file (`bytes`, its length in the torrent) could be admitted once
   * evictable storage is freed. `path` (the file in the torrent) lets a source already stored
   * count only what it holds of that file as allocated. Null when the engine cannot say (unreachable, or an older
   * media-load): callers then try the source as before, and admission still decides.
   */
  async playbackFits(
    items: Array<{ sourceId: number; bytes: number; path?: string }>
  ): Promise<boolean[] | null> {
    if (!items.length) return [];
    try {
      return await this.engine(() => this.client.playbackFits({ items }));
    } catch (error) {
      logger.debug('MediaLoadClient', 'Could not check storage room for playback', error);
      return null;
    }
  }

  getInventory(): Promise<StorageInventory> {
    return this.engine(() => this.client.storageInventory());
  }

  /** A source's 5-second transfer samples of the last day after `since` (epoch ms). */
  getTransferHistory(sourceId: number, since: number): Promise<TransferSample[]> {
    return this.engine(() => this.client.transferHistory({ sourceId, since }));
  }

  /** Every source's transfer in 5-minute buckets after `since` (rejects `unsupported` before 1.5). */
  getTransferBuckets(since: number): Promise<TransferBucket[]> {
    return this.engine(() => this.client.transferBuckets({ since }));
  }

  /** The VPN connection by hour after `since` (rejects `unsupported` before 1.5). */
  getVpnHistory(since: number): Promise<VpnHour[]> {
    return this.engine(() => this.client.vpnHistory({ since }));
  }

  /**
   * Remove a source's storage; with `allowClaims`, only while its live claims are of those kinds;
   * with `unusedSince` (an ISO date), only when it was not used after it; with `unclaimedSince`
   * (an ISO date), only when it was not created or claimed (new or renewed) after it.
   */
  removeStorageWithResult(
    sourceId: number,
    conditions: { allowClaims?: ClaimKind[]; unusedSince?: string; unclaimedSince?: string } = {}
  ): Promise<StorageRemovalResult> {
    // A media-load before 1.4 ignores the conditions and would remove the storage regardless.
    const guarded = Object.values(conditions).some(value => value !== undefined);
    if (guarded && (this.peerMinor() ?? MIN_GUARDED_REMOVAL) < MIN_GUARDED_REMOVAL)
      return Promise.reject(
        new ContractError('unsupported', 'Conditional removal needs media-load 1.4')
      );
    return this.engine(() => this.client.removeStorage({ sourceId, ...conditions }));
  }

  /**
   * Hear verified-piece changes of every source; `onResync` runs after a gap in which updates
   * were lost. Returns the unsubscribe function.
   */
  onPieces(listener: (update: PiecesUpdate) => void, onResync: () => void): () => void {
    return this.client.piecesChanged.on(listener, { onResync });
  }

  /** The verified pieces of stored sources (rejects with `unsupported` on a 1.0 service). */
  getStorageBitfields(sourceIds: number[]): Promise<StorageBitfield[]> {
    return this.engine(() => this.client.storageBitfields({ sourceIds }));
  }

  /** Hear each source whose file list becomes known; returns the unsubscribe function. */
  onLayout(listener: (sourceId: number, layout: EncryptedStorageLayout) => void): () => void {
    return this.client.layoutKnown.on(({ sourceId, layout }) => listener(sourceId, layout));
  }

  /* ---------- TV remuxes (reject with `unsupported` on a service before 1.2) ---------- */

  /** Queue a TV remux of a stored file, or raise the priority of the one queued or running. */
  requestRemux(
    target: PlaybackTarget,
    plan: RemuxPlan,
    priority: RemuxPriority
  ): Promise<RemuxStatus> {
    return this.withSource(target.source, () =>
      this.client.requestRemux({
        target: targetRef(target),
        plan:
          (this.peerMinor() ?? 0) >= 7
            ? plan
            : { ...plan, subtitles: plan.subtitles.filter(track => track.source?.kind !== 'file') },
        priority,
      })
    );
  }

  /** A file's remux, or null when none was requested. */
  getRemuxStatus(sourceId: number, filePath: string): Promise<RemuxStatus | null> {
    return this.engine(() => this.client.remuxStatus({ sourceId, filePath }));
  }

  /**
   * Hear remuxes progress, finish or fail; `onResync` runs after a gap in which updates were
   * lost. Returns the unsubscribe function.
   */
  onRemuxChanged(listener: (status: RemuxStatus) => void, onResync?: () => void): () => void {
    return this.client.remuxChanged.on(listener, { onResync });
  }

  /* ---------- sync measurements (reject with `unsupported` on a service before 1.6) ---------- */

  /** Whether the connected media-load builds synced tracks into remuxes (1.6); false offline. */
  supportsSyncedRemux(): boolean {
    return (this.peerMinor() ?? 0) >= MIN_SYNCED_REMUX;
  }

  /**
   * Queue a measurement of where `a`'s audio is in `b`'s, or raise the priority of the queued
   * one. Both sources are made known to the service first, as for any read.
   */
  requestSync(
    a: ContentSource,
    b: ContentSource,
    request: SyncRequest,
    priority: SyncPriority
  ): Promise<SyncStatus> {
    return this.withSource(a, () =>
      this.withSource(b, () => this.client.requestSync({ request, priority }))
    );
  }

  /** A measurement by key, or null when the service doesn't know it (never asked, or restarted). */
  getSyncStatus(key: string): Promise<SyncStatus | null> {
    return this.engine(() => this.client.syncStatus({ key }));
  }

  /**
   * Hear measurements start, finish or fail; `onResync` runs after a gap in which updates were
   * lost. Returns the unsubscribe function.
   */
  onSyncChanged(listener: (status: SyncStatus) => void, onResync?: () => void): () => void {
    return this.client.syncChanged.on(listener, { onResync });
  }

  /* ---------- bytes ---------- */

  /**
   * Verified bytes of a target, honouring `Range`, straight from the service. Playback reads
   * claim the file and count as an open stream; speculative reads (probes) do neither. The
   * response may be returned as-is: a fetched response's headers are read-only, and Hono copies
   * the context's headers (CORS) onto a returned response, so the body is handed over in a
   * response with its own headers.
   */
  async streamFile(
    target: PlaybackTarget,
    rangeHeader?: string,
    speculative = false
  ): Promise<Response> {
    const response = await this.withSource(target.source, () =>
      this.client.read.open(
        { target: targetRef(target), ...(speculative ? { speculative } : {}) },
        { headers: rangeHeader ? { range: rangeHeader } : {} }
      )
    );
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
  }

  /** A file of a remux (the playlist, a segment or a subtitle sidecar), honouring `Range`. */
  async readRemux(
    target: PlaybackTarget,
    name: string,
    rangeHeader?: string,
    grantExpiresAt?: number
  ): Promise<Response> {
    const response = await this.engine(() =>
      this.client.readRemux.open(
        { sourceId: target.source.id, filePath: target.filePath, name, grantExpiresAt },
        { headers: rangeHeader ? { range: rangeHeader } : {} }
      )
    );
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
  }
}
