import type { SyncRequest, SyncStatus } from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';
import type { SyncMap } from '@entities/sync-map.entity';
import { syncKeyHash } from '@repositories/sync-map.repository';

import { choosePair, MAX_ATTEMPTS, probedFile, SyncPairingService } from './sync-pairing.service';

const NOW = Date.UTC(2026, 11, 1);

const source = (id: number, quality: string | null, streamingScore = 0) =>
  ({ id, quality, streamingScore }) as unknown as ContentSource;

const probe = (height: number, ...languages: string[]) =>
  JSON.stringify({
    streams: [
      { codec_type: 'video', height },
      ...languages.map(language =>
        language === 'commentary'
          ? { codec_type: 'audio', tags: { language: 'eng', title: 'Director commentary' } }
          : { codec_type: 'audio', tags: { language } }
      ),
    ],
  });

const candidate = (id: number, quality: string | null, result: string, streamingScore = 0) => ({
  source: source(id, quality, streamingScore),
  filePath: `film-${id}.mkv`,
  file: probedFile(result)!,
});

describe('choosePair', () => {
  it('pairs the viewer’s file with a better-looking file through their shared language', () => {
    const b = candidate(1, 'HD', probe(720, 'ita', 'eng'));
    const a = candidate(2, '4K', probe(2160, 'eng'));
    expect(choosePair(b, [b, a], 'it')).toEqual({
      a: { target: { sourceId: 2, filePath: 'film-2.mkv', matchKind: 'movie' }, audioIndex: 0 },
      b: {
        target: { sourceId: 1, filePath: 'film-1.mkv', matchKind: 'movie' },
        audioIndex: 1,
        dubIndex: 0,
      },
      video: true,
    });
  });

  it('skips sources that already speak the language, look no better, or have no tagged track', () => {
    const b = candidate(1, 'FHD', probe(1080, 'ita', 'eng'));
    expect(choosePair(b, [candidate(2, '4K', probe(2160, 'eng', 'ita'))], 'it')).toBeNull();
    expect(choosePair(b, [candidate(3, 'HD', probe(720, 'eng'))], 'it')).toBeNull();
    expect(choosePair(b, [candidate(5, '4K', probe(2160, 'und'))], 'it')).toBeNull();
  });

  it('compares A straight with the dub when they share no language, A’s English track first', () => {
    // An Italian-only release, and a taller one dubbed in Russian with English last
    const b = candidate(1, 'HD', probe(720, 'ita'));
    const wide = JSON.parse(probe(804, 'rus', 'rus', 'ukr', 'eng')) as {
      streams: Array<Record<string, unknown>>;
    };
    wide.streams[0]!.width = 1920;
    const a = candidate(2, 'FHD', JSON.stringify(wide));
    expect(choosePair(b, [a], 'it')).toEqual({
      a: { target: { sourceId: 2, filePath: 'film-2.mkv', matchKind: 'movie' }, audioIndex: 3 },
      b: { target: { sourceId: 1, filePath: 'film-1.mkv', matchKind: 'movie' }, audioIndex: 0 },
      video: true,
    });
    // Without English, A's first tagged track
    expect(choosePair(b, [candidate(3, '4K', probe(2160, 'und', 'fra'))], 'it')?.a.audioIndex).toBe(
      1
    );
  });

  it('prefers a bridge over the dub when A has a language B carries, wherever it is', () => {
    const b = candidate(1, 'HD', probe(720, 'ita', 'eng'));
    const a = candidate(2, '4K', probe(2160, 'rus', 'eng'));
    const pair = choosePair(b, [a], 'it')!;
    expect(pair.a.audioIndex).toBe(1);
    expect(pair.b).toMatchObject({ audioIndex: 1, dubIndex: 0 });
  });

  it('needs the language on the viewer’s file', () => {
    const b = candidate(1, 'HD', probe(720, 'eng'));
    expect(choosePair(b, [candidate(2, '4K', probe(2160, 'eng'))], 'it')).toBeNull();
  });

  it('picks the tallest picture, then quality, then streaming score', () => {
    const b = candidate(1, 'HD', probe(720, 'ita', 'eng'));
    const pick = (...others: ReturnType<typeof candidate>[]) =>
      choosePair(b, others, 'it')?.a.target.sourceId;
    expect(
      pick(candidate(2, 'FHD', probe(1080, 'eng')), candidate(3, '4K', probe(2160, 'eng')))
    ).toBe(3);
    expect(
      pick(candidate(2, '4K', probe(2160, 'eng'), 1), candidate(3, '4K', probe(2160, 'eng'), 5))
    ).toBe(3);
  });

  it('ranks by quality label when a height is unknown', () => {
    const b = candidate(1, 'HD', probe(0, 'ita', 'eng'));
    expect(choosePair(b, [candidate(2, 'FHD', probe(0, 'eng'))], 'it')?.a.audioIndex).toBe(0);
    expect(choosePair(b, [candidate(3, 'SD', probe(0, 'eng'))], 'it')).toBeNull();
  });

  it('skips commentary tracks when finding A’s main audio', () => {
    const b = candidate(1, 'HD', probe(720, 'ita', 'eng'));
    const a = candidate(2, '4K', probe(2160, 'commentary', 'eng'));
    expect(choosePair(b, [a], 'it')?.a.audioIndex).toBe(1);
  });
});

