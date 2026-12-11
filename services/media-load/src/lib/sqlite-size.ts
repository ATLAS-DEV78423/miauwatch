import { stat } from 'node:fs/promises';

/**
 * What a SQLite database takes on disk: its file plus the write-ahead log and shared-memory
 * index beside it (either may be missing). Null for an in-memory database or a file that is
 * not there.
 */
export async function sqliteFileBytes(path: string): Promise<number | null> {
  if (path === ':memory:') return null;
  const size = (file: string) =>
    stat(file).then(
      found => found.size,
      () => null
    );
  const [main, wal, shm] = await Promise.all([
    size(path),
    size(`${path}-wal`),
    size(`${path}-shm`),
  ]);
  return main === null ? null : main + (wal ?? 0) + (shm ?? 0);
}
