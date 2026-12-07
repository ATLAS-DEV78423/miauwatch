import { probedLanguages } from '@utils/stream-language.util';

import type { Migration } from './migration.types';

/**
 * Record every probed file's audio and subtitle languages on its source (`audio_lang_probed`,
 * `sub_lang_probed`). Probes stored from now on record them as they are saved.
 */
export const backfillProbedLanguages: Migration = async ({ db, logger }) => {
  const probes = db.getMediaProbeRepository();
  let recorded = 0;
  for (const probe of await probes.all()) {
    let languages: ReturnType<typeof probedLanguages>;
    try {
      languages = probedLanguages(JSON.parse(probe.result));
    } catch {
      continue;
    }
    // Merged into what is there, so running it again changes nothing.
    await db.transaction(manager => probes.recordLanguages(manager, probe.sourceId, languages));
    recorded++;
  }
  if (recorded) logger.info('Migrations', `Recorded the languages of ${recorded} probed files`);
};
