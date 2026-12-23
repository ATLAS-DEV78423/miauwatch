import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sync maps: where one file's audio is in another's, measured by media-load, so a release's
 * audio language can play with another release's video; the viewer's setting for searching for
 * that (on by default); and the viewer's playback limits, the highest picture class and bitrate
 * every source choice keeps within (none by default). Timestamped after AddJourneyProviderFacts, which was dated ahead.
 */
export class AddSyncMap1798070400000 implements MigrationInterface {
  name = 'AddSyncMap1798070400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "sync_map" ("id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, "keyHash" varchar(64) NOT NULL, "aSourceId" integer NOT NULL, "ka" text NOT NULL, "aAudio" integer NOT NULL, "bSourceId" integer NOT NULL, "kb" text NOT NULL, "bAudio" integer NOT NULL, "bDub" integer, "language" varchar(8) NOT NULL, "state" varchar(16) NOT NULL, "confidence" real, "rejected" varchar(24), "version" integer, "result" text, "error" text, "attempts" integer NOT NULL DEFAULT (0), "dense" boolean NOT NULL DEFAULT (0), "reports" integer NOT NULL DEFAULT (0), "requestedAt" datetime NOT NULL, "measuredAt" datetime, "createdAt" datetime NOT NULL DEFAULT (datetime('now')), "updatedAt" datetime NOT NULL DEFAULT (datetime('now')), CONSTRAINT "FK_bcaaf8679e8e0392a5a9c0c4888" FOREIGN KEY ("aSourceId") REFERENCES "content_source" ("id") ON DELETE CASCADE ON UPDATE NO ACTION, CONSTRAINT "FK_4462dd2f2010054aab77c640465" FOREIGN KEY ("bSourceId") REFERENCES "content_source" ("id") ON DELETE CASCADE ON UPDATE NO ACTION)`
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_4462dd2f2010054aab77c64046" ON "sync_map" ("bSourceId") `
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_bcaaf8679e8e0392a5a9c0c488" ON "sync_map" ("aSourceId") `
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_e765ac953f723920cb70234642" ON "sync_map" ("keyHash") `
    );
    await queryRunner.query(
      `ALTER TABLE "users" ADD COLUMN "dualSourceOffer" boolean NOT NULL DEFAULT (1)`
    );
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN "maxVideoQuality" varchar(8)`);
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN "maxBitrateKbps" integer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "maxBitrateKbps"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "maxVideoQuality"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "dualSourceOffer"`);
    await queryRunner.query(`DROP INDEX "IDX_e765ac953f723920cb70234642"`);
    await queryRunner.query(`DROP INDEX "IDX_bcaaf8679e8e0392a5a9c0c488"`);
    await queryRunner.query(`DROP INDEX "IDX_4462dd2f2010054aab77c64046"`);
    await queryRunner.query(`DROP TABLE "sync_map"`);
  }
}
