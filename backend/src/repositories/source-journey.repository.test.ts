import 'reflect-metadata';

import { randomBytes, randomUUID } from 'crypto';
import { DataSource, type EntityManager } from 'typeorm';

import type { Database } from '@database/database';
import { ENTITIES } from '@database/entities';
import { AddJourneyProviderFacts1797984000000 } from '@database/schema-migrations/AddJourneyProviderFacts1797984000000';
import type { SourceJourney, SourceJourneyEvent } from '@entities/source-journey.entity';
import { SourceJourneyService } from '@services/diagnostics/source-journey.service';
import { EncryptionService } from '@services/encryption/encryption.service';
import { EncryptedColumns } from '@utils/encrypted-column.util';

import { SourceJourneyRepository } from './source-journey.repository';

const setupTest = async () => {
  EncryptedColumns.configure(new EncryptionService(randomBytes(32).toString('base64')));
  const dataSource = await new DataSource({
    type: 'sqlite',
    database: ':memory:',
    entities: ENTITIES,
    synchronize: true,
  }).initialize();
  // Database's write lane: one SQLite transaction at a time on TypeORM's single connection
  let lane: Promise<unknown> = Promise.resolve();
  const write = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = lane.then(operation);
    lane = result.catch(() => undefined);
    return result;
  };
  const db = {
    getRepository: (entity: never) => dataSource.getRepository(entity),
    write,
    transaction: <T>(operation: (manager: EntityManager) => Promise<T>) =>
      write(() => dataSource.transaction(operation)),
  } as unknown as Database;
  return { dataSource, db, journeys: new SourceJourneyRepository(db) };
};

const journey = (startedAt: Date, overrides: Partial<SourceJourney> = {}): SourceJourney => ({
  id: randomUUID(),
  kind: 'play',
  playable: 'm:603',
  label: 'The Matrix',
  userId: randomUUID(),
  status: 'proven',
  outcomeReason: null,
  startedAt,
  lastActivityAt: startedAt,
  sessionAt: new Date(startedAt.getTime() + 2_000),
  streamOpenedAt: null,
  firstByteAt: new Date(startedAt.getTime() + 5_000),
  provenAt: new Date(startedAt.getTime() + 185_000),
  endedAt: null,
  sessions: 1,
  sourcesActivated: 1,
  finalSourceId: 7,
  preparedById: null,
  preparation: null,
  traceId: null,
  ...overrides,
});

const event = (
  owner: SourceJourney,
  seq: number,
  overrides: Partial<SourceJourneyEvent> = {}
): SourceJourneyEvent => ({
  journeyId: owner.id,
  seq,
  type: 'selection',
  status: 'warm',
  reason: 'rank',
  sourceId: 7,
  startedAt: owner.startedAt,
  endedAt: owner.startedAt,
  data: JSON.stringify({ candidates: [] }),
  ...overrides,
});

