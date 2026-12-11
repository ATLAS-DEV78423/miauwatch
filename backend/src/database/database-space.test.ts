jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';

describe('describeDatabaseSpace', () => {
  const dbHelper = createTestDatabase();

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  it('lists every table with its rows, pages and indexes, largest first', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    for (let index = 0; index < 3; index++) {
      await factory.createTestContentSource(movie.id, { file: Buffer.alloc(20_000, index) });
    }

    const space = await db.describeSpace();

    const sources = space.tables.find(table => table.name === 'content_source')!;
    expect(sources.rows).toBe(3);
    // Three 20 KB files, encrypted, spill onto overflow pages the table owns
    expect(sources.bytes).toBeGreaterThan(60_000);
    expect(sources.indexes.map(index => index.name)).toContain('sqlite_autoindex_content_source_1');
    expect(sources.indexBytes).toBe(sources.indexes.reduce((sum, index) => sum + index.bytes, 0));
    expect(space.tables[0]).toBe(sources);
    const totals = space.tables.map(table => table.bytes + table.indexBytes);
    expect(totals).toEqual([...totals].sort((a, b) => b - a));
    expect(space.tables.find(table => table.name === 'movie')?.rows).toBe(1);
    expect(space.fileBytes).toBeGreaterThanOrEqual(totals.reduce((sum, bytes) => sum + bytes, 0));
    expect(space.freeBytes).toBeGreaterThanOrEqual(0);
  });
});
