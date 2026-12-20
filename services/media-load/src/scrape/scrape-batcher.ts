import type { SwarmCounts, SwarmStatsError } from '@miauwatch/service-contracts';
import { redactSourceIdentifiers } from '@miauwatch/service-contracts';
import { publicAddress, type ResolveHost, resolveHost } from '@miauwatch/vpn-guard';
import { Client as BTClient } from 'bittorrent-tracker';

/** A scrape failure; `code` is the contract error code. */
export class ScrapeError extends Error {
  constructor(
    message: string,
    readonly code: SwarmStatsError
  ) {
    super(message);
    this.name = 'ScrapeError';
  }
}

/** Tracker errors are expected (dead trackers); print them only when DEBUG is set. */
const debug = (message: string) => {
  if (process.env.DEBUG) console.debug(`[media-load] ${redactSourceIdentifiers(message)}`);
};

export interface ScrapeBatcherOptions {
  /** How long a request waits for others to share its scrape. */
  windowMs?: number;
  /** After the first reply in a batch, how long the other trackers get to answer. */
  graceMs?: number;
  /** A hash with no reply from any tracker by then is rejected as `scrape_timeout`. */
  timeoutMs?: number;
  /** How long a successful result is reused. */
  cacheTtlMs?: number;
  /** Resolves a source's own tracker's host, which must be public. */
  resolve?: ResolveHost;
}

/** BEP 15 fits about 74 hashes in one UDP scrape packet. */
const UDP_HASHES_PER_REQUEST = 70;
/** About 71 URL characters per escaped hash; 20 stays well under common 2 KB URL limits. */
const HTTP_HASHES_PER_REQUEST = 20;
const HASHES_PER_BATCH = UDP_HASHES_PER_REQUEST;
const DUMMY_PEER_ID = Buffer.from('01234567890123456789');
/** A source's own trackers asked on top of the configured ones: a magnet may name dozens. */
const MAX_EXTRA_TRACKERS = 12;

/**
 * A source's own trackers come from third-party magnets, so only UDP ones are asked, at the public
 * address their host resolved to. An HTTP tracker client follows redirects and resolves the host
 * again itself, which could reach an internal service.
 */
const usableOwnTracker = (url: string) => {
  if (!url.startsWith('udp://')) return false;
  try {
    // A malformed address ('udp://[') is no tracker; parsing it later would throw mid-batch.
    return !!new URL(url).hostname;
  } catch {
    return false;
  }
};

interface Pending {
  /** The 20-byte hash trackers know the torrent by, as hex. */
  trackerHash: string;
  /** The source's own trackers (from its magnet), not among the configured ones. */
  extraTrackers: Set<string>;
  waiters: Array<{ resolve: (counts: SwarmCounts) => void; reject: (error: Error) => void }>;
}

/** The hashes of a batch that trackers know by one tracker hash; they settle together. */
interface Group {
  hashes: string[];
  counts: SwarmCounts | null;
  /** Trackers asked for this group, and those that answered. */
  asked: number;
  replies: Set<string>;
  graceTimer: NodeJS.Timeout | null;
  settled: boolean;
}

/**
 * Shares tracker scrapes between concurrent stats requests. Requests arriving within a short
 * window go out together, one multi-hash scrape per tracker. Each tracker's counts are combined
 * by taking the highest, since every tracker sees only part of the swarm.
 */
export class ScrapeBatcher {
  private readonly udpTrackers: string[];
  private readonly httpTrackers: string[];
  private readonly windowMs: number;
  private readonly graceMs: number;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  /** Requests waiting for the next batch. */
  private readonly queue = new Map<string, Pending>();
  /** Requests already sent to trackers; later callers for the same hash join them. */
  private readonly inFlight = new Map<string, Pending>();
  /** Results, with the source trackers asked for them: a request naming another asks again. */
  private readonly cache = new Map<
    string,
    { counts: SwarmCounts; expiresAt: number; trackers: Set<string> }
  >();
  private readonly resolve: ResolveHost;
  /** Settles every sent batch with the given error; called on close. */
  private readonly activeBatches = new Set<(error: Error) => void>();
  private flushTimer: NodeJS.Timeout | null = null;
  private nextCacheSweep = 0;
  private completed = 0;
  private failed = 0;
  private closed = false;

