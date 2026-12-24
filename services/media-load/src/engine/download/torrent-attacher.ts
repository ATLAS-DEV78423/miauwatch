import type { HttpLink } from '@miauwatch/service-contracts';
import { resolveHost } from '@miauwatch/vpn-guard';
import MemoryChunkStore from 'memory-chunk-store';
import parseTorrent from 'parse-torrent';
import type { Torrent, TorrentOptions, WebTorrentOptions } from 'webtorrent';
import WebTorrent from 'webtorrent';

import EncryptedChunkStore, {
  type EncryptedStorageOptions,
} from '../../chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
import { ErrorWithStatus } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { type ContentSource, isHttpSource, type Storage } from '../../storage/types';
import { BlockRescuer } from '../block-rescuer';
import { DialPacer } from '../dial-pacer';
import { getIpSet, getTrackers, normalizeMagnetLink } from '../download.utils';
import type { EngineConfig } from '../engine-config';
import { fenceTorrent, unfenceTorrent } from '../network-fence';
import { TorrentDiagnostics } from '../torrent-diagnostics';
import { TORRENT_STORE_CACHE_SLOTS, VPN_REQUIRED_MESSAGE } from './constants';
import { HlsReader } from './hls-source';
import { HttpTorrent, type HttpTorrentOptions } from './http-torrent';
import { storeEncryptionOptions } from './layout';
import type { Download } from './types';

/** Peers kept from a metadata lookup for the start that follows it. */
const REMEMBERED_PEERS = 50;
const REMEMBERED_LOOKUPS = 100;

export interface TorrentAttacherOptions {
  /** DHT bootstrap nodes (`ip:port`); see `resolveDhtBootstrap`. Default: the DHT's own. */
  dhtBootstrap?: string[];
  networkAllowed: boolean;
  /** Stream counts reported with the client diagnostics. */
  streamStats: () => { activeStreams: number; activeSources: number };
  /** A torrent could not be fenced and was removed; seeding must be restored later. */
  onFenceFailure: () => void;
  /** Http requests, for tests: fetch, DNS and whether private addresses are allowed. */
  http?: Pick<HttpTorrentOptions, 'allowInternal' | 'fetch' | 'resolve'>;
}

/** `promise`, or a `timeout` error once `ms` have passed (the work itself goes on). */
function withinTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ErrorWithStatus(`Timeout after ${ms} ms while adding file`, 'timeout')),
      ms
    );
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** What an attach needs of a source; http sources also need their id, transport, name and size. */
export type AttachSource = Pick<ContentSource, 'file' | 'hash' | 'magnetLink'> &
  Partial<Pick<ContentSource, 'filename' | 'id' | 'size' | 'transport'>>;

/**
 * The WebTorrent client and how torrents get onto it: trackers, the network kill switch, adding
 * a torrent with an encrypted store (one add per info hash at a time), and metadata lookups.
 */
export class TorrentAttacher {
  readonly client: WebTorrent;
  /** Torrent adds in flight, by lower-case info hash; a second start joins the first. */
  private readonly torrentStartPromises = new Map<string, Promise<Download>>();
  /** The highest priority asked of each start in flight, raised by callers that join it. */
  private readonly torrentStartPriorities = new Map<string, number>();
  /**
   * Metadata lookups in flight, by lower-case info hash. Their torrent sits on the client with
   * an in-memory store until the metadata arrives, then is removed (its file list emptied), so
   * an add for the same hash waits for the lookup instead of adopting that torrent.
   */
  private readonly metadataLookups = new Map<string, Promise<Buffer>>();
  /** Peers a metadata lookup reached, by lower-case info hash: the torrent's start tries them first. */
  private readonly metadataPeers = new Map<string, string[]>();
  private bestTrackers: string[] = [];
  private readonly staticTrackers: string[];
  private readonly bestTrackersDownloadUrl: string;
  private readonly blacklistedTrackersDownloadUrl: string;
  /** Whether torrents may reach trackers and peers; see `setNetworkAllowed`. */
  private networkAllowed: boolean;
  private readonly onFenceFailure: () => void;
  /** Attached http sources, by key; they stand in for torrents everywhere but the client. */
  private readonly httpTorrents = new Map<string, HttpTorrent>();
  /** The current link of each http source, by source id; memory only, never stored. */
  private readonly links = new Map<number, HttpLink>();
  private readonly httpOptions: TorrentAttacherOptions['http'];
  /** Reads HLS links for every http source, keeping the layouts it learned. */
  private readonly hlsReader: HlsReader;

