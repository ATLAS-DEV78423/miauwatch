import { In } from 'typeorm';

import { MediaList, MediaListItem } from '@entities/list.entity';

import type { Migration } from './migration.types';

/**
 * Lists home no longer shows: Trakt's trending movies (now part of Trending now), and Trakt's
 * history and per-type favorites (now one Your favorites row). Their stored titles kept counting
 * as "in a list" for storage.
 */
export const RETIRED_HOME_LISTS = [
  'trakt-movies-trending',
  'trakt-history-movies',
  'trakt-history-shows',
  'trakt-favorites-movies',
  'trakt-favorites-shows',
];

/** Delete the stored lists (every owner's) of the retired home rows, and their titles. */
export const dropRetiredHomeLists: Migration = async ({ db, logger }) => {
  const lists = await db.getRepository(MediaList).find({
    select: ['id'],
    where: { slug: In(RETIRED_HOME_LISTS) },
  });
  if (!lists.length) return;
  const ids = lists.map(list => list.id);
  await db.getRepository(MediaListItem).delete({ listId: In(ids) });
  await db.getRepository(MediaList).delete({ id: In(ids) });
  logger.info('Migrations', `Removed ${ids.length} lists home no longer shows`);
};
