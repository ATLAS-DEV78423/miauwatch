import { IsNull, MoreThan, Not } from 'typeorm';

import { ContentSource } from '@entities/content-source.entity';
import { isTorrentFile, magnetForHash } from '@utils/torrent-file.util';

import type { Migration } from './migration.types';

/** Sources read at once: torrent files can be large. */
const BATCH = 200;

/**
 * Media-load sent torrent files fetched from the swarm as their bytes listed in text, which the
 * backend stored decoded from base64: such a source failed every download with "Invalid torrent
 * identifier", and storing the file had cleared its magnet link. Drop those files and give the
 * sources a magnet link of their hash, so the next lookup fetches the file again.
 */
export const clearBrokenTorrentFiles: Migration = async ({ db, logger }) => {
  const repository = db.getRepository(ContentSource);
  let cleared = 0;
  for (let after = 0; ; ) {
    const batch = await repository.find({
      select: ['id', 'hash', 'magnetLink', 'file'],
      where: { id: MoreThan(after), file: Not(IsNull()) },
      order: { id: 'ASC' },
      take: BATCH,
    });
    if (!batch.length) break;
    after = batch.at(-1)!.id;
    for (const source of batch) {
      if (!source.file || isTorrentFile(source.file)) continue;
      // A failed write fails the migration, so it runs again at the next start. The magnet link
      // goes first: a source whose file was cleared is not picked up again.
      if (!source.magnetLink)
        await repository.update(source.id, { magnetLink: magnetForHash(source.hash) });
      // The column's transformer writes nothing for an empty file: clear it directly.
      await repository.query('UPDATE content_source SET file = NULL WHERE id = ?', [source.id]);
      cleared++;
    }
  }
  if (cleared) logger.info('Migrations', `Cleared ${cleared} broken torrent files`);
};
