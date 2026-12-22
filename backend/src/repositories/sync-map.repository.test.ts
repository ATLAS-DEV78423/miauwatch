jest.unmock('@database/database');
jest.unmock('parse-torrent');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import type { SyncMeasurement, SyncRequest } from '@miauwatch/service-contracts';

import { SyncMap } from '@entities/sync-map.entity';
import { syncKeyHash, syncRequestOf } from '@repositories/sync-map.repository';

const sourceInput = (hash: string) => ({
  hash,
  magnetLink: `magnet:?xt=urn:btih:${hash}`,
  quality: null,
  size: 100,
  videoCodec: null,
  source: 'test',
  sourceType: null,
});

const measurement: SyncMeasurement = {
  pieces: [{ aStart: 0, aEnd: 100, bStart: 1.5, rate: 1 }],
  confidence: 0.9,
  rejected: null,
  method: 'audio-onsets',
  version: 1,
  windows: 16,
  inliers: 15,
};

describe('SyncMapRepository', () => {
  const dbHelper = createTestDatabase();

  const setup = async () => {
    const database = await dbHelper.setupTestDatabase();
    const sources = database.getContentSourceRepository();
    const a = await sources.upsertByHash(sourceInput('A'.repeat(40)));
    const b = await sources.upsertByHash(sourceInput('B'.repeat(40)));
    const request: SyncRequest = {
      a: { target: { sourceId: a.id, filePath: 'film/a.mkv', matchKind: 'movie' }, audioIndex: 0 },
      b: {
        target: { sourceId: b.id, filePath: 'film/b.mkv', matchKind: 'movie' },
        audioIndex: 1,
        dubIndex: 0,
      },
      video: true,
    };
    return { database, maps: database.getSyncMapRepository(), request, a, b };
  };

  it('stores a request, counts attempts, and rebuilds it', async () => {
    const { maps, request } = await setup();
    const first = await maps.requested(request, 'it');
    expect(first).toMatchObject({ state: 'pending', attempts: 1, language: 'it' });

    await maps.failed(syncKeyHash(request), 'boom');
    expect((await maps.find(syncKeyHash(request)))?.state).toBe('failed');

    const reopened = await maps.requested(request, 'it');
    expect(reopened).toMatchObject({ state: 'pending', attempts: 2, error: null });
    const row = await maps.find(syncKeyHash(request));
    expect(row).toMatchObject({ state: 'pending', attempts: 2, error: null });
    expect(syncRequestOf(row!)).toEqual(request);
    expect(await maps.pending()).toHaveLength(1);
  });

  it('records a measurement and finds it from either source', async () => {
    const { maps, request, a, b } = await setup();
    await maps.requested(request, 'it');
    expect(await maps.complete(syncKeyHash(request), measurement)).toBe(true);
    const row = await maps.find(syncKeyHash(request));
    expect(row).toMatchObject({ state: 'complete', confidence: 0.9, rejected: null, version: 1 });
    // A second result for a decided row doesn't replace it
    expect(await maps.complete(syncKeyHash(request), { ...measurement, confidence: 0.1 })).toBe(
      false
    );
    expect(await maps.failed(syncKeyHash(request), 'late')).toBe(false);
    expect(await maps.find(syncKeyHash(request))).toMatchObject({
      state: 'complete',
      confidence: 0.9,
    });
    expect(JSON.parse(row!.result!)).toEqual(measurement);
    expect(await maps.forSource(a.id)).toHaveLength(1);
    expect(await maps.forSource(b.id)).toHaveLength(1);
    expect(await maps.pending()).toHaveLength(0);
  });

  it('measures a reported map again with dense windows, then rejects it on a second report', async () => {
    const { maps, request } = await setup();
    await maps.requested(request, 'it');
    await maps.complete(syncKeyHash(request), measurement);
    const key = syncKeyHash(request);

    await maps.reported((await maps.find(key))!, true);
    let row = await maps.find(key);
    expect(row).toMatchObject({ state: 'pending', dense: true, reports: 1 });
    expect(syncRequestOf(row!)).toEqual({ ...request, dense: true });

    // A late normal result doesn't land on the row waiting for its dense one
    expect(await maps.complete(key, { ...measurement, confidence: 0.3 })).toBe(false);
    expect(await maps.failed(key, 'late')).toBe(false);
    expect(await maps.find(key)).toMatchObject({ state: 'pending', dense: true });

    // The dense result lands on the same row
    expect(await maps.complete(syncKeyHash({ ...request, dense: true }), measurement, true)).toBe(
      true
    );
    await maps.reported((await maps.find(key))!, false);
    row = await maps.find(key);
    expect(row).toMatchObject({ state: 'complete', rejected: 'reported', reports: 2 });
  });

  it('keeps file paths encrypted at rest', async () => {
    const { database, maps, request } = await setup();
    await maps.requested(request, 'it');
    const [raw] = (await database
      .getRepository(SyncMap)
      .query('SELECT "ka", "kb" FROM "sync_map"')) as Array<{
      ka: string;
      kb: string;
    }>;
    expect(raw!.ka).not.toContain('a.mkv');
    expect(raw!.kb).not.toContain('b.mkv');
  });
});
