import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Each source's audio and subtitle languages, estimated and probed, as JSON arrays. Written by
 * hand: the generator rebuilds the content_source table, which other tables reference.
 */
export class AddSourceLanguages1796515200000 implements MigrationInterface {
  name = 'AddSourceLanguages1796515200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const column of COLUMNS)
      await queryRunner.query(`ALTER TABLE "content_source" ADD COLUMN "${column}" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const column of [...COLUMNS].reverse())
      await queryRunner.query(`ALTER TABLE "content_source" DROP COLUMN "${column}"`);
  }
}

const COLUMNS = [
  'audio_lang_estimate',
  'audio_lang_probed',
  'sub_lang_estimate',
  'sub_lang_probed',
];
