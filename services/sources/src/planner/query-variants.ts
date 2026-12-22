import { specialSearchWords } from '@miauwatch/anime-mapping';
import type { MatchedBy, SourceSearchRequest } from '@miauwatch/service-contracts';

import type { AnimeContext } from '../anime/resolver';
import type { Param, Provider, ProviderQuery } from '../providers/types';
export interface Variant {
  query: ProviderQuery;
  matchedBy: MatchedBy;
}
const pad = (n: number) => String(n).padStart(2, '0');

/**
 * The tag release names give a dub or local subtitles in each language (`iTA`, `FRENCH`): a
 * search in a language adds it to the title. Languages without a common tag are searched by
 * their own titles alone: Latvian among them, as `LAT` in release names means Latin-American
 * Spanish, and Lithuanian, as the release-name parser doesn't count a bare `LT` (too common), so
 * what it found would never show as Lithuanian. Picked from the names of stored releases (`CZ`
 * over `CZECH`, `TR` over `TURKISH`); each one the parser reads as its language.
 */
export const LANGUAGE_TAGS: Readonly<Record<string, string>> = {
  it: 'ITA',
  fr: 'FRENCH',
  es: 'SPANISH',
  de: 'GERMAN',
  pt: 'PORTUGUESE',
  nl: 'DUTCH',
  sv: 'SWEDISH',
  da: 'DANISH',
  no: 'NORWEGIAN',
  fi: 'FINNISH',
  pl: 'PL',
  cs: 'CZ',
  sk: 'SK',
  hu: 'HUN',
  ro: 'ROMANIAN',
  ru: 'RUS',
  uk: 'UKR',
  tr: 'TR',
  el: 'GREEK',
  ja: 'JAPANESE',
  ko: 'KOREAN',
  zh: 'CHINESE',
  hi: 'HINDI',
};

/** A search in a language: its titles alone, and the title's queries with the language's tag. */
function languageVariants(
  kind: ProviderQuery['kind'],
  request: SourceSearchRequest,
  language: string
): Variant[] {
  const queriesOf = (title: string) =>
    request.media.kind === 'movie'
      ? [`${title}${request.media.year ? ' ' + request.media.year : ''}`]
      : [
          `${title} S${pad(request.season ?? 1)}E${pad(request.episode ?? 1)}`,
          `${title} S${pad(request.season ?? 1)}`,
        ];
  const tag = LANGUAGE_TAGS[language];
  const tagged = tag
    ? [request.media.title, request.media.originalTitle]
        .filter((title): title is string => !!title)
        .flatMap(queriesOf)
        .map(query => `${query} ${tag}`)
    : [];
  // Without a tag or titles of its own, the language is searched by the title's own queries
  // rather than not at all (the provider would count as searched).
  const own = request.media.localizedTitles?.length
    ? request.media.localizedTitles
    : tag
      ? []
      : [request.media.title];
  return [...own.flatMap(queriesOf), ...tagged].map(q => ({
    query: { kind, q },
    matchedBy: 'title' as const,
  }));
}
const ANIME_IDS: readonly Param[] = ['anidbEid', 'anidbAid', 'anilistId'];

/**
 * Providers built for anime: anime ids in their anime search, or nothing but anime. A general
 * indexer that also has an anime category is not one.
 */
export function builtForAnime(provider: Provider, regular: 'movie' | 'tv'): boolean {
  return (
    provider.caps.anime.length > 0 &&
    (provider.caps.anime.some(p => ANIME_IDS.includes(p)) || !provider.caps[regular].length)
  );
}

