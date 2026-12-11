jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';

describe('MediaListRepository snapshots', () => {
  const dbHelper = createTestDatabase();

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  it('paginates in provider order and atomically replaces generations', async () => {
    const database = await dbHelper.setupTestDatabase();
    const repository = database.getMediaListRepository();
    const list = await repository.createMediaList('Popular', 'Popular media', 'popular');

    await repository.stagePage(list.id, 'first', 0, [
      { mediaType: 'movie', mediaId: 10 },
      { mediaType: 'tv', mediaId: 20 },
      { mediaType: 'movie', mediaId: 30 },
    ]);
    await repository.activateGeneration(list.id, 'first');

    expect((await repository.getPage(list.id, 'first', 1, 1))[0].mediaId).toBe(20);
    expect(await repository.countItems(list.id, 'first')).toBe(3);

    await repository.stagePage(list.id, 'second', 0, [
      { mediaType: 'tv', mediaId: 40 },
      { mediaType: 'movie', mediaId: 50 },
    ]);
    expect(await repository.countItems(list.id, 'first')).toBe(3);

    await repository.activateGeneration(list.id, 'second');
    expect(await repository.countItems(list.id, 'first')).toBe(0);
    expect((await repository.getPage(list.id, 'second', 0, 10)).map(item => item.mediaId)).toEqual([
      40, 50,
    ]);
  });

  it("survives overlapping refreshes instead of deleting each other's pages", async () => {
    const database = await dbHelper.setupTestDatabase();
    const repository = database.getMediaListRepository();
    const list = await repository.createMediaList('Trending', 'Trending media', 'trending');
    const older = '1797010294000-aaaaaaaa';
    const newer = '1797010295000-bbbbbbbb';
    // Both stage, then the older refresh activates first
    await repository.stagePage(list.id, older, 0, [{ mediaType: 'tv', mediaId: 1 }]);
    await repository.stagePage(list.id, newer, 0, [{ mediaType: 'tv', mediaId: 2 }]);

    expect(await repository.activateGeneration(list.id, older, { allowEmpty: false })).toBe(true);
    expect(await repository.countItems(list.id, newer)).toBe(1);
    expect(await repository.activateGeneration(list.id, newer, { allowEmpty: false })).toBe(true);
    expect(await repository.countItems(list.id, newer)).toBe(1);
    expect(await repository.countItems(list.id, older)).toBe(0);

    // A refresh older than the live one is discarded, not applied
    await repository.stagePage(list.id, older, 0, [{ mediaType: 'tv', mediaId: 3 }]);
    expect(await repository.activateGeneration(list.id, older)).toBe(false);
    expect((await repository.findBySlug('trending'))?.activeGeneration).toBe(newer);
    expect(await repository.countItems(list.id, older)).toBe(0);
  });

  it('orders refreshes started in the same millisecond by their suffix', async () => {
    const database = await dbHelper.setupTestDatabase();
    const repository = database.getMediaListRepository();
    const list = await repository.createMediaList('Trending', 'Trending media', 'trending');
    const first = '1797010294000-aaaaaaaa';
    const second = '1797010294000-bbbbbbbb';
    await repository.stagePage(list.id, first, 0, [{ mediaType: 'tv', mediaId: 1 }]);
    await repository.stagePage(list.id, second, 0, [{ mediaType: 'tv', mediaId: 2 }]);

    // Activating the lower one keeps the other's staged pages for its own activation
    expect(await repository.activateGeneration(list.id, first)).toBe(true);
    expect(await repository.countItems(list.id, second)).toBe(1);
    expect(await repository.activateGeneration(list.id, second)).toBe(true);
    // The lower one can no longer replace it
    await repository.stagePage(list.id, first, 0, [{ mediaType: 'tv', mediaId: 3 }]);
    expect(await repository.activateGeneration(list.id, first)).toBe(false);
    expect((await repository.findBySlug('trending'))?.activeGeneration).toBe(second);
  });

  it('keeps the live items when a refresh staged nothing, unless empty is allowed', async () => {
    const database = await dbHelper.setupTestDatabase();
    const repository = database.getMediaListRepository();
    const list = await repository.createMediaList('Anime', 'Anime', 'anime');
    const live = '1797010294000-aaaaaaaa';
    await repository.stagePage(list.id, live, 0, [{ mediaType: 'tv', mediaId: 1 }]);
    await repository.activateGeneration(list.id, live);

    const lost = '1797010295000-bbbbbbbb';
    expect(await repository.activateGeneration(list.id, lost, { allowEmpty: false })).toBe(false);
    expect((await repository.findBySlug('anime'))?.activeGeneration).toBe(live);
    expect(await repository.countItems(list.id, live)).toBe(1);

    const emptied = '1797010296000-cccccccc';
    expect(await repository.activateGeneration(list.id, emptied, { allowEmpty: true })).toBe(true);
    expect(await repository.countItems(list.id, live)).toBe(0);
  });

  it('can discard a failed staging generation without touching the active one', async () => {
    const database = await dbHelper.setupTestDatabase();
    const repository = database.getMediaListRepository();
    const list = await repository.createMediaList('Popular', 'Popular media', 'popular');
    await repository.stagePage(list.id, 'active', 0, [{ mediaType: 'movie', mediaId: 10 }]);
    await repository.activateGeneration(list.id, 'active');
    await repository.stagePage(list.id, 'failed', 0, [{ mediaType: 'movie', mediaId: 20 }]);

    await repository.discardGeneration(list.id, 'failed');

    expect(await repository.countItems(list.id, 'active')).toBe(1);
    expect(await repository.countItems(list.id, 'failed')).toBe(0);
  });

  it('ignores duplicate media identities in a staging generation', async () => {
    const database = await dbHelper.setupTestDatabase();
    const repository = database.getMediaListRepository();
    const list = await repository.createMediaList('Popular', 'Popular media', 'popular');

    await repository.stagePage(list.id, 'next', 0, [
      { mediaType: 'movie', mediaId: 10 },
      { mediaType: 'movie', mediaId: 10 },
      { mediaType: 'tv', mediaId: 10 },
    ]);

    expect(await repository.countItems(list.id, 'next')).toBe(2);
    expect(
      (await repository.getPage(list.id, 'next', 0, 10)).map(item => [item.mediaType, item.mediaId])
    ).toEqual([
      ['movie', 10],
      ['tv', 10],
    ]);
  });

  it('returns one list when concurrent callers create the same owner and slug', async () => {
    const database = await dbHelper.setupTestDatabase();
    const repository = database.getMediaListRepository();

    const lists = await Promise.all([
      repository.findOrCreateMediaList('Popular', 'Popular media', 'popular'),
      repository.findOrCreateMediaList('Popular', 'Popular media', 'popular'),
    ]);

    expect(lists[0].id).toBe(lists[1].id);
    expect(await repository.findBySlug('popular')).toMatchObject({ slug: 'popular' });
  });

  it('excludes the public watchlist from TV acquisition interests', async () => {
    const database = await dbHelper.setupTestDatabase();
    const repository = database.getMediaListRepository();
    const publicList = await repository.createMediaList('Public', '', 'my-watchlist', 'public');
    const privateList = await repository.createMediaList('Private', '', 'my-watchlist', 'user-1');
    await repository.stagePage(publicList.id, 'local', 0, [{ mediaType: 'tv', mediaId: 42 }]);
    await repository.stagePage(privateList.id, 'local', 0, [{ mediaType: 'tv', mediaId: 42 }]);

    expect(await repository.getLocalTVWatchlistInterests()).toEqual([
      { mediaId: 42, ownerCount: 1 },
    ]);
  });
});
