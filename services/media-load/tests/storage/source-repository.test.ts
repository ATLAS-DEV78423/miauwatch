import fs from 'fs';
import os from 'os';
import path from 'path';

import { MediaLoadDatabase, openDatabase } from '../../src/db/database';
import { Encryption } from '../../src/lib/encryption';
import { isTorrentFile, SourceRepository } from '../../src/storage/source.repository';
import { TEST_SETTINGS } from '../helpers/engine';

describe('SourceRepository torrent files', () => {
  const setupTest = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miauwatch-sources-'));
    const database = new MediaLoadDatabase(
      openDatabase(path.join(dir, 'media-load.sqlite')),
      new Encryption(TEST_SETTINGS.SOURCE_SECURITY_KEY)
    );
    const fresh = () =>
      new SourceRepository(database.db, new Encryption(TEST_SETTINGS.SOURCE_SECURITY_KEY));
    // A file stored before broken ones were refused.
    const storeRaw = (id: number, file: Buffer) =>
      database.db
        .query('UPDATE source SET file = ? WHERE id = ?')
        .run(new Encryption(TEST_SETTINGS.SOURCE_SECURITY_KEY).encryptBuffer(file), id);
    return {
      fresh,
      storeRaw,
      done: () => {
        database.db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  };
  const torrent = Buffer.from('d8:announce3:url4:infod4:name1:aee');
  // What WebTorrent's Uint8Array turned into: its bytes listed as text, then read as base64.
  const listed = Buffer.from(String(new Uint8Array(torrent)), 'base64');
  const descriptor = { id: 1, hash: 'a'.repeat(40), magnetLink: 'magnet:?xt=urn:btih:a', size: 1 };

  it('tells torrent files from other bytes', () => {
    expect(isTorrentFile(torrent)).toBe(true);
    expect(isTorrentFile(listed)).toBe(false);
    expect(isTorrentFile(undefined)).toBe(false);
  });

  it('keeps a torrent file, and treats a stored file that is not one as missing', async () => {
    const { fresh, storeRaw, done } = setupTest();
    try {
      await fresh().put({ ...descriptor, file: torrent });
      expect((await fresh().findById(1))?.file).toEqual(torrent);
      // A broken file sent later does not replace the good one.
      await fresh().put({ ...descriptor, file: listed });
      expect((await fresh().findById(1))?.file).toEqual(torrent);
      await fresh().put({ ...descriptor, id: 2, file: listed });
      expect((await fresh().findById(2))?.file).toBeUndefined();
      storeRaw(1, listed);
      expect((await fresh().findById(1))?.file).toBeUndefined();
    } finally {
      done();
    }
  });
});
