import { readdir, stat } from 'fs/promises';
import path from 'path';

const sizeOf = (file: string): Promise<number | null> =>
  stat(file).then(
    found => found.size,
    () => null
  );

/**
 * What a SQLite database takes on disk: its file plus the write-ahead log and shared-memory
 * index beside it (either may be missing). Null when the file is not there.
 */
export async function sqliteFileBytes(file: string): Promise<number | null> {
  const [main, wal, shm] = await Promise.all([
    sizeOf(file),
    sizeOf(`${file}-wal`),
    sizeOf(`${file}-shm`),
  ]);
  return main === null ? null : main + (wal ?? 0) + (shm ?? 0);
}

/** The files in `dir` whose names match `pattern`: how many and their total size. */
export async function matchingFilesBytes(
  dir: string,
  pattern: RegExp
): Promise<{ bytes: number; files: number }> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const sizes = await Promise.all(
    names.filter(name => pattern.test(name)).map(name => sizeOf(path.join(dir, name)))
  );
  const found = sizes.filter((size): size is number => size !== null);
  return { bytes: found.reduce((sum, size) => sum + size, 0), files: found.length };
}
