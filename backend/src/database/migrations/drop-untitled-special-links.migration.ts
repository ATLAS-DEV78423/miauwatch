import parseTorrent from 'parse-torrent';
import type { Repository } from 'typeorm';

import { ContentSource } from '@entities/content-source.entity';
import { EpisodeSource } from '@entities/episode-source.entity';
import {
  fileNamesSpecialTitle,
  releaseNamesSpecialTitle,
} from '@services/source/episode-file-matcher';
import { isVideoFile } from '@services/source/video-files';

import type { Migration } from './migration.types';

/**
 * Specials (season 0) were linked by number alone, and TMDB, IMDb and release groups number
 * them differently ("Gintama x Mameshiba - 01" for "Jump Festa 2005 Special"). Remove the links
 * whose file does not carry the special's title; the next search links by title as well.
 *
 * Like `matchEpisodeFile`, a release of one video may carry the title in its name instead. The
 * search's release name isn't stored: the torrent's name (or the magnet's `dn`) stands for it,
 * and a link whose file count is unknown (no torrent file) is kept when that name holds it.
 */
export const dropUntitledSpecialLinks: Migration = async ({ db, logger }) => {
  const repository = db.getRepository(EpisodeSource);
  const links = await repository.find({
    relations: { episode: { season: { tvShow: true } } },
  });
  const releases = new Map<number, Promise<Release>>();
  const release = (sourceId: number) => {
    let found = releases.get(sourceId);
    if (!found) {
      found = loadRelease(db.getRepository(ContentSource), sourceId);
      releases.set(sourceId, found);
    }
    return found;
  };

  const untitled: number[] = [];
  for (const link of links) {
    const season = link.episode?.season;
    if (!link.videoFilePath || !season) continue;
    const seasonNumber = link.episode.providerSeasonNumber ?? season.seasonNumber;
    const titles = { episode: link.episode.name, show: season.tvShow?.name };
    if (fileNamesSpecialTitle(link.videoFilePath, seasonNumber, titles) !== false) continue;
    const { name, videoFiles } = await release(link.sourceId);
    const lone = videoFiles === null || videoFiles <= 1;
    if (lone && name && releaseNamesSpecialTitle(name, seasonNumber, titles)) continue;
    untitled.push(link.id);
  }
  if (!untitled.length) return;
  await repository.delete(untitled);
  logger.info('Migrations', `Removed ${untitled.length} special links lacking their title`);
};

export interface Release {
  name: string | null;
  /** The torrent's video files; null without a torrent file. */
  videoFiles: number | null;
}

export async function loadRelease(
  repository: Repository<ContentSource>,
  sourceId: number
): Promise<Release> {
  const source = await repository.findOne({
    where: { id: sourceId },
    select: ['id', 'file', 'magnetLink'],
  });
  if (!source) return { name: null, videoFiles: null };
  const displayName = magnetDisplayName(source.magnetLink);
  if (!source.file) return { name: displayName, videoFiles: null };
  try {
    const parsed = await parseTorrent(source.file);
    const videoFiles = (parsed.files ?? [])
      .map(file => file.path)
      .filter(path => path && isVideoFile(path)).length;
    return { name: parsed.name ? String(parsed.name) : displayName, videoFiles };
  } catch {
    return { name: displayName, videoFiles: null };
  }
}

function magnetDisplayName(magnetLink: string | undefined): string | null {
  if (!magnetLink) return null;
  try {
    return new URLSearchParams(magnetLink.replace(/^magnet:\?/, '')).get('dn');
  } catch {
    return null;
  }
}
