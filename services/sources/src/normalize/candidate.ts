import { namesSpecial } from '@miauwatch/anime-mapping';
import type {
  HttpLink,
  MatchedBy,
  SourceCandidate,
  SourceSearchRequest,
  SpecialNames,
} from '@miauwatch/service-contracts';
import {
  calculateApproximateBitrate,
  extractSourceMetadata,
  parseAnimeRelease,
} from '@miauwatch/source-metadata-extractor';

import { type AnimeMatch, episodeAliases, matchAnimeRelease } from '../anime/release';
import type { AnimeContext } from '../anime/resolver';
import type { Provider, ProviderQuery, RawResult } from '../providers/types';
import { httpSourceHash } from './http-link';
import { buildMagnet, magnetHash, normalizeHash } from './magnet';
const normalized = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
/** Anime releases start with their group: "[SubsPlease] Title - 07". */
const withoutGroup = (s: string) => s.replace(/^(?:\s*(?:\[[^\]]*\]|【[^】]*】))+/, '');
// Measured-char caps with margin under the contract caps (httpRef 32000, fileRef 16000).
const MAX_HTTP_REF = 31000;
const MAX_FILE_REF = 15000;

/**
 * Seal an http link within the guard cap, measured on the actual sealed string: trailing
 * subtitle tracks drop last-first (earlier tracks survive; skip always kept, never the media
 * link dropped), then the renewal context, then — only with no subtitles left — the
 * longest-valued header at a time.
 * Ingestion budgets bound the normal path; this enforces the invariant at the seal site
 * regardless. Loop bounds: ≤ tracks + headers re-seals.
 * Mirrors are never dropped here: with no headers or subtitles left, the media term at its
 * ingestion-bounded worst (href escaped ≤16,384 + mirrors escaped ≤4,000 + provider ≤318 +
 * JSON structure) seals to ~27.8k, under the guard cap (measured 27,634). An inline playlist
 * shares the href's 16,384 (`httpLink` budgets the two together) and is never dropped either.
 */
/**
 * What renewing an expired link needs: the provider query that found it and the file it named,
 * so `renewHttp` can ask that provider again and pick the same file out of its fresh answer.
 */
export interface HttpRenewal {
  query: ProviderQuery;
  file: string;
  size: number;
}

function sealHttpRef(
  providerId: string,
  link: HttpLink,
  seal: (value: string) => string,
  renew?: HttpRenewal
): string {
  const headers = { ...link.headers };
  let payload: Record<string, unknown> = {
    kind: 'http',
    provider: providerId,
    ...link,
    headers,
    ...(renew ? { renew } : {}),
  };
  let sealed = seal(JSON.stringify(payload));
  while (sealed.length > MAX_HTTP_REF) {
    const current = payload.subtitles as unknown[] | undefined;
    if (!current?.length) break;
    const trimmed = current.slice(0, -1);
    if (trimmed.length) payload = { ...payload, subtitles: trimmed };
    else {
      const { subtitles: _dropped, ...withoutSubtitles } = payload;
      payload = withoutSubtitles;
    }
    sealed = seal(JSON.stringify(payload));
  }
  // Then the renewal context: without it an expired link is only found again by a new search.
  if (sealed.length > MAX_HTTP_REF && payload.renew) {
    const { renew: _dropped, ...withoutRenew } = payload;
    payload = withoutRenew;
    sealed = seal(JSON.stringify(payload));
  }
  while (sealed.length > MAX_HTTP_REF && Object.keys(headers).length) {
    const longest = Object.keys(headers).reduce((top, name) =>
      Buffer.byteLength(JSON.stringify(headers[name])) >
      Buffer.byteLength(JSON.stringify(headers[top]))
        ? name
        : top
    );
    delete headers[longest];
    sealed = seal(JSON.stringify({ ...payload, headers }));
  }
  return sealed;
}