  constructor(
    private readonly config: EngineConfig,
    { dhtBootstrap, networkAllowed, streamStats, onFenceFailure, http }: TorrentAttacherOptions
  ) {
    this.networkAllowed = networkAllowed;
    this.onFenceFailure = onFenceFailure;
    this.httpOptions = http;
    this.hlsReader = new HlsReader({
      fetch: http?.fetch ?? ((url, init) => fetch(url, init as RequestInit)),
      resolve: http?.resolve ?? resolveHost,
      allowInternal: http?.allowInternal,
    });
    this.staticTrackers = config.getOrThrow('STATIC_TRACKERS');
    this.bestTrackers = [...new Set([...this.staticTrackers])];
    this.bestTrackersDownloadUrl = config.getOrThrow('BEST_TRACKERS_DOWNLOAD_URL');
    this.blacklistedTrackersDownloadUrl = config.getOrThrow('BLACKLISTED_TRACKERS_DOWNLOAD_URL');
    const options: WebTorrentOptions = {
      maxConns: config.getOrThrow('CONTENT_CONNECTION_LIMIT'),
      connectionBudget: config.getOrThrow('CONTENT_CONNECTION_BUDGET'),
      downloadLimit: Number(config.getOrThrow('CONTENT_DOWNLOAD_LIMIT')),
      uploadLimit: Number(config.getOrThrow('CONTENT_UPLOAD_LIMIT')),
      // blocklist: [this.blacklistedTrackersDownloadUrl],
    };
    if (config.getOrThrow('DISABLE_DISCOVERY') || !this.torrentsAllowed) {
      // No DHT node at all when torrents are off: http-only means zero torrent traffic.
      options.dht = false;
    } else if (dhtBootstrap?.length) {
      options.dht = { bootstrap: dhtBootstrap };
    }
    // Bun panics inside utp-native's libuv timers (x64 and macOS prebuilds; arm64 has none), so
    // uTP stays off under Bun; TCP and WebRTC peers remain. See plan/utp-dgram.
    if ('Bun' in globalThis) options.utp = false;
    this.client = new WebTorrent(options);
    const pacer = new DialPacer();
    const rescuer = new BlockRescuer();
    this.client.on('add', torrent => {
      pacer.pace(torrent);
      rescuer.watch(torrent);
    });
    new TorrentDiagnostics(this.client, () => ({
      ...streamStats(),
      pendingTorrentStarts: this.torrentStartPromises.size,
    }));
    this.client.on('error', (error: Error) => {
      logger.error('DownloadService', 'Error:', error.message, error);
    });
    // A torrent whose add began before the network was blocked is fenced once it is ready;
    // one added after torrents were turned off is fenced and taken off the client at once.
    this.client.on('torrent', (torrent: Torrent) => {
      if (!this.torrentsAllowed) {
        this.safeFence(torrent, true);
        void Promise.resolve(this.client.remove(torrent, { destroyStore: false })).catch(
          () => undefined
        );
        return;
      }
      if (!this.networkAllowed) this.safeFence(torrent, true);
    });
  }

  get isNetworkAllowed(): boolean {
    return this.networkAllowed;
  }

