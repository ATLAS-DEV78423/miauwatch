import {
  claimStartPriority,
  TORRENT_PRIORITY,
  torrentDownloadCap,
  torrentPriority,
} from '../../src/engine/torrent-priority';

describe('torrent priority', () => {
  it('starts torrents by how soon someone will watch them', () => {
    expect(claimStartPriority('playback')).toBe(TORRENT_PRIORITY.playback);
    expect(claimStartPriority('warmup')).toBe(TORRENT_PRIORITY.warmup);
    expect(claimStartPriority('prefetch')).toBe(TORRENT_PRIORITY.background);
    expect(claimStartPriority('watched')).toBe(TORRENT_PRIORITY.background);
    expect(claimStartPriority('watchlist')).toBe(TORRENT_PRIORITY.idle);
  });

  it('puts an open stream above every claim and otherwise takes the strongest claim', () => {
    expect(torrentPriority({ streams: 1, claimKinds: ['watchlist'] })).toBe(
      TORRENT_PRIORITY.streaming
    );
    expect(torrentPriority({ streams: 0, claimKinds: ['watchlist', 'warmup', 'prefetch'] })).toBe(
      TORRENT_PRIORITY.warmup
    );
    expect(torrentPriority({ streams: 0, claimKinds: [] })).toBe(TORRENT_PRIORITY.idle);
  });

  it('caps torrents nobody watches only while a stream buffers under a global limit', () => {
    const downloadLimit = 1_000_000;
    expect(torrentDownloadCap({ streams: 0, streamBuffering: true, downloadLimit })).toBe(250_000);
    expect(torrentDownloadCap({ streams: 1, streamBuffering: true, downloadLimit })).toBe(-1);
    expect(torrentDownloadCap({ streams: 0, streamBuffering: false, downloadLimit })).toBe(-1);
    expect(torrentDownloadCap({ streams: 0, streamBuffering: true, downloadLimit: 0 })).toBe(-1);
    expect(torrentDownloadCap({ streams: 0, streamBuffering: true, downloadLimit: Infinity })).toBe(
      -1
    );
    expect(torrentDownloadCap({ streams: 0, streamBuffering: true, downloadLimit: 2 })).toBe(1);
  });

  it('holds every racing source to the same share of the limit', () => {
    const race = { streams: 0, streamBuffering: false, downloadLimit: 1_000_000, raceSize: 5 };
    expect(torrentDownloadCap(race)).toBe(200_000);
    expect(torrentDownloadCap({ ...race, streamBuffering: true })).toBe(100_000);
    expect(torrentDownloadCap({ ...race, streams: 1 })).toBe(-1);
    // The downloads beside a race leave it the line; a stream keeps its own.
    const beside = { streams: 0, streamBuffering: false, downloadLimit: 1_000_000, racing: true };
    expect(torrentDownloadCap(beside)).toBe(250_000);
    expect(torrentDownloadCap({ ...beside, streams: 1 })).toBe(-1);
    expect(torrentDownloadCap({ ...race, downloadLimit: 0 })).toBe(-1);
  });
});