describe('SourceJourneyRepository', () => {
  it('writes in the database write lane, so another transaction rolling back loses none of it', async () => {
    const { dataSource, db, journeys } = await setupTest();
    const rows = [0, 1, 2].map(index => journey(new Date(Date.now() - index * 1_000)));
    // Another write that fails part-way, as the journeys are saved and cleaned up
    const failing = db
      .transaction(async manager => {
        await manager.query('SELECT 1');
        await new Promise(resolve => setTimeout(resolve, 5));
        throw new Error('rolled back');
      })
      .catch(() => undefined);
    await Promise.all([
      failing,
      ...rows.map(row => journeys.save([row], [event(row, 1)])),
      journeys.deleteStartedBefore(new Date(0)),
    ]);

    expect(await journeys.list({}, 10)).toHaveLength(3);
    // No transaction was left open on the shared connection: a new one starts
    await dataSource.query('BEGIN');
    await dataSource.query('ROLLBACK');
    await dataSource.destroy();
  });

  it('stores journeys and their steps, and updates them when saved again', async () => {
    const { dataSource, journeys } = await setupTest();
    const row = journey(new Date(), { status: 'running', provenAt: null });
    await journeys.save([row], [event(row, 1)]);
    await journeys.save(
      [{ ...row, status: 'proven' }],
      [event(row, 1, { reason: 'stored' }), event(row, 2, { type: 'proven', reason: null })]
    );

    const found = await journeys.find(row.id);
    expect(found?.journey.status).toBe('proven');
    expect(found?.journey.label).toBe('The Matrix');
    expect(found?.events.map(item => [item.seq, item.type, item.reason])).toEqual([
      [1, 'selection', 'stored'],
      [2, 'proven', null],
    ]);
    // What was watched is encrypted at rest
    const raw = await dataSource.query(`SELECT "p", "l" FROM "source_journey"`);
    expect(JSON.stringify(raw)).not.toContain('Matrix');
    expect(JSON.stringify(raw)).not.toContain('m:603');
    await dataSource.destroy();
  });

  it('lists the newest first, filtered and paged by start', async () => {
    const { dataSource, journeys } = await setupTest();
    const now = Date.now();
    const rows = [0, 1, 2].map(index =>
      journey(new Date(now - index * 60_000), index === 1 ? { status: 'failed' } : {})
    );
    await journeys.save(rows, []);

    const firstPage = await journeys.list({}, 2);
    expect(firstPage.map(row => row.id)).toEqual([rows[0]!.id, rows[1]!.id]);
    const secondPage = await journeys.list({ before: firstPage[1]!.startedAt }, 2);
    expect(secondPage.map(row => row.id)).toEqual([rows[2]!.id]);
    expect((await journeys.list({ status: 'failed' }, 10)).map(row => row.id)).toEqual([
      rows[1]!.id,
    ]);
    expect(await journeys.list({ playable: 'm:603' }, 10)).toHaveLength(3);
    expect(await journeys.list({ playable: 'm:604' }, 10)).toHaveLength(0);
    await dataSource.destroy();
  });

  it("finds a title's latest preparation of each kind within its window", async () => {
    const { dataSource, journeys } = await setupTest();
    const now = new Date();
    const userId = randomUUID();
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const rows = [
      journey(ago(10 * 60_000), { kind: 'preload', userId, status: 'ready' }),
      journey(ago(5 * 60_000), { kind: 'preload', userId, status: 'failed', finalSourceId: null }),
      journey(ago(2 * 60_000), { kind: 'preload', userId: randomUUID(), status: 'ready' }),
      journey(ago(3 * 60 * 60_000), { kind: 'next_episode', userId, status: 'ready' }),
      journey(ago(2 * 24 * 60 * 60_000), { kind: 'watchlist', userId: null, status: 'ready' }),
      journey(ago(60_000), { kind: 'preload', userId, playable: 'm:604', status: 'ready' }),
    ];
    await journeys.save(rows, []);

    const found = await journeys.latestPreparations('m:603', userId, now, {
      next_episode: 60 * 60_000,
      preload: 60 * 60_000,
      watchlist: 30 * 24 * 60 * 60_000,
    });
    // Another viewer's preload, another title's and a prefetch past its window are left out
    expect(found.map(row => [row.kind, row.id]).sort()).toEqual(
      [
        ['preload', rows[1]!.id],
        ['watchlist', rows[4]!.id],
      ].sort()
    );
    await dataSource.destroy();
  });

  it('backfills provider facts, reads them without decrypting steps, and replaces them on a later flush', async () => {
    const { dataSource, journeys } = await setupTest();
    const row = journey(new Date());
    const steps = [
      event(row, 1, {
        data: JSON.stringify({
          candidates: [{ id: 7, provider: 'one', title: 'private release' }],
        }),
      }),
      event(row, 2, { type: 'proven', sourceId: 6 }),
    ];
    await journeys.save([row], steps);
    const runner = dataSource.createQueryRunner();
    const migration = new AddJourneyProviderFacts1797984000000();
    await migration.down(runner);
    await migration.up(runner);
    await runner.release();
    const since = new Date(0);
    const [stats] = await journeys.statsSince(since);
    expect(stats?.providerFacts).toMatchObject([{ provider: 'one', played: 1, proven: 0 }]);
    expect(JSON.stringify(stats)).not.toContain('private release');
    await dataSource.query("UPDATE source_journey_event SET d = 'unreadable'");
    const service = new SourceJourneyService(journeys, { findById: jest.fn() });
    expect((await service.stats(since)).providers).toMatchObject([
      { provider: 'one', played: 1, proven: 0 },
    ]);
    await journeys.save([{ ...row, providerFacts: [] }], []);
    expect((await service.stats(since)).providers).toEqual([]);
    await dataSource.destroy();
  });

  it('counts reasons and deletes journeys past retention with their steps', async () => {
    const { dataSource, journeys } = await setupTest();
    const old = journey(new Date(Date.now() - 40 * 24 * 60 * 60 * 1000));
    const recent = journey(new Date());
    await journeys.save(
      [old, recent],
      [
        event(old, 1),
        event(recent, 1),
        event(recent, 2, { type: 'failover', reason: 'startup_starved' }),
        event(recent, 3, { type: 'failover', reason: 'startup_starved' }),
      ]
    );

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    expect(
      (await journeys.reasonCounts(since)).sort((left, right) => right.count - left.count)
    ).toEqual([
      { type: 'failover', reason: 'startup_starved', count: 2 },
      { type: 'selection', reason: 'rank', count: 1 },
    ]);
    expect(await journeys.statsSince(since)).toHaveLength(1);
    expect(
      await journeys.deleteStartedBefore(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000))
    ).toBe(1);
    expect(await journeys.find(old.id)).toBeNull();
    expect(await dataSource.query(`SELECT * FROM "source_journey_event"`)).toHaveLength(3);
    await dataSource.destroy();
  });
});
