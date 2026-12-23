import type { RemuxSyncedTrack, SyncMeasurement } from '@miauwatch/service-contracts';

import type { SyncMap } from '@entities/sync-map.entity';
import type { ProbeResult } from '@services/playback/audio-playback.service';

import { MIN_SYNC_CONFIDENCE, qualityLabel, SyncedTracksService } from './synced-tracks.service';

const A = { source: { id: 1 }, filePath: 'film.mkv' };

const english: ProbeResult = {
  streams: [{ codec_type: 'video' }, { codec_type: 'audio', tags: { language: 'eng' } }],
};

const measurement = (overrides: Partial<SyncMeasurement> = {}): SyncMeasurement => ({
  pieces: [{ aStart: 0, aEnd: 100, bStart: 9, rate: 1 }],
  confidence: 1,
  rejected: null,
  method: 'audio-onsets',
  version: 1,
  windows: 16,
  inliers: 16,
  ...overrides,
});

let nextId = 1;
const row = (overrides: Partial<SyncMap> = {}, result = measurement()): SyncMap =>
  ({
    id: nextId++,
    aSourceId: 1,
    aFilePath: 'film.mkv',
    aAudio: 0,
    bSourceId: 2,
    bFilePath: 'film.ita.mkv',
    bAudio: 1,
    bDub: 0,
    language: 'it',
    state: 'complete',
    confidence: result.confidence,
    rejected: result.rejected,
    result: JSON.stringify(result),
    ...overrides,
  }) as SyncMap;

/** B's probe: Italian 5.1 first, English after (the bridge). */
const bProbe = JSON.stringify({
  streams: [
    { codec_type: 'video' },
    { codec_type: 'audio', channels: 6, tags: { language: 'ita', title: 'Italiano 5.1' } },
    { codec_type: 'audio', channels: 2, tags: { language: 'eng' } },
  ],
});

const setup = (rows: SyncMap[], options: { complete?: boolean; supported?: boolean } = {}) => {
  const deps = {
    maps: { forSource: jest.fn(async () => rows) },
    probes: { find: jest.fn(async () => bProbe) },
    isFileComplete: jest.fn(async () => options.complete ?? true),
    supported: () => options.supported ?? true,
  };
  return { service: new SyncedTracksService(deps), deps };
};

