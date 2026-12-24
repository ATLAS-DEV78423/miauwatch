import type { Torrent } from 'webtorrent';

const BLOCK_BYTES = 16 * 1024;
const CHECK_MS = 250;
/** Peers asked for the same block at once, at most. */
const MAX_HOLDERS = 3;
/** What an answer from another peer costs before any data: a round trip, in seconds. */
const ROUND_TRIP_SECONDS = 0.25;
/** A block moves only to a peer expected to deliver it this many times sooner. */
const MIN_GAIN = 2;
/** How much of its best recent speed an idle peer is still credited with, per check. */
const SPEED_MEMORY = 0.95;

interface RescueWire {
  destroyed: boolean;
  type?: string;
  peerChoking: boolean;
  peerPieces: { get(index: number): boolean };
  requests: Array<{ piece: number; offset: number }>;
  downloadSpeed(): number;
  on(event: 'download', listener: () => void): unknown;
}

interface RescuePiece {
  _buffer: unknown[] | null;
  _cancellations: number[] | null;
  _reservations: number;
  _chunks: number;
  cancel(block: number): void;
}

/** The parts of WebTorrent's torrent the rescuer drives; not in its public types. */
interface RescueTorrent {
  destroyed: boolean;
  wires: RescueWire[];
  pieces: Array<RescuePiece | null>;
  _critical: boolean[];
  _selections: { _items: Array<{ from: number; to: number; offset: number }> };
  _request(wire: RescueWire, piece: number, hotswap: boolean): boolean;
}

interface WireState {
  /** When it last sent data or, if later, when it was first seen owing some. */
  heardAt: number;
  owing: boolean;
  /** Best recent speed, bytes per second: an idle peer's measured speed falls to nothing. */
  best: number;
}

interface Owed {
  block: number;
  holders: RescueWire[];
  /** Seconds until the first of its holders is expected to deliver it. */
  eta: number;
}

/**
 * Moves the last blocks of an urgent piece off slow or silent peers. WebTorrent asks one peer for
 * each block, and gives it to another only when data arrives, from a peer that is fast at that
 * moment: once everything else is downloaded, a piece waits for its slowest peer, or 30 s for one
 * that went silent. Here the critical pieces with nothing left to ask for are looked at on a
 * timer, and their late blocks are also asked from peers expected to deliver them sooner.
 */
export class BlockRescuer {
  /** Watch a torrent until it closes; call it before it has any peer. */
  watch(added: Torrent): void {
    const torrent = added as unknown as RescueTorrent;
    const states = new WeakMap<RescueWire, WireState>();
    const timer = setInterval(() => this.rescue(torrent, states), CHECK_MS);
    timer.unref?.();
    added.on('wire', added => {
      const wire = added as unknown as RescueWire;
      const state: WireState = { heardAt: performance.now(), owing: false, best: 0 };
      states.set(wire, state);
      wire.on('download', () => (state.heardAt = performance.now()));
    });
    added.once('close', () => clearInterval(timer));
  }

  private rescue(torrent: RescueTorrent, states: WeakMap<RescueWire, WireState>): void {
    if (torrent.destroyed || !torrent.wires.length) return;
    const now = performance.now();
    const urgent = new Map<number, Map<number, Owed>>();
    for (const wire of torrent.wires) {
      const state = states.get(wire);
      if (!state || wire.destroyed || wire.type === 'webSeed') continue;
      const owing = wire.requests.length > 0;
      if (owing && !state.owing) state.heardAt = now;
      state.owing = owing;
      let speed = wire.downloadSpeed();
      state.best = Math.max(speed, state.best * SPEED_MEMORY);
      // The measured speed is a mean of seconds: silence tells sooner that a peer stopped
      const silent = (now - state.heardAt) / 1000;
      if (silent > 1) speed = Math.min(speed, BLOCK_BYTES / silent);
      wire.requests.forEach(({ piece, offset }, position) => {
        if (!torrent._critical[piece]) return;
        const block = Math.floor(offset / BLOCK_BYTES);
        const eta = ((position + 1) * BLOCK_BYTES) / Math.max(1, speed);
        const blocks = urgent.get(piece) ?? new Map<number, Owed>();
        urgent.set(piece, blocks);
        const owed = blocks.get(block);
        if (owed) {
          owed.holders.push(wire);
          owed.eta = Math.min(owed.eta, eta);
        } else blocks.set(block, { block, holders: [wire], eta });
      });
    }
    if (!urgent.size) return;

    const helpers = torrent.wires
      .filter(wire => !wire.destroyed && !wire.peerChoking && (states.get(wire)?.best ?? 0) > 0)
      .sort((a, b) => states.get(b)!.best - states.get(a)!.best);
    for (const index of [...urgent.keys()].sort((a, b) => a - b)) {
      const piece = torrent.pieces[index];
      // Blocks nobody was asked for yet go first, the usual way
      if (!piece?._buffer || piece._cancellations?.length || piece._reservations < piece._chunks)
        continue;
      if (!isSelected(torrent, index)) continue;
      const late = [...urgent.get(index)!.values()].sort((a, b) => b.eta - a.eta);
      for (const owed of late) {
        if (piece._buffer[owed.block] || owed.holders.length >= MAX_HOLDERS) continue;
        for (const wire of helpers) {
          if (owed.holders.includes(wire) || !wire.peerPieces.get(index)) continue;
          const eta =
            ROUND_TRIP_SECONDS +
            ((wire.requests.length + 1) * BLOCK_BYTES) / states.get(wire)!.best;
          if (owed.eta < eta * MIN_GAIN) continue;
          // Given back, it is the block the next request for this piece takes. The late answer
          // still counts if it comes first.
          piece.cancel(owed.block);
          if (torrent._request(wire, index, false)) break;
          // This peer has as many requests as it can take
          piece._cancellations!.pop();
        }
      }
    }
  }
}

function isSelected(torrent: RescueTorrent, index: number): boolean {
  return torrent._selections._items.some(
    ({ from, to, offset }) => index >= from + offset && index <= to
  );
}
