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

  it('findWatchOnceForCompletion returns the newest active grant for the playable', async () => {
    await createGrant('1', 'user-1', { createdAt: new Date('2026-11-28T00:00:00Z') });
    const newest = await createGrant('2', 'user-1', {
      createdAt: new Date('2026-11-29T00:00:00Z'),
    });

    await expect(
      database
        .getPlaybackGrantRepository()
        .findWatchOnceForCompletion('user-1', 'movie', 'm:1', now)
    ).resolves.toMatchObject({ id: newest.id });
  });

  it('findActiveForCompletion returns the user active grants for a playable on one source', async () => {
    const first = await createGrant('1', 'user-1', { sourceId: 42 });
    const second = await createGrant('2', 'user-1', { sourceId: 42, watchOnce: false });
    await createGrant('3', 'user-2', { sourceId: 42 });
    await createGrant('4', 'user-1', { sourceId: 42, playableKey: 'm:2' });
    await createGrant('5', 'user-1', { sourceId: 42, expiresAt: new Date(now.getTime() - 1) });
    await createGrant('6', 'user-1', { sourceId: 43 });

    const found = await database
      .getPlaybackGrantRepository()
      .findActiveForCompletion('user-1', 'movie', 'm:1', 42, now);
    expect(found).toHaveLength(2);
    expect(found).toEqual(expect.arrayContaining([first, second]));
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
