import { MigrationVersion } from '@entities/migration-version.entity';
import { sourceFileCounts } from '@services/source/source.configuration';

import type { Migration } from './migration.types';

/**
 * Every source found had its torrent file stored, though playback only ever reaches a title's
 * best few: the files were most of the database. Drop those of the sources that do not keep one
 * (as many per title as its level keeps, `SOURCE_FILES_ENGAGED` and the like; sources judged to
 * hold no video; sources of no title), then
 * rewrite the file so the space goes back to the disk. VACUUM cannot run inside a transaction.
 */
/** Free pages, as a share of the file, that still call for the rewrite when nothing was dropped. */
const MIN_FREE_SHARE = 0.1;

export const dropSurplusSourceFiles: Migration = async ({ db, logger, config }) => {
  const levels = await db.getTitleEngagementRepository().findTitleLevels();
  const cleared = await db
    .getContentSourceRepository()
    .dropSurplusFiles({ ...sourceFileCounts(config), ...levels });
  const repository = db.getRepository(MigrationVersion);
  // A run stopped after dropping the files (or a failed VACUUM) clears nothing the next time:
  // the free pages it left still say the rewrite is due.
  const [{ freelist_count: freePages }] = await repository.query('PRAGMA freelist_count');
  const [{ page_count: pages }] = await repository.query('PRAGMA page_count');
  if (!cleared && freePages <= pages * MIN_FREE_SHARE) return;
  logger.info(
    'Migrations',
    `Dropped ${cleared} surplus torrent files; rewriting the database (${freePages} of ${pages} pages free)`
  );
  await db.write(async () => {
    await repository.query('VACUUM');
    await repository.query('PRAGMA wal_checkpoint(TRUNCATE)');
  });
};