  constructor(trackers: string[], options: ScrapeBatcherOptions = {}) {
    this.udpTrackers = trackers.filter(url => url.startsWith('udp://'));
    this.httpTrackers = trackers.filter(url => /^https?:\/\//.test(url));
    this.windowMs = options.windowMs ?? 50;
    this.graceMs = options.graceMs ?? 1_000;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
    this.resolve = options.resolve ?? resolveHost;
  }

  /** Hashes waiting or in flight, and how many scrapes succeeded or failed so far. */
  get stats(): { activeScrapes: number; completedScrapes: number; failedScrapes: number } {
    return {
      activeScrapes: this.queue.size + this.inFlight.size,
      completedScrapes: this.completed,
      failedScrapes: this.failed,
    };
  }

  /**
   * Seeders and leechers for a v1 or v2 info hash, from the configured trackers and `trackers`,
   * the source's own (its magnet's): a release may be announced only on those.
   */
  scrape(infoHash: string, trackers: readonly string[] = []): Promise<SwarmCounts> {
    const hash = infoHash.toLowerCase();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) {
      return Promise.reject(new ScrapeError(`Invalid info hash ${infoHash}`, 'invalid_hash'));
    }
    if (this.closed) {
      return Promise.reject(new ScrapeError('Scraping has stopped', 'scrape_unavailable'));
    }
    const configured = new Set([...this.udpTrackers, ...this.httpTrackers]);
    const extra = [...new Set(trackers.map(url => url.trim()))]
      .filter(url => usableOwnTracker(url) && !configured.has(url))
      .slice(0, MAX_EXTRA_TRACKERS);
    if (!configured.size && !extra.length) {
      return Promise.reject(
        new ScrapeError('No UDP or HTTP scrape trackers are configured', 'scrape_unavailable')
      );
    }
    this.sweepCache();
    const covers = (trackers: Set<string>) => extra.every(url => trackers.has(url));
    const cached = this.cache.get(hash);
    if (cached && cached.expiresAt > Date.now() && covers(cached.trackers))
      return Promise.resolve({ ...cached.counts });
    if (cached && cached.expiresAt <= Date.now()) this.cache.delete(hash);

    return new Promise<SwarmCounts>((resolve, reject) => {
      const sent = this.inFlight.get(hash);
      if (sent && covers(sent.extraTrackers)) {
        sent.waiters.push({ resolve, reject });
        return;
      }
      // BEP 52: trackers identify a v2 torrent by its hash truncated to 20 bytes.
      const pending = this.queue.get(hash) ?? {
        trackerHash: hash.slice(0, 40),
        extraTrackers: new Set<string>(),
        waiters: [],
      };
      for (const url of extra) pending.extraTrackers.add(url);
      pending.waiters.push({ resolve, reject });
      this.queue.set(hash, pending);
      if (this.queue.size >= HASHES_PER_BATCH) this.flush();
      else this.flushTimer ??= setTimeout(() => this.flush(), this.windowMs);
    });
  }

  /** Stops scraping: every waiting and in-flight request fails with `scrape_unavailable`. */
  close(): void {
    this.closed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const error = new ScrapeError('Scraping has stopped', 'scrape_unavailable');
    for (const pending of this.queue.values()) {
      for (const waiter of pending.waiters) waiter.reject(error);
    }
    this.queue.clear();
    for (const abort of [...this.activeBatches]) abort(error);
    this.cache.clear();
  }

  /** Drops expired results, at most once per cache lifetime. */
  private sweepCache(): void {
    const now = Date.now();
    if (now < this.nextCacheSweep) return;
    this.nextCacheSweep = now + this.cacheTtlMs;
    for (const [hash, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(hash);
    }
  }

  private flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    while (this.queue.size) {
      const batch = new Map<string, Pending>();
      for (const [hash, pending] of this.queue) {
        if (batch.size >= HASHES_PER_BATCH) break;
        batch.set(hash, pending);
        this.queue.delete(hash);
        this.inFlight.set(hash, pending);
      }
      this.run(batch);
    }
  }

  /** Sends one batch and settles each tracker-hash group on its own. */
  private run(batch: Map<string, Pending>): void {
    const groups = new Map<string, Group>();
    /** Each extra tracker, with the tracker hashes to ask it for. */
    const extraTrackers = new Map<string, Set<string>>();
    const configuredCount = this.udpTrackers.length + this.httpTrackers.length;
    for (const [hash, { trackerHash, extraTrackers: own }] of batch) {
      const group = groups.get(trackerHash) ?? {
        hashes: [],
        counts: null,
        asked: configuredCount,
        replies: new Set<string>(),
        graceTimer: null,
        settled: false,
      };
      group.hashes.push(hash);
      groups.set(trackerHash, group);
      for (const url of own) {
        const hashes = extraTrackers.get(url) ?? new Set<string>();
        if (!hashes.has(trackerHash)) {
          hashes.add(trackerHash);
          group.asked += 1;
        }
        extraTrackers.set(url, hashes);
      }
    }
    const trackerHashes = [...groups.keys()];
    const clients: BTClient[] = [];
    let open = groups.size;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      this.activeBatches.delete(abort);
      for (const client of clients) client.destroy();
    };