  /** Whether torrents may move bytes at all (false in http-only mode); see `TORRENTS_ALLOWED`. */
  get torrentsAllowed(): boolean {
    return this.config.getOrThrow('TORRENTS_ALLOWED') !== false;
  }

  /** The attached torrent (or http source) stored at `location`, if any. */
  torrentAt(location: string | undefined): Download | undefined {
    return this.all().find(item => item.path === location);
  }

  /** All active transports share the same engine contract. */
  all(): Download[] {
    return [...this.client.torrents, ...this.httpTorrents.values()];
  }

  /** The attached download with this hash (info hash or http key), if any. */
  get(hash: string): Download | undefined {
    const key = hash.toLowerCase();
    return this.all().find(item => item.infoHash?.toLowerCase() === key);
  }

  /** Detaches a download; `destroyStore` also deletes its stored data. */
  async remove(torrent: Download, opts: { destroyStore: boolean }): Promise<void> {
    if (torrent instanceof HttpTorrent) {
      await new Promise<void>((resolve, reject) =>
        torrent.destroy(opts, error => (error ? reject(error) : resolve()))
      );
      return;
    }
    const attached = this.client.torrents.find(item => item === torrent);
    if (attached) await this.client.remove(attached, opts);
  }

  /** Stop all requests, including pending probes, before waiting for any store to close. */
  async stopHttpDownloads(): Promise<void> {
    await Promise.all(
      [...this.httpTorrents.values()].map(download =>
        this.remove(download, { destroyStore: false })
      )
    );
  }

  /** Records an http source's current link, and lets a download waiting on it go on. */
  putLink(sourceId: number, link: HttpLink): void {
    this.links.set(sourceId, link);
  }

  /** Whether a torrent add for this info hash is still in flight. */
  isStarting(infoHash: string): boolean {
    return this.torrentStartPromises.has(infoHash.toLowerCase());
  }

  /**
   * Fence or unfence every torrent. Blocked: they stop reaching trackers and peers, and nothing
   * new is added. Allowed: they reconnect.
   */
  setNetworkAllowed(allowed: boolean): void {
    this.networkAllowed = allowed;
    for (const torrent of this.client.torrents) this.safeFence(torrent, !allowed);
    // Http requests leave through the same egress: they stop and start with the torrents, and so
    // do the HLS layouts being learned, which no single download owns.
    for (const torrent of this.httpTorrents.values())
      if (allowed) torrent.resume();
      else torrent.pause();
    if (!allowed) this.hlsReader.stop();
    if (allowed)
      logger.info('DownloadService', 'Connection is protected: torrents are reconnected');
    else logger.warn('DownloadService', 'Connection is not protected: torrents are disconnected');
  }

  /**
   * One torrent failing must not leave the others connected (or disconnected). A torrent that
   * cannot be fenced fails closed: it is removed (its stored files stay) and restored once the
   * network is allowed again.
   */
  private safeFence(torrent: Torrent, fence: boolean): void {
    try {
      if (fence) fenceTorrent(torrent);
      else unfenceTorrent(torrent);
    } catch (error) {
      logger.error('DownloadService', `Could not ${fence ? 'fence' : 'unfence'} torrent`, error);
      if (!fence) return;
      // Completed downloads come back with the restore pass; others with the next request.
      this.onFenceFailure();
      void Promise.resolve()
        .then(() => this.client.remove(torrent, { destroyStore: false }))
        .catch(removeError => {
          logger.error('DownloadService', 'Could not remove an unfenced torrent', removeError);
          // Last resort: close its connections directly, keeping its files.
          try {
            if (!torrent.destroyed) torrent.destroy({ destroyStore: false });
          } catch (destroyError) {
            logger.error('DownloadService', 'Could not destroy an unfenced torrent', destroyError);
          }
        });
    }
  }

  assertNetworkAllowed(): void {
    if (!this.networkAllowed) throw new ErrorWithStatus(VPN_REQUIRED_MESSAGE, 'vpn_required');
  }

