import {
  ANI_ZIP_URL,
  type AniZip,
  DAY_MS,
  days,
  type Entry,
  firstYear,
  latestDay,
  namesOf,
  pickEpisode,
  pickSpecial,
  type SpecialCandidate,
  toEntry,
} from '@miauwatch/anime-mapping';
import type { SourceSearchRequest } from '@miauwatch/service-contracts';

import type { Store } from '../db/store';
import type { HttpClient } from '../http/http-client';
import { withAbort } from '../util/single-flight';
import type { AnimeEntry, AnimeLists } from './anime-lists';
import { KITSU_URL, type KitsuEpisode, KitsuEpisodes } from './kitsu';

export { ANI_ZIP_URL };
const DAY = DAY_MS;
/** At most this many AniList entries are read for one TMDB season. */
const MAX_ENTRIES = 6;
/** For a special: at most this many season 0 entries, and TV entries whose specials are read. */
const MAX_SPECIAL_ENTRIES = 8;
const MAX_SPECIAL_SHOW_ENTRIES = 3;

/** What the sources service knows about an anime title, for one search. */
export interface AnimeContext {
  /** Latin-script titles for this entry (romaji, English), most specific first. */
  titles: string[];
  /** Titles naming this season itself ("Majutsu Gakuen 2nd Season"), not the whole show. */
  seasonTitles?: string[];
  anilistId?: number;
  anidbAid?: number;
  /** The matched entry's Kitsu id, which some stream addons (torrentio) are asked by. */
  kitsuId?: number;
  /**
   * A show episode in Kitsu's numbering (the entry Kitsu files it under, and its number there);
   * unset when Kitsu has no episode that is surely this one.
   */
  kitsuEpisode?: KitsuEpisode;
  /** Set for show episodes that were matched to an entry. */
  episode?: AnimeEpisode;
  /**
   * Set for a TMDB special (season 0) matched to the anime side, by title or air date. Specials
   * carry no `episode`: their numbers differ everywhere, so releases are not matched by them.
   */
  special?: AnimeSpecial;
}
export interface AnimeSpecial {
  /**
   * An entry of its own (a SPECIAL, OVA or MOVIE row: `anilistId`, `kitsuId` and the titles are
   * its), or an "S<n>" special inside the show's TV entry (the titles are the show's).
   */
  dedicated: boolean;
  /** An entry that is a movie: asked for as a whole, with no episode. */
  movie?: boolean;
  /** The special's own titles (the episode's, in English and romaji). */
  titles: string[];
  /** Number within a dedicated entry; absent when the entry matched but not one episode. */
  number?: number;
  anidbEid?: number;
  /** TVDB numbering of an "S<n>" special, which IMDb (Cinemeta) numbers specials by too. */
  tvdb?: { season: number; episode: number };
  entryEpisodes?: number;
}
export interface AnimeEpisode {
  anidbEid?: number;
  /** Number within its AniList/AniDB entry (each cour usually restarts at 1). */
  number: number;
  /** Number counted from the show's first episode, as some groups release it. */
  absolute?: number;
  /**
   * The season releases of this entry name ("S2", "2nd Season"): the entry's TVDB season, or 1
   * for shows numbered from their first episode (One Piece).
   */
  releaseSeason: number;
  /** The episode's TVDB numbering, when it differs from what TMDB uses. */
  tvdb?: { season: number; episode: number };
  /** Episodes in the entry, so packs of the whole entry can be recognised. */
  entryEpisodes?: number;
  /** The year the entry started airing. */
  year?: number;
}

/** Turns a TMDB title (and episode) into AniList/AniDB ids, episode numbers and titles. */
export class AnimeResolver {
  constructor(
    private readonly lists: AnimeLists,
    private readonly store: Store,
    private readonly http: HttpClient,
    private readonly now = Date.now,
    private readonly url = ANI_ZIP_URL,
    kitsuUrl = KITSU_URL
  ) {
    this.kitsu = new KitsuEpisodes(http, store, kitsuUrl);
  }
  private readonly kitsu: KitsuEpisodes;

