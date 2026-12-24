import type { SourceCandidate, SourceSearchRequest } from '@miauwatch/service-contracts';
import {
  namesOtherTitle,
  parseAnimeRelease,
  releaseLanguageCode,
} from '@miauwatch/source-metadata-extractor';

import { languageCode } from '../util/language';

const VIDEO = /\.(?:mkv|mp4|avi|webm|m4v|ts)$/i;

/**
 * Whether a listed pack has a file numbered as the episode: in TMDB's numbering, or one of the
 * anime numberings (`episodeAliases`), and naming no other work (a spin-off's "Gintama - 3-nen
 * Z-gumi Ginpachi-sensei - 03"), as the backend matches files. Specials are named by title, so
 * any listing counts for season 0 (the backend checks the title).
 */
function listsEpisode(c: SourceCandidate, request: SourceSearchRequest): boolean {
  if (request.season === 0) return true;
  const wanted = [
    { season: request.season, episode: request.episode! },
    ...(c.episodeAliases ?? []),
  ];
  const titles = c.animeTitles?.length ? [request.media.title, ...c.animeTitles] : [];
  return c.files!.some(path => {
    if (!VIDEO.test(path)) return false;
    const name = path.split('/').pop()!;
    const parsed = parseAnimeRelease(name, titles);
    if (parsed.extra) return false;
    if (titles.length && namesOtherTitle(parsed.lead, titles)) return false;
    return wanted.some(
      alias =>
        parsed.pairs.some(
          p => p.episode === alias.episode && (alias.season ?? p.season) === p.season
        ) ||
        (parsed.episode === alias.episode &&
          (parsed.season === undefined ||
            alias.season === undefined ||
            parsed.season === alias.season))
    );
  });
}
export function isSufficient(
  request: SourceSearchRequest,
  candidates: SourceCandidate[],
  cfg: { minSeeders: number; movieMinHealthy: number; anime?: boolean }
): boolean {
  // The number of unrelated releases says nothing about coverage for this viewer.
  const wanted = languageCode(request.audioLanguage);
  const preferHttp = request.preferHttp && request.acceptHttp && request.transport !== 'torrent';
  candidates = candidates.filter(
    c =>
      (!wanted || c.language.some(tag => releaseLanguageCode(tag) === wanted)) &&
      (!preferHttp || c.transport === 'http')
  );
  const healthy = candidates.filter(
    c => c.transport === 'http' || c.broadcasters >= cfg.minSeeders || c.release === 'best'
  );
  if (request.media.kind === 'movie')
    return (
      ((wanted || preferHttp) && healthy.some(c => c.transport === 'http')) ||
      (healthy.length >= cfg.movieMinHealthy &&
        healthy.some(c => /FHD|4K|1080|2160/i.test(c.quality ?? ''))) ||
      new Set(
        (wanted ? healthy : candidates).filter(c => c.matchedBy !== 'title').map(c => c.provider)
      ).size >= 2
    );
  // An anime pack is enough only when it is known to hold the episode: a listed file is numbered
  // as it, or an addon picked its file. Anime sites list complete-series packs (and spin-offs'
  // packs) for every episode, whose files must be fetched from peers before anything plays.
  const holdsEpisode = (c: SourceCandidate) =>
    !cfg.anime ||
    (!!c.files?.length && listsEpisode(c, request)) ||
    (c.streamFile?.season === request.season && c.streamFile?.episode === request.episode);
  return healthy.some(
    c =>
      c.season === request.season && (c.episode === request.episode || (c.batch && holdsEpisode(c)))
  );
}
