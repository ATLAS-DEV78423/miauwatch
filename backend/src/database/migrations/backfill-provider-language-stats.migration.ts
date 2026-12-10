import type { Migration } from './migration.types';

/**
 * Credit each stored source to the provider that found it, and record each episode and movie
 * as searched by the providers of its sources, so the providers bringing each audio language are
 * known before new searches add to it.
 */
export const backfillProviderLanguageStats: Migration = async ({ db, logger }) => {
  const { sources, searches } = await db.getProviderStatsRepository().backfill();
  if (sources || searches)
    logger.info(
      'Migrations',
      `Recorded the providers of ${sources} sources and ${searches} provider searches`
    );
};