    /** Settles a group: its counts if any tracker answered, otherwise `error`. */
    const settle = (group: Group, error: Error | null) => {
      if (group.settled) return;
      group.settled = true;
      if (group.graceTimer) clearTimeout(group.graceTimer);
      const expiresAt = Date.now() + this.cacheTtlMs;
      for (const hash of group.hashes) {
        const pending = batch.get(hash)!;
        // A later request naming other trackers may have been sent for the hash meanwhile.
        if (this.inFlight.get(hash) === pending) this.inFlight.delete(hash);
        if (group.counts) {
          this.completed += 1;
          if (!this.closed) this.remember(hash, group.counts, pending.extraTrackers, expiresAt);
          for (const waiter of pending.waiters) waiter.resolve({ ...group.counts });
        } else {
          const failure =
            error ?? new ScrapeError(`Scrape request timed out for ${hash}`, 'scrape_timeout');
          // A shutdown is not a failed scrape.
          if (!error) this.failed += 1;
          for (const waiter of pending.waiters) waiter.reject(failure);
        }
      }
      open -= 1;
      if (open === 0) cleanup();
    };

    const settleAll = (error: Error | null) => {
      for (const group of groups.values()) settle(group, error);
    };
    const abort = (error: Error) => settleAll(error);
    this.activeBatches.add(abort);
    const timeoutTimer = setTimeout(() => settleAll(null), this.timeoutMs);

    const onScrape = (data: {
      infoHash?: string;
      complete?: number;
      incomplete?: number;
      announce?: string;
    }) => {
      if (typeof data.infoHash !== 'string') return;
      const group = groups.get(data.infoHash.toLowerCase());
      if (!group || group.settled) return;
      group.counts = {
        complete: Math.max(group.counts?.complete ?? 0, Number(data.complete) || 0),
        incomplete: Math.max(group.counts?.incomplete ?? 0, Number(data.incomplete) || 0),
      };
      group.replies.add(data.announce ?? '');
      if (group.replies.size >= group.asked) settle(group, null);
      else group.graceTimer ??= setTimeout(() => settle(group, null), this.graceMs);
    };

    const start = (announce: string[], hashes: Array<Buffer | string>) => {
      // A tracker that cannot even be set up (a malformed URL, port 0, which `dgram.send` throws
      // on) is handled like one that never answers: the others or the timeout settle the batch.
      try {
        const client = new BTClient({
          infoHash: typeof hashes[0] === 'string' ? hashes[0] : hashes[0].toString('hex'),
          announce,
          peerId: DUMMY_PEER_ID,
          port: 6881,
        });
        clients.push(client);
        client.on('scrape', onScrape);
        client.on('error', error => debug(`Scrape error: ${error.message}`));
        client.on('warning', error => debug(`Scrape warning: ${error.message}`));
        client.scrape({ infoHash: hashes });
      } catch (error) {
        debug(`Scrape setup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };

    // The UDP client packs hashes as raw bytes while the HTTP client hex-decodes them, so the
    // two take different hash types and never share a client.
    if (this.udpTrackers.length) {
      for (const chunk of chunks(trackerHashes, UDP_HASHES_PER_REQUEST)) {
        start(
          this.udpTrackers,
          chunk.map(hash => Buffer.from(hash, 'hex'))
        );
      }
    }
    if (this.httpTrackers.length) {
      for (const chunk of chunks(trackerHashes, HTTP_HASHES_PER_REQUEST)) {
        start(this.httpTrackers, chunk);
      }
    }
    // A source's own trackers, each asked for the hashes that named it, once its host is known to
    // be public. One that isn't is never asked, like a tracker that never answers.
    const signal = new AbortController().signal;
    for (const [url, hashes] of extraTrackers) {
      void publicAddress(new URL(url), this.resolve, signal).then(
        address => {
          if (open === 0) return;
          const pinned = new URL(url);
          pinned.hostname = address.includes(':') ? `[${address}]` : address;
          for (const chunk of chunks([...hashes], UDP_HASHES_PER_REQUEST))
            start(
              [pinned.href],
              chunk.map(hash => Buffer.from(hash, 'hex'))
            );
        },
        error => debug(`Skipping tracker ${url}: ${error instanceof Error ? error.message : error}`)
      );
    }
  }

  /**
   * Stores a result; one still fresh for the hash adds its trackers and keeps the higher counts,
   * expiring when the older observation does: new coverage doesn't make old counts fresh.
   */
  private remember(
    hash: string,
    counts: SwarmCounts,
    trackers: Set<string>,
    expiresAt: number
  ): void {
    const previous = this.cache.get(hash);
    const fresh = previous && previous.expiresAt > Date.now() ? previous : null;
    this.cache.set(hash, {
      counts: fresh
        ? {
            complete: Math.max(fresh.counts.complete, counts.complete),
            incomplete: Math.max(fresh.counts.incomplete, counts.incomplete),
          }
        : counts,
      expiresAt: fresh ? Math.min(fresh.expiresAt, expiresAt) : expiresAt,
      trackers: new Set([...(fresh?.trackers ?? []), ...trackers]),
    });
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}
