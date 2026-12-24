/** What a DHT peer count needs of `bittorrent-dht` (the engine's WebTorrent client holds one). */
export interface PeerDht {
  lookup(infoHash: string, callback?: (error?: Error | null) => void): (() => void) | void;
  on(event: 'peer', listener: DhtPeerListener): unknown;
  removeListener(event: 'peer', listener: DhtPeerListener): unknown;
}
type DhtPeerListener = (peer: { host: string; port: number }, infoHash: Buffer | string) => void;

export interface DhtPeerCounterOptions {
  /** How long a lookup collects peers. */
  timeoutMs?: number;
  /** Lookups running at once; a request past it gets no DHT count. */
  maxConcurrent?: number;
  /** How long a count is reused. */
  cacheTtlMs?: number;
}

/**
 * Counts the peers the DHT knows for a torrent: the swarm of a release no tracker reports (many
 * are shared through the DHT alone). Seeders and leechers can't be told apart there; this is how
 * many distinct peers answered within the lookup's time.
 */
export class DhtPeerCounter {
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly cacheTtlMs: number;
  private readonly running = new Map<string, Promise<number>>();
  private readonly cache = new Map<string, { peers: number; expiresAt: number }>();

  constructor(
    private readonly dht: () => PeerDht | null,
    options: DhtPeerCounterOptions = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.maxConcurrent = options.maxConcurrent ?? 6;
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
  }

  /** Distinct peers found for a v1 or v2 hash; null when there is no DHT or no room for one. */
  async count(infoHash: string): Promise<number | null> {
    // BEP 52: the DHT, like trackers, knows a v2 torrent by its hash truncated to 20 bytes.
    const hash = infoHash.toLowerCase().slice(0, 40);
    const cached = this.cache.get(hash);
    if (cached && cached.expiresAt > Date.now()) return cached.peers;
    if (cached) this.cache.delete(hash);
    const running = this.running.get(hash);
    if (running) return running;
    const dht = this.dht();
    if (!dht || this.running.size >= this.maxConcurrent) return null;
    const lookup = this.lookup(dht, hash).finally(() => this.running.delete(hash));
    this.running.set(hash, lookup);
    const peers = await lookup;
    this.evictExpired();
    this.cache.set(hash, { peers, expiresAt: Date.now() + this.cacheTtlMs });
    return peers;
  }

  /** Counts of other hashes expire too: without this, every hash ever counted stayed cached. */
  private evictExpired(): void {
    const now = Date.now();
    for (const [hash, entry] of this.cache) if (entry.expiresAt <= now) this.cache.delete(hash);
  }

  private lookup(dht: PeerDht, hash: string): Promise<number> {
    return new Promise(resolve => {
      const peers = new Set<string>();
      let abort: (() => void) | void;
      let done = false;
      const onPeer: DhtPeerListener = (peer, infoHash) => {
        const found = typeof infoHash === 'string' ? infoHash : infoHash.toString('hex');
        if (found.toLowerCase() === hash) peers.add(`${peer.host}:${peer.port}`);
      };
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        dht.removeListener('peer', onPeer);
        abort?.();
        resolve(peers.size);
      };
      // The lookup ends on its own once the closest nodes answered; the timer bounds it.
      const timer = setTimeout(finish, this.timeoutMs);
      dht.on('peer', onPeer);
      try {
        abort = dht.lookup(hash, () => finish());
      } catch {
        finish();
      }
    });
  }
}
