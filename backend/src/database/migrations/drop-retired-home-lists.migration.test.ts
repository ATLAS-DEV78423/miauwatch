jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { logger } from '@logger';

import { MediaList, MediaListItem } from '@entities/list.entity';

import { dropRetiredHomeLists } from './drop-retired-home-lists.migration';

describe('dropRetiredHomeLists', () => {
  const dbHelper = createTestDatabase();

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  it('deletes the retired lists and their titles, keeping the others', async () => {
    const db = await dbHelper.setupTestDatabase();
    const lists = db.getRepository(MediaList);
    const items = db.getRepository(MediaListItem);
    const list = (slug: string, ownerKey = 'public') =>
      lists.save({ name: slug, slug, ownerKey, remoteListId: slug, activeGeneration: 'g' });
    const retired = await list('trakt-movies-trending');
    const history = await list('trakt-history-shows', 'user-1');
    const kept = await list('trakt-trending');
    for (const [index, owner] of [retired, history, kept].entries())
      await items.save({
        listId: owner.id,
        generation: 'g',
        position: 0,
        mediaType: 'movie',
        mediaId: index + 1,
      });

    await dropRetiredHomeLists({ db, logger });
    await dropRetiredHomeLists({ db, logger });

    expect((await lists.find()).map(remaining => remaining.slug)).toEqual(['trakt-trending']);
    expect((await items.find()).map(item => item.listId)).toEqual([kept.id]);
  });
});
