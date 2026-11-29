import { EpisodeSource } from '@entities/episode-source.entity';
import { isSpecialFileFor } from '@services/source/episode-file-matcher';

import type { Migration } from './migration.types';

/**
 * Stream addons sometimes pick a special for a regular episode ("Gintama Special - 01" for
 * episode 1), and such picks were accepted. Remove the links to specials, OVAs and recaps from
 * episodes outside season 0; the next search finds the right files again.
 */
export const dropSpecialEpisodeFiles: Migration = async ({ db, logger }) => {
  const repository = db.getRepository(EpisodeSource);
  const links = await repository.find({ relations: { episode: { season: { tvShow: true } } } });
  const special = links.filter(link => {
    if (!link.videoFilePath || !link.episode?.season) return false;
    const season = link.episode.providerSeasonNumber ?? link.episode.season.seasonNumber;
    return isSpecialFileFor(link.videoFilePath, season, link.episode.season.tvShow?.name);
  });
  if (!special.length) return;
  await repository.delete(special.map(link => link.id));
  logger.info('Migrations', `Removed ${special.length} episode links to specials`);
};
