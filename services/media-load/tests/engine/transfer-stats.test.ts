import { describe, expect, it } from 'bun:test';
import type { Torrent } from 'webtorrent';

import { HttpTorrent } from '../../src/engine/download/http-torrent';
import { TransferStats } from '../../src/engine/transfer-stats';
import { testDatabase } from '../helpers/engine';

type FakeWire = { type: string; isSeeder: boolean; downloaded: number };
type FakeTorrent = {
  path: string;
  received: number;
  uploaded: number;
  numPeers: number;
  wires?: FakeWire[];
};
const NO_SPLIT = { httpDownloadSpeed: 0, seeders: 0, leechers: 0 };

const setup = async () => {
  const database = await testDatabase();
  for (const id of [1, 2]) {
    await database.getSourceRepository().put({
      id,
      hash: String(id).repeat(40),
      magnetLink: 'magnet:?xt=urn:btih:' + String(id).repeat(40),
      size: 0,
    });
    await database.getStorageRepository().create({ sourceId: id, location: `/downloads/${id}` });
  }
  const torrents: FakeTorrent[] = [];
  const repository = database.getTransferRepository();
  const stats = new TransferStats({ torrents: torrents as unknown as Torrent[] }, repository, {
    windowSamples: 5,
    retentionMs: 60 * 60 * 1000,
  });
  /** Five ticks a second apart, starting at `start`; returns the window's end. */
  const window = (start: number, each?: () => void) => {
    for (let second = 1; second <= 5; second++) {
      each?.();
      stats.tick(start + second * 1000);
    }
    return start + 5000;
  };
  return { database, repository, stats, torrents, window };
};

