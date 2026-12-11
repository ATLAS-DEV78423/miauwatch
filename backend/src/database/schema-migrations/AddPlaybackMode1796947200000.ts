import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The user's playback mode: `torrent` (default) or `streaming` (http sources only). Every
 * existing user is on torrents, which the column's default records. Written by hand: the
 * generator rebuilds tables that other tables reference.
 */
export class AddPlaybackMode1796947200000 implements MigrationInterface {
  name = 'AddPlaybackMode1796947200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" ADD COLUMN "playbackMode" varchar(16) NOT NULL DEFAULT ('torrent')`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "playbackMode"`);
  }
}