  /** Null when the title is not anime, or nothing is known yet. Never throws. */
  async resolve(request: SourceSearchRequest, signal: AbortSignal): Promise<AnimeContext | null> {
    try {
      // The first download can be slow; a search waits a little, then goes on without it.
      await withAbort(
        this.lists.ensure(signal),
        AbortSignal.any([signal, AbortSignal.timeout(8000)])
      ).catch(() => undefined);
      signal.throwIfAborted();
      if (request.media.kind === 'movie') {
        const [entry] = this.lists.movie(request.media.tmdbId);
        if (!entry) return null;
        const data = await this.read(entry.anilistId, signal).catch(() => null);
        return {
          ...namesOf(data),
          anilistId: entry.anilistId,
          anidbAid: entry.anidbId ?? undefined,
          kitsuId: entry.kitsuId ?? undefined,
        };
      }
      const all = this.lists.show(request.media.tmdbId);
      if (!all.length) return null;
      const season = request.season ?? 1;
      if (season === 0) return await this.resolveSpecial(request, all, signal);
      const forSeason = all.filter(e => e.tmdbSeason === season);
      const candidates = (
        forSeason.length ? forSeason : season > 0 ? all.filter(e => e.tmdbSeason === null) : []
      ).slice(0, MAX_ENTRIES);
      if (!candidates.length || request.episode === undefined) return { titles: [] };
      const entries = (
        await Promise.all(
          candidates.map(async entry => {
            const data = await this.read(entry.anilistId, signal).catch(() => null);
            return data ? toEntry(entry, data) : null;
          })
        )
      ).filter((e): e is Entry => e !== null);
      const match = pickEpisode(entries, season, request.episode, days(request.airDate));
      if (!match) return { titles: [...new Set(entries.flatMap(e => namesOf(e.data).titles))] };
      const { entry, episode } = match;
      const info = episode.info;
      const kitsuId = entry.entry.kitsuId ?? undefined;
      const kitsuEpisode = kitsuId
        ? await this.kitsu.locate(
            kitsuId,
            episode.number,
            info.airdate ?? info.airDate ?? request.airDate,
            signal
          )
        : null;
      return {
        ...namesOf(entry.data),
        anilistId: entry.entry.anilistId,
        anidbAid: entry.entry.anidbId ?? entry.data.mappings?.anidb_id ?? undefined,
        kitsuId,
        ...(kitsuEpisode ? { kitsuEpisode } : {}),
        episode: {
          anidbEid: info.anidbEid ?? undefined,
          number: episode.number,
          absolute: info.absoluteEpisodeNumber ?? undefined,
          releaseSeason: entry.entry.tvdbSeason || 1,
          tvdb:
            info.seasonNumber && info.episodeNumber
              ? { season: info.seasonNumber, episode: info.episodeNumber }
              : undefined,
          entryEpisodes: entry.episodes.length || entry.data.episodeCount,
          year: firstYear(entry),
        },
      };
    } catch {
      return null;
    }
  }

  /**
   * A TMDB special: matched by title (then air date) against the entries TMDB files under
   * season 0 and the "S<n>" specials of the show's TV entries, never by number.
   */
  private async resolveSpecial(
    request: SourceSearchRequest,
    shows: AnimeEntry[],
    signal: AbortSignal
  ): Promise<AnimeContext> {
    const dedicated = this.lists.specials(request.media.tmdbId).slice(0, MAX_SPECIAL_ENTRIES);
    const own = new Set(dedicated.map(e => e.anilistId));
    const series = shows
      .filter(e => e.tmdbSeason !== 0 && !own.has(e.anilistId))
      .slice(0, MAX_SPECIAL_SHOW_ENTRIES);
    const candidates = (
      await Promise.all(
        [...dedicated.map(e => [e, true] as const), ...series.map(e => [e, false] as const)].map(
          async ([entry, isDedicated]) => {
            const data = await this.read(entry.anilistId, signal).catch(() => null);
            return data
              ? { entry: toEntry(entry, data, { specials: !isDedicated }), dedicated: isDedicated }
              : null;
          }
        )
      )
    ).filter((c): c is SpecialCandidate => c !== null);
    const showNames = [
      ...new Set(candidates.filter(c => !c.dedicated).flatMap(c => namesOf(c.entry.data).titles)),
    ];
    const match = pickSpecial(
      candidates,
      request.episodeTitle,
      [request.media.title, request.media.originalTitle ?? '', ...showNames],
      days(request.airDate)
    );
    if (!match) return { titles: showNames };
    const { entry, episode } = match;
    const info = episode?.info;
    const special: AnimeSpecial = {
      dedicated: match.dedicated,
      titles: [info?.title?.en, info?.title?.['x-jat']].filter((t): t is string => !!t),
      anidbEid: info?.anidbEid ?? undefined,
    };
    if (!match.dedicated) {
      if (info?.seasonNumber !== undefined && info?.seasonNumber !== null && info.episodeNumber)
        special.tvdb = { season: info.seasonNumber, episode: info.episodeNumber };
      return { titles: showNames, special };
    }
    const movie = entry.entry.type === 'MOVIE';
    return {
      ...namesOf(entry.data),
      anilistId: entry.entry.anilistId,
      anidbAid: entry.entry.anidbId ?? entry.data.mappings?.anidb_id ?? undefined,
      kitsuId: entry.entry.kitsuId ?? undefined,
      special: {
        ...special,
        ...(movie ? { movie } : {}),
        number: movie ? undefined : episode?.number,
        entryEpisodes: entry.episodes.length || entry.data.episodeCount,
      },
    };
  }

  /** ani.zip's mapping of one AniList entry, cached: longer once it has finished airing. */
  private async read(anilistId: number, signal: AbortSignal): Promise<AniZip> {
    if (!this.url) throw new Error('ani.zip lookups are turned off');
    const key = `anizip:${anilistId}`;
    const cached = this.store.animeCache<AniZip>(key);
    if (cached) return cached;
    const data = await this.http.json<AniZip>(`${this.url}?anilist_id=${anilistId}`, {
      signal,
      perMinute: 60,
    });
    const latest = latestDay(data);
    // A mapping without dated episodes is new or lagging: it is read again soon, like an airing one.
    const settled = latest > 0 && latest * DAY <= this.now() - 14 * DAY;
    this.store.putAnimeCache(key, data, settled ? 7 * DAY : 12 * 3600_000);
    return data;
  }
}
