import type { Torrent } from 'webtorrent';

/** The parts of WebTorrent's torrent the pacer drives; not in its public types. */
interface DialingTorrent {
  destroyed: boolean;
  priority?: number;
  /** Peers waiting to be dialed; null once destroyed. */
  _queue: unknown[] | null;
  /** Dials the first peer of the queue, within the client's connection limits. */
  _drain: () => void;
}

/**
 * Peers dialed per second, by all torrents together. A VPN link drops most of a burst of new
 * connections: measured through one, 3% of peers answered when 200 were dialed at once, 13% at 50
 * per second, 29% at 25 and 38% at 10, so about this rate connects the most peers.
 */
const DIALS_PER_SECOND = 25;

/**
 * Spreads the connections torrents open over time. WebTorrent dials every peer it has a free slot
 * for as soon as it learns of it, a hundred at once for a new torrent. Here its `_drain` only asks
 * for a turn. Turns go to the waiting torrents by weight, the square of their priority as in the
 * fork's connection budget, so a watched torrent dials first and no other is starved.
 */
export class DialPacer {
  /** Torrents that may have a peer to dial, and WebTorrent's own `_drain` of each. */
  private readonly waiting = new Map<DialingTorrent, () => void>();
  /** Each torrent's dials so far, over its weight: the lowest goes next. */
  private readonly turns = new WeakMap<DialingTorrent, number>();
  /** The turns of the last torrent dialed: where a torrent new to the queue starts from. */
  private lastTurn = 0;
  private lastDialAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly dialsPerSecond = DIALS_PER_SECOND) {}

  /** Pace a torrent's connections; call it before it has any peer. */
  pace(added: Torrent): void {
    const torrent = added as unknown as DialingTorrent;
    const dial = torrent._drain.bind(torrent);
    torrent._drain = () => {
      if (torrent.destroyed || !torrent._queue?.length) return;
      if (!this.waiting.has(torrent)) {
        this.waiting.set(torrent, dial);
        this.turns.set(torrent, Math.max(this.turns.get(torrent) ?? 0, this.lastTurn));
      }
      this.schedule();
    };
  }

  private schedule(): void {
    if (this.timer || !this.waiting.size) return;
    const due = this.lastDialAt + 1000 / this.dialsPerSecond - performance.now();
    // Never at once: a slot is freed just after WebTorrent asks for the next peer to take it
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.dialNext();
        this.schedule();
      },
      Math.max(0, Math.ceil(due))
    );
    this.timer.unref?.();
  }

  /** Dial one peer; torrents with none left, or at their limit, wait until they ask again. */
  private dialNext(): void {
    const order = [...this.waiting.keys()].sort((a, b) => this.turns.get(a)! - this.turns.get(b)!);
    for (const torrent of order) {
      const queued = torrent._queue?.length ?? 0;
      if (!torrent.destroyed && queued) this.waiting.get(torrent)!();
      if ((torrent._queue?.length ?? 0) >= queued) {
        this.waiting.delete(torrent);
        continue;
      }
      this.lastTurn = this.turns.get(torrent)!;
      this.turns.set(torrent, this.lastTurn + 1 / Math.max(1, torrent.priority ?? 1) ** 2);
      this.lastDialAt = performance.now();
      return;
    }
  }
}
