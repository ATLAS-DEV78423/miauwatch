import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';

class FakeClient extends EventEmitter {
  static instances: FakeClient[] = [];
  /** Trackers whose client throws when it sends its scrape. */
  static broken = new Set<string>();
  readonly announce: string[];
  scraped: Array<Buffer | string> = [];
  destroyed = false;
  constructor(opts: { announce: string[] }) {
    super();
    this.announce = opts.announce;
    FakeClient.instances.push(this);
  }
  scrape(opts: { infoHash: Array<Buffer | string> }) {
    if (this.announce.some(url => FakeClient.broken.has(url))) throw new Error('bad port');
    this.scraped = opts.infoHash;
  }
  destroy() {
    this.destroyed = true;
  }
}
mock.module('bittorrent-tracker', () => ({ Client: FakeClient }));

const { ScrapeBatcher } = await import('../src/scrape/scrape-batcher');

const instances = FakeClient.instances;

const hashA = 'a'.repeat(40);
const hashB = 'b'.repeat(40);
const UDP_1 = 'udp://one.example:1337/announce';
const UDP_2 = 'udp://two.example:6969/announce';
const HTTP_1 = 'http://three.example/announce';

const hex = (hash: Buffer | string) => (typeof hash === 'string' ? hash : hash.toString('hex'));
const reply = (
  client: FakeClient,
  announce: string,
  infoHash: string,
  complete: number,
  incomplete = 0
) => client.emit('scrape', { announce, infoHash, complete, incomplete, downloaded: 0 });

