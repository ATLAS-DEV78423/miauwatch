import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';

import { afterEach, describe, expect, it } from 'bun:test';
import MemoryChunkStore from 'memory-chunk-store';
import WebTorrent, { type Torrent } from 'webtorrent';

import { BlockRescuer } from '../../src/engine/block-rescuer';

const BLOCK = 16 * 1024;

class FakeWire extends EventEmitter {
  destroyed = false;
  peerChoking = false;
  peerPieces = { get: () => true };
  requests: Array<{ piece: number; offset: number }> = [];
  constructor(public speed: number) {
    super();
  }
  downloadSpeed = () => this.speed;
  asked = (piece = 0) =>
    this.requests.filter(item => item.piece === piece).map(item => item.offset / BLOCK);
}

/** A torrent of one 4-block piece that requests blocks as WebTorrent does. */
class FakeTorrent extends EventEmitter {
  destroyed = false;
  wires: FakeWire[] = [];
  _critical = [true];
  _selections = { _items: [{ from: 0, to: 0, offset: 0 }] };
  piece = {
    _buffer: new Array<unknown>(4),
    _cancellations: [] as number[],
    _reservations: 0,
    _chunks: 4,
    cancel: (block: number) => void this.piece._cancellations.push(block),
  };
  pieces = [this.piece];
  connect(speed: number, blocks = 0): FakeWire {
    const wire = new FakeWire(speed);
    this.wires.push(wire);
    this.emit('wire', wire);
    for (let block = 0; block < blocks; block++) this._request(wire, 0);
    return wire;
  }
  _request(wire: FakeWire, piece: number): boolean {
    const block = this.piece._cancellations.pop() ?? this.piece._reservations++;
    wire.requests.push({ piece, offset: block * BLOCK });
    return true;
  }
}

const torrents: EventEmitter[] = [];
const watched = () => {
  const torrent = new FakeTorrent();
  new BlockRescuer().watch(torrent as unknown as Torrent);
  torrents.push(torrent);
  return torrent;
};

afterEach(() => torrents.splice(0).forEach(torrent => torrent.emit('close')));

describe('BlockRescuer', () => {
  it("asks a fast peer for a slow peer's blocks", async () => {
    const torrent = watched();
    torrent.connect(1_000, 4);
    const fast = torrent.connect(1_000_000);
    await Bun.sleep(350);
    expect(fast.asked().sort()).toEqual([0, 1, 2, 3]);
  });

  it('still counts on a peer that was fast before it ran out of requests', async () => {
    const torrent = watched();
    const slow = torrent.connect(1_000_000, 4);
    const idle = torrent.connect(1_000_000);
    await Bun.sleep(350);
    expect(idle.asked()).toEqual([]);
    slow.speed = 0;
    idle.speed = 0;
    await Bun.sleep(300);
    expect(idle.asked()).toHaveLength(4);
  });

  it('leaves blocks with a peer about to deliver them, and never asks more than three', async () => {
    const torrent = watched();
    torrent.connect(900_000, 4);
    const similar = torrent.connect(1_000_000);
    await Bun.sleep(350);
    expect(similar.asked()).toEqual([]);

    const crowded = watched();
    crowded.connect(1, 4);
    const helpers = [2_000, 40_000, 1_000_000, 1_000_000].map(speed => crowded.connect(speed));
    await Bun.sleep(1_000);
    const total = helpers.reduce((sum, wire) => sum + wire.asked().length, 0);
    expect(total).toBeGreaterThanOrEqual(4);
    expect(total).toBeLessThanOrEqual(8);
  });

  it('leaves alone pieces that are not urgent, not selected, or still have blocks to ask for', async () => {
    const background = watched();
    background._critical = [];
    const deselected = watched();
    deselected._selections._items = [];
    const unfinished = watched();
    const fast = [background, deselected, unfinished].map(torrent => {
      torrent.connect(1_000, torrent === unfinished ? 3 : 4);
      return torrent.connect(1_000_000);
    });
    await Bun.sleep(350);
    expect(fast.flatMap(wire => wire.asked())).toEqual([]);
  });

  it('finishes a piece when a peer goes silent holding part of it', async () => {
    const offline = { dht: false, tracker: false, lsd: false, utp: false, utPex: false };
    const size = 1024 * 1024;
    const film = Object.assign(randomBytes(size), { name: 'film.bin' });
    const store = MemoryChunkStore;
    const clients: WebTorrent[] = [];
    const client = () => {
      const created = new WebTorrent(offline as ConstructorParameters<typeof WebTorrent>[0]);
      clients.push(created);
      return created;
    };
    // Passes the first bytes on, then nothing more, without closing
    const link = async (port: number, bytesPerSecond: number, limit: number) => {
      const server = net.createServer(near => {
        const far = net.connect(port, '127.0.0.1');
        near.pipe(far);
        let sent = 0;
        let free = 0;
        far.on('data', chunk => {
          sent += chunk.length;
          if (sent > limit) return;
          free = Math.max(free, performance.now()) + (chunk.length / bytesPerSecond) * 1000;
          setTimeout(() => near.destroyed || near.write(chunk), free - performance.now());
        });
        near.on('error', () => far.destroy()).on('close', () => far.destroy());
        far.on('error', () => near.destroy());
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      servers.push(server);
      return `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    };
    const servers: net.Server[] = [];
    try {
      const seeds = await Promise.all(
        [client(), client()].map(
          seed =>
            new Promise<{ port: number; file: Uint8Array }>(resolve =>
              seed.seed(film, { store, pieceLength: size, announce: [] } as never, torrent =>
                resolve({
                  port: (seed as unknown as { torrentPort: number }).torrentPort,
                  file: torrent.torrentFile!,
                })
              )
            )
        )
      );
      const torrent = client().add(seeds[0].file, {
        store,
        deselect: true,
        announce: [],
      } as never);
      new BlockRescuer().watch(torrent);
      await new Promise<void>(resolve => torrent.once('ready', resolve));
      torrent.select(0, 0, 1);
      torrent.critical(0, 0);
      const verified = new Promise<void>(resolve =>
        (torrent as unknown as EventEmitter).once('verified', () => resolve())
      );
      torrent.addPeer(await link(seeds[0].port, 1e6, size / 4));
      torrent.addPeer(await link(seeds[1].port, 1e6, Infinity));
      const outcome = await Promise.race([
        verified.then(() => 'verified'),
        Bun.sleep(8_000).then(() => 'stuck'),
      ]);
      expect(outcome).toBe('verified');
    } finally {
      servers.forEach(server => server.close());
      clients.forEach(created => created.destroy());
    }
  }, 15_000);
});