describe('TransferStats', () => {
  it('averages speeds and peers over the window and adds bytes to the totals', async () => {
    const { repository, stats, torrents, window } = await setup();
    const torrent = { path: '/downloads/1', received: 0, uploaded: 0, numPeers: 0 };
    torrents.push(torrent);
    // Opening window: the torrent started at 0 bytes.
    (stats as unknown as { windowStart: number }).windowStart = 0;
    let peers = 0;
    const end = window(0, () => {
      torrent.numPeers = ++peers * 2; // 2, 4, 6, 8, 10: average 6
      torrent.received += 1_000_000;
      torrent.uploaded += 100_000;
    });
    expect(stats.liveFor(1)).toEqual({
      downloadSpeed: 1_000_000,
      uploadSpeed: 100_000,
      peers: 6,
      ...NO_SPLIT,
    });
    expect(repository.history(1)).toEqual([
      { at: end, downloadSpeed: 1_000_000, uploadSpeed: 100_000, peers: 6, ...NO_SPLIT },
    ]);

    window(end, () => {
      torrent.received += 500_000;
    });
    expect(stats.states().get(1)).toEqual({
      downloadSpeed: 500_000,
      uploadSpeed: 0,
      peers: 10,
      ...NO_SPLIT,
      totalDownloaded: 7_500_000,
      totalUploaded: 500_000,
    });
    expect(repository.history(1, end)).toHaveLength(1);
  });

  it('counts direct HTTP downloads as HTTP even without web seed wires', async () => {
    const { stats, torrents, window } = await setup();
    const http = new HttpTorrent({
      hash: '1'.repeat(40),
      filename: 'movie.mp4',
      path: '/downloads/1',
      size: 1_000_000,
      link: () => undefined,
      onLinkRefused: () => undefined,
      openStore: () => {
        throw new Error('No store needed for transfer counters');
      },
    });
    torrents.push(http);
    const start = window(Date.now());
    window(start, () => {
      http.received += 1000;
    });
    expect(stats.liveFor(1)).toMatchObject({
      downloadSpeed: 1000,
      httpDownloadSpeed: 1000,
      seeders: 0,
      leechers: 0,
    });
  });

  it('splits web seed bytes from peers, counts seeders and leechers, and sums every source in 5-minute buckets', async () => {
    const { repository, stats, torrents, window } = await setup();
    const webSeed: FakeWire = { type: 'webSeed', isSeeder: true, downloaded: 0 };
    const seeder: FakeWire = { type: 'tcpOutgoing', isSeeder: true, downloaded: 0 };
    const leecher: FakeWire = { type: 'utpIncoming', isSeeder: false, downloaded: 0 };
    const first = {
      path: '/downloads/1',
      received: 0,
      uploaded: 0,
      numPeers: 3,
      wires: [webSeed, seeder, leecher],
    };
    const second = { path: '/downloads/2', received: 0, uploaded: 0, numPeers: 1, wires: [] };
    torrents.push(first, second);
    (stats as unknown as { windowStart: number }).windowStart = 0;
    let tick = 0;
    const end = window(0, () => {
      first.received += 2000;
      webSeed.downloaded += 500;
      first.uploaded += 100;
      second.received += 1000;
      // The leecher leaves for the last two ticks: 3 of 5 ticks, 0.6 on average
      if (++tick === 4) first.wires = [webSeed, seeder];
    });
    expect(stats.liveFor(1)).toEqual({
      downloadSpeed: 2000,
      uploadSpeed: 100,
      peers: 3,
      httpDownloadSpeed: 500,
      seeders: 1,
      leechers: 0.6,
    });
    expect(repository.history(1)[0]).toMatchObject({ httpDownloadSpeed: 500, seeders: 1 });
    // 10 000 + 5 000 bytes from peers, 2 500 from the web seed, 500 up, over 300 seconds
    expect(repository.buckets(-1)).toEqual([
      { at: 0, torrentDownloadSpeed: 42, httpDownloadSpeed: 8, uploadSpeed: 2 },
    ]);
    window(end, () => {
      first.received += 300_000;
    });
    expect(repository.buckets(-1)[0]!.torrentDownloadSpeed).toBe(5042);
    expect(repository.buckets(0)).toEqual([]);
  });

  it('records the VPN state by minute and reports hours with the VPN in use', async () => {
    const { repository } = await setup();
    const hour = 60 * 60 * 1000;
    for (let minute = 0; minute < 60; minute++)
      repository.recordVpn(minute * 60_000 + 5, minute < 45 ? 'protected' : 'unprotected');
    repository.recordVpn(hour + 1000, 'disabled');
    repository.recordVpn(2 * hour, 'protected');
    repository.recordVpn(2 * hour + 30_000, 'unprotected'); // the same minute: replaced
    expect(repository.vpnHours(-1)).toEqual([
      { at: 0, protectedMinutes: 45, unprotectedMinutes: 15 },
      { at: 2 * hour, protectedMinutes: 0, unprotectedMinutes: 1 },
    ]);
    repository.pruneHistory(hour);
    expect(repository.vpnHours(-1).map(entry => entry.at)).toEqual([2 * hour]);
  });

  it('keeps totals across a re-added torrent whose counters restart', async () => {
    const { stats, torrents, window } = await setup();
    torrents.push({ path: '/downloads/2', received: 4000, uploaded: 0, numPeers: 1 });
    const end = window(0);
    torrents.splice(0, 1, { path: '/downloads/2', received: 1000, uploaded: 0, numPeers: 1 });
    window(end);
    expect(stats.states().get(2)?.totalDownloaded).toBe(5000);
  });

  it('skips idle samples and torrents without storage, and reports unloaded sources as idle', async () => {
    const { repository, stats, torrents, window } = await setup();
    torrents.push({ path: '/downloads/1', received: 0, uploaded: 0, numPeers: 0 });
    torrents.push({ path: '/tmp/metadata-lookup', received: 9000, uploaded: 0, numPeers: 3 });
    window(0);
    expect(repository.history(1)).toEqual([]);
    expect([...stats.states().keys()].sort()).toEqual([1, 2]);
    expect(stats.states().get(2)).toEqual({
      downloadSpeed: 0,
      uploadSpeed: 0,
      peers: 0,
      ...NO_SPLIT,
      totalDownloaded: 0,
      totalUploaded: 0,
    });
  });

  it('prunes samples older than the retention and drops them with their storage', async () => {
    const { database, repository, stats, torrents, window } = await setup();
    const torrent = { path: '/downloads/1', received: 0, uploaded: 0, numPeers: 1 };
    torrents.push(torrent);
    let end = window(0);
    expect(repository.history(1)).toHaveLength(1);
    end = window(end + 2 * 60 * 60 * 1000);
    expect(repository.history(1).map(sample => sample.at)).toEqual([end]);
    await database.getStorageRepository().deleteBySourceId(1);
    expect(repository.history(1)).toEqual([]);
    expect(stats.states().has(1)).toBe(false);
  });
});
