import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Written by hand: the generator rebuilds tables that other tables reference. */
export class AddShowSourceStats1797897600000 implements MigrationInterface {
  name = 'AddShowSourceStats1797897600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "users" ADD COLUMN "showSourceStats" boolean NOT NULL DEFAULT (0)`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "showSourceStats"`);
  }
}