describe('SyncPairingService', () => {
  const setup = (rows: SyncMap[] = []) => {
    const sources = new Map([
      [1, source(1, 'HD')],
      [2, source(2, '4K')],
    ]);
    const stored = new Map(rows.map(row => [row.keyHash, row]));
    let listener: ((status: SyncStatus) => void) | undefined;
    let resync: (() => void) | undefined;
    const maps = {
      find: jest.fn(async (keyHash: string) => stored.get(keyHash) ?? null),
      pending: jest.fn(async () => [...stored.values()].filter(row => row.state === 'pending')),
      requested: jest.fn(async (_request: SyncRequest) => ({}) as SyncMap),
      complete: jest.fn(
        async (_keyHash: string, _result: unknown, _dense?: boolean, _now?: Date) => true
      ),
      failed: jest.fn(async (_keyHash: string, _error: string, _dense?: boolean) => true),
      forSource: jest.fn(async () => [...stored.values()]),
      reported: jest.fn(async (_row: SyncMap, _remeasure: boolean) => undefined),
    };
    const mediaLoad = {
      requestSync: jest.fn(
        async (_a: ContentSource, _b: ContentSource, request: SyncRequest) =>
          ({ key: '', request, state: 'queued', priority: 'background' }) as SyncStatus
      ),
      onSyncChanged: jest.fn((next: (status: SyncStatus) => void, onResync?: () => void) => {
        listener = next;
        resync = onResync;
        return () => undefined;
      }),
    };
    const onMapsChanged = jest.fn();
    const service = new SyncPairingService({
      maps,
      sources: { findById: async id => sources.get(id) ?? null },
      mediaLoad,
      onMapsChanged,
      now: () => NOW,
    });
    return {
      service,
      maps,
      mediaLoad,
      all: [...sources.values()],
      onMapsChanged,
      emit: (status: SyncStatus) => listener?.(status),
      resync: () => resync?.(),
    };
  };

  const expected = choosePair(
    candidate(1, 'HD', probe(720, 'ita', 'eng')),
    [candidate(2, '4K', probe(2160, 'eng'))],
    'it'
  )!;

  const row = (overrides: Partial<SyncMap>): SyncMap =>
    ({
      keyHash: syncKeyHash(expected),
      aSourceId: 2,
      aFilePath: 'film-2.mkv',
      aAudio: 0,
      bSourceId: 1,
      bFilePath: 'film-1.mkv',
      bAudio: 1,
      bDub: 0,
      attempts: 1,
      requestedAt: new Date(NOW - 1000),
      ...overrides,
    }) as SyncMap;

  const result = (confidence: number, rejected: string | null = null) =>
    ({ pieces: [], confidence, rejected }) as unknown as SyncStatus['result'];

  it('measures a pair now and resolves once media-load reports it', async () => {
    const { service, maps, mediaLoad, all, emit, onMapsChanged } = setup();
    service.start();
    const outcome = service.measure(all[1]!, all[0]!, expected, 'it');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(maps.requested).toHaveBeenCalledWith(expected, 'it', new Date(NOW));
    expect(mediaLoad.requestSync).toHaveBeenCalledWith(all[1], all[0], expected, 'next');
    emit({ key: '', request: expected, state: 'complete', priority: 'next', result: result(0.9) });
    expect(await outcome).toBe('playable');
    expect(onMapsChanged).toHaveBeenCalledWith(expected.a.target);
  });

  it.each([
    ['too unsure', result(0.2), 'rejected'],
    ['rejected', result(0.9, 'no-match'), 'rejected'],
  ] as const)('a %s result is no map to play', async (_label, measured, expectedOutcome) => {
    const { service, all, emit, onMapsChanged } = setup();
    service.start();
    const outcome = service.measure(all[1]!, all[0]!, expected, 'it');
    await new Promise(resolve => setTimeout(resolve, 0));
    emit({ key: '', request: expected, state: 'complete', priority: 'next', result: measured });
    expect(await outcome).toBe(expectedOutcome);
    expect(onMapsChanged).not.toHaveBeenCalled();
  });

  it('settles a failed measurement as failed, and one that takes too long', async () => {
    const { service, all, emit } = setup();
    service.start();
    const outcome = service.measure(all[1]!, all[0]!, expected, 'it');
    await new Promise(resolve => setTimeout(resolve, 0));
    emit({ key: '', request: expected, state: 'failed', priority: 'next', error: 'eof' });
    expect(await outcome).toBe('failed');
    expect(await service.measure(all[1]!, all[0]!, expected, 'it', 5)).toBe('failed');
  });

  it('answers from a stored map without measuring', async () => {
    const stored = (overrides: Partial<SyncMap>) =>
      setup([
        row({
          state: 'complete',
          confidence: 0.9,
          rejected: null,
          result: JSON.stringify(result(0.9)),
          ...overrides,
        }),
      ]);
    for (const [overrides, outcome] of [
      [{}, 'playable'],
      [{ rejected: 'no-match', result: JSON.stringify(result(0.9, 'no-match')) }, 'rejected'],
      // A viewer's report lives only in the row's column; the stored result still reads fine
      [{ rejected: 'reported' }, 'rejected'],
      [{ result: JSON.stringify({ ...result(0.9), video: { verdict: 'disagrees' } }) }, 'rejected'],
      [{ state: 'failed', attempts: MAX_ATTEMPTS, result: null }, 'failed'],
    ] as const) {
      const { service, mediaLoad, all } = stored(overrides as Partial<SyncMap>);
      expect(await service.measure(all[1]!, all[0]!, expected, 'it')).toBe(outcome);
      expect(mediaLoad.requestSync).not.toHaveBeenCalled();
    }
  });

  it('stores and returns a result media-load already had', async () => {
    const { service, maps, mediaLoad, all } = setup();
    mediaLoad.requestSync.mockResolvedValueOnce({
      key: '',
      request: expected,
      state: 'complete',
      priority: 'next',
      result: result(0.9),
    } as SyncStatus);
    expect(await service.measure(all[1]!, all[0]!, expected, 'it')).toBe('playable');
    expect(maps.complete).toHaveBeenCalled();
  });

  it('stores results media-load reports', async () => {
    const { service, maps, emit } = setup();
    service.start();
    const result = { pieces: [], confidence: 0.8 } as unknown as SyncStatus['result'];
    emit({ key: '', request: expected, state: 'complete', priority: 'background', result });
    emit({ key: '', request: expected, state: 'failed', priority: 'background', error: 'eof' });
    emit({ key: '', request: expected, state: 'running', priority: 'background' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(maps.complete).toHaveBeenCalledWith(syncKeyHash(expected), result, false, new Date(NOW));
    expect(maps.failed).toHaveBeenCalledWith(syncKeyHash(expected), 'eof', false);
  });

  it('waits on the dense measurement of a reported pair, not a stale normal one', async () => {
    const pending = row({ state: 'pending', dense: true });
    const { service, maps, mediaLoad, all, emit, onMapsChanged } = setup([pending]);
    service.start();
    await new Promise(resolve => setTimeout(resolve, 0));
    mediaLoad.requestSync.mockClear();
    const outcome = service.measure(all[1]!, all[0]!, expected, 'it');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mediaLoad.requestSync).toHaveBeenCalledWith(
      all[1],
      all[0],
      { ...expected, dense: true },
      'next'
    );
    // The old normal result doesn't land on the dense row, and the wait goes on
    maps.complete.mockResolvedValueOnce(false);
    let settled = false;
    void outcome.then(() => (settled = true));
    emit({ key: '', request: expected, state: 'complete', priority: 'next', result: result(0.9) });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(maps.complete).toHaveBeenLastCalledWith(
      syncKeyHash(expected),
      result(0.9),
      false,
      new Date(NOW)
    );
    expect(settled).toBe(false);
    expect(onMapsChanged).not.toHaveBeenCalled();
    const dense = { ...expected, dense: true };
    emit({ key: '', request: dense, state: 'complete', priority: 'next', result: result(0.8) });
    expect(await outcome).toBe('playable');
    expect(maps.complete).toHaveBeenLastCalledWith(
      syncKeyHash(expected),
      result(0.8),
      true,
      new Date(NOW)
    );
  });

  it('settles from the row when a result arrives after it was decided', async () => {
    const { service, maps, all, emit, onMapsChanged } = setup([
      row({ state: 'failed', attempts: 1 }),
    ]);
    service.start();
    const outcome = service.measure(all[1]!, all[0]!, expected, 'it');
    await new Promise(resolve => setTimeout(resolve, 0));
    // Something else stored a rejection meanwhile: a late success doesn't replace it
    maps.find.mockResolvedValueOnce(
      row({ state: 'complete', confidence: 0.9, rejected: 'reported', result: '{}' })
    );
    maps.complete.mockResolvedValueOnce(false);
    emit({ key: '', request: expected, state: 'complete', priority: 'next', result: result(0.9) });
    expect(await outcome).toBe('rejected');
    expect(onMapsChanged).not.toHaveBeenCalled();
  });

  it('asks again for pending maps on start and after a gap', async () => {
    const { service, mediaLoad, resync } = setup([row({ state: 'pending' })]);
    service.start();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mediaLoad.requestSync).toHaveBeenCalledTimes(1);
    expect(mediaLoad.requestSync.mock.calls[0]![2]).toEqual(expected);
    resync();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mediaLoad.requestSync).toHaveBeenCalledTimes(2);
  });

  describe('report', () => {
    const playing = row({
      id: 7,
      state: 'complete',
      language: 'it',
      confidence: 0.9,
      rejected: null,
      dense: false,
      reports: 0,
    });
    const A = { sourceId: 2, filePath: 'film-2.mkv', matchKind: 'movie' as const };

    it('measures a reported map again with dense windows, sooner than the background', async () => {
      const { service, maps, mediaLoad, onMapsChanged, all } = setup([playing]);
      expect(await service.report(A, 1, 'ita')).toBe('remeasuring');
      expect(maps.reported).toHaveBeenCalledWith(playing, true, new Date(NOW));
      expect(mediaLoad.requestSync).toHaveBeenCalledWith(
        all[1],
        all[0],
        { ...expected, dense: true },
        'next'
      );
      // The dense measurement replaces the pair's map: same stored key
      expect(syncKeyHash({ ...expected, dense: true })).toBe(syncKeyHash(expected));
      expect(onMapsChanged).toHaveBeenCalledWith(A);
    });

    it('stores the dense measurement at once when media-load already has it', async () => {
      const { service, maps, mediaLoad } = setup([playing]);
      mediaLoad.requestSync.mockImplementationOnce(async (_a, _b, request) => ({
        key: '',
        request,
        state: 'complete',
        priority: 'next',
        result: result(0.9),
      }));
      await service.report(A, 1, 'it');
      expect(maps.complete).toHaveBeenCalledWith(
        syncKeyHash(expected),
        result(0.9),
        true,
        new Date(NOW)
      );
    });

    it('rejects a map reported again after its dense measurement', async () => {
      const { service, maps, mediaLoad, onMapsChanged } = setup([{ ...playing, dense: true }]);
      expect(await service.report(A, 1, 'it')).toBe('rejected');
      expect(maps.reported).toHaveBeenCalledWith(
        expect.objectContaining({ id: 7 }),
        false,
        new Date(NOW)
      );
      expect(mediaLoad.requestSync).not.toHaveBeenCalled();
      expect(onMapsChanged).toHaveBeenCalledWith(A);
    });

    it('ignores reports no playing map matches', async () => {
      const { service, maps } = setup([
        playing,
        row({ id: 8, keyHash: 'other', state: 'pending' }),
      ]);
      expect(await service.report(A, 1, 'en')).toBeNull();
      expect(await service.report(A, 3, 'it')).toBeNull();
      expect(await service.report({ ...A, filePath: 'other.mkv' }, 1, 'it')).toBeNull();
      expect(await service.report(A, 1, 'it')).toBe('remeasuring');
      expect(maps.reported).toHaveBeenCalledTimes(1);
    });
  });
});
