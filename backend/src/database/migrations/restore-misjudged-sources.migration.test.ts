jest.mock('@logger');
jest.unmock('@database/database');
jest.unmock('parse-torrent');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';
import { configureFakerSeed } from '@__test-utils__/utils';
import { logger } from '@logger';

import { ContentSource } from '@entities/content-source.entity';

import { restoreMisjudgedSources } from './restore-misjudged-sources.migration';

/** A single-file torrent holding `name`, `length` bytes long. */
const torrentOf = (name: string, length: number) =>
  Buffer.from(
    `d4:infod6:lengthi${length}e4:name${name.length}:${name}12:piece lengthi16384e6:pieces20:${'a'.repeat(20)}ee`
  );

describe('restoreMisjudgedSources', () => {
  const dbHelper = createTestDatabase();

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  it('restores a source judged fake whose torrent file holds a video, and keeps real fakes', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const misjudged = await factory.createTestContentSource(null, {
      file: torrentOf('Show.S01E07.1080p.mkv', 1_474_974_272),
    });
    const fake = await factory.createTestContentSource(null, {
      file: torrentOf('Show.S01E07.1080p.exe', 1_474_974_272),
    });
    const unknown = await factory.createTestContentSource(null);
    // Judged fake: a verdict is never taken from a provider, so it is stored as the app does.
    for (const { id } of [misjudged, fake, unknown])
      await db.getContentSourceRepository().setHasVideo(id, false);

    await restoreMisjudgedSources({ db, logger });

    const repository = db.getRepository(ContentSource);
    expect((await repository.findOneByOrFail({ id: misjudged.id })).hasVideo).toBe(true);
    expect((await repository.findOneByOrFail({ id: fake.id })).hasVideo).toBe(false);
    expect((await repository.findOneByOrFail({ id: unknown.id })).hasVideo).toBe(false);
  });
});
