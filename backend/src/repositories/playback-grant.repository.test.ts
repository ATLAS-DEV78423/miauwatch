jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';

import type { Database } from '@database/database';

describe('PlaybackGrantRepository.hasOtherActiveWatchOnceGrants', () => {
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
    overrides: Partial<{ expiresAt: Date; watchOnce: boolean; playableKey: string }> = {}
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

  it('counts an active grant held by another profile for the same playable', async () => {
    const mine = await createGrant('1', 'user-1');
    await createGrant('2', 'user-2');

    await expect(
      database
        .getPlaybackGrantRepository()
        .hasOtherActiveWatchOnceGrants('movie', 'm:1', mine.id, now)
    ).resolves.toBe(true);
  });

  it('ignores itself and grants that cannot be streaming this playable', async () => {
    const mine = await createGrant('1', 'user-1');
    await createGrant('2', 'user-2', { expiresAt: new Date(now.getTime() - 1) });
    await createGrant('3', 'user-2', { watchOnce: false });
    await createGrant('4', 'user-2', { playableKey: 'm:2' });

    await expect(
      database
        .getPlaybackGrantRepository()
        .hasOtherActiveWatchOnceGrants('movie', 'm:1', mine.id, now)
    ).resolves.toBe(false);
  });
});
