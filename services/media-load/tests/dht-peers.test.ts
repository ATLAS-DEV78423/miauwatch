import { EventEmitter } from 'node:events';

import { describe, expect, it, jest } from 'bun:test';

import { DhtPeerCounter, type PeerDht } from '../src/scrape/dht-peers';

/** A DHT whose lookups report `peers` and, unless `silent`, end at once. */
const fakeDht = (peers: number, silent = false) => {
  const dht = Object.assign(new EventEmitter(), {
    lookup: jest.fn((hash: string, done?: () => void) => {
      queueMicrotask(() => {
        for (let index = 0; index < peers; index++)
          dht.emit('peer', { host: `10.0.0.${index}`, port: 6881 }, Buffer.from(hash, 'hex'));
        if (!silent) done?.();
      });
    }),
  });
  return dht as typeof dht & PeerDht;
};

describe('DhtPeerCounter', () => {
  it('counts what a lookup that never ends found by its deadline', async () => {
    const dht = fakeDht(3, true);
    const counter = new DhtPeerCounter(() => dht, { timeoutMs: 20 });
    expect(await counter.count('A'.repeat(64))).toBe(3);
    // Asked by the v2 hash's first 20 bytes, and the listener is gone
    expect(dht.lookup).toHaveBeenCalledWith('a'.repeat(40), expect.any(Function));
    expect(dht.listenerCount('peer')).toBe(0);
  });

  it('reuses a count, shares a running lookup and stays within its limit', async () => {
    const dht = fakeDht(1);
    const counter = new DhtPeerCounter(() => dht, { maxConcurrent: 1 });
    const first = counter.count('a'.repeat(40));
    const joined = counter.count('a'.repeat(40));
    // No room for a second lookup: no count rather than a wait
    expect(await counter.count('b'.repeat(40))).toBeNull();
    expect(await first).toBe(1);
    expect(await joined).toBe(1);
    expect(await counter.count('a'.repeat(40))).toBe(1);
    expect(dht.lookup).toHaveBeenCalledTimes(1);
  });

  it("drops other hashes' expired counts", async () => {
    const counter = new DhtPeerCounter(() => fakeDht(1), { cacheTtlMs: 5 });
    await counter.count('a'.repeat(40));
    await Bun.sleep(10);
    await counter.count('b'.repeat(40));
    const cache = (counter as unknown as { cache: Map<string, unknown> }).cache;
    expect([...cache.keys()]).toEqual(['b'.repeat(40)]);
  });

  it('gives no count without a DHT', async () => {
    expect(await new DhtPeerCounter(() => null).count('a'.repeat(40))).toBeNull();
  });
});
