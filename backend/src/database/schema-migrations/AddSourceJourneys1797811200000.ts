import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Source journeys: each Watch's searches, source choices and downloads, for the administrators'
 * Diagnostics page. Timestamped after AddProgressLanguages, which was dated ahead.
 */
export class AddSourceJourneys1797811200000 implements MigrationInterface {
  name = 'AddSourceJourneys1797811200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "source_journey" ("id" varchar(36) PRIMARY KEY NOT NULL, "kind" varchar(16) NOT NULL, "p" text NOT NULL, "l" text, "userId" varchar(36), "status" varchar(16) NOT NULL, "outcomeReason" varchar(40), "startedAt" datetime NOT NULL, "lastActivityAt" datetime NOT NULL, "sessionAt" datetime, "streamOpenedAt" datetime, "firstByteAt" datetime, "provenAt" datetime, "endedAt" datetime, "sessions" integer NOT NULL DEFAULT (0), "sourcesActivated" integer NOT NULL DEFAULT (0), "finalSourceId" integer, "preparedById" varchar(36), "preparation" varchar(8), "traceId" varchar(32))`
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_9d6cdb49912054b220d77beb63" ON "source_journey" ("status", "lastActivityAt") `
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_aed32d535c6b219fe67a5d33d5" ON "source_journey" ("startedAt") `
    );
    await queryRunner.query(
      `CREATE TABLE "source_journey_event" ("journeyId" varchar(36) NOT NULL, "seq" integer NOT NULL, "type" varchar(24) NOT NULL, "status" varchar(16), "reason" varchar(40), "sourceId" integer, "startedAt" datetime NOT NULL, "endedAt" datetime, "d" text, PRIMARY KEY ("journeyId", "seq"))`
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_4fabb5dae557eee9fb7bd83a8b" ON "source_journey_event" ("sourceId") `
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_4fabb5dae557eee9fb7bd83a8b"`);
    await queryRunner.query(`DROP TABLE "source_journey_event"`);
    await queryRunner.query(`DROP INDEX "IDX_aed32d535c6b219fe67a5d33d5"`);
    await queryRunner.query(`DROP INDEX "IDX_9d6cdb49912054b220d77beb63"`);
    await queryRunner.query(`DROP TABLE "source_journey"`);
  }
}
