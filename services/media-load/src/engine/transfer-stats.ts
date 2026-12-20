import type { TransferState } from '@miauwatch/service-contracts';

import { logger } from '../lib/logger';
import type { TransferRepository, TransferWindow } from '../storage/transfer.repository';
import { HttpTorrent } from './download/http-torrent';
import type { Download } from './download/types';

type Live = Required<
  Pick<
    TransferState,
    'downloadSpeed' | 'httpDownloadSpeed' | 'leechers' | 'peers' | 'seeders' | 'uploadSpeed'
  >
>;

export interface TransferStatsOptions {
  /** How often peers are counted. */
  sampleMs?: number;
  /** Peer counts per window: a window lasts `sampleMs * windowSamples`. */
  windowSamples?: number;
  /** How long samples are kept. */
  retentionMs?: number;
  /** How long the 5-minute buckets of every source's transfer are kept. */
  historyRetentionMs?: number;
}

const IDLE: Live = {
  downloadSpeed: 0,
  uploadSpeed: 0,
  peers: 0,
  httpDownloadSpeed: 0,
  seeders: 0,
  leechers: 0,
};

type Wire = NonNullable<Download['wires']>[number];

/** A web seed is a torrent's HTTP source (BEP 19): its bytes are a direct HTTP download. */
const isWebSeed = (wire: Wire) => wire.type === 'webSeed';

/** Peers counted in one tick: every one, and those that have every piece (web seeds aside). */
interface PeerCount {
  sum: number;
  seeders: number;
  leechers: number;
  count: number;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * Per-source transfer statistics. Peers are counted every second; every 5 seconds each loaded
 * torrent's received and uploaded bytes since the previous window become its speeds (the window
 * average) and are added to the source's lifetime totals, and the sample is stored for a day.
 */
export class TransferStats {
  /** Byte counters of each torrent at the end of the previous window (they start at 0). */
  private readonly counters = new WeakMap<Download, { received: number; uploaded: number }>();
  /** Bytes each web seed had downloaded at the end of the previous window. */
  private readonly webSeedCounters = new WeakMap<Wire, number>();
  private peerCounts = new Map<Download, PeerCount>();
  private live = new Map<number, Live>();
  private ticks = 0;
  private windowStart: number;
  private lastPrune = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly sampleMs: number;
  private readonly windowSamples: number;
  private readonly retentionMs: number;
  private readonly historyRetentionMs: number;

  constructor(
    private readonly client: { torrents: Download[] },
    private readonly repository: TransferRepository,
    options: TransferStatsOptions = {}
  ) {
    this.sampleMs = options.sampleMs ?? 1_000;
    this.windowSamples = options.windowSamples ?? 5;
    this.retentionMs = options.retentionMs ?? 24 * 60 * 60 * 1000;
    this.historyRetentionMs = options.historyRetentionMs ?? 30 * 24 * 60 * 60 * 1000;
    this.windowStart = Date.now();
  }

  start(): void {
    if (this.timer) return;
    this.windowStart = Date.now();
    this.timer = setInterval(() => this.tick(), this.sampleMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Count peers; close the window every `windowSamples` ticks. */
  tick(now = Date.now()): void {
    for (const torrent of this.client.torrents) {
      const count = this.peerCounts.get(torrent) ?? { sum: 0, seeders: 0, leechers: 0, count: 0 };
      count.sum += torrent.numPeers ?? 0;
      for (const wire of torrent.wires ?? []) {
        if (isWebSeed(wire)) continue;
        if (wire.isSeeder) count.seeders++;
        else count.leechers++;
      }
      count.count++;
      this.peerCounts.set(torrent, count);
    }
    if (++this.ticks % this.windowSamples) return;
    try {
      this.closeWindow(now);
    } catch (error) {
      logger.warn('TransferStats', 'Failed to record transfer statistics', error);
    }
  }

  private closeWindow(now: number): void {
    const seconds = Math.max((now - this.windowStart) / 1000, 0.001);
    this.windowStart = now;
    const peerCounts = this.peerCounts;
    this.peerCounts = new Map();
    const storages = new Map(this.repository.locations().map(row => [row.location, row]));
    const live = new Map<number, Live>();
    const windows: TransferWindow[] = [];
    for (const torrent of this.client.torrents) {
      const previous = this.counters.get(torrent) ?? { received: 0, uploaded: 0 };
      const current = { received: torrent.received ?? 0, uploaded: torrent.uploaded ?? 0 };
      this.counters.set(torrent, current);
      const storage = storages.get(torrent.path);
      // Torrents without storage (metadata lookups) are not a source's transfer.
      if (!storage) continue;
      const downloaded = Math.max(0, current.received - previous.received);
      const uploaded = Math.max(0, current.uploaded - previous.uploaded);
      const httpDownloaded =
        torrent instanceof HttpTorrent
          ? downloaded
          : Math.min(downloaded, this.webSeedBytes(torrent));
      const peers = peerCounts.get(torrent);
      const sample: Live = {
        downloadSpeed: Math.round(downloaded / seconds),
        uploadSpeed: Math.round(uploaded / seconds),
        peers: peers ? round1(peers.sum / peers.count) : (torrent.numPeers ?? 0),
        httpDownloadSpeed: Math.round(httpDownloaded / seconds),
        seeders: peers ? round1(peers.seeders / peers.count) : 0,
        leechers: peers ? round1(peers.leechers / peers.count) : 0,
      };
      live.set(storage.sourceId, sample);
      windows.push({
        storageId: storage.id,
        at: now,
        downloaded,
        httpDownloaded,
        uploaded,
        ...sample,
      });
    }
    this.live = live;
    this.repository.record(windows);
    if (now - this.lastPrune >= 60_000) {
      this.lastPrune = now;
      this.repository.prune(now - this.retentionMs);
      this.repository.pruneHistory(now - this.historyRetentionMs);
    }
  }

  /**
   * What the torrent's web seeds downloaded since the previous window. A web seed's counter
   * starts at 0 when it connects; one that disconnected mid-window loses its last bytes.
   */
  private webSeedBytes(torrent: Download): number {
    let bytes = 0;
    for (const wire of torrent.wires ?? []) {
      if (!isWebSeed(wire)) continue;
      const total = wire.downloaded ?? 0;
      bytes += Math.max(0, total - (this.webSeedCounters.get(wire) ?? 0));
      this.webSeedCounters.set(wire, total);
    }
    return bytes;
  }

  /** The source's last window averages (zero when its torrent is not loaded). */
  liveFor(sourceId: number): Live {
    return this.live.get(sourceId) ?? IDLE;
  }

  /** Last window averages and lifetime totals of every stored source. */
  states(): Map<number, TransferState> {
    const states = new Map<number, TransferState>();
    for (const [sourceId, totals] of this.repository.totals())
      states.set(sourceId, { ...this.liveFor(sourceId), ...totals });
    return states;
  }
}
