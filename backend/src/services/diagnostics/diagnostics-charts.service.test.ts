import { DiagnosticsChartsService } from './diagnostics-charts.service';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A round time: the newest bucket starts now, so it has lasted 1 ms. */
const NOW = Date.UTC(2026, 11, 19, 12);

const setup = () => {
  const mediaLoadClient = {
    getTransferBuckets: jest.fn().mockResolvedValue([]),
    getTransferHistory: jest.fn().mockResolvedValue([]),
    getVpnHistory: jest.fn().mockResolvedValue([]),
  };
  const sourcesClient = {
    providers: jest.fn().mockResolvedValue([]),
    searchHistory: jest.fn().mockResolvedValue([]),
  };
  const service = new DiagnosticsChartsService({
    mediaLoadClient,
    sourcesClient,
    now: () => NOW,
  });
  return { service, mediaLoadClient, sourcesClient };
};

describe('DiagnosticsChartsService', () => {
  it('splits every source’s transfer by torrent and HTTP on a zero-filled axis', async () => {
    const { service, mediaLoadClient } = setup();
    mediaLoadClient.getTransferBuckets.mockResolvedValue([
      { at: NOW - HOUR, torrentDownloadSpeed: 1000, httpDownloadSpeed: 200, uploadSpeed: 50 },
    ]);
    const chart = await service.transfers(1);
    expect(mediaLoadClient.getTransferBuckets).toHaveBeenCalledWith(NOW - DAY);
    expect(chart.bucketMs).toBe(5 * MINUTE);
    expect(chart.points).toHaveLength(289);
    expect(chart.points.find(point => point.at === NOW - HOUR)).toEqual({
      at: NOW - HOUR,
      torrentDownload: 1000,
      httpDownload: 200,
      torrentUpload: 50,
      httpUpload: 0,
    });
    expect(chart.points[0]).toMatchObject({ torrentDownload: 0, httpDownload: 0 });
  });

  it('averages 5-minute transfer buckets into hours over a week', async () => {
    const { service, mediaLoadClient } = setup();
    mediaLoadClient.getTransferBuckets.mockResolvedValue([
      { at: NOW - 2 * HOUR, torrentDownloadSpeed: 1200, httpDownloadSpeed: 0, uploadSpeed: 0 },
      {
        at: NOW - 2 * HOUR + 5 * MINUTE,
        torrentDownloadSpeed: 1200,
        httpDownloadSpeed: 0,
        uploadSpeed: 0,
      },
    ]);
    const chart = await service.transfers(7);
    expect(chart.bucketMs).toBe(HOUR);
    // Two busy 5-minute buckets of twelve: a sixth of the speed over the hour
    expect(chart.points.find(point => point.at === NOW - 2 * HOUR)?.torrentDownload).toBe(200);
  });

  it('reports VPN uptime only when the VPN is in use', async () => {
    const { service, mediaLoadClient } = setup();
    expect(await service.vpn(1)).toMatchObject({ inUse: false, uptimePercent: null });

    mediaLoadClient.getVpnHistory.mockResolvedValue([
      { at: NOW - 3 * HOUR, protectedMinutes: 60, unprotectedMinutes: 0 },
      { at: NOW - 2 * HOUR, protectedMinutes: 45, unprotectedMinutes: 15 },
    ]);
    const chart = await service.vpn(1);
    expect(chart).toMatchObject({ inUse: true, uptimePercent: 87.5, bucketMs: HOUR });
    expect(chart.points.find(point => point.at === NOW - 2 * HOUR)?.uptimePercent).toBe(75);
    expect(chart.points.find(point => point.at === NOW - HOUR)?.uptimePercent).toBeNull();
  });

  it('counts searches by provider with their names, busiest first', async () => {
    const { service, sourcesClient } = setup();
    sourcesClient.providers.mockResolvedValue([
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta' },
    ]);
    sourcesClient.searchHistory.mockResolvedValue([
      { providerId: 'a', hour: NOW - 2 * HOUR, searches: 2, succeeded: 2, failed: 0 },
      { providerId: 'b', hour: NOW - 2 * HOUR, searches: 5, succeeded: 3, failed: 2 },
      { providerId: 'gone', hour: NOW - HOUR, searches: 1, succeeded: 0, failed: 1 },
    ]);
    const chart = await service.providerSearches(1);
    expect(chart.providers.map(provider => [provider.id, provider.name])).toEqual([
      ['b', 'Beta'],
      ['a', 'Alpha'],
      ['gone', 'gone'],
    ]);
    expect(chart.points.find(point => point.at === NOW - 2 * HOUR)?.providers).toEqual({
      a: { searches: 2, succeeded: 2, failed: 0 },
      b: { searches: 5, succeeded: 3, failed: 2 },
    });
    expect(chart.points).toHaveLength(25);
  });

  it('asks for one provider’s searches, and still charts them without provider names', async () => {
    const { service, sourcesClient } = setup();
    sourcesClient.providers.mockRejectedValue(new Error('offline'));
    sourcesClient.searchHistory.mockResolvedValue([
      { providerId: 'a', hour: NOW - HOUR, searches: 1, succeeded: 1, failed: 0 },
    ]);
    const chart = await service.providerSearches(30, 'a');
    expect(sourcesClient.searchHistory).toHaveBeenCalledWith(NOW - 30 * DAY, 'a');
    expect(chart.bucketMs).toBe(DAY);
    expect(chart.providers).toEqual([{ id: 'a', name: 'a', searches: 1, succeeded: 1, failed: 0 }]);
  });

  it('averages one source’s 5-second samples, idle ones counting as zero', async () => {
    const { service, mediaLoadClient } = setup();
    // An hour in 15-second buckets: two samples of three
    mediaLoadClient.getTransferHistory.mockResolvedValue([
      {
        at: NOW - 30_000,
        downloadSpeed: 900,
        uploadSpeed: 30,
        peers: 3,
        httpDownloadSpeed: 300,
        seeders: 2,
        leechers: 1,
      },
      { at: NOW - 25_000, downloadSpeed: 600, uploadSpeed: 0, peers: 3 },
    ]);
    const chart = await service.sourceTransfer(7, 1);
    expect(mediaLoadClient.getTransferHistory).toHaveBeenCalledWith(7, NOW - HOUR);
    expect(chart.bucketMs).toBe(15_000);
    expect(chart.points.find(point => point.at === NOW - 30_000)).toEqual({
      at: NOW - 30_000,
      torrentDownload: 400,
      httpDownload: 100,
      upload: 10,
      seeders: 0.7,
      leechers: 0.3,
    });
  });
});
