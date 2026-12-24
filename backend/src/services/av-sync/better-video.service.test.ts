import type { ContentSource } from '@entities/content-source.entity';
import type { ProbeResult } from '@services/playback/audio-playback.service';
import type { PlaybackTarget } from '@services/playback/playback-target';

import {
  AHEAD_TIMEOUT_MS,
  type BetterVideoRequest,
  BetterVideoService,
  LENGTH_TOLERANCE_SECONDS,
  MAX_CANDIDATES,
  MAX_PROBES,
  sameLength,
  SPEED_WATCH_MS,
} from './better-video.service';

const source = (
  id: number,
  quality: string | null,
  size = 4_000_000_000,
  extra: Partial<ContentSource> = {}
) => ({ id, quality, size, streamingScore: 0, transport: 'torrent', ...extra }) as ContentSource;

const target = (item: ContentSource): PlaybackTarget => ({
  source: item,
  filePath: `film-${item.id}.mkv`,
  matchKind: 'movie',
});

const probe = (height: number, duration: number, ...languages: string[]): ProbeResult => ({
  format: { duration: String(duration) },
  streams: [
    { codec_type: 'video', height },
    ...languages.map(language => ({ codec_type: 'audio', tags: { language } })),
  ],
});

const RUNTIME = 7_980;

describe('sameLength', () => {
  it('matches one edition across a PAL speed-up, and not another edition', () => {
    expect(sameLength(RUNTIME, RUNTIME + 20)).toBe(true);
    expect(sameLength(RUNTIME, (RUNTIME * 23.976) / 25)).toBe(true);
    expect(sameLength((RUNTIME * 23.976) / 25, RUNTIME)).toBe(true);
    expect(sameLength(RUNTIME, RUNTIME + LENGTH_TOLERANCE_SECONDS + 600)).toBe(false);
    expect(sameLength(null, RUNTIME)).toBe(true);
  });
});

