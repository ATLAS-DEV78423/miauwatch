jest.mock('@logger');

import 'reflect-metadata';

import { mkdtemp, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { DataSource } from 'typeorm';

import { ENTITIES } from '../entities';
import { SCHEMA_MIGRATIONS_TABLE } from '../schema-upgrade';
import { schemaMigrations } from './index';

describe('AddPlaybackMode1796947200000', () => {
  it('adds users.playbackMode defaulting existing users to torrent, and drops it on down', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'miauwatch-playback-mode-'));
    const database = path.join(dir, 'database.sqlite');
    const open = async (migrations: typeof schemaMigrations) => {
      const dataSource = new DataSource({
        type: 'sqlite',
        database,
        entities: ENTITIES,
        migrations,
        migrationsTableName: SCHEMA_MIGRATIONS_TABLE,
      });
      await dataSource.initialize();
      return dataSource;
    };
    try {
      const before = await open(schemaMigrations.slice(0, -1));
      await before.runMigrations();
      await before.query(
        `INSERT INTO "users" ("id", "email", "passwordHash") VALUES ('user-1', 'a@example.com', 'hash')`
      );
      await before.destroy();

      const after = await open(schemaMigrations);
      await after.runMigrations();
      expect(await after.query(`SELECT "playbackMode" FROM "users"`)).toEqual([
        { playbackMode: 'torrent' },
      ]);

      await after.undoLastMigration();
      const columns = (await after.query(`PRAGMA table_info("users")`)) as { name: string }[];
      expect(columns.map(column => column.name)).not.toContain('playbackMode');
      await after.destroy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
