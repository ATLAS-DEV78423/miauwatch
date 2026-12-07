jest.mock('@logger');
jest.unmock('@database/database');

import { createTestDatabase } from '@__test-utils__/database.helpers';
import { TestDataFactory } from '@__test-utils__/test-data.factory';
import { configureFakerSeed } from '@__test-utils__/utils';
import { logger } from '@logger';

import { ContentSource } from '@entities/content-source.entity';
import { MediaProbe } from '@entities/media-probe.entity';

import { backfillProbedLanguages } from './backfill-probed-languages.migration';

const dualAudio = JSON.stringify({
  streams: [
    { codec_type: 'video', codec_name: 'h264' },
    { codec_type: 'audio', codec_name: 'eac3', tags: { language: 'jpn' } },
    { codec_type: 'audio', codec_name: 'eac3', tags: { language: 'eng' } },
    { codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'eng' } },
  ],
});
const japaneseOnly = JSON.stringify({
  streams: [
    { codec_type: 'video', codec_name: 'h264' },
    { codec_type: 'audio', codec_name: 'aac', tags: { language: 'jpn' } },
    { codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'por' } },
  ],
});

describe('source languages', () => {
  const dbHelper = createTestDatabase();

  beforeAll(() => {
    configureFakerSeed();
  });

  afterEach(async () => {
    await dbHelper.cleanup();
  });

  const languagesOf = async (
    db: Awaited<ReturnType<typeof dbHelper.setupTestDatabase>>,
    id: number
  ) =>
    db.getRepository(ContentSource).findOne({
      select: ['id', 'audioLangEstimate', 'audioLangProbed', 'subLangEstimate', 'subLangProbed'],
      where: { id },
    });

  it("records a stored probe's languages on its source, merging a pack's files", async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    const source = await factory.createTestContentSource(movie.id, { hash: 'a'.repeat(40) });
    const probes = db.getMediaProbeRepository();

    await probes.save(source.id, 'Show/E01.mkv', japaneseOnly);
    expect(await languagesOf(db, source.id)).toMatchObject({
      audioLangEstimate: null,
      audioLangProbed: ['ja'],
      subLangEstimate: null,
      subLangProbed: ['pt'],
    });

    await probes.save(source.id, 'Show/E02.mkv', dualAudio);
    expect(await languagesOf(db, source.id)).toMatchObject({
      audioLangProbed: ['ja', 'en'],
      subLangProbed: ['pt', 'en'],
    });
  });

  it('stores them as JSON arrays that json_each searches', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    const dual = await factory.createTestContentSource(movie.id, { hash: 'b'.repeat(40) });
    const japanese = await factory.createTestContentSource(movie.id, { hash: 'c'.repeat(40) });
    await db.getMediaProbeRepository().save(dual.id, 'E01.mkv', dualAudio);
    await db.getMediaProbeRepository().save(japanese.id, 'E01.mkv', japaneseOnly);

    const rows = await db
      .getRepository(ContentSource)
      .query(
        `SELECT id, audio_lang_probed FROM content_source WHERE EXISTS (SELECT 1 FROM json_each(audio_lang_probed) WHERE value = 'en')`
      );
    expect(rows).toEqual([{ id: dual.id, audio_lang_probed: '["ja","en"]' }]);
  });

  it('backfills the probes stored before, and running again changes nothing', async () => {
    const db = await dbHelper.setupTestDatabase();
    const factory = new TestDataFactory(db);
    const movie = await factory.createTestMovie();
    const source = await factory.createTestContentSource(movie.id, { hash: 'd'.repeat(40) });
    // Stored the way probes were before languages were recorded.
    await db
      .getRepository(MediaProbe)
      .save({ sourceId: source.id, filePath: 'E01.mkv', result: dualAudio, version: 2 });
    await db
      .getRepository(MediaProbe)
      .save({ sourceId: source.id, filePath: 'broken.mkv', result: 'not json', version: 2 });
    expect(await languagesOf(db, source.id)).toMatchObject({ audioLangProbed: null });

    await backfillProbedLanguages({ db, logger });
    await backfillProbedLanguages({ db, logger });
    expect(await languagesOf(db, source.id)).toMatchObject({
      audioLangProbed: ['ja', 'en'],
      subLangProbed: ['en'],
    });
  });
});
