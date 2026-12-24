import { raceClaimKey } from '@miauwatch/service-contracts';
import type { Torrent } from 'webtorrent';
// @ts-expect-error The fork's piece selections, untyped: used to check what a pass leaves selected
import { Selections } from 'webtorrent/lib/selections.js';

import { ClaimSelection } from '../../../src/engine/download/claim-selection';
import { HttpTorrent } from '../../../src/engine/download/http-torrent';
import { PlaybackBandwidth } from '../../../src/engine/download/playback-bandwidth';
import { PlaybackState } from '../../../src/engine/download/playback-state';
import type { TorrentAttacher } from '../../../src/engine/download/torrent-attacher';
import type { StorageService } from '../../../src/storage/storage.service';
import { advanceTimersByTimeAsync, type AnyMock, testConfig } from '../../helpers/engine';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => (resolve = done));
  return { promise, resolve };
};

const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};

const fakeTorrent = () =>
  ({
    path: '/downloads/a',
    pieceLength: 4,
    pieces: new Array(4),
    destroyed: false,
    files: [{ path: 'a.mkv', offset: 0, length: 16, select: jest.fn(), deselect: jest.fn() }],
    select: jest.fn(),
    deselect: jest.fn(),
    _select: jest.fn(),
    _deselect: jest.fn(),
    critical: jest.fn(),
    bitfield: { get: () => false },
    setPriority: jest.fn(),
    throttleDownloadSpeed: jest.fn(),
  }) as unknown as Torrent & { files: Array<{ select: AnyMock }>; _select: AnyMock };

interface SelectionItem {
  from: number;
  to: number;
  priority: number;
  isStreamSelection?: boolean;
}

/**
 * A torrent of one 4-piece Matroska file whose selections are WebTorrent's own, applied as its
 * torrent does (`select`, `deselect`, `_select`, `_deselect`), and its downloaded pieces.
 */
const selectingTorrent = () => {
  const selections = new Selections();
  const downloaded = new Set<number>();
  const select = (from: number, to: number, priority: number, isStreamSelection = false) => {
    selections.insert({ from, to, offset: 0, priority, isStreamSelection });
    selections.sort((a: SelectionItem, b: SelectionItem) => b.priority - a.priority);
  };
  const torrent = {
    path: '/downloads/a',
    pieceLength: 4,
    pieces: new Array(4),
    destroyed: false,
    bitfield: { get: (piece: number) => downloaded.has(piece) },
    select: (from: number, to: number, priority: number) => select(from, to, priority),
    deselect: (from: number, to: number) => selections.remove({ from, to }),
    _select: (from: number, to: number, priority: number, _notify: unknown, stream: boolean) =>
      select(from, to, priority, stream),
    _deselect: (from: number, to: number, stream: boolean) =>
      selections.remove({ from, to, isStreamSelection: stream }),
    files: [] as unknown[],
  };
  torrent.files = [
    {
      path: 'a.mkv',
      offset: 0,
      length: 16,
      select: (priority: number) => torrent.select(0, 3, priority),
      deselect: () => torrent.deselect(0, 3),
    },
  ];
  const state = () =>
    (selections._items as SelectionItem[])
      .map(({ from, to, priority, isStreamSelection }) => ({
        from,
        to,
        priority,
        stream: !!isStreamSelection,
      }))
      .sort((a, b) => a.from - b.from || a.priority - b.priority);
  return { torrent: torrent as unknown as Torrent, state, downloaded, select };
};