  /** Torrents are off (http-only mode): nothing torrent-shaped may be attached or fetched. */
  assertTorrentsAllowed(): void {
    if (!this.torrentsAllowed)
      throw new ErrorWithStatus('Torrents are off (http-only mode)', 'torrent_closed');
  }

  /** Fence every real torrent (http sources are untouched): trackers and peers stop now. */
  fenceTorrents(): void {
    for (const torrent of this.client.torrents) this.safeFence(torrent, true);
  }

  async loadTrackers(): Promise<void> {
    const [bestTrackers, blacklistedTrackers] = await Promise.all([
      getTrackers(this.bestTrackersDownloadUrl),
      getIpSet(this.blacklistedTrackersDownloadUrl),
    ]);

    if (bestTrackers.length) {
      this.bestTrackers = bestTrackers;
    }
    this.bestTrackers = [...new Set([...this.bestTrackers, ...this.staticTrackers])];

    if (blacklistedTrackers) {
      this.client.blocked = blacklistedTrackers;
    }
  }

  generateLink(hash: string, trackers: string[], name = ''): string {
    const allTrackers = [...new Set([...trackers, ...this.bestTrackers])].filter(Boolean);

    const params = new URLSearchParams();

    // Add each tracker as a separate 'tr' parameter for magnet URI compliance
    allTrackers.forEach(tracker => {
      params.append('tr', tracker);
    });

    if (name) {
      params.set('dn', name);
    }

    return `magnet:?xt=urn:btih:${hash}&${params.toString()}`;
  }

  /** `priority`: the start this lookup serves (a playback's); WebTorrent's default otherwise. */
  async getSourceMetadataFile(
    sourceLink: string,
    hash: string,
    timeout: number,
    priority?: number
  ): Promise<Buffer> {
    this.assertNetworkAllowed();
    this.assertTorrentsAllowed();
    const key = hash.toLowerCase();
    const inFlight = this.metadataLookups.get(key);
    // A caller joining keeps its own deadline; giving up leaves the lookup to the others.
    if (inFlight) return withinTimeout(inFlight, timeout);
    const lookup = this.lookUpSourceMetadataFile(sourceLink, hash, timeout, priority);
    this.metadataLookups.set(key, lookup);
    // Settles once the lookup's torrent is off the client (see `remove` below).
    const forget = () => {
      if (this.metadataLookups.get(key) === lookup) this.metadataLookups.delete(key);
    };
    lookup.then(forget, forget);
    return lookup;
  }

