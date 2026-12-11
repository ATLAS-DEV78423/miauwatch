import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { sqliteFileBytes } from '../src/lib/sqlite-size';

describe('sqliteFileBytes', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sqlite-size-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('adds the write-ahead log and shared-memory files to the database file', async () => {
    const path = join(dir, 'media-load.sqlite');
    await writeFile(path, Buffer.alloc(4096));
    expect(await sqliteFileBytes(path)).toBe(4096);
    await writeFile(`${path}-wal`, Buffer.alloc(1000));
    await writeFile(`${path}-shm`, Buffer.alloc(32));
    expect(await sqliteFileBytes(path)).toBe(5128);
  });

  it('is null for an in-memory or missing database', async () => {
    expect(await sqliteFileBytes(':memory:')).toBeNull();
    expect(await sqliteFileBytes(join(dir, 'missing.sqlite'))).toBeNull();
  });
});