/** A torrent fileRef, sealed only when the measured result fits its cap; the magnet stands without one. */
function sealFileRef(
  providerId: string,
  url: string,
  seal: (value: string) => string
): string | undefined {
  const sealed = seal(JSON.stringify({ provider: providerId, url }));
  return sealed.length <= MAX_FILE_REF ? sealed : undefined;
}
export function toCandidate(
  raw: RawResult,
  provider: Provider,
  matchedBy: MatchedBy,
  query: ProviderQuery,
  request: SourceSearchRequest,
  seal: (value: string) => string,
  anime?: AnimeContext | null
): SourceCandidate | null {
  // An http source is keyed by its file; it is offered only to callers that can play one.
  if (raw.link && !request.acceptHttp) return null;
  // A transport search takes only that transport, even from a provider serving both.
  if (request.transport === 'http' && !raw.link) return null;
  if (request.transport === 'torrent' && raw.link) return null;
  const filename = raw.link ? (raw.files?.[0] ?? raw.title) : undefined;
  // An http source's key names its episode too, which is known further down.
  let hash = raw.link ? 'http' : (normalizeHash(raw.hash ?? '') ?? magnetHash(raw.magnet));
  if (!hash) return null;
  // Mixed sites (Nyaa) also list music, books and software under the same names.
  if (raw.category && /^(?:audio|books|pc|console|xxx)\b/i.test(raw.category)) return null;
  const extracted = extractSourceMetadata({
    name: raw.title,
    type: raw.type,
    category: raw.category,
    trackerMetadata: raw.trackerMetadata,
    size: raw.size ?? 0,
    files: raw.files?.map(name => ({ name, size: 0 })) ?? [],
  });
  // A release named without its quality or codec ("Better Call Saul S01E01", as addons name
  // direct links) takes them from its one file's name ("…S01E01.360p.ITA.ts").
  const file =
    raw.files?.length === 1 && (!extracted.quality || !extracted.videoCodec.length)
      ? extractSourceMetadata({ name: raw.files[0]!, size: 0, files: [] })
      : null;
  const quality = extracted.quality ?? file?.quality ?? null;
  const videoCodec = extracted.videoCodec[0] ?? file?.videoCodec[0] ?? null;
  const episodeMatch = raw.title.match(/s(\d{1,2})[ ._-]*e(\d{1,3})/i),
    seasonMatch = raw.title.match(/(?:\bs|season[ ._-]*)(\d{1,2})\b/i);
  const parsedSeason = episodeMatch?.[1] ?? seasonMatch?.[1];
  const isShow = request.media.kind === 'show';
  const episode = raw.episode || extracted.episode || Number(episodeMatch?.[2]) || undefined;
  // A zero season from a provider means "unknown" unless it accompanies an episode (S00E01 specials).
  const rawSeason = raw.season === 0 && !raw.episode ? undefined : raw.season;
  const season = isShow
    ? (rawSeason ??
      extracted.season ??
      (parsedSeason === undefined ? undefined : Number(parsedSeason)))
    : undefined;
  let batch = isShow ? (raw.batch ?? (season !== undefined && episode === undefined)) : false;
  if (
    raw.imdbid &&
    request.media.imdbId &&
    raw.imdbid.replace(/^tt/, '') !== request.media.imdbId.replace(/^tt/, '')
  )
    return null;
  const title = normalized(withoutGroup(raw.title));
  const startsWith = (alias: string) =>
    title === normalized(alias) || title.startsWith(normalized(alias) + ' ');
  if (matchedBy === 'title') {
    const aliases = [
      request.media.title,
      request.media.originalTitle,
      ...(request.media.localizedTitles ?? []),
      ...(query.titles ?? []),
      ...(anime?.titles ?? []),
    ].filter((s): s is string => !!s);
    if (!aliases.some(startsWith)) return null;
  }
  let finalSeason = season,
    finalEpisode = episode;
  // Anime releases number by cour or from the first episode, so their own rules decide first; a
  // match is reported in TMDB's numbering so the backend files it under the episode it asked for.
  const showTitles = [
    request.media.title,
    request.media.originalTitle,
    ...(request.media.localizedTitles ?? []),
  ].filter((t): t is string => !!t);
  const show = showTitles.map(normalized);
  const animeMatch: AnimeMatch | null =
    isShow && anime?.episode
      ? matchAnimeRelease(
          raw.title,
          anime,
          request,
          (anime.seasonTitles ?? []).some(t => !show.includes(normalized(t)) && startsWith(t)),
          request.media.year,
          showTitles
        )
      : null;
  const providerSaysSo =
    raw.season === request.season && raw.episode !== undefined && raw.episode === request.episode;
  // A stream addon's pick of a file for a special: releases name specials by title, not by
  // season 0 numbers, and the backend checks the file's title before using it.
  const addonPickedSpecial =
    request.season === 0 &&
    raw.streamFile?.season === 0 &&
    raw.streamFile.episode === request.episode;
  // A release named for the special (TMDB's title or the anime side's) is that special whatever
  // numbers it carries. Not one found by AniDB episode id alone: AnimeTosho answers those with
  // other episodes too ("Gintama - 202" for a 2005 special).
  const namedSpecial =
    isShow &&
    request.season === 0 &&
    !addonPickedSpecial &&
    namesSpecial(
      withoutGroup(raw.title),
      [request.episodeTitle, ...(anime?.special?.titles ?? [])].filter((t): t is string => !!t),
      [request.media.title, request.media.originalTitle ?? '', ...(anime?.titles ?? [])]
    );
  // A release named for the dedicated entry the special is ("Aizome Kaori-hen - 02"): the
  // special's episode of it, or the whole entry for a movie or one-episode entry.
  const special = anime?.special;
  const entryRelease =
    isShow && request.season === 0 && !addonPickedSpecial && !namedSpecial && special?.dedicated
      ? parseAnimeRelease(withoutGroup(raw.title), anime!.titles)
      : null;
  const namedEntry =
    !!entryRelease &&
    !entryRelease.extra &&
    namesSpecial(withoutGroup(raw.title), anime!.titles, [
      request.media.title,
      request.media.originalTitle ?? '',
    ]) &&
    (special!.movie ||
      special!.entryEpisodes === 1 ||
      entryRelease.episode === special!.number ||
      // Numbered within the entry "S01E02".
      entryRelease.pairs.some(pair => pair.episode === special!.number) ||
      (entryRelease.episode === undefined &&
        !entryRelease.pairs.length &&
        (entryRelease.pack ||
          (!!entryRelease.range &&
            special!.number !== undefined &&
            entryRelease.range[0] <= special!.number &&
            special!.number <= entryRelease.range[1]))));
  if (
    namedEntry &&
    entryRelease!.episode === undefined &&
    !entryRelease!.pairs.length &&
    !special!.movie &&
    special!.entryEpisodes !== 1
  )
    batch = true;
  if (namedSpecial || namedEntry) {
    finalSeason = 0;
    finalEpisode = batch ? undefined : request.episode;
  } else if (animeMatch) {
    finalSeason = request.season;
    finalEpisode = animeMatch === 'episode' ? request.episode : undefined;
    batch = animeMatch === 'pack';
  } else if (isShow && anime?.episode && !providerSaysSo) {
    return null;
  } else if (
    request.media.kind === 'show' &&
    request.season !== undefined &&
    !(season === request.season && (episode === request.episode || batch)) &&
    !addonPickedSpecial &&
    !(raw.absoluteEpisode && raw.absoluteEpisode === query.absoluteEpisode)
  )
    return null;
  // Filed under the special asked for, whatever numbers its name carries ("S00E14" for TMDB's
  // special 3): the backend checks the file the addon picked by its title.
  if (addonPickedSpecial) {
    finalSeason = 0;
    finalEpisode = batch ? undefined : request.episode;
  }
  const aliases = isShow && anime ? episodeAliases(anime, request) : [];
  const specialNames = isShow && request.season === 0 ? namesOfSpecial(anime) : undefined;
  // The anime side's names for the show and season, which the backend accepts in file names
  // besides the catalog's title.
  const animeTitles =
    isShow && request.season !== 0 && anime
      ? [...new Set([...anime.titles, ...(anime.seasonTitles ?? [])])]
      : [];
  const date = new Date(raw.date ?? 0);
  if (raw.link)
    hash = httpSourceHash(provider.id, filename!, Math.max(0, Number(raw.size) || 0), raw.link, {
      tmdbId: request.media.tmdbId,
      season: finalSeason,
      episode: finalEpisode,
    });
  return {
    hash,
    magnetLink: raw.link ? '' : buildMagnet(hash, raw.title, raw.magnet),
    ...(raw.link
      ? {
          transport: 'http' as const,
          filename,
          // `kind` keeps it apart from a torrent's sealed `fileRef`, which `resolveHttp` refuses.
          httpRef: sealHttpRef(provider.id, raw.link, seal, {
            query,
            file: filename!,
            size: Math.max(0, Number(raw.size) || 0),
          }),
        }
      : {}),
    releaseName: raw.title,
    size: Math.max(0, Number(raw.size) || 0),
    broadcasters: Math.max(0, Number(raw.seeders) || 0),
    watchers: Math.max(0, Number(raw.leechers) || 0),
    uploadDate: Number.isFinite(date.getTime()) ? date.toISOString() : new Date(0).toISOString(),
    provider: provider.id,
    providers: [provider.id],
    providerKind: provider.kind,
    matchedBy,
    accuracy:
      matchedBy === 'title'
        ? 'low'
        : query.anidbEid || raw.anidbFid || (raw.imdbid && raw.imdbid === request.media.imdbId)
          ? 'high'
          : 'medium',
    quality,
    videoCodec,
    audioCodec: extracted.audioCodec,
    language: extracted.language,
    source: extracted.source ?? null,
    bitrate: calculateApproximateBitrate(raw.size ?? 0, raw.runtimeMinutes ?? 0),
    score: 0,
    season: finalSeason,
    episode: finalEpisode,
    batch,
    ...(aliases.length ? { episodeAliases: aliases } : {}),
    ...(specialNames ? { specialNames } : {}),
    ...(animeTitles.length ? { animeTitles } : {}),
    absoluteEpisode: raw.absoluteEpisode,
    release: raw.release,
    files: raw.files,
    ...(raw.streamFile ? { streamFile: raw.streamFile } : {}),
    fileRef: raw.torrentUrl ? sealFileRef(provider.id, raw.torrentUrl, seal) : undefined,
    trailerCode: raw.trailerCode,
  };
}
/**
 * What the anime side calls a special, for the backend's season 0 check: its own titles and,
 * for a dedicated entry, the entry's titles, size and the special's number in it.
 */
