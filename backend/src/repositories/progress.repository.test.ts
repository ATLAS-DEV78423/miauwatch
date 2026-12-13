jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';

import { Progress } from '@entities/progress.entity';
import { UserRole } from '@entities/user.entity';

describe('ProgressRepository', () => {
  const dbHelper = createTestDatabase();

  const setupTest = async () => {
    const database = await dbHelper.setupTestDatabase();
    const user = await database.getUserRepository().create({
      email: 'viewer@example.com',
      displayName: 'Viewer',
      passwordHash: 'hash',
      role: UserRole.USER,
    });
    return { database, userId: user.id, repository: database.getProgressRepository() };
  };

  const episode = { kind: 'episode' as const, showMediaId: 7, seasonNumber: 1, episodeNumber: 2 };
  const report = {
    playable: episode,
    positionSeconds: 30,
    durationSeconds: 100,
    state: 'playing' as const,
  };

  it('stores the languages chosen, and keeps them when a report carries none', async () => {
    const { database, userId, repository } = await setupTest();
    await repository.upsert(userId, { ...report, audioLanguage: 'en', subtitleLanguage: 'it' });
    await repository.upsert(userId, { ...report, positionSeconds: 40 });
    let row = await database.getRepository(Progress).findOneByOrFail({ userId });
    expect(row).toMatchObject({ positionSeconds: 40, audioLanguage: 'en', subtitleLanguage: 'it' });

    // Subtitles turned off are a choice too
    await repository.upsert(userId, { ...report, subtitleLanguage: null });
    row = await database.getRepository(Progress).findOneByOrFail({ userId });
    expect(row).toMatchObject({ audioLanguage: 'en', subtitleLanguage: 'off' });
  });
});