describe('ScrapeBatcher', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    instances.length = 0;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('sends concurrent requests as one multi-hash scrape', async () => {
    const batcher = new ScrapeBatcher([UDP_1, UDP_2]);
    const a = batcher.scrape(hashA);
    const b = batcher.scrape(hashB.toUpperCase());
    jest.advanceTimersByTime(50);

    expect(instances).toHaveLength(1);
    const [client] = instances;
    expect(client.announce).toEqual([UDP_1, UDP_2]);
    // The UDP client packs hashes as raw bytes, so it must receive buffers.
    expect(client.scraped.every(Buffer.isBuffer)).toBe(true);
    expect(client.scraped.map(hex)).toEqual([hashA, hashB]);

    for (const announce of [UDP_1, UDP_2]) {
      reply(client, announce, hashA, 3, 1);
      reply(client, announce, hashB, 7, 2);
    }

    await expect(a).resolves.toEqual({ complete: 3, incomplete: 1 });
    await expect(b).resolves.toEqual({ complete: 7, incomplete: 2 });
    expect(client.destroyed).toBe(true);
  });

  it('gives HTTP trackers hex strings in their own client', () => {
    const batcher = new ScrapeBatcher([UDP_1, HTTP_1, 'wss://ignored.example']);
    void batcher.scrape(hashA).catch(() => undefined);
    jest.advanceTimersByTime(50);

    expect(instances.map(client => client.announce)).toEqual([[UDP_1], [HTTP_1]]);
    expect(instances[1].scraped).toEqual([hashA]);
    batcher.close();
  });

  it('keeps the highest counts across trackers and settles after the grace period', async () => {
    const batcher = new ScrapeBatcher([UDP_1, UDP_2]);
    const result = batcher.scrape(hashA);
    jest.advanceTimersByTime(50);
    reply(instances[0], UDP_1, hashA, 2, 9);
    reply(instances[0], UDP_1, hashA, 5, 0);

    jest.advanceTimersByTime(1_000);
    await expect(result).resolves.toEqual({ complete: 5, incomplete: 9 });
  });

  it('rejects hashes no tracker answered as scrape_timeout', async () => {
    const batcher = new ScrapeBatcher([UDP_1]);
    const answered = batcher.scrape(hashA);
    const silent = batcher.scrape(hashB);
    jest.advanceTimersByTime(50);
    reply(instances[0], UDP_1, hashA, 1);

    jest.advanceTimersByTime(5_000);
    await expect(answered).resolves.toEqual({ complete: 1, incomplete: 0 });
    await expect(silent).rejects.toMatchObject({ code: 'scrape_timeout' });
    expect(batcher.stats).toEqual({ activeScrapes: 0, completedScrapes: 1, failedScrapes: 1 });
  });

  it('shares one scrape between duplicate requests and caches the result', async () => {
    const batcher = new ScrapeBatcher([UDP_1]);
    const first = batcher.scrape(hashA);
    const second = batcher.scrape(hashA);
    jest.advanceTimersByTime(50);
    expect(instances[0].scraped).toHaveLength(1);
    reply(instances[0], UDP_1, hashA, 4);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { complete: 4, incomplete: 0 },
      { complete: 4, incomplete: 0 },
    ]);

    await expect(batcher.scrape(hashA)).resolves.toEqual({ complete: 4, incomplete: 0 });
    expect(instances).toHaveLength(1);

    jest.advanceTimersByTime(60_001);
    void batcher.scrape(hashA).catch(() => undefined);
    jest.advanceTimersByTime(50);
    expect(instances).toHaveLength(2);
    batcher.close();
  });

  it('scrapes a v2 hash by its first 20 bytes', async () => {
    const v2 = 'c'.repeat(24) + 'd'.repeat(40);
    const batcher = new ScrapeBatcher([UDP_1]);
    const result = batcher.scrape(v2);
    jest.advanceTimersByTime(50);
    expect(instances[0].scraped.map(hex)).toEqual([v2.slice(0, 40)]);
    reply(instances[0], UDP_1, v2.slice(0, 40), 6);
    await expect(result).resolves.toEqual({ complete: 6, incomplete: 0 });
  });

  it('splits large batches to fit tracker request limits', () => {
    const batcher = new ScrapeBatcher([UDP_1, HTTP_1]);
    const hashes = Array.from({ length: 75 }, (_, i) => i.toString(16).padStart(40, '0'));
    for (const hash of hashes) void batcher.scrape(hash).catch(() => undefined);
    // The 70th request fills a batch and sends it at once; the rest wait for the window.
    const sizes = (clients: FakeClient[]) =>
      clients.map(client => [client.announce[0], client.scraped.length]);
    expect(sizes(instances)).toEqual([
      [UDP_1, 70],
      [HTTP_1, 20],
      [HTTP_1, 20],
      [HTTP_1, 20],
      [HTTP_1, 10],
    ]);
    jest.advanceTimersByTime(50);
    expect(sizes(instances.slice(5))).toEqual([
      [UDP_1, 5],
      [HTTP_1, 5],
    ]);
    batcher.close();
  });

  it('joins a request that was already sent to trackers', async () => {
    const batcher = new ScrapeBatcher([UDP_1]);
    const first = batcher.scrape(hashA);
    jest.advanceTimersByTime(50);
    const second = batcher.scrape(hashA);
    jest.advanceTimersByTime(50);
    expect(instances).toHaveLength(1);

    reply(instances[0], UDP_1, hashA, 8);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { complete: 8, incomplete: 0 },
      { complete: 8, incomplete: 0 },
    ]);
    expect(batcher.stats.completedScrapes).toBe(1);
  });

  it('gives each hash its own grace period after its first reply', async () => {
    const batcher = new ScrapeBatcher([UDP_1, UDP_2]);
    const early = batcher.scrape(hashA);
    const late = batcher.scrape(hashB);
    jest.advanceTimersByTime(50);
    reply(instances[0], UDP_1, hashA, 2);

    // hashA's grace period ends; hashB still has until the timeout.
    jest.advanceTimersByTime(1_000);
    await expect(early).resolves.toEqual({ complete: 2, incomplete: 0 });
    jest.advanceTimersByTime(2_000);
    reply(instances[0], UDP_2, hashB, 6);
    jest.advanceTimersByTime(1_000);
    await expect(late).resolves.toEqual({ complete: 6, incomplete: 0 });
    expect(instances[0].destroyed).toBe(true);
  });

  it('fails sent requests as unavailable on close without counting them as failed', async () => {
    const batcher = new ScrapeBatcher([UDP_1]);
    const sent = batcher.scrape(hashA);
    jest.advanceTimersByTime(50);
    batcher.close();

    await expect(sent).rejects.toMatchObject({ code: 'scrape_unavailable' });
    expect(instances[0].destroyed).toBe(true);
    expect(batcher.stats).toEqual({ activeScrapes: 0, completedScrapes: 0, failedScrapes: 0 });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('drops expired results of hashes nobody asks for again', async () => {
    const batcher = new ScrapeBatcher([UDP_1]);
    const cache = (batcher as unknown as { cache: Map<string, unknown> }).cache;
    const result = batcher.scrape(hashA);
    jest.advanceTimersByTime(50);
    reply(instances[0], UDP_1, hashA, 1);
    await result;
    expect(cache.has(hashA)).toBe(true);

    jest.advanceTimersByTime(60_001);
    void batcher.scrape(hashB).catch(() => undefined);
    expect(cache.has(hashA)).toBe(false);
    batcher.close();
  });

  it('treats a tracker that throws during setup like one that never answers', async () => {
    FakeClient.broken = new Set([HTTP_1]);
    try {
      const batcher = new ScrapeBatcher([UDP_1, HTTP_1]);
      const answered = batcher.scrape(hashA);
      jest.advanceTimersByTime(50);
      reply(instances[0], UDP_1, hashA, 3);
      jest.advanceTimersByTime(1_000);
      await expect(answered).resolves.toEqual({ complete: 3, incomplete: 0 });

      const onlyBroken = new ScrapeBatcher([HTTP_1]);
      const silent = onlyBroken.scrape(hashB);
      jest.advanceTimersByTime(5_050);
      await expect(silent).rejects.toMatchObject({ code: 'scrape_timeout' });
    } finally {
      FakeClient.broken = new Set();
    }
  });

  /** Moves the clock, then lets the tracker address lookups settle. */
  const advance = async (ms: number) => {
    jest.advanceTimersByTime(ms);
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  };
  /** Resolves every host to one public address, or to `internal` for hosts starting with it. */
  const resolve = async (host: string) => [
    { address: host.startsWith('internal') ? '127.0.0.1' : '93.184.216.34', family: 4 },
  ];
  const PINNED = 'udp://93.184.216.34:6969/announce';

  it("also asks a source's own UDP trackers, at their public address", async () => {
    const OWN = 'udp://own.example:6969/announce';
    const batcher = new ScrapeBatcher([UDP_1], { resolve });
    // A configured tracker named again, a duplicate, a WebSocket and an HTTP one are not asked
    const a = batcher.scrape(hashA, [
      OWN,
      UDP_1,
      ` ${OWN}`,
      'wss://ws.example',
      'https://own-http.example/announce',
    ]);
    const b = batcher.scrape(hashB);
    await advance(50);

    expect(instances.map(client => client.announce)).toEqual([[UDP_1], [PINNED]]);
    expect(instances[0].scraped.map(hex)).toEqual([hashA, hashB]);
    expect(instances[1].scraped.map(hex)).toEqual([hashA]);

    // The configured tracker doesn't know the release; its own tracker does
    reply(instances[0], UDP_1, hashA, 0, 0);
    reply(instances[1], PINNED, hashA, 7, 2);
    // Every tracker asked answered: no grace period
    await expect(a).resolves.toEqual({ complete: 7, incomplete: 2 });
    reply(instances[0], UDP_1, hashB, 1);
    await expect(b).resolves.toEqual({ complete: 1, incomplete: 0 });
  });

  it("never asks a source's own tracker on an internal address", async () => {
    const batcher = new ScrapeBatcher([UDP_1], { resolve });
    const counts = batcher.scrape(hashA, [
      'udp://internal.example:3004/announce',
      'udp://127.0.0.1:3004/announce',
      'udp://[::1]:3004/announce',
    ]);
    await advance(50);
    expect(instances.map(client => client.announce)).toEqual([[UDP_1]]);
    reply(instances[0], UDP_1, hashA, 1);
    await advance(1_000);
    await expect(counts).resolves.toEqual({ complete: 1, incomplete: 0 });
  });

  it("scrapes a source's own trackers when none are configured", async () => {
    const OWN = 'udp://own.example:6969/announce';
    const batcher = new ScrapeBatcher([], { resolve });
    const counts = batcher.scrape(hashA, [OWN]);
    await advance(50);
    reply(instances[0], PINNED, hashA, 2, 1);
    await expect(counts).resolves.toEqual({ complete: 2, incomplete: 1 });
    await expect(batcher.scrape(hashB)).rejects.toMatchObject({ code: 'scrape_unavailable' });
  });

  it('asks again for trackers a running or cached result did not ask', async () => {
    const OWN = 'udp://own.example:6969/announce';
    const batcher = new ScrapeBatcher([UDP_1], { resolve });
    const plain = batcher.scrape(hashA);
    await advance(50);
    // Sent without the source's tracker: this request can't just join it
    const named = batcher.scrape(hashA, [OWN]);
    await advance(50);
    expect(instances.map(client => client.announce)).toEqual([[UDP_1], [UDP_1], [PINNED]]);
    reply(instances[0], UDP_1, hashA, 0);
    reply(instances[1], UDP_1, hashA, 0);
    reply(instances[2], PINNED, hashA, 5, 1);
    await expect(plain).resolves.toEqual({ complete: 0, incomplete: 0 });
    await expect(named).resolves.toEqual({ complete: 5, incomplete: 1 });
    // The cached result covers it now, and keeps the higher counts for both
    await expect(batcher.scrape(hashA, [OWN])).resolves.toEqual({ complete: 5, incomplete: 1 });
    await expect(batcher.scrape(hashA)).resolves.toEqual({ complete: 5, incomplete: 1 });
    expect(instances).toHaveLength(3);
  });

  it('ignores a malformed own tracker instead of failing the batch', async () => {
    const batcher = new ScrapeBatcher([UDP_1], { resolve });
    const counts = batcher.scrape(hashA, ['udp://[', 'udp://']);
    await advance(50);
    expect(instances.map(client => client.announce)).toEqual([[UDP_1]]);
    reply(instances[0], UDP_1, hashA, 2);
    await expect(counts).resolves.toEqual({ complete: 2, incomplete: 0 });
  });

  it('keeps old counts no longer than their own lifetime when new trackers add to them', async () => {
    const OWN = 'udp://own.example:6969/announce';
    const batcher = new ScrapeBatcher([UDP_1], { resolve });
    const first = batcher.scrape(hashA);
    await advance(50);
    reply(instances[0], UDP_1, hashA, 100);
    await first;
    await advance(59_000);
    const named = batcher.scrape(hashA, [OWN]);
    await advance(50);
    reply(instances[1], UDP_1, hashA, 0);
    reply(instances[2], PINNED, hashA, 0);
    await expect(named).resolves.toEqual({ complete: 0, incomplete: 0 });
    // The time-0 count of 100 is not served past its minute
    await advance(1_000);
    const later = batcher.scrape(hashA);
    await advance(50);
    expect(instances).toHaveLength(4);
    reply(instances[3], UDP_1, hashA, 3);
    await expect(later).resolves.toEqual({ complete: 3, incomplete: 0 });
  });

  it('rejects invalid hashes, missing trackers and requests after close', async () => {
    await expect(new ScrapeBatcher([UDP_1]).scrape('nope')).rejects.toMatchObject({
      code: 'invalid_hash',
    });
    await expect(new ScrapeBatcher(['wss://only.example']).scrape(hashA)).rejects.toMatchObject({
      code: 'scrape_unavailable',
    });

    const batcher = new ScrapeBatcher([UDP_1]);
    const queued = batcher.scrape(hashA);
    batcher.close();
    await expect(queued).rejects.toMatchObject({ code: 'scrape_unavailable' });
    await expect(batcher.scrape(hashA)).rejects.toMatchObject({ code: 'scrape_unavailable' });
  });
});
