import { In, type MigrationInterface, type QueryRunner } from 'typeorm';

import { SourceJourney, SourceJourneyEvent } from '@entities/source-journey.entity';
import { providerFacts } from '@services/diagnostics/provider-contribution';

export class AddJourneyProviderFacts1797984000000 implements MigrationInterface {
  name = 'AddJourneyProviderFacts1797984000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE source_journey ADD COLUMN providerFacts text');
    // Keep at most one old timeline in memory during the one-time backfill.
    const journeys = queryRunner.manager.getRepository(SourceJourney);
    const events = queryRunner.manager.getRepository(SourceJourneyEvent);
    for (const row of await journeys.find({
      select: { id: true, kind: true, sessions: true, finalSourceId: true },
    })) {
      const steps = await events.find({
        where: { journeyId: row.id, type: In(['selection', 'search', 'failover', 'proven']) },
        order: { seq: 'ASC' },
      });
      const proven = new Set(
        steps.flatMap(step =>
          step.type === 'proven' && step.sourceId !== null ? [step.sourceId] : []
        )
      );
      await journeys.update(row.id, { providerFacts: providerFacts(row, steps, proven) });
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE source_journey DROP COLUMN providerFacts');
  }
}
