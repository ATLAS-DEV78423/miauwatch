jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';
import { configureFakerSeed } from '@__test-utils__/utils';
import { logger } from '@logger';

import { ContentSource } from '@entities/content-source.entity';

import { dropSurplusSourceFiles } from './drop-surplus-source-files.migration';

describe('dropSurplusSourceFiles', () => {
  const dbHelper = createTestDatabase();
  const torrent = Buffer.from('d8:announce3:url4:infod4:name1:aee');

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  const scoredSources = async (db: Awaited<ReturnType<typeof dbHelper.setupTestDatabase>>) => {
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    const sources: ContentSource[] = [];
    for (const score of [500, 400, 300]) {
      const source = await factory.createTestContentSource(movie.id, { file: torrent });
      await db.getRepository(ContentSource).update(source.id, { streamingScore: score });
      sources.push(source);
    }
    return sources;
  };
  const withFile = async (db: Awaited<ReturnType<typeof dbHelper.setupTestDatabase>>) =>
    (await db.getRepository(ContentSource).find({ order: { id: 'ASC' } }))
      .filter(source => source.file)
      .map(source => source.id);

  it('drops the files outside the configured best ranked, and runs again as a no-op', async () => {
    const db = await dbHelper.setupTestDatabase();
    const [best, second] = await scoredSources(db);
    const config = { get: jest.fn().mockReturnValue(2) };

    await dropSurplusSourceFiles({ db, logger, config: config as never });
    expect(config.get).toHaveBeenCalledWith('SOURCE_FILES_UNLIKELY');
    expect(await withFile(db)).toEqual([best.id, second.id]);

    await dropSurplusSourceFiles({ db, logger, config: config as never });
    expect(await withFile(db)).toEqual([best.id, second.id]);
  });

  it('keeps the default number of files of a title nobody watches without a configuration', async () => {
    const db = await dbHelper.setupTestDatabase();
    const [best] = await scoredSources(db);

    await dropSurplusSourceFiles({ db, logger });
    expect(await withFile(db)).toEqual([best.id]);
  });

  it('still rewrites the database when an earlier run dropped the files but stopped', async () => {
    const db = await dbHelper.setupTestDatabase();
    await scoredSources(db);
    await dropSurplusSourceFiles({ db, logger });
    const write = jest.spyOn(db, 'write');

    // Nothing left to drop, nothing to give back.
    await dropSurplusSourceFiles({ db, logger });
    expect(write).not.toHaveBeenCalled();

    // Free pages from files dropped by a run that never got to VACUUM.
    const query = (sql: string) => db.getRepository(ContentSource).query(sql);
    await query('CREATE TABLE filler (data BLOB)');
    await query(
      'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO filler SELECT randomblob(8192) FROM n'
    );
    await query('DROP TABLE filler');
    await dropSurplusSourceFiles({ db, logger });
    expect(write).toHaveBeenCalledTimes(1);
  });
});