function namesOfSpecial(anime: AnimeContext | null | undefined): SpecialNames | undefined {
  const special = anime?.special;
  if (!special) return undefined;
  const entry =
    special.dedicated && anime.titles.length
      ? {
          titles: anime.titles,
          episodes: special.movie ? 1 : (special.entryEpisodes ?? 0),
          ...(special.number !== undefined ? { number: special.number } : {}),
        }
      : undefined;
  if (!special.titles.length && !entry) return undefined;
  return { titles: special.titles, ...(entry ? { entry } : {}) };
}

export function mergeCandidate(first: SourceCandidate, next: SourceCandidate): SourceCandidate {
  const ranks = { low: 0, medium: 1, high: 2 };
  // Http sources have no magnet: the first one's link stands.
  let magnetLink = first.magnetLink;
  if (first.magnetLink && next.magnetLink) {
    const magnet = new URL(first.magnetLink);
    for (const tracker of new URL(next.magnetLink).searchParams.getAll('tr'))
      magnet.searchParams.append('tr', tracker);
    magnetLink = buildMagnet(first.hash, first.releaseName, magnet.href);
  }
  return {
    ...first,
    magnetLink,
    matchedBy: ranks[next.accuracy] > ranks[first.accuracy] ? next.matchedBy : first.matchedBy,
    broadcasters: Math.max(first.broadcasters, next.broadcasters),
    watchers: Math.max(first.watchers, next.watchers),
    accuracy: ranks[next.accuracy] > ranks[first.accuracy] ? next.accuracy : first.accuracy,
    fileRef: first.fileRef ?? next.fileRef,
    providers: [
      ...new Set([
        ...(first.providers ?? [first.provider]),
        ...(next.providers ?? [next.provider]),
      ]),
    ],
    ...((first.streamFile ?? next.streamFile)
      ? { streamFile: first.streamFile ?? next.streamFile }
      : {}),
  };
}
