import type { HttpLink, SourceTransport } from '@miauwatch/service-contracts';
import type { TrackerMetadata } from '@miauwatch/source-metadata-extractor';

import type { HttpClient } from '../http/http-client';
export type Param =
  | 'q'
  | 'imdbid'
  | 'tmdbid'
  | 'tvdbid'
  | 'season'
  | 'ep'
  | 'anidbAid'
  | 'anidbEid'
  | 'anilistId'
  | 'kitsuId'
  | 'idEp'
  | 'page';
export interface ProviderCaps {
  movie: Param[];
  tv: Param[];
  anime: Param[];
} // empty array = unsupported
export interface ProviderQuery {
  kind: 'movie' | 'tv' | 'anime';
  q?: string;
  imdbid?: string;
  tmdbid?: number;
  tvdbid?: number;
  season?: number;
  ep?: number;
  anidbAid?: number;
  anidbEid?: number;
  anilistId?: number;
  /** A Kitsu entry (stream addons that accept `kitsu:` ids); `idEp` is its episode. */
  kitsuId?: number;
  /**
   * The episode number the asked id names, when it differs from `ep`: a Kitsu entry's own, or
   * IMDb's for a special. Results still carry `season`/`ep`, the numbering the request used.
   */
  idEp?: number;
  absoluteEpisode?: number;
  episodeCount?: number;
  titles?: string[];
  page?: number;
}
export interface RawResult {
  season?: number;
  episode?: number;
  absoluteEpisode?: number;
  title: string;
  hash?: string;
  magnet?: string;
  torrentUrl?: string;
  /**
   * A direct link to the file, for http sources (no torrent): fetched with `headers`, which the
   * host may require (a Referer, a cookie). A result with a link names its file in `files[0]`.
   */
  link?: HttpLink;
  /** A page to resolve a download link from, for providers whose rows lack one. */
  detailsUrl?: string;
  size?: number;
  runtimeMinutes?: number;
  trackerMetadata?: TrackerMetadata;
  type?: string;
  category?: string;
  seeders?: number;
  leechers?: number;
  date?: Date | string;
  imdbid?: string;
  files?: string[];
  /**
   * The name `files[0]` had before direct links were named by their release, with a video's
   * extension: links saved then are renewed by it.
   */
  formerFile?: string;
  /** The torrent file (by index) holding the episode the provider was asked for. */
  streamFile?: { season: number; episode: number; index: number };
  trailerCode?: string;
  batch?: boolean;
  release?: 'best' | 'alt';
  anidbFid?: number; // AnimeTosho exact-file marker → accuracy high
}
export interface ProviderPage {
  results: RawResult[];
  hasMore: boolean;
}
export interface Provider {
  /** A website locale can suggest a match but says nothing about missing audio. */
  readonly languageHint?: string;
  readonly targetLanguages?: readonly string[];
  readonly id: string;
  readonly name: string;
  readonly kind: 'cardigann' | 'torznab' | 'stremio' | 'http' | 'script';
  readonly caps: ProviderCaps;
  /** The transports this provider can serve; a transport search asks only those that can. */
  readonly transports: SourceTransport[];
  readonly rate: { perMinute: number; minIntervalMs: number; dailyBudget: number | null };
  readonly requiresFlareSolverr: boolean;
  /** A sentence from the definition describing the indexer. */
  readonly description?: string;
  readonly maxPages: number; // default 1; paged definitions up to 3
  /** Hosts this provider talks to; its own download links may point at them even if internal. */
  readonly hosts?: string[];
  /** Parallel range requests the admin allows on its http links; absent: media-load's default. */
  readonly connections?: number;
  /** Settings the admin can edit; absent means the registry's defaults. */
  readonly settingsSchema?: import('@miauwatch/service-contracts').ProviderSetting[];
  search(
    query: ProviderQuery,
    ctx: { signal: AbortSignal; http: HttpClient }
  ): Promise<ProviderPage>;
  test(ctx: {
    signal: AbortSignal;
    http: HttpClient;
    /** Whether the connection is protected, asked right before a script's live sample. */
    isProtected?: (signal: AbortSignal) => Promise<boolean>;
  }): Promise<{ success: boolean; message: string }>;
}
