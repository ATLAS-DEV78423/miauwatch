import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Which fields a stored probe has: existing probes are version 1 and are probed again. Written
 * by hand: the generator rebuilds the table to add a column.
 */
export class AddMediaProbeVersion1795936251934 implements MigrationInterface {
  name = 'AddMediaProbeVersion1795936251934';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "media_probe" ADD COLUMN "version" integer NOT NULL DEFAULT (1)`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "media_probe" DROP COLUMN "version"`);
  }
}
