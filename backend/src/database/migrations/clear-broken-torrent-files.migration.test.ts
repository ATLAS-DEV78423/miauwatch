jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';
import { configureFakerSeed } from '@__test-utils__/utils';
import { logger } from '@logger';

import { ContentSource } from '@entities/content-source.entity';

import { clearBrokenTorrentFiles } from './clear-broken-torrent-files.migration';

describe('clearBrokenTorrentFiles', () => {
  const dbHelper = createTestDatabase();

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  it('drops torrent files that are not one, giving their sources a magnet link again', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const torrent = Buffer.from('d8:announce3:url4:infod4:name1:aee');
    // What media-load's Uint8Array became: its bytes listed in text, read as base64.
    const listed = Buffer.from(String(new Uint8Array(torrent)), 'base64');
    const good = await factory.createTestContentSource(null, { file: torrent, magnetLink: '' });
    const broken = await factory.createTestContentSource(null, { file: listed, magnetLink: '' });

    await clearBrokenTorrentFiles({ db, logger });

    const repository = db.getRepository(ContentSource);
    const kept = await repository.findOneByOrFail({ id: good.id });
    expect(kept.file).toEqual(torrent);
    const cleared = await repository.findOneByOrFail({ id: broken.id });
    expect(cleared.file).toBeUndefined();
    expect(cleared.magnetLink).toBe(`magnet:?xt=urn:btih:${broken.hash.toLowerCase()}`);
  });
});