describe('SyncedTracksService', () => {
  it('lays in the dub of a confident map, as B’s probe describes it', async () => {
    const { service } = setup([row()]);
    expect(await service.forFile(A, english)).toEqual([
      {
        source: { sourceId: 2, filePath: 'film.ita.mkv', matchKind: 'movie' },
        audioIndex: 0,
        pieces: measurement().pieces,
        channels: 6,
        language: 'ita',
        title: 'Italiano 5.1',
      },
    ]);
  });

  it('takes the most confident map per language', async () => {
    const { service } = setup([
      row({ bSourceId: 3 }, measurement({ confidence: 0.7 })),
      row({ bSourceId: 4 }, measurement({ confidence: 0.95 })),
    ]);
    expect((await service.forFile(A, english)).map(track => track.source.sourceId)).toEqual([4]);
  });

  it.each([
    ['rejected', row({}, measurement({ rejected: 'no-match', pieces: [] }))],
    ['not confident', row({}, measurement({ confidence: MIN_SYNC_CONFIDENCE - 0.01 }))],
    ['still pending', row({ state: 'pending', result: null })],
    [
      'contradicted by the pictures',
      row(
        {},
        measurement({
          video: {
            verdict: 'disagrees',
            windows: 6,
            usable: 4,
            matched: 0,
            skew: 0,
            spread: 0,
            cutsSnapped: 0,
            cutsAmbiguous: 0,
          },
        })
      ),
    ],
    ['in a language the file has', row({ language: 'en' })],
    ['onto another file', row({ aFilePath: 'other.mkv' })],
  ])('leaves out a map %s', async (_label, map) => {
    expect(await setup([map]).service.forFile(A, english)).toEqual([]);
  });

  it('needs B stored whole, unless the remux already has the track', async () => {
    const { service } = setup([row()], { complete: false });
    expect(await service.forFile(A, english)).toEqual([]);
    const built: RemuxSyncedTrack = {
      source: { sourceId: 2, filePath: 'film.ita.mkv', matchKind: 'movie' },
      audioIndex: 0,
      pieces: measurement().pieces,
      channels: 6,
      language: 'ita',
      title: 'Italiano 5.1',
    };
    expect(await service.forFile(A, english, [built])).toEqual([built]);
  });

  it('plays a partly downloaded B in a live conversion while its source streams', async () => {
    const { deps } = setup([row()], { complete: false });
    const sources = new Map([
      [2, { id: 2, transport: 'torrent', broadcasters: 12 }],
      [3, { id: 3, transport: 'torrent', broadcasters: 0 }],
    ]);
    const streamable = jest.fn(
      (source: { transport: string; broadcasters: number }) =>
        source.transport === 'http' || source.broadcasters > 0
    );
    const service = new SyncedTracksService({
      ...deps,
      sources: { findById: jest.fn(async (id: number) => sources.get(id) ?? null) } as never,
      streamable: streamable as never,
    });
    // The remux is built in one pass: it still waits for B whole
    expect(await service.forFile(A, english)).toEqual([]);
    const live = await service.forFile(A, english, [], false);
    expect(live.map(track => track.source.sourceId)).toEqual([2]);

    // A B nobody shares is not offered, nor one this server saw fail
    sources.set(2, { id: 2, transport: 'torrent', broadcasters: 0 });
    expect(await service.forFile(A, english, [], false)).toEqual([]);
    streamable.mockReturnValue(false);
    sources.set(2, { id: 2, transport: 'http', broadcasters: 0 });
    expect(await service.forFile(A, english, [], false)).toEqual([]);
  });

  it('adds nothing when media-load cannot build synced tracks', async () => {
    const { service, deps } = setup([row()], { supported: false });
    expect(await service.forFile(A, english)).toEqual([]);
    expect(deps.maps.forSource).not.toHaveBeenCalled();
  });

  describe('offerFor', () => {
    /** A: 4K, English only; B: 720p with the Italian dub. */
    const aProbe = JSON.stringify({
      streams: [
        { codec_type: 'video', height: 2160 },
        { codec_type: 'audio', tags: { language: 'eng' } },
      ],
    });
    const bProbe720 = JSON.stringify({
      streams: [{ codec_type: 'video', height: 720 }, ...JSON.parse(bProbe).streams.slice(1)],
    });
    const B = {
      source: { id: 2, quality: '720p' },
      filePath: 'film.ita.mkv',
      matchKind: 'movie',
    } as never;

    const offering = (rows: SyncMap[]) => {
      const { deps } = setup(rows);
      deps.probes.find.mockImplementation((async (sourceId: number) =>
        sourceId === 1 ? aProbe : bProbe720) as never);
      return new SyncedTracksService({
        ...deps,
        sources: { findById: jest.fn(async () => ({ quality: '2160p' })) } as never,
      });
    };

    it('offers A’s picture with the synced track, placed after A’s own tracks', async () => {
      expect(await offering([row()]).offerFor(B, 'ita')).toEqual({
        sourceId: 1,
        filePath: 'film.mkv',
        audioTrackIndex: 1,
        video: { quality: '4K', language: 'en' },
        audio: { quality: '720p', language: 'it' },
      });
    });

    it('offers nothing in another language, for a rejected map or for episodes', async () => {
      expect(await offering([row()]).offerFor(B, 'en')).toBeNull();
      expect(await offering([row()]).offerFor(B, undefined)).toBeNull();
      const rejected = row({}, measurement({ rejected: 'too few windows' as never }));
      expect(await offering([rejected]).offerFor(B, 'it')).toBeNull();
      const episode = { ...(B as object), matchKind: 'episode' } as never;
      expect(await offering([row()]).offerFor(episode, 'it')).toBeNull();
    });

    it('offers only the map from the A it was asked for', async () => {
      const service = offering([row()]);
      const A = { sourceId: 1, filePath: 'film.mkv' };
      expect(await service.offerFor(B, 'ita', A)).toMatchObject({ sourceId: 1 });
      expect(await service.offerFor(B, 'ita', { ...A, filePath: 'other.mkv' })).toBeNull();
      expect(await service.offerFor(B, 'ita', { ...A, sourceId: 9 })).toBeNull();
    });

    it('offers the track in the language asked for when B brings several', async () => {
      const probe = {
        streams: [
          { codec_type: 'video', height: 720 },
          { codec_type: 'audio', tags: { language: 'ita' } },
          { codec_type: 'audio', tags: { language: 'ger' } },
        ],
      };
      const { deps } = setup([row(), row({ language: 'de', bDub: 1 })]);
      deps.probes.find.mockImplementation((async (sourceId: number) =>
        sourceId === 1 ? aProbe : JSON.stringify(probe)) as never);
      const service = new SyncedTracksService(deps);
      // A's own track, then German and Italian
      expect(await service.offerFor(B, 'de')).toMatchObject({ audioTrackIndex: 1 });
      expect(await service.offerFor(B, 'it')).toMatchObject({ audioTrackIndex: 2 });
    });

    it('offers nothing when A already speaks the language', async () => {
      const service = offering([row({ language: 'en' })]);
      expect(await service.offerFor(B, 'en')).toBeNull();
    });
  });
});

describe('qualityLabel', () => {
  const video = (height: number): ProbeResult => ({
    streams: [{ codec_type: 'video', height } as never],
  });

  it('names the picture by its height, else by the source', () => {
    expect(qualityLabel(video(2160), null)).toBe('4K');
    expect(qualityLabel(video(1080), null)).toBe('1080p');
    expect(qualityLabel(video(800), null)).toBe('720p');
    expect(qualityLabel(video(480), null)).toBe('480p');
    // A widescreen release: its width names it
    expect(
      qualityLabel({ streams: [{ codec_type: 'video', width: 1920, height: 804 }] }, null)
    ).toBe('1080p');
    expect(qualityLabel(null, { quality: '1080p' } as never)).toBe('1080p');
    expect(qualityLabel(null, null)).toBeNull();
  });
});