describe('ClaimSelection', () => {
  const setup = () => {
    const torrent = fakeTorrent();
    const storageService = {
      getStorageBySource: jest.fn(async () => ({ location: torrent.path })),
      getLiveClaims: jest.fn(async () => [] as unknown[]),
    };
    const changed = jest.fn();
    const selection = new ClaimSelection(
      storageService as unknown as StorageService,
      { torrentAt: () => torrent } as unknown as TorrentAttacher,
      changed
    );
    return { selection, storageService, torrent, changed };
  };

  it('applies one source’s selection changes in order', async () => {
    const { selection, storageService } = setup();
    const first = deferred();
    const order: string[] = [];
    storageService.getLiveClaims
      .mockImplementationOnce(async () => {
        order.push('first started');
        await first.promise;
        order.push('first done');
        return [];
      })
      .mockImplementationOnce(async () => {
        order.push('second started');
        return [];
      });

    const firstPass = selection.reconcileSelection(1);
    const secondPass = selection.reconcileSelection(1);
    await flush();
    expect(order).toEqual(['first started']);

    first.resolve();
    await Promise.all([firstPass, secondPass]);
    expect(order).toEqual(['first started', 'first done', 'second started']);
  });

  it('keeps going after a failed pass and reports every pass, failed or not', async () => {
    const { selection, storageService, changed } = setup();
    storageService.getLiveClaims.mockRejectedValueOnce(new Error('db down'));

    await expect(selection.reconcileSelection(1)).rejects.toThrow('db down');
    await expect(selection.reconcileSelection(1)).resolves.toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('holds a paused source empty until it is resumed', async () => {
    const { selection, storageService, torrent } = setup();
    storageService.getLiveClaims.mockResolvedValue([
      { path: 'a.mkv', kind: 'watched', ownerKey: 'm:1', rangeStart: 0, rangeEnd: null },
    ]);

    await expect(selection.pauseDownload(1)).resolves.toBe(true);
    await selection.reconcileSelection(1);
    expect(torrent.files[0].select).not.toHaveBeenCalled();

    await expect(selection.resumeDownload(1)).resolves.toBe(true);
    expect(torrent.files[0].select).toHaveBeenCalledTimes(1);
  });

  it('fetches a whole-file claim’s tail ahead of its body', async () => {
    const { selection, storageService, torrent } = setup();
    storageService.getLiveClaims.mockResolvedValue([
      { path: 'a.mkv', kind: 'prefetch', ownerKey: 'm:1', rangeStart: 0, rangeEnd: null },
    ]);

    await selection.reconcileSelection(1);

    expect(torrent.files[0].select).toHaveBeenCalledWith(1);
    expect(torrent._select).toHaveBeenCalledWith(0, 3, 2, expect.any(Function), true);
  });

  it('fetches only the opening while racing, and the tail once it has won', async () => {
    const { selection, storageService, torrent } = setup();
    const racing = {
      path: 'a.mkv',
      kind: 'warmup',
      ownerKey: raceClaimKey(4, 'a'),
      rangeStart: 0,
      rangeEnd: 4,
    };
    storageService.getLiveClaims.mockResolvedValue([racing]);
    await selection.reconcileSelection(1);
    expect(torrent.select).toHaveBeenCalledWith(0, 0, 1);
    expect(torrent.critical).toHaveBeenCalledWith(0, 0);
    expect(torrent._select).not.toHaveBeenCalled();

    storageService.getLiveClaims.mockResolvedValue([racing, { ...racing, ownerKey: 'm:1' }]);
    await selection.reconcileSelection(1);
    expect(torrent._select).toHaveBeenCalledWith(0, 3, 2, expect.any(Function), true);
  });

  it('keeps the file at its claim’s priority beside its tail, until the claim goes', async () => {
    const { torrent, state } = selectingTorrent();
    const claims = jest.fn(async () => [
      { path: 'a.mkv', kind: 'prefetch', ownerKey: 'm:1', rangeStart: 0, rangeEnd: null },
    ]);
    const selection = new ClaimSelection(
      {
        getStorageBySource: async () => ({ location: torrent.path }),
        getLiveClaims: claims,
      } as unknown as StorageService,
      { torrentAt: () => torrent } as unknown as TorrentAttacher,
      () => undefined
    );

    await selection.reconcileSelection(1);
    // Twice: the pass before is replaced, not added to.
    await selection.reconcileSelection(1);
    expect(state()).toEqual([
      { from: 0, to: 3, priority: 1, stream: false },
      { from: 0, to: 3, priority: 2, stream: true },
    ]);

    claims.mockResolvedValue([]);
    await selection.reconcileSelection(1);
    expect(state()).toEqual([]);
  });

  it('leaves a reader’s selection alone once the tail it matches is downloaded', async () => {
    const { torrent, state, downloaded, select } = selectingTorrent();
    const claims = jest.fn(async () => [
      { path: 'a.mkv', kind: 'prefetch', ownerKey: 'm:1', rangeStart: 0, rangeEnd: null },
    ]);
    const selection = new ClaimSelection(
      {
        getStorageBySource: async () => ({ location: torrent.path }),
        getLiveClaims: claims,
      } as unknown as StorageService,
      { torrentAt: () => torrent } as unknown as TorrentAttacher,
      () => undefined
    );
    await selection.reconcileSelection(1);
    // WebTorrent drops the downloaded tail itself; a reader then selects the same range.
    for (const piece of [0, 1, 2, 3]) downloaded.add(piece);
    const tail = state().findIndex(item => item.stream);
    expect(tail).toBeGreaterThanOrEqual(0);
    select(0, 3, 5, true);
    claims.mockResolvedValue([]);
    await selection.reconcileSelection(1);
    expect(state()).toEqual(
      expect.arrayContaining([{ from: 0, to: 3, priority: 5, stream: true }])
    );
  });

  it('leaves the tail of a file whose index is not at the end to the body', async () => {
    const { selection, storageService, torrent } = setup();
    (torrent.files[0] as { path: string }).path = 'a.avi';
    storageService.getLiveClaims.mockResolvedValue([
      { path: 'a.avi', kind: 'prefetch', ownerKey: 'm:1', rangeStart: 0, rangeEnd: null },
    ]);

    await selection.reconcileSelection(1);

    expect(torrent.files[0].select).toHaveBeenCalledWith(1);
    expect(torrent.select).not.toHaveBeenCalled();
    expect(torrent._select).not.toHaveBeenCalled();
  });
});

describe('PlaybackBandwidth', () => {
  const setup = () => {
    const torrent = fakeTorrent();
    const storageService = {
      getLiveClaims: jest.fn(async () => [] as unknown[]),
      getStorageBySource: jest.fn(),
      getSpeculativeSourceIds: jest.fn(async () => [] as number[]),
    };
    const playback = new PlaybackState();
    const selection = {
      pauseDownload: jest.fn(),
      resumeDownload: jest.fn(async (_sourceId: number) => true),
      isPaused: jest.fn((_sourceId: number) => false),
    };
    const bandwidth = new PlaybackBandwidth(
      storageService as unknown as StorageService,
      testConfig(),
      {
        client: { torrents: [torrent] },
        all: () => [torrent],
        torrentAt: () => torrent,
      } as unknown as TorrentAttacher,
      playback,
      selection as unknown as ClaimSelection,
      () => new Set([1])
    );
    return { bandwidth, storageService, torrent, playback, selection };
  };

  it('coalesces refreshes requested during a pass into one more pass', async () => {
    const { bandwidth, storageService } = setup();
    const gate = deferred();
    storageService.getLiveClaims.mockImplementationOnce(async () => {
      await gate.promise;
      return [];
    });

    bandwidth.refreshTorrentPriorities();
    bandwidth.refreshTorrentPriorities();
    bandwidth.refreshTorrentPriorities();
    gate.resolve();
    await flush();

    expect(storageService.getLiveClaims).toHaveBeenCalledTimes(2);
  });

  it('sets a torrent’s priority and cap only when they change', async () => {
    const { bandwidth, torrent, playback, storageService } = setup();
    bandwidth.refreshTorrentPriorities();
    await flush();
    bandwidth.refreshTorrentPriorities();
    await flush();
    expect(torrent.setPriority).toHaveBeenCalledTimes(1);
    // Uncapped is WebTorrent's default, so nothing is throttled yet.
    expect(torrent.throttleDownloadSpeed).not.toHaveBeenCalled();

    // Another source's stream is buffering (no layout yet): this torrent is capped, once.
    playback.openStream(5, 'movie.mkv');
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    bandwidth.refreshTorrentPriorities();
    await flush();
    bandwidth.refreshTorrentPriorities();
    await flush();
    expect(torrent.throttleDownloadSpeed).toHaveBeenCalledTimes(1);
    expect(torrent.setPriority).toHaveBeenCalledTimes(1);
  });

  it('limits a racing source to its share, and lifts the limit once the race is over', async () => {
    const { bandwidth, torrent, storageService } = setup();
    storageService.getLiveClaims.mockResolvedValue([
      { kind: 'warmup', ownerKey: raceClaimKey(4, 'a') },
    ]);
    bandwidth.refreshTorrentPriorities();
    await flush();
    const limit = Number(testConfig().getOrThrow('CONTENT_DOWNLOAD_LIMIT'));
    expect(torrent.throttleDownloadSpeed).toHaveBeenLastCalledWith(Math.round(limit / 4));

    storageService.getLiveClaims.mockResolvedValue([{ kind: 'warmup', ownerKey: 'm:1' }]);
    bandwidth.refreshTorrentPriorities();
    await flush();
    expect(torrent.throttleDownloadSpeed).toHaveBeenLastCalledWith(-1);
  });

  it('slows the other downloads while sources race, until the race is over', async () => {
    const [racer, other] = [fakeTorrent(), fakeTorrent()];
    let racing = true;
    const bandwidth = new PlaybackBandwidth(
      {
        getLiveClaims: async (id: number) =>
          id === 1
            ? [{ kind: 'warmup', ownerKey: racing ? raceClaimKey(5, 'a') : 'm:1' }]
            : [{ kind: 'watched', ownerKey: 'user:x' }],
      } as unknown as StorageService,
      testConfig(),
      // The download comes before the racer: the order must not matter
      { all: () => [other, racer] } as unknown as TorrentAttacher,
      new PlaybackState(),
      {} as unknown as ClaimSelection,
      torrent => new Set([(torrent as unknown) === racer ? 1 : 2])
    );
    const limit = Number(testConfig().getOrThrow('CONTENT_DOWNLOAD_LIMIT'));
    bandwidth.refreshTorrentPriorities();
    await flush();
    expect(other.throttleDownloadSpeed).toHaveBeenLastCalledWith(Math.round(limit / 4));
    expect(racer.throttleDownloadSpeed).toHaveBeenLastCalledWith(Math.round(limit / 5));

    racing = false;
    bandwidth.refreshTorrentPriorities();
    await flush();
    expect(other.throttleDownloadSpeed).toHaveBeenLastCalledWith(-1);
    expect(racer.throttleDownloadSpeed).toHaveBeenLastCalledWith(-1);
  });

  it('resumes only the sources it paused for playback', async () => {
    const { bandwidth, storageService, playback, selection } = setup();
    playback.openStream(9, 'movie.mkv');
    // The stream's source has no layout yet, so it is still buffering.
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    storageService.getSpeculativeSourceIds.mockResolvedValue([2, 3, 9]);
    selection.pauseDownload.mockImplementation(async (id: number) => id === 2);

    await bandwidth.pauseSpeculativeDownloads(9);
    expect(selection.pauseDownload.mock.calls).toEqual([[2], [3]]);

    await bandwidth.resumeSpeculativeDownloads();
    expect(selection.resumeDownload.mock.calls).toEqual([[2]]);
  });

  it('leaves a race running when a stream opens', async () => {
    const { bandwidth, storageService, playback, selection } = setup();
    playback.openStream(9, 'movie.mkv');
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    storageService.getSpeculativeSourceIds.mockResolvedValue([2, 3]);
    storageService.getLiveClaims.mockImplementation((async (id: number) => [
      { kind: 'warmup', ownerKey: id === 2 ? raceClaimKey(3, 'a') : 'details:x' },
    ]) as never);
    selection.pauseDownload.mockResolvedValue(true);

    await bandwidth.pauseSpeculativeDownloads(9);
    await bandwidth.yieldToBufferingPlayback(2);
    expect(selection.pauseDownload.mock.calls).toEqual([[3]]);
  });

  describe('a better picture for whoever is watching', () => {
    const upgrading = () => {
      const context = setup();
      const { playback, storageService, selection, torrent } = context;
      let paused = false;
      selection.pauseDownload.mockImplementation(async () => (paused = true));
      selection.resumeDownload.mockImplementation(async () => !(paused = false));
      selection.isPaused.mockImplementation(() => paused);
      const pieces = new Uint8Array(13);
      const verify = (first: number, last: number) => {
        for (let piece = first; piece <= last; piece++) pieces[piece >> 3]! |= 0x80 >> piece % 8;
      };
      Object.assign(torrent, { bitfield: { buffer: pieces, get: () => false } });
      storageService.getStorageBySource.mockResolvedValue({
        location: '/downloads/a',
        encryptedLayout: { pieceLength: 1, files: [{ path: 'b.mkv', offset: 0, length: 100 }] },
      });
      storageService.getSpeculativeSourceIds.mockResolvedValue([2, 3]);
      storageService.getLiveClaims.mockImplementation((async (id: number) => [
        { kind: 'warmup', ownerKey: id === 2 ? 'better-video:x' : 'details:x' },
      ]) as never);
      playback.openStream(9, 'b.mkv');
      const reader = Symbol('reader');
      playback.addReader(reader, 9, 'b.mkv', 10);
      playback.moveReader(reader, 0.2);
      return { ...context, verify, reader, isPaused: () => paused };
    };

    it('downloads beside an unfinished stream only while that has its read-ahead', async () => {
      const { bandwidth, verify, playback, reader, isPaused, selection } = upgrading();
      verify(0, 28);
      await bandwidth.yieldToBufferingPlayback(2);
      expect(isPaused()).toBe(true);

      verify(29, 29);
      bandwidth.balanceUpgrades();
      await flush();
      expect(isPaused()).toBe(false);

      // The reader moved past what is stored ahead of it
      playback.moveReader(reader, 0.25);
      bandwidth.balanceUpgrades();
      await flush();
      expect(isPaused()).toBe(true);
      // Never another speculative download
      expect(selection.resumeDownload.mock.calls.flat()).not.toContain(3);
    });

    it('downloads on beside a direct link, unless that keeps its reader waiting long', async () => {
      const { bandwidth, playback, isPaused, torrent } = upgrading();
      Object.setPrototypeOf(torrent, HttpTorrent.prototype);
      // Nothing of the read-ahead is stored, and a read waits for its next piece
      const read = Symbol('read');
      playback.blockedReads(9).set(read, Date.now() - 5_000);
      await bandwidth.yieldToBufferingPlayback(2);
      expect(isPaused()).toBe(false);

      playback.blockedReads(9).set(read, Date.now() - 20_000);
      bandwidth.balanceUpgrades();
      await flush();
      expect(isPaused()).toBe(true);

      playback.blockedReads(9).delete(read);
      bandwidth.balanceUpgrades();
      await flush();
      expect(isPaused()).toBe(false);
    });

    it('asks for the read-ahead of every stream of a file', async () => {
      const { bandwidth, verify, playback, isPaused } = upgrading();
      verify(0, 60);
      // Opened, but still in the header: it says nothing about where anyone is
      playback.openStream(9, 'b.mkv');
      const other = Symbol('other');
      playback.addReader(other, 9, 'b.mkv', 10);
      await bandwidth.yieldToBufferingPlayback(2);
      expect(isPaused()).toBe(false);

      playback.moveReader(other, 0.7);
      bandwidth.balanceUpgrades();
      await flush();
      expect(isPaused()).toBe(true);

      playback.removeReader(other);
      playback.closeStream(9, 'b.mkv');
      bandwidth.balanceUpgrades();
      await flush();
      expect(isPaused()).toBe(false);
    });

    it('stops once a read of a direct link has waited too long, with nothing else happening', async () => {
      jest.useFakeTimers();
      try {
        const { bandwidth, playback, isPaused, torrent } = upgrading();
        Object.setPrototypeOf(torrent, HttpTorrent.prototype);
        playback.blockedReads(9).set(Symbol('read'), Date.now());
        bandwidth.balanceUpgrades();
        await flush();
        await advanceTimersByTimeAsync(14_900);
        await flush();
        expect(isPaused()).toBe(false);
        await advanceTimersByTimeAsync(200);
        await flush();
        expect(isPaused()).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it('stops as soon as a read of the stream waits', async () => {
      const { bandwidth, verify, playback, isPaused } = upgrading();
      verify(0, 60);
      await bandwidth.yieldToBufferingPlayback(2);
      expect(isPaused()).toBe(false);
      playback.blockedReads(9).set(Symbol('read'), 1);
      bandwidth.balanceUpgrades();
      await flush();
      expect(isPaused()).toBe(true);
    });

    it('leaves other speculative downloads waiting for the whole file', async () => {
      const { bandwidth, verify, selection } = upgrading();
      verify(0, 60);
      await bandwidth.yieldToBufferingPlayback(3);
      expect(selection.pauseDownload).toHaveBeenCalledWith(3);
    });
  });

  it('resumes a source when its stream ends while the pause is pending', async () => {
    const { bandwidth, storageService, playback, selection } = setup();
    playback.openStream(9, 'movie.mkv');
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    storageService.getSpeculativeSourceIds.mockResolvedValue([2]);
    const pause = deferred();
    selection.pauseDownload.mockImplementation(async () => {
      await pause.promise;
      return true;
    });

    const pausing = bandwidth.pauseSpeculativeDownloads(9);
    await flush();
    // The stream ends; its readiness check already sees the pending pause and resumes it.
    playback.closeStream(9, 'movie.mkv');
    await bandwidth.resumeSpeculativeDownloadsWhenPlaybackReady();
    expect(selection.resumeDownload.mock.calls).toEqual([[2]]);

    // That resume may have landed before the pause did, so the pause resumes it once more.
    pause.resolve();
    await pausing;
    expect(selection.resumeDownload.mock.calls).toEqual([[2], [2]]);
    await bandwidth.resumeSpeculativeDownloads();
    expect(selection.resumeDownload).toHaveBeenCalledTimes(2);
  });

  it('resumes a source whose stream ended while its pause was being rechecked', async () => {
    const { bandwidth, storageService, playback, selection } = setup();
    playback.openStream(9, 'movie.mkv');
    const recheck = deferred();
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    storageService.getSpeculativeSourceIds.mockResolvedValue([2]);
    selection.pauseDownload.mockImplementation(async () => {
      // The recheck after the pause waits on this storage lookup.
      storageService.getStorageBySource.mockImplementationOnce(async () => {
        await recheck.promise;
        return { location: '/other' };
      });
      return true;
    });

    const pausing = bandwidth.pauseSpeculativeDownloads(9);
    await flush();
    playback.closeStream(9, 'movie.mkv');
    await bandwidth.resumeSpeculativeDownloadsWhenPlaybackReady();
    expect(selection.resumeDownload.mock.calls).toEqual([[2]]);

    recheck.resolve();
    await pausing;
    expect(selection.resumeDownload.mock.calls).toEqual([[2]]);
  });

  it('keeps a source whose resume failed for the next readiness check', async () => {
    const { bandwidth, storageService, playback, selection } = setup();
    playback.openStream(9, 'movie.mkv');
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    storageService.getSpeculativeSourceIds.mockResolvedValue([2]);
    selection.pauseDownload.mockResolvedValue(true);
    await bandwidth.pauseSpeculativeDownloads(9);

    selection.resumeDownload.mockRejectedValueOnce(new Error('busy'));
    await bandwidth.resumeSpeculativeDownloads();
    await bandwidth.resumeSpeculativeDownloads();
    expect(selection.resumeDownload.mock.calls).toEqual([[2], [2]]);
  });

  it('keeps a source whose resume did nothing for the next readiness check', async () => {
    const { bandwidth, storageService, playback, selection } = setup();
    playback.openStream(9, 'movie.mkv');
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    storageService.getSpeculativeSourceIds.mockResolvedValue([2]);
    selection.pauseDownload.mockResolvedValue(true);
    await bandwidth.pauseSpeculativeDownloads(9);

    selection.resumeDownload.mockResolvedValueOnce(false);
    await bandwidth.resumeSpeculativeDownloads();
    await bandwidth.resumeSpeculativeDownloads();
    await bandwidth.resumeSpeculativeDownloads();
    expect(selection.resumeDownload.mock.calls).toEqual([[2], [2]]);
  });

  it('keeps a source an earlier pause tracks when a later pause of it does nothing', async () => {
    const { bandwidth, storageService, playback, selection } = setup();
    playback.openStream(9, 'movie.mkv');
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    storageService.getSpeculativeSourceIds.mockResolvedValue([2]);
    selection.pauseDownload.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await bandwidth.pauseSpeculativeDownloads(9);
    await bandwidth.pauseSpeculativeDownloads(9);
    await bandwidth.resumeSpeculativeDownloads();
    expect(selection.resumeDownload.mock.calls).toEqual([[2]]);
  });

  it('reports a failed pause only after the others settle, keeping them for the resume', async () => {
    const { bandwidth, storageService, playback, selection } = setup();
    playback.openStream(9, 'movie.mkv');
    storageService.getStorageBySource.mockResolvedValue({ location: '/other' });
    storageService.getSpeculativeSourceIds.mockResolvedValue([2, 3]);
    const slow = deferred();
    selection.pauseDownload.mockImplementation(async (id: number) => {
      if (id === 2) throw new Error('pause failed');
      await slow.promise;
      return true;
    });

    let rejected = false;
    const pausing = bandwidth.pauseSpeculativeDownloads(9).catch(() => (rejected = true));
    await flush();
    expect(rejected).toBe(false);

    slow.resolve();
    await pausing;
    expect(rejected).toBe(true);
    await bandwidth.resumeSpeculativeDownloads();
    expect(selection.resumeDownload.mock.calls).toEqual([[3]]);
  });
});