describe('BetterVideoService', () => {
  const b = source(1, 'HD', 1_100_000_000);

  const setup = ({
    candidates,
    probes,
    speeds = {},
    outcomes = {},
    original = 'en',
    unplayable = [],
    failed = [],
    speedAt,
    readyAfter = {},
    position = async () => 0.4,
    fileLengths = {},
  }: {
    candidates: ContentSource[];
    probes: Record<number, ProbeResult>;
    speeds?: Record<number, number>;
    outcomes?: Record<number, 'failed' | 'playable' | 'rejected'>;
    original?: string | null;
    unplayable?: number[];
    failed?: number[];
    /** A source's speed over time, instead of `speeds`. */
    speedAt?: (id: number, clock: number) => number;
    /** When a source's window ahead of the viewer is downloaded (clock ms); at once otherwise. */
    readyAfter?: Record<number, number>;
    position?: () => Promise<number>;
    /** A file's length as media-load reports it; unknown otherwise. */
    fileLengths?: Record<number, number>;
  }) => {
    let clock = 0;
    const prepare = jest.fn(async (_playable: unknown, options: { sourceId: number }) => {
      // A source this client can't play: preparation falls back to another
      if (unplayable.includes(options.sourceId)) return { source: b, target: target(b) };
      const pinned = candidates.find(item => item.id === options.sourceId) ?? null;
      return { source: pinned, target: pinned ? target(pinned) : null };
    });
    const mediaLoad = {
      getStorageState: jest.fn(async () => null),
      predownload: jest.fn(async (_target: PlaybackTarget, _claim?: unknown) => true),
      isFileComplete: jest.fn(async () => false),
      warmSource: jest.fn(
        async (_target: PlaybackTarget, _bytes: number, _owner: string, _fraction?: number) => ({
          firstPiece: 0,
          lastPiece: 10,
        })
      ),
      getRangeProgress: jest.fn(async (id: number) => ({
        isComplete: clock >= (readyAfter[id] ?? 0),
      })),
      getWarmupTargetBytes: () => 64_000_000,
      getPlaybackHealth: jest.fn(async (id: number) => ({
        downloadSpeed: speedAt ? speedAt(id, clock) : (speeds[id] ?? 0),
        fileLength: fileLengths[id] ?? null,
      })),
      releaseClaims: jest.fn(async (_id: number, _owner?: string, _kind?: string) => undefined),
      removeStorageWithResult: jest.fn(async (_id: number, _conditions?: unknown) => ({
        status: 'removed',
      })),
    };
    const measure = jest.fn(
      async (a: ContentSource, _b?: ContentSource, _request?: unknown) =>
        outcomes[a.id] ?? 'rejected'
    );
    const service = new BetterVideoService({
      preparation: { prepare } as never,
      audio: { probeFile: async (item: PlaybackTarget) => probes[item.source.id]! } as never,
      mediaLoad: mediaLoad as never,
      pairing: { measure } as never,
      originalLanguage: async () => original,
      sources: async () => [b, ...candidates],
      hasFailed: id => failed.includes(id),
      sleep: async ms => {
        clock += ms;
      },
      now: () => clock,
    });
    const request = (overrides: Partial<BetterVideoRequest> = {}): BetterVideoRequest => ({
      key: 'k',
      viewer: 'user',
      playable: { kind: 'movie', mediaId: 7 } as never,
      b: target(b),
      language: 'it',
      preferences: { quality: 'auto', allowHevc: true },
      position,
      wanted: () => true,
      ...overrides,
    });
    return { service, request, prepare, mediaLoad, measure };
  };

  // 4 GB over 7 980 s needs ~0.5 MB/s, 0.6 MB/s with the margin
  const FAST = 2_000_000;

  it('tries original-audio sources one after the other and takes the first that passes', async () => {
    const sources = [2, 3, 4, 5, 6].map(id => source(id, '4K'));
    const { service, request, prepare, mediaLoad, measure } = setup({
      candidates: sources,
      probes: {
        1: probe(720, RUNTIME, 'ita'),
        2: probe(2160, RUNTIME + 1200, 'eng'), // another edition
        3: probe(2160, RUNTIME, 'eng'), // too slow
        4: probe(2160, RUNTIME, 'fre'), // no original audio
        5: probe(2160, RUNTIME, 'eng'), // can't be synced
        6: probe(2160, RUNTIME, 'eng'),
      },
      speeds: { 3: 100_000, 5: FAST, 6: FAST },
      outcomes: { 5: 'rejected', 6: 'playable' },
    });
    const found = await service.search(request());
    expect(found?.target.source.id).toBe(6);
    // Asked for the original language, the playing file left out
    expect(prepare.mock.calls[0]![1]).toMatchObject({
      sourceId: 2,
      resolveOnly: true,
      preferences: { audioLanguage: 'en' },
    });
    expect(measure.mock.calls.map(([a]) => a.id)).toEqual([5, 6]);
    expect(measure.mock.calls[1]![2]).toMatchObject({
      a: { target: { sourceId: 6 }, audioIndex: 0 },
      b: { target: { sourceId: 1 }, audioIndex: 0 },
    });
    // Warmed where the viewer is
    expect(mediaLoad.warmSource).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'film-3.mkv' }),
      64_000_000,
      expect.stringMatching(/^better-video:/),
      0.4
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    // Losers are released and their probe data removed; the winner is released after a while
    expect(mediaLoad.releaseClaims.mock.calls.map(([id]) => id).sort()).toEqual([2, 3, 4, 5, 6]);
    expect(mediaLoad.removeStorageWithResult.mock.calls.map(([id]) => id).sort()).toEqual([
      2, 3, 4, 5,
    ]);
  });

  it('shares a search between requests alike, not with another viewer or other limits', async () => {
    const { service, request } = setup({
      candidates: [source(2, '4K')],
      probes: { 1: probe(720, RUNTIME, 'ita'), 2: probe(2160, RUNTIME, 'ita') },
      speeds: { 2: FAST },
    });
    const first = service.search(request());
    expect(service.search(request())).toBe(first);
    expect(service.search(request({ viewer: 'other' }))).not.toBe(first);
    const limited = service.search(
      request({ preferences: { quality: 'auto', allowHevc: true, maxVideoQuality: 'FHD' } })
    );
    expect((await first)?.target.source.id).toBe(2);
    expect(await limited).toBeNull();
  });

  it('takes a better picture with the viewer’s own language without syncing it', async () => {
    const { service, request, measure } = setup({
      candidates: [source(2, '4K')],
      probes: { 1: probe(720, RUNTIME, 'ita'), 2: probe(2160, RUNTIME, 'eng', 'ita') },
      speeds: { 2: FAST },
    });
    const found = await service.search(request());
    expect(found).toMatchObject({ target: { source: { id: 2 } }, native: true });
    expect(measure).not.toHaveBeenCalled();
  });

  it('does not count candidates it could not inspect, or with neither language', async () => {
    const lost = Array.from({ length: MAX_CANDIDATES }, (_, index) => source(10 + index, '4K'));
    const deaf = Array.from({ length: 2 }, (_, index) => source(30 + index, '4K'));
    const good = source(40, 'FHD');
    const probes: Record<number, ProbeResult> = {
      1: probe(720, RUNTIME, 'ita'),
      40: probe(1080, RUNTIME, 'eng'),
    };
    for (const item of deaf) probes[item.id] = probe(2160, RUNTIME, 'fre');
    // `lost` has no probe: it can't be inspected
    const { service, request } = setup({
      candidates: [...lost, ...deaf, good],
      probes,
      speeds: { 40: FAST },
      outcomes: { 40: 'playable' },
    });
    expect((await service.search(request()))?.target.source.id).toBe(40);
  });

  it('leaves out torrents nobody seeds and sources that failed here, and ranks by swarm', async () => {
    const dead = source(2, '4K', undefined, { broadcasters: 0 });
    const failedHere = source(3, '4K', undefined, { broadcasters: 50 });
    const few = source(4, '4K', undefined, { broadcasters: 2 });
    const many = source(5, '4K', undefined, { broadcasters: 40 });
    const link = source(6, '4K', undefined, { broadcasters: 0, transport: 'http' } as never);
    const { service, request, prepare } = setup({
      candidates: [dead, failedHere, few, many, link],
      probes: { 1: probe(720, RUNTIME, 'ita') },
      failed: [3],
    });
    await service.search(request());
    expect(prepare.mock.calls.map(([, options]) => options.sourceId)).toEqual([5, 4, 6]);
  });

  it('judges the speed on its average, not a burst', async () => {
    const burst = setup({
      candidates: [source(2, '4K')],
      probes: { 1: probe(720, RUNTIME, 'ita'), 2: probe(2160, RUNTIME, 'eng', 'ita') },
      // Fast for a moment after the swarm is found, then a trickle
      speedAt: (_id, clock) => (clock <= 8_000 ? 2_500_000 : 100_000),
    });
    expect(await burst.service.search(burst.request())).toBeNull();
    const steady = setup({
      candidates: [source(2, '4K')],
      probes: { 1: probe(720, RUNTIME, 'ita'), 2: probe(2160, RUNTIME, 'eng', 'ita') },
      speedAt: () => FAST,
    });
    expect(await steady.service.search(steady.request())).not.toBeNull();
  });

  it('waits until a minute past the viewer is downloaded, following them as they watch', async () => {
    let at = 0.4;
    const { service, request, mediaLoad } = setup({
      candidates: [source(2, '4K')],
      probes: { 1: probe(720, RUNTIME, 'ita'), 2: probe(2160, RUNTIME, 'eng', 'ita') },
      speeds: { 2: FAST },
      readyAfter: { 2: SPEED_WATCH_MS + 60_000 },
      position: async () => {
        at += 0.002; // ~16 s of a 2 h 13 film per check
        return at;
      },
    });
    const found = await service.search(request());
    expect(found?.native).toBe(true);
    const windows = mediaLoad.warmSource.mock.calls.slice(1);
    // A minute of a 4 GB, 7 980 s file is ~36 MB at its rate, plus the margin and media-load's lead
    expect(windows[0]![1]).toBeGreaterThan(36_000_000 + 16 * 1024 * 1024);
    // Claimed again as the viewer moved on
    expect(new Set(windows.map(call => call[3])).size).toBeGreaterThan(1);
  });

  it('moves on from a source that never gets a minute ahead', async () => {
    const { service, request } = setup({
      candidates: [source(2, '4K'), source(3, 'FHD')],
      probes: {
        1: probe(720, RUNTIME, 'ita'),
        2: probe(2160, RUNTIME, 'eng', 'ita'),
        3: probe(1080, RUNTIME, 'eng', 'ita'),
      },
      speeds: { 2: FAST, 3: FAST },
      readyAfter: { 2: Number.POSITIVE_INFINITY },
    });
    expect((await service.search(request()))?.target.source.id).toBe(3);
    expect(AHEAD_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('watches a slow source for its whole window before giving up on it', async () => {
    const { service, request, mediaLoad } = setup({
      candidates: [source(2, '4K')],
      probes: { 1: probe(720, RUNTIME, 'ita'), 2: probe(2160, RUNTIME, 'eng') },
      speeds: { 2: 100_000 },
    });
    expect(await service.search(request())).toBeNull();
    expect(mediaLoad.getPlaybackHealth.mock.calls.length).toBeGreaterThanOrEqual(
      SPEED_WATCH_MS / 2_000 - 1
    );
  });

  it('tries the best label first, and skips equal or lower labels and sources that cannot play here', async () => {
    const hd = source(2, 'HD');
    const sd = source(3, 'SD');
    const fhd = source(4, 'FHD');
    const uhd = source(5, '4K');
    const { service, request, prepare, mediaLoad } = setup({
      candidates: [hd, sd, fhd, uhd],
      probes: {
        1: probe(720, RUNTIME, 'ita'),
        2: probe(720, RUNTIME, 'eng'),
        4: probe(1080, RUNTIME, 'eng'),
        5: probe(2160, RUNTIME, 'eng'),
      },
      unplayable: [5],
    });
    expect(await service.search(request())).toBeNull();
    // HD and SD are not above the playing HD file: never prepared or probed
    expect(prepare.mock.calls.map(([, options]) => options.sourceId)).toEqual([5, 4]);
    expect(mediaLoad.predownload.mock.calls.map(([item]) => item.source.id)).toEqual([4]);
  });

  it('judges an unlabelled playing file by its picture, a widescreen one by its width', async () => {
    const unlabelled = source(1, null, 1_100_000_000);
    const fhd = source(2, 'FHD');
    const uhd = source(3, '4K');
    const wide = (width: number, height: number, language: string): ProbeResult => ({
      format: { duration: String(RUNTIME) },
      streams: [
        { codec_type: 'video', width, height },
        { codec_type: 'audio', tags: { language } },
      ],
    });
    const { service, request, prepare } = setup({
      candidates: [fhd, uhd],
      probes: { 1: wide(1920, 800, 'ita'), 3: wide(3840, 1600, 'eng') },
      speeds: { 3: FAST },
      outcomes: { 3: 'playable' },
    });
    const found = await service.search(request({ b: target(unlabelled) }));
    expect(found?.target.source.id).toBe(3);
    // A 1920×800 file is 1080p: the FHD copy is no better and is never tried
    expect(prepare.mock.calls.map(([, options]) => options.sourceId)).toEqual([3]);
  });

  it("stays within the viewer's picture class, by label and then by picture", async () => {
    const uhd = source(2, '4K');
    const fhd = source(3, 'FHD');
    const unlabelled = source(4, null);
    const { service, request, prepare, measure } = setup({
      candidates: [uhd, fhd, unlabelled],
      probes: {
        1: probe(720, RUNTIME, 'ita'),
        3: probe(1080, RUNTIME, 'eng'),
        4: probe(2160, RUNTIME, 'eng'),
      },
      speeds: { 3: FAST, 4: FAST },
    });
    const limited = { quality: 'auto' as const, allowHevc: true, maxVideoQuality: 'FHD' as const };
    expect(await service.search(request({ preferences: limited }))).toBeNull();
    // The 4K label is never tried; the unlabelled 2160p file is dropped once probed
    expect(prepare.mock.calls.map(([, options]) => options.sourceId)).toEqual([3, 4]);
    expect(measure.mock.calls.map(([a]) => a.id)).toEqual([3]);
  });

  it("does not look when the playing file is already at the viewer's picture class", async () => {
    const { service, request, prepare } = setup({
      candidates: [source(2, '4K')],
      probes: { 1: probe(1080, RUNTIME, 'ita'), 2: probe(2160, RUNTIME, 'eng') },
    });
    const playing = target(source(1, 'FHD', 2_000_000_000));
    const limited = { quality: 'auto' as const, allowHevc: true, maxVideoQuality: 'FHD' as const };
    expect(await service.search(request({ b: playing, preferences: limited }))).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("stays within the viewer's bitrate, by size and then by the file's length", async () => {
    // Over 7 980 s: 20 GB is ~20 Mbit/s, 12 GB ~12 Mbit/s, 4 GB ~4 Mbit/s
    const heavy = source(2, '4K', 20_000_000_000);
    const unsized = source(3, '2K', 0);
    const lean = source(4, 'FHD');
    const { service, request, prepare } = setup({
      candidates: [heavy, unsized, lean],
      probes: {
        1: probe(720, RUNTIME, 'ita'),
        3: probe(1440, RUNTIME, 'eng', 'ita'),
        4: probe(1080, RUNTIME, 'eng', 'ita'),
      },
      speeds: { 3: FAST, 4: FAST },
      fileLengths: { 3: 12_000_000_000 },
    });
    const capped = { quality: 'auto' as const, allowHevc: true, maxBitrateKbps: 8_000 };
    const found = await service.search(request({ preferences: capped }));
    expect(found?.target.source.id).toBe(4);
    expect(prepare.mock.calls.map(([, options]) => options.sourceId)).toEqual([3, 4]);
  });

  it('counts only taller pictures toward its budget, and caps the probes', async () => {
    const tall = Array.from({ length: MAX_CANDIDATES + 2 }, (_, index) => source(10 + index, '4K'));
    const short = Array.from({ length: MAX_PROBES + 2 }, (_, index) => source(40 + index, '4K'));
    const probes: Record<number, ProbeResult> = { 1: probe(720, RUNTIME, 'ita') };
    for (const item of tall) probes[item.id] = probe(2160, RUNTIME, 'eng');
    for (const item of short) probes[item.id] = probe(720, RUNTIME, 'eng');
    // Taller ones all fail to sync: the budget of taller pictures ends the search
    const first = setup({
      candidates: tall,
      probes,
      speeds: Object.fromEntries(tall.map(item => [item.id, FAST])),
    });
    expect(await first.service.search(first.request())).toBeNull();
    expect(first.measure).toHaveBeenCalledTimes(MAX_CANDIDATES);
    // Labels that promise more than their pictures: only the probe cap ends it
    const second = setup({ candidates: short, probes });
    expect(await second.service.search(second.request())).toBeNull();
    expect(second.mediaLoad.predownload).toHaveBeenCalledTimes(MAX_PROBES);
    expect(second.measure).not.toHaveBeenCalled();
  });

  it('does not look when the viewer hears the original language, or it is unknown', async () => {
    for (const [language, original] of [
      ['en', 'en'],
      ['it', null],
    ] as const) {
      const { service, request, prepare } = setup({
        candidates: [source(2, '4K')],
        probes: { 1: probe(720, RUNTIME, 'ita', 'eng') },
        original,
      });
      expect(await service.search(request({ language }))).toBeNull();
      expect(prepare).not.toHaveBeenCalled();
    }
  });

  it('shares one search per key, and stops once no viewer wants it', async () => {
    const { service, request, prepare } = setup({
      candidates: [source(2, '4K')],
      probes: { 1: probe(720, RUNTIME, 'ita'), 2: probe(2160, RUNTIME, 'eng') },
    });
    const first = service.search(request({ wanted: () => false }));
    const second = service.search(request({ wanted: () => false }));
    expect(await first).toBeNull();
    expect(await second).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });
});