  private lookUpSourceMetadataFile(
    sourceLink: string,
    hash: string,
    timeout: number,
    priority?: number
  ): Promise<Buffer> {
    return new Promise((resolve, rejectRaw) => {
      let settled = false;
      let temporaryTorrent: Torrent | null = null;
      const onTemporaryError = () =>
        reject(new ErrorWithStatus(`Error adding file to client`, 'add_error'));
      const onTemporaryClose = () =>
        reject(new ErrorWithStatus(`Torrent was removed while adding file`, 'add_error'));
      const remove = async () => {
        if (!temporaryTorrent) return;
        temporaryTorrent.off('error', onTemporaryError);
        temporaryTorrent.off('close', onTemporaryClose);
        try {
          await this.client.remove(temporaryTorrent.infoHash, { destroyStore: true });
        } catch (error) {
          logger.debug('DownloadService', 'Failed to remove a metadata torrent', error);
        }
      };
      /** Stops waiting on a torrent another operation added (it is not ours to remove). */
      let stopWaitingOnExisting = () => {};
      const reject = (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        stopWaitingOnExisting();
        void remove().finally(() => rejectRaw(error));
      };
      const timeoutId = setTimeout(() => {
        reject(new ErrorWithStatus(`Timeout after ${timeout} ms while adding file`, 'timeout'));
      }, timeout);

      try {
        const onSourceMetadata = (sourceMetadata: Torrent) => {
          if (settled) return;
          if (!sourceMetadata.torrentFile) {
            return reject(new ErrorWithStatus(`File not found`, 'added_but_no_file'));
          }
          settled = true;
          clearTimeout(timeoutId);
          stopWaitingOnExisting();
          // WebTorrent gives a Uint8Array: as one, `toString('base64')` would list its bytes.
          const file = Buffer.from(sourceMetadata.torrentFile);
          if (temporaryTorrent) this.rememberPeers(hash.toLowerCase(), temporaryTorrent);
          void remove().finally(() => resolve(file));
        };
        const existingSourceFile = this.client.torrents.find(t => t.infoHash === hash);
        if (existingSourceFile) {
          if (existingSourceFile.torrentFile) {
            onSourceMetadata(existingSourceFile);
            return;
          }
          // Added by another operation and still fetching metadata: wait for it, within `timeout`.
          const onMetadata = () => onSourceMetadata(existingSourceFile);
          const onError = () =>
            reject(new ErrorWithStatus(`Error adding file to client`, 'add_error'));
          // Removed by its owner before its metadata arrived: it never will.
          const onClose = () =>
            reject(new ErrorWithStatus(`Torrent was removed while adding file`, 'add_error'));
          stopWaitingOnExisting = () => {
            existingSourceFile.off('metadata', onMetadata);
            existingSourceFile.off('error', onError);
            existingSourceFile.off('close', onClose);
          };
          existingSourceFile.once('metadata', onMetadata);
          existingSourceFile.once('error', onError);
          existingSourceFile.once('close', onClose);
          return;
        }
        temporaryTorrent = this.client.add(
          normalizeMagnetLink(sourceLink),
          {
            // Added to the magnet's own trackers, so a magnet without a working one still resolves.
            announce: this.bestTrackers,
            deselect: true,
            destroyStoreOnDestroy: true,
            skipVerify: true,
            store: MemoryChunkStore,
            ...(priority === undefined ? {} : { priority }),
          },
          torrent => {
            temporaryTorrent ??= torrent;
            onSourceMetadata(torrent);
          }
        );
        // Failing before its metadata arrives: settle now rather than at the timeout. Not when
        // the add already settled the lookup (a callback run at once): the torrent is going.
        if (!settled) {
          temporaryTorrent.once('error', onTemporaryError);
          temporaryTorrent.once('close', onTemporaryClose);
        }
      } catch (error: unknown) {
        logger.error('DownloadService', 'Error adding data source', error);
        reject(new ErrorWithStatus(`Error adding file to client`, 'add_error'));
      }
    });
  }

  /**
   * Keep the peers a lookup's torrent has, connected ones first. It is removed once it has the
   * metadata, and the torrent added in its place would have to find them all over again.
   */
  private rememberPeers(key: string, torrent: Torrent): void {
    const { _peers } = torrent as unknown as {
      _peers?: Map<string, { addr?: string; connected?: boolean; type?: string }>;
    };
    if (!_peers?.size) return;
    // A peer that connected to us did so from a port that doesn't take connections
    const peers = [..._peers.values()].filter(peer => peer.addr && peer.type === 'tcpOutgoing');
    peers.sort((left, right) => Number(!!right.connected) - Number(!!left.connected));
    this.metadataPeers.delete(key);
    this.metadataPeers.set(
      key,
      peers.slice(0, REMEMBERED_PEERS).map(peer => peer.addr!)
    );
    // Lookups that are never followed by a start
    if (this.metadataPeers.size > REMEMBERED_LOOKUPS)
      this.metadataPeers.delete(this.metadataPeers.keys().next().value!);
  }

  private reconnectPeers(key: string, torrent: Torrent): void {
    const peers = this.metadataPeers.get(key);
    if (!peers) return;
    this.metadataPeers.delete(key);
    const connect = () => {
      if (torrent.destroyed || !this.networkAllowed || !this.torrentsAllowed) return;
      for (const peer of peers) torrent.addPeer(peer);
    };
    // A torrent takes peers once its file is parsed
    if (torrent.infoHash) connect();
    else torrent.once('infoHash', connect);
  }