export function variantsFor(
  provider: Provider,
  request: SourceSearchRequest,
  anime?: AnimeContext | null
): Variant[] {
  const isAnime = !!(request.media.isAnime || anime);
  const regular = request.media.kind === 'movie' ? 'movie' : 'tv';
  // Anime search is for providers built for it. A general indexer that also has an anime
  // category keeps its movie/TV search and its id queries; the anime-style title queries below
  // are added to it.
  const animeSearch = isAnime && builtForAnime(provider, regular);
  const kind = animeSearch ? 'anime' : regular;
  const caps = provider.caps[kind];
  if (!caps.length) return [];
  const result: Variant[] = [];
  const episode = anime?.episode;
  /** "<title> 07" (and the absolute number when it differs), how anime releases are named. */
  const animeEpisodeQueries = (title: string) =>
    episode
      ? [
          `${title} ${pad(episode.number)}`,
          ...(episode.absolute && episode.absolute !== episode.number
            ? [`${title} ${pad(episode.absolute)}`]
            : []),
        ]
      : [];
  const special = anime?.special;
  /**
   * Anime-style queries for a special (season 0) on `titles`: a dedicated entry by its own
   * titles with the special's number (alone for a movie or one-episode entry); one inside the
   * show by its title, as releases name those ("[Group] Gintama Jump Festa Anime Tour 2005
   * Special"), never by season 0 numbers.
   */
  const specialQueries = (titles: readonly string[], limit?: number): string[] => {
    if (request.media.kind !== 'show' || request.season !== 0) return [];
    if (special?.dedicated) {
      const whole = special.movie || special.number === undefined || special.entryEpisodes === 1;
      return (anime?.titles ?? [])
        .slice(0, limit)
        .map(title => (whole ? title : `${title} ${pad(special.number!)}`));
    }
    const showNames = [
      request.media.title,
      request.media.originalTitle ?? '',
      ...(request.media.localizedTitles ?? []),
      ...(anime?.titles ?? []),
    ].filter(Boolean);
    const wordSets = new Set(
      [request.episodeTitle, ...(special?.titles ?? [])]
        .filter((t): t is string => !!t)
        .map(t => specialSearchWords(t, showNames).join(' '))
        .filter(Boolean)
    );
    return titles.slice(0, limit).flatMap(title => [...wordSets].map(words => `${title} ${words}`));
  };
  // A provider serving only that language (an Italian addon for Italian) is searched as for the
  // title itself, ids included: everything it has is in the language, and the title's own search
  // may have run before it was added.
  const servesLanguage =
    !!request.language &&
    !!provider.targetLanguages?.length &&
    provider.targetLanguages.every(language => language === request.language);
  if (request.language && !servesLanguage) {
    // Ids find the title's releases whatever their language, which its own search already did
    if (caps.includes('q')) {
      result.push(...languageVariants(kind, request, request.language));
      // Anime providers search literal text: the entry's titles with the episode number, tagged
      // with the language when it has a tag (untagged they'd repeat the title's own search).
      if (animeSearch && request.media.kind !== 'movie') {
        const tag = LANGUAGE_TAGS[request.language];
        const animeTitles = [...new Set([...(anime?.titles ?? []), request.media.title])];
        for (const q of [
          ...animeTitles.flatMap(animeEpisodeQueries),
          ...specialQueries(animeTitles),
        ])
          result.push({ query: { kind, q: tag ? `${q} ${tag}` : q }, matchedBy: 'title' });
      }
    }
    return unique(result, caps);
  }
  // Anime ids first: an AniDB episode id names exactly one episode.
  if (kind === 'anime' && anime) {
    // A dedicated special's entry ids name the special itself; an "S<n>" special has only its
    // episode id (the show's entry ids would return the whole series).
    const entryEpisode = episode?.number ?? (special?.dedicated ? special.number : undefined);
    for (const [param, value, matchedBy] of [
      ['anidbEid', episode?.anidbEid ?? special?.anidbEid, 'anidb'],
      ['anilistId', anime.anilistId, 'anilist'],
      ['anidbAid', anime.anidbAid, 'anidb'],
    ] as const) {
      if (!value || !caps.includes(param)) continue;
      // Ids of the whole entry also return its packs; the episode narrows them when supported.
      const query: ProviderQuery = { kind, [param]: value };
      if (param !== 'anidbEid' && entryEpisode && caps.includes('ep')) query.ep = entryEpisode;
      result.push({ query, matchedBy });
      // One exact id is enough; the entry ids are the fallback for providers without it.
      if (param === 'anidbEid') break;
    }
  }
  // Stream addons that accept Kitsu ids: asked for the matched entry's episode, the results
  // carrying the request's own numbering (the IMDb query below is kept for regular episodes).
  // A regular episode goes by Kitsu's own numbering (`kitsuEpisode`): Kitsu splits some entries,
  // so the episode's number in its AniList entry may name another one.
  const kitsuEpisode =
    request.media.kind === 'movie' || special?.movie
      ? null
      : special
        ? special.dedicated
          ? special.number
          : undefined
        : anime?.kitsuEpisode?.episode;
  const kitsuId =
    special || request.media.kind === 'movie' ? anime?.kitsuId : anime?.kitsuEpisode?.kitsuId;
  const askedKitsu = !!kitsuId && caps.includes('kitsuId') && kitsuEpisode !== undefined;
  if (askedKitsu) {
    const query: ProviderQuery = {
      kind,
      kitsuId,
      imdbid: request.media.imdbId ?? undefined,
    };
    if (kitsuEpisode !== null) query.idEp = kitsuEpisode;
    if (caps.includes('season')) query.season = request.season;
    if (caps.includes('ep')) query.ep = request.episode;
    result.push({ query, matchedBy: 'kitsu' });
  }
  for (const [param, value, matchedBy] of [
    ['imdbid', request.media.imdbId, 'imdb'],
    ['tmdbid', request.media.tmdbId, 'tmdb'],
    ['tvdbid', request.media.tvdbId, 'tvdb'],
  ] as const) {
    if (value && caps.includes(param)) {
      const query: ProviderQuery = { kind, [param]: value };
      if (caps.includes('season')) query.season = request.season;
      if (caps.includes('ep')) query.ep = request.episode;
      // IMDb numbers specials its own way (TVDB's): a matched special's IMDb number is the
      // TVDB one, or it is not asked by number at all (TMDB's number may name another special;
      // a dedicated entry's Kitsu query stands in for it).
      if (param === 'imdbid' && special && caps.includes('idEp')) {
        if (!special.tvdb || (special.dedicated && askedKitsu)) continue;
        query.idEp = special.tvdb.episode;
      }
      result.push({ query, matchedBy });
    }
  }
  // Automatic searches still use exact IDs, including providers with no text search.
  // Include tagged/localized queries too, even if ordinary title results were cached.
  if (
    !request.language &&
    request.audioLanguage &&
    request.audioLanguage !== 'en' &&
    caps.includes('q')
  )
    result.push(...languageVariants(kind, request, request.audioLanguage));
  if (caps.includes('q')) {
    const titles = new Set(
      [
        request.media.title,
        request.media.originalTitle,
        ...(request.media.localizedTitles ?? []),
      ].filter((v): v is string => !!v)
    );
    if (isAnime && provider.caps.anime.length) {
      // Release names use the romaji or English title of the entry, then the episode number:
      // "[Group] Jujutsu Kaisen 2nd Season - 07". A search for "<title> 07" finds them with or
      // without a season marker; the absolute number covers groups that count on ("- 31").
      // A general indexer gets the entry's main title only, to keep its request count down.
      const limit = animeSearch ? undefined : 1;
      const animeTitles = [...new Set([...(anime?.titles ?? []), request.media.title])].slice(
        0,
        limit
      );
      for (const q of specialQueries(animeTitles, limit))
        result.push({ query: { kind, q }, matchedBy: 'title' });
      for (const title of animeTitles) {
        if (request.media.kind === 'movie') {
          result.push({ query: { kind, q: title }, matchedBy: 'title' });
          continue;
        }
        for (const q of animeEpisodeQueries(title))
          result.push({ query: { kind, q }, matchedBy: 'title' });
      }
    }
    for (const title of titles) {
      const queries =
        request.media.kind === 'movie'
          ? [`${title}${request.media.year ? ' ' + request.media.year : ''}`]
          : [
              `${title} S${pad(request.season ?? 1)}E${pad(request.episode ?? 1)}`,
              `${title} S${pad(request.season ?? 1)}`,
              `${title} Season ${request.season ?? 1}`,
            ];
      for (const q of queries) result.push({ query: { kind, q }, matchedBy: 'title' });
    }
  }
  return unique(result, caps);
}

/** The variants with the parameters the provider takes, each query once. */
function unique(result: Variant[], caps: readonly Param[]): Variant[] {
  const seen = new Set<string>();
  return result
    .map(v => ({
      ...v,
      query: Object.fromEntries(
        Object.entries(v.query).filter(
          ([k, v]) => k === 'kind' || (v !== undefined && caps.includes(k as Param))
        )
      ) as unknown as ProviderQuery,
    }))
    .filter(v => {
      const key = JSON.stringify(v.query).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
