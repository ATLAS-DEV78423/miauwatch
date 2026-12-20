import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * How each source is fetched, `torrent` or `http`, and an http source's file name (encrypted).
 * Every existing source is a torrent, which the column's default records. Written by hand: the
 * generator rebuilds the content_source table, which other tables reference.
 */
export class AddSourceTransport1796860800000 implements MigrationInterface {
  name = 'AddSourceTransport1796860800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "content_source" ADD COLUMN "transport" varchar NOT NULL DEFAULT ('torrent')`
    );
    await queryRunner.query(`ALTER TABLE "content_source" ADD COLUMN "fn" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "content_source" DROP COLUMN "fn"`);
    await queryRunner.query(`ALTER TABLE "content_source" DROP COLUMN "transport"`);
  }
}