  /**
   * Add torrent with priority-specific configuration and encrypted chunk store
   */
  async addTorrent(
    source: AttachSource,
    storage: AttachedStorage,
    priority = 1,
    timeout: number = 30000
  ): Promise<Download> {
    if (isHttpSource(source)) return this.addHttpSource(source, storage, priority, timeout);
    this.assertTorrentsAllowed();
    let { file } = source;
    const { magnetLink, hash } = source;
    const { location } = storage;
    // A metadata lookup's torrent is on the client only until its metadata arrives: reused, it
    // would be removed under this start, its file list gone. Wait for it and use what it found.
    const lookup = this.metadataLookups.get(hash.toLowerCase());
    if (lookup) {
      // Awaited even with a file in hand: until it settles its torrent is still on the client.
      // Within this add's own timeout (the shared lookup goes on); its failure only means no file.
      const found = await withinTimeout(
        lookup.catch(() => undefined),
        timeout
      );
      file ??= found;
    }
    // A caller may join at a higher priority while this start is under way.
    const startPriority = () =>
      Math.max(priority, this.torrentStartPriorities.get(hash.toLowerCase()) ?? 0);
    // A fresh store with no torrent file: fetch the metadata first (in memory, no verification),
    // so `startupBitfield` can size an all-zero bitfield. Added from the magnet alone, WebTorrent
    // would hash every piece of the empty store after the metadata arrives, which for a large
    // torrent outlasts the add timeout, so the torrent never becomes ready.
    if (
      !file &&
      !storage.downloadedPieces?.length &&
      storage.verifiedBytes === 0 &&
      !this.client.torrents.some(t => t.infoHash?.toLowerCase() === hash.toLowerCase())
    ) {
      file = await this.getSourceMetadataFile(
        magnetLink ? normalizeMagnetLink(magnetLink) : hash,
        hash.toLowerCase(),
        timeout,
        startPriority()
      );
    }
    const downloadedPieces = await startupBitfield(file, storage);
    return new Promise((resolve, reject) => {
      try {
        // Also covers a torrent already in the client: it is fenced, so it would never progress.
        this.assertNetworkAllowed();
        const torrentOptions: TorrentOptions<EncryptedStorageOptions> = {
          path: location,
          deselect: true,
          store: EncryptedChunkStore,
          storeCacheSlots: TORRENT_STORE_CACHE_SLOTS,
          announce: this.bestTrackers,
          priority: startPriority(),
          storeOpts: {
            encryptionKey: this.config.getOrThrow('SOURCE_SECURITY_KEY'),
            ...storeEncryptionOptions(storage, hash),
            padFiles: this.config.getOrThrow('STORAGE_PAD_FILE_SIZES'),
          },
        };

        if (downloadedPieces) {
          torrentOptions.bitfield = downloadedPieces;
        }

        const existingTorrent = this.client.torrents.find(
          t => t.infoHash?.toLowerCase() === hash.toLowerCase()
        );
        if (existingTorrent) {
          void this.waitForTorrentReady(existingTorrent, timeout).then(resolve, reject);
          return;
        }

        // The ready callback, the error handler and the timeout race: the first one settles.
        let settled = false;
        let temporaryTorrent: Torrent | null = null;
        const settle = () => {
          if (settled) return false;
          settled = true;
          clearTimeout(timeoutId);
          temporaryTorrent?.off('error', onError);
          return true;
        };
        const timeoutId = setTimeout(() => {
          if (!settle()) return;
          // Without this the torrent would stay in the client, connected, after its caller failed.
          // The store is kept: it holds the data already downloaded to this location.
          reject(new ErrorWithStatus('Timeout adding download', 'add_torrent_timeout'));
          const added = temporaryTorrent;
          if (added && !added.destroyed) {
            void Promise.resolve()
              .then(() => this.client.remove(added, { destroyStore: false }))
              .catch(error => {
                logger.debug('DownloadService', 'Failed to remove a timed out torrent', error);
              });
          }
        }, timeout);

        const onError = (error: Error) => {
          // Torrent always gets destroyed on error, no need to listen further
          if (!settle()) return;
          if (
            'message' in error &&
            error.message.toLowerCase() === `cannot add duplicate torrent ${hash}`.toLowerCase()
          ) {
            // Search again, maybe some race condition happened
            const existingTorrent = this.client.torrents.find(
              t => t.infoHash?.toLowerCase() === hash.toLowerCase()
            );
            if (existingTorrent) {
              void this.waitForTorrentReady(existingTorrent, timeout).then(resolve, reject);
              return;
            }
          }
          logger.error('DownloadService', 'Error adding torrent:', error);
          reject(error);
        };

        try {
          temporaryTorrent = this.client.add(
            file || (magnetLink ? normalizeMagnetLink(magnetLink) : hash),
            torrentOptions,
            torrent => {
              if (settle()) resolve(torrent);
            }
          );
          temporaryTorrent.on('error', onError);
          this.reconnectPeers(hash.toLowerCase(), temporaryTorrent);
        } catch (error) {
          settle();
          // The only case I could find where it throws here is when the client is destroyed
          logger.error('DownloadService', 'Error adding torrent:', error);
          reject(error);
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Attaches an http source: checks its link and size, then opens its store at `location`.
   * @throws ErrorWithStatus `source_link_expired` when the host has not sent a working link.
   */
  private async addHttpSource(
    source: AttachSource,
    storage: AttachedStorage,
    priority: number,
    timeout: number
  ): Promise<Download> {
    // Torrent-only: an http source is never fetched, whoever asks (admission, a restore).
    if (this.config.get('HTTP_ALLOWED') === false)
      throw new ErrorWithStatus('Http sources are off (torrent-only mode)', 'torrent_closed');
    this.assertNetworkAllowed();
    const key = source.hash.toLowerCase();
    const existing = this.httpTorrents.get(key);
    if (existing && !existing.destroyed) return existing;
    const sourceId = source.id;
    if (sourceId === undefined) throw new Error('An http source is attached by its id');
    const encryption = {
      encryptionKey: this.config.getOrThrow('SOURCE_SECURITY_KEY'),
      ...storeEncryptionOptions(storage, source.hash),
      padFiles: this.config.getOrThrow('STORAGE_PAD_FILE_SIZES'),
    };
    const filename = source.filename || 'video';
    const torrent = new HttpTorrent({
      hash: key,
      filename,
      size: Number(source.size) || 0,
      path: storage.location,
      priority,
      bitfield: storage.downloadedPieces?.length ? storage.downloadedPieces : undefined,
      link: () => this.links.get(sourceId),
      // Only the refused link: one `putLink` sent since is newer, and stays.
      onLinkRefused: refused => {
        if (this.links.get(sourceId) === refused) this.links.delete(sourceId);
      },
      openStore: (pieceLength, length, files) =>
        new EncryptedChunkStore(pieceLength, {
          path: storage.location,
          files,
          length,
          ...encryption,
        }),
      storedFiles: storage.encryptedLayout?.files,
      hls: this.hlsReader,
      ...this.httpOptions,
    });
    torrent.once('close', () => {
      if (this.httpTorrents.get(key) === torrent) this.httpTorrents.delete(key);
    });
    this.httpTorrents.set(key, torrent);
    try {
      await torrent.attach(AbortSignal.timeout(timeout));
    } catch (error) {
      torrent.destroy({ destroyStore: false });
      // The same code as a torrent that takes too long to add.
      if (error instanceof DOMException && error.name === 'TimeoutError')
        throw new ErrorWithStatus('Timeout adding download', 'add_torrent_timeout');
      throw error;
    }
    if (!this.networkAllowed) torrent.pause();
    return torrent;
  }

  /** Add a torrent, or join the add already in flight for its info hash. */
  async addTorrentWithLock(
    source: AttachSource,
    storage: AttachedStorage,
    priority = 1
  ): Promise<Download> {
    const key = source.hash.toLowerCase();
    const inFlight = this.torrentStartPromises.get(key);
    if (inFlight) {
      // A playback joining a background start must not wait for metadata at background priority,
      // nor download at it once the content torrent is added in place of the metadata one.
      this.torrentStartPriorities.set(
        key,
        Math.max(this.torrentStartPriorities.get(key) ?? priority, priority)
      );
      const pending = this.get(key);
      if (pending && (pending.priority ?? 1) < priority) pending.setPriority?.(priority);
      return inFlight;
    }

    const start = this.addTorrent(source, storage, priority).finally(() => {
      if (this.torrentStartPromises.get(key) === start) {
        this.torrentStartPromises.delete(key);
        this.torrentStartPriorities.delete(key);
      }
    });
    this.torrentStartPromises.set(key, start);
    this.torrentStartPriorities.set(key, priority);
    return start;
  }

  private waitForTorrentReady(torrent: Torrent, timeout: number): Promise<Download> {
    // A removed torrent keeps `ready` but has lost its files and store.
    if (torrent.destroyed)
      return Promise.reject(
        new ErrorWithStatus('Torrent closed before metadata was ready', 'torrent_closed')
      );
    if (torrent.ready) return Promise.resolve(torrent);

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        torrent.removeListener('ready', onReady);
        torrent.removeListener('error', onError);
        torrent.removeListener('close', onClose);
      };
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback();
      };
      const onReady = () => {
        finish(() => resolve(torrent));
      };
      const onError = (error: Error) => {
        finish(() => reject(error));
      };
      const onClose = () => {
        finish(() =>
          reject(new ErrorWithStatus('Torrent closed before metadata was ready', 'torrent_closed'))
        );
      };
      const timeoutId = setTimeout(() => {
        finish(() =>
          reject(new ErrorWithStatus('Timeout waiting for torrent metadata', 'torrent_not_ready'))
        );
      }, timeout);
      torrent.once('ready', onReady);
      torrent.once('error', onError);
      torrent.once('close', onClose);
    });
  }

  async close(): Promise<void> {
    await Promise.all([
      this.stopHttpDownloads(),
      new Promise<void>((resolve, reject) => {
        this.client.destroy(error => (error ? reject(error) : resolve()));
      }),
    ]);
  }
}

/** The storage a torrent is attached to; `verifiedBytes` unknown means data may be stored. */
type AttachedStorage = Pick<Storage, 'downloadedPieces' | 'encryptedLayout' | 'location'> &
  Partial<Pick<Storage, 'verifiedBytes'>>;

/**
 * The bitfield a torrent starts from: the recorded one, or, when nothing was ever recorded or
 * verified, an all-zero one sized for the torrent. Without a bitfield of the right size,
 * WebTorrent hashes every piece of the store before the torrent is ready, which for an empty
 * 40 GB download is minutes of reading and decrypting nothing (the add times out, and the
 * service stops answering meanwhile). Unknown piece count (no .torrent yet): WebTorrent decides.
 */
export async function startupBitfield(
  file: ContentSource['file'],
  storage: AttachedStorage
): Promise<Uint8Array | undefined> {
  if (storage.downloadedPieces?.length) return storage.downloadedPieces;
  if (storage.verifiedBytes !== 0 || !file) return undefined;
  try {
    const pieces = (await parseTorrent(file)).pieces?.length ?? 0;
    return pieces ? new Uint8Array(Math.ceil(pieces / 8)) : undefined;
  } catch {
    return undefined;
  }
}
