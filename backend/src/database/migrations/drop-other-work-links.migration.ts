import { parseAnimeRelease } from '@miauwatch/source-metadata-extractor';

import { ContentSource } from '@entities/content-source.entity';
import { EpisodeSource } from '@entities/episode-source.entity';
import { namesOtherWork } from '@services/source/episode-file-matcher';

import { loadRelease, type Release } from './drop-untitled-special-links.migration';
import type { Migration } from './migration.types';

/**
 * Anime episodes were linked to files of other works numbered like them: a spin-off or special
 * named after the show ("Gintama - 3-nen Z-gumi Ginpachi-sensei - 03", "Gintama Jump Festa 2015 -
 * 01"), or a file of another show's pack a stream addon picked ("Magi The Kingdom of Magic
 * 01.mkv" in "Маги / Magi [S01-02]"). Remove those links outside season 0; the next search links
 * the episode again.
 *
 * The anime databases' titles aren't stored ("Kusuriya no Hitorigoto" for "The Apothecary
 * Diaries"), so a file naming another title is removed only when it also names the show, or when
 * it is a file of a pack named otherwise (not after the file's own title) and neither names the
 * show. Files numbered `SxxEyy` are left alone: anime numbering ("- 03") is what spin-offs and
 * specials share. Only anime shows are checked (in the AniList layout, or with a linked file
 * named the fansub way, "[Group] …"): other shows' file names often carry an episode title
 * ("Friends - Pilot - 01").
 */
export const dropOtherWorkLinks: Migration = async ({ db, logger }) => {
  const repository = db.getRepository(EpisodeSource);
  const links = await repository.find({
    relations: { episode: { season: { tvShow: { seasons: true } } } },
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

  // Anime shows: in the AniList layout, or with a file or release named the fansub way.
  const anime = new Set<number>();
  for (const link of links) {
    const show = link.episode?.season?.tvShow;
    if (!show) continue;
    if (show.seasonLayoutVersion || GROUP.test(fileName(link.videoFilePath ?? '')))
      anime.add(show.id);
  }

  const wrong: number[] = [];
  for (const link of links) {
    const season = link.episode?.season;
    const show = season?.tvShow;
    const path = link.videoFilePath;
    if (!path || !season || !show?.name || !anime.has(show.id)) continue;
    const seasonNumber = link.episode.providerSeasonNumber ?? season.seasonNumber;
    if (seasonNumber === 0 || /s\d{1,2}[ ._-]*e\d{1,4}/i.test(fileName(path))) continue;
    const names = [
      show.name,
      ...(show.seasons ?? [])
        .filter(other => other.seasonNumber !== 0)
        .map(other => other.name)
        .filter((name): name is string => !!name && !/^season \d+$/i.test(name)),
    ];
    if (!namesOtherWork(path, seasonNumber, show.name, names)) continue;
    const { name, videoFiles } = await release(link.sourceId);
    if (!holds(fileName(path), show.name)) {
      // A one-file torrent is named after its file, extension included.
      const pack =
        !!name &&
        (videoFiles ?? 0) !== 1 &&
        words(fileName(name)).join(' ') !== words(fileName(path)).join(' ');
      // A pack named after its file's title ("Kusuriya no Hitorigoto Season 1 Batch" holding
      // "Kusuriya no Hitorigoto - 01") is the show under a title that isn't stored.
      const lead = parseAnimeRelease(fileName(path)).lead ?? '';
      if (!pack || holds(name, show.name) || holds(path, show.name) || holds(name, lead)) continue;
    }
    wrong.push(link.id);
  }
  if (!wrong.length) return;
  await repository.delete(wrong);
  logger.info('Migrations', `Removed ${wrong.length} episode links to files of other works`);
};

/** A fansub group tag opening a name: "[Judas] Gintama - 03". */
const GROUP = /^\[[^\]]+\]/;

const fileName = (path: string) => (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '');

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/['’`]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Whether `text` names `title`: its words in a row, or run together ("Gintama" for "Gin Tama"). */
function holds(text: string, title: string): boolean {
  const found = words(text);
  const wanted = words(title);
  if (!wanted.length) return false;
  if (found.join('').includes(wanted.join(''))) return true;
  return found.some((_, index) => wanted.every((word, offset) => found[index + offset] === word));
}
