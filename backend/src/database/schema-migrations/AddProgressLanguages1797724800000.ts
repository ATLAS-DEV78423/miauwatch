import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The audio and subtitle languages the viewer chose while watching (`progress.audioLanguage`,
 * `progress.subtitleLanguage`): a show's next episode is prefetched and played in its latest
 * episode's. Existing progress has no choice (null) and keeps following the profile's languages.
 * Written by hand: the generator rebuilds the table.
 */
export class AddProgressLanguages1797724800000 implements MigrationInterface {
  name = 'AddProgressLanguages1797724800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "progress" ADD COLUMN "audioLanguage" varchar(8)`);
    await queryRunner.query(`ALTER TABLE "progress" ADD COLUMN "subtitleLanguage" varchar(8)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "progress" DROP COLUMN "subtitleLanguage"`);
    await queryRunner.query(`ALTER TABLE "progress" DROP COLUMN "audioLanguage"`);
  }
}
