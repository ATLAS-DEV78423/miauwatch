import type { MigrationInterface } from 'typeorm';

import { AddGrantCompletedAt1797120000000 } from './AddGrantCompletedAt1797120000000';
import { AddJourneyProviderFacts1797984000000 } from './AddJourneyProviderFacts1797984000000';
import { AddLanguagePreferences1795286483967 } from './AddLanguagePreferences1795286483967';
import { AddMediaProbeVersion1795936251934 } from './AddMediaProbeVersion1795936251934';
import { AddMediaVariant1794649236030 } from './AddMediaVariant1794649236030';
import { AddProgressLanguages1797724800000 } from './AddProgressLanguages1797724800000';
import { AddProviderLanguageStats1796835683659 } from './AddProviderLanguageStats1796835683659';
import { AddShowSourceStats1797897600000 } from './AddShowSourceStats1797897600000';
import { AddSourceJourneys1797811200000 } from './AddSourceJourneys1797811200000';
import { AddSourceLanguages1796515200000 } from './AddSourceLanguages1796515200000';
import { AddSourceTransport1796860800000 } from './AddSourceTransport1796860800000';
import { AddSyncMap1798070400000 } from './AddSyncMap1798070400000';
import { AddWatchOnce1795843200000 } from './AddWatchOnce1795843200000';
import { Baseline1794506434316 } from './Baseline1794506434316';

export type SchemaMigration = new () => MigrationInterface;

/**
 * Schema migrations in the order they run. Generate a new one after changing an entity with
 * `bun run db:migration <Name>` (from backend/); it is added to the end of this list.
 * Append only: a released migration is never edited, reordered or removed.
 */
export const schemaMigrations: SchemaMigration[] = [
  Baseline1794506434316,
  AddMediaVariant1794649236030,
  AddLanguagePreferences1795286483967,
  AddWatchOnce1795843200000,
  AddMediaProbeVersion1795936251934,
  AddSourceLanguages1796515200000,
  AddProviderLanguageStats1796835683659,
  AddSourceTransport1796860800000,
  AddGrantCompletedAt1797120000000,
  AddProgressLanguages1797724800000,
  AddSourceJourneys1797811200000,
  AddShowSourceStats1797897600000,
  AddJourneyProviderFacts1797984000000,
  AddSyncMap1798070400000,
];
