import { describe, expect, it } from 'bun:test';
import type { Torrent } from 'webtorrent';

import { DialPacer } from '../../src/engine/dial-pacer';

/** A torrent that dials as WebTorrent does: one peer per `_drain`, while it has a free slot. */
class FakeTorrent {
  destroyed = false;
  _queue: string[] = [];
  slots = Infinity;
  constructor(
    readonly name: string,
    readonly priority: number,
    private readonly dialed: string[]
  ) {}
  _drain(): void {
    if (this.slots <= 0 || !this._queue.length) return;
    this.slots--;
    this._queue.shift();
    this.dialed.push(this.name);
  }
  find(peers: number): void {
    for (let index = 0; index < peers; index++) {
      this._queue.push(`${index}`);
      this._drain();
    }
  }
}

const setup = (dialsPerSecond: number) => {
  const pacer = new DialPacer(dialsPerSecond);
  const dialed: string[] = [];
  const add = (name: string, priority: number) => {
    const torrent = new FakeTorrent(name, priority, dialed);
    pacer.pace(torrent as unknown as Torrent);
    return torrent;
  };
  return { add, dialed };
};

const count = (dialed: string[], name: string) => dialed.filter(item => item === name).length;

describe('DialPacer', () => {
  it('dials the peers of all torrents at one steady rate instead of in a burst', async () => {
    const { add, dialed } = setup(50);
    add('a', 1).find(200);
    add('b', 1).find(200);
    expect(dialed).toHaveLength(0);
    await Bun.sleep(500);
    expect(dialed.length).toBeGreaterThan(8);
    expect(dialed.length).toBeLessThanOrEqual(26);
    expect(Math.abs(count(dialed, 'a') - count(dialed, 'b'))).toBeLessThanOrEqual(1);
  });

  it('dials a watched torrent first without starving the others', async () => {
    const { add, dialed } = setup(500);
    add('idle', 1).find(200);
    add('warmup', 4).find(200);
    await Bun.sleep(300);
    const first = dialed.slice(0, 51);
    expect(first).toHaveLength(51);
    // 16 to 1: the square of their priorities
    expect(count(first, 'idle')).toBeGreaterThanOrEqual(3);
    expect(count(first, 'idle')).toBeLessThanOrEqual(4);
  });

  it('dials again once a slot is freed just after it was asked to', async () => {
    const { add, dialed } = setup(500);
    const torrent = add('a', 1);
    torrent.slots = 1;
    torrent.find(3);
    await Bun.sleep(50);
    expect(dialed).toHaveLength(1);
    // WebTorrent asks for the next peer, then the closed connection gives its slot back
    torrent._drain();
    torrent.slots++;
    await Bun.sleep(50);
    expect(dialed).toHaveLength(2);
  });

  it('forgets a destroyed torrent', async () => {
    const { add, dialed } = setup(500);
    const torrent = add('gone', 1);
    torrent.find(5);
    torrent.destroyed = true;
    torrent._queue = null as never;
    add('b', 1).find(2);
    await Bun.sleep(50);
    expect(dialed).toEqual(['b', 'b']);
  });
});
