import type { Migration } from './migration.types';

/**
 * Direct links now count as available instead of as unseeded torrents: recalculate the stored
 * scores of the sources with no seeders, which they are among.
 */
export const rescoreDirectLinks: Migration = async ({ db, logger }) => {
  const count = await db.getContentSourceRepository().rescoreUnseededSources();
  if (count) logger.info('Migrations', `Recalculated streaming scores of ${count} direct links`);
};
