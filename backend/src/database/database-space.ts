import type { StorageDatabaseSpace } from '@mytypes/storage.types';

type Query = (sql: string, parameters?: unknown[]) => Promise<unknown>;

/** A name as an SQL identifier, quoted, so any table name is read as one. */
const identifier = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Where the database's space goes: each table with its rows, the space its pages take (and how
 * much of it is unused) and its indexes, plus the pages left free by deletes. Reads every page
 * (SQLite's `dbstat`), so it takes about a second per gigabyte.
 */
export async function describeDatabaseSpace(query: Query): Promise<StorageDatabaseSpace> {
  const [[{ page_size: pageSize }], [{ freelist_count: freePages }], [{ page_count: pages }]] =
    (await Promise.all([
      query('PRAGMA page_size'),
      query('PRAGMA freelist_count'),
      query('PRAGMA page_count'),
    ])) as [[{ page_size: number }], [{ freelist_count: number }], [{ page_count: number }]];
  const objects = (await query(
    `SELECT name, type, tbl_name AS tableName FROM sqlite_master WHERE type IN ('table', 'index')`
  )) as Array<{ name: string; type: 'index' | 'table'; tableName: string }>;
  const space = new Map(
    (
      (await query(
        'SELECT name, SUM(pgsize) AS bytes, SUM(unused) AS unused FROM dbstat GROUP BY name'
      )) as Array<{ name: string; bytes: number; unused: number }>
    ).map(row => [row.name, row])
  );

  const tables = await Promise.all(
    objects
      .filter(object => object.type === 'table')
      .map(async table => {
        const [{ rows }] = (await query(
          `SELECT COUNT(*) AS rows FROM ${identifier(table.name)}`
        )) as [{ rows: number }];
        const indexes = objects
          .filter(object => object.type === 'index' && object.tableName === table.name)
          .map(index => ({ name: index.name, bytes: Number(space.get(index.name)?.bytes ?? 0) }))
          .sort((a, b) => b.bytes - a.bytes);
        return {
          name: table.name,
          rows: Number(rows),
          bytes: Number(space.get(table.name)?.bytes ?? 0),
          unusedBytes: Number(space.get(table.name)?.unused ?? 0),
          indexBytes: indexes.reduce((sum, index) => sum + index.bytes, 0),
          indexes,
        };
      })
  );
  return {
    fileBytes: Number(pages) * Number(pageSize),
    freeBytes: Number(freePages) * Number(pageSize),
    tables: tables.sort((a, b) => b.bytes + b.indexBytes - (a.bytes + a.indexBytes)),
  };
}
