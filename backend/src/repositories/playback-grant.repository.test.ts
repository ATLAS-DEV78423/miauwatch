jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';

import type { Database } from '@database/database';

describe('PlaybackGrantRepository', () => {
  let helper: ReturnType<typeof createTestDatabase>;
  let database: Database;

  beforeEach(async () => {
    helper = createTestDatabase();
    database = await helper.setupTestDatabase();
  });

  afterEach(() => helper.cleanup());

  const now = new Date('2026-11-29T00:00:00.000Z');
  const createGrant = (
    id: string,
    userId: string,
    overrides: Partial<{
      expiresAt: Date;
      watchOnce: boolean;
      playableKey: string;
      sourceId: number;
      createdAt: Date;
      matchKind: 'combined' | 'movie' | 'single';
    }> = {}
  ) =>
    database.getPlaybackGrantRepository().create({
      keyHash: `hash-${id}`,
      userId,
      sourceId: Number(id),
      playableKind: 'movie',
      playableKey: 'm:1',
      expiresAt: new Date(now.getTime() + 60_000),
      watchOnce: true,
      ...overrides,
    });

  it('findLatestBySource returns when each source was last granted', async () => {
    await createGrant('1', 'user-1', { sourceId: 7, createdAt: new Date('2026-11-20T10:00:00Z') });
    await createGrant('2', 'user-2', { sourceId: 7, createdAt: new Date('2026-11-28T10:00:00Z') });
    await createGrant('3', 'user-1', { sourceId: 8, createdAt: new Date('2026-11-01T10:00:00Z') });

    expect(await database.getPlaybackGrantRepository().findLatestBySource([7, 9])).toEqual(
      new Map([[7, Date.parse('2026-11-28T10:00:00Z')]])
    );
  });

  it('findByHash returns the grant a streaming key was issued with, expired or not', async () => {
    await createGrant('1', 'user-1');
    const expired = await createGrant('2', 'user-1', { expiresAt: new Date(now.getTime() - 1) });

    const repository = database.getPlaybackGrantRepository();
    await expect(repository.findByHash('hash-2')).resolves.toMatchObject({ id: expired.id });
    await expect(repository.findByHash('hash-9')).resolves.toBeNull();
  });

  it('keeps milliseconds, so grants of the same second compare by creation', async () => {
    await createGrant('1', 'user-1', { createdAt: new Date('2026-11-28T10:00:00.900Z') });
    await createGrant('2', 'user-1', { createdAt: new Date('2026-11-28T10:00:00.100Z') });
    const repository = database.getPlaybackGrantRepository();

    const [later] = await repository.findAllForSource(1);
    const [earlier] = await repository.findAllForSource(2);
    expect(later!.createdAt.toISOString()).toBe('2026-11-28T10:00:00.900Z');
    expect(earlier!.createdAt.toISOString()).toBe('2026-11-28T10:00:00.100Z');
  });

  it('stamps a new grant with the current time, milliseconds included', async () => {
    jest.useFakeTimers({ now: new Date('2026-11-28T10:00:00.456Z') });
    try {
      const grant = await createGrant('1', 'user-1');
      const [stored] = await database.getPlaybackGrantRepository().findAllForSource(grant.sourceId);
      expect(stored!.createdAt.toISOString()).toBe('2026-11-28T10:00:00.456Z');
    } finally {
      jest.useRealTimers();
    }
  });

  it('markCompleted stamps one grant once and leaves the others unmarked', async () => {
    const grant = await createGrant('1', 'user-1');
    const other = await createGrant('2', 'user-1');
    const repository = database.getPlaybackGrantRepository();
    const first = new Date('2026-11-29T10:00:00.000Z');

    await repository.markCompleted(grant.id, first);
    await repository.markCompleted(grant.id, new Date('2026-11-29T11:00:00.000Z'));

    await expect(repository.findByHash('hash-1')).resolves.toMatchObject({ completedAt: first });
    await expect(repository.findByHash('hash-2')).resolves.toMatchObject({
      id: other.id,
      completedAt: null,
    });
  });

  it('findAllForSource returns every grant for a source regardless of flag or expiry', async () => {
    const mine = await createGrant('1', 'user-1', { sourceId: 77 });
    const other = await createGrant('2', 'user-2', {
      sourceId: 77,
      watchOnce: false,
      expiresAt: new Date(now.getTime() - 1),
    });
    await createGrant('3', 'user-3', { sourceId: 78 });

    await expect(database.getPlaybackGrantRepository().findAllForSource(77)).resolves.toEqual(
      expect.arrayContaining([mine, other])
    );
  });

  it('findWatchOnceGrants pages by id so the sweep can stream a large grant table', async () => {
    const mine = await createGrant('1', 'user-1');
    const expired = await createGrant('2', 'user-2', {
      expiresAt: new Date(now.getTime() - 1),
    });
    await createGrant('3', 'user-3', { watchOnce: false });

    await expect(database.getPlaybackGrantRepository().findWatchOnceGrants(0, 1)).resolves.toEqual([
      mine,
    ]);
    await expect(
      database.getPlaybackGrantRepository().findWatchOnceGrants(mine.id, 1)
    ).resolves.toEqual([expired]);
  });

  it('deleteByIds removes only the named grants', async () => {
    const first = await createGrant('1', 'user-1');
    const second = await createGrant('2', 'user-2');
    const kept = await createGrant('3', 'user-3');

    await database.getPlaybackGrantRepository().deleteByIds([first.id, second.id]);

    await expect(database.getPlaybackGrantRepository().findAllForSource(3)).resolves.toEqual([
      expect.objectContaining({ id: kept.id }),
    ]);
  });
});
