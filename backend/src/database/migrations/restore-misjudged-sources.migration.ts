import parseTorrent from 'parse-torrent';
import { IsNull, Not } from 'typeorm';

import { ContentSource } from '@entities/content-source.entity';
import { containsPlayableVideo } from '@services/source/video-files';

import type { Migration } from './migration.types';

/**
 * Media-load could store an empty file list for a source whose metadata lookup was finishing
 * at the same moment, and the backend judged that empty list a fake. A source judged fake whose
 * own torrent file holds a video was one of those: it is real again.
 */
export const restoreMisjudgedSources: Migration = async ({ db, logger }) => {
  const repository = db.getContentSourceRepository();
  const judgedFake = await db.getRepository(ContentSource).find({
    where: { file: Not(IsNull()), hasVideo: false },
    select: ['id', 'file'],
  });
  let restored = 0;
  for (const source of judgedFake) {
    if (!source.file) continue;
    let files: Array<{ path: string; length: number }>;
    try {
      files = (await parseTorrent(source.file)).files ?? [];
    } catch {
      // An unreadable torrent file says nothing against the verdict already stored.
      continue;
    }
    if (!files.length || !containsPlayableVideo(files)) continue;
    // A failed write fails the migration, so it runs again at the next start.
    await repository.setHasVideo(source.id, true);
    restored++;
  }
  if (restored)
    logger.info('Migrations', `Restored ${restored} sources wrongly judged to hold no video`);
};
