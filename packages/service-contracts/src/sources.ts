import { call, contract, event, stream } from '@miauwatch/contract';
import type {
  AudioCodec,
  Language,
  Quality,
  Source,
  VideoCodec,
} from '@miauwatch/source-metadata-extractor';

export interface SourceMediaRef {
  kind: 'movie' | 'show';
  tmdbId: number;
  imdbId: string | null;
  tvdbId?: number | null;
  title: string;
  originalTitle?: string;
  /**
   * The title in the other languages the server's profiles use (`Il Signore degli Anelli`):
   * searched and matched like `title`, so releases named for those languages are found too.
   */
  localizedTitles?: string[];
  year?: number | null;
  releaseDate?: string | null;
  /** Treat as anime; the sources service also recognises anime from its own mapping. */
  isAnime?: boolean;
}
/**
 * A provider-supplied subtitle track for an http source (since 1.9). Its `url` (and
 * `headers`) are short-lived secrets like the media link's: sealed inside the `httpRef`,
 * resolved at playback time, never persisted raw or sent to the client.
 */
export interface HttpSubtitle {
  /** Provider-side id when it gives one (Stremio subtitle id). */
  id?: string;
  /** ISO/BCP47 language code when known; absent renders as undetermined. */
  language?: string;
  label?: string;
  format: 'vtt' | 'srt';
  url: string;
  headers?: Record<string, string>;
}
/** A skip window in seconds (since 1.9), resolved at playback like the media link. */
export interface SkipWindow {
  start: number;
  end: number;
}
/**
 * Where an http source's bytes are, and the headers its host wants (`Referer`, a clearance
 * cookie). Short-lived: never stored, asked for again with `resolveHttp` when it stops working.
 */
export interface HttpLink {
  url: string;
  headers: Record<string, string>;
  /** When the provider says the link stops working (ISO); absent when it doesn't say. */
  expiresAt?: string;
  /**
   * What `url` names: one file (the default), or an HLS playlist (master or media) whose
   * MPEG-TS segments are stored, concatenated, as one `.ts` file (audio renditions served apart
   * are interleaved into it as extra audio tracks).
   */
  format?: 'file' | 'hls';
  /**
   * HLS (since sources 1.10, media-load 1.6): the master playlist itself, given inline (a
   * provider's `data:` master joining a video variant with audio served apart). It is read
   * instead of fetching `url`, which is then one of its variants; every URI in it is absolute.
   * An older media-load ignores it and plays the `url` variant without the separate audio.
   */
  playlist?: string;
  /**
   * Range requests media-load may run at once on this link (since sources 1.10, media-load 1.6):
   * the provider's setting, for hosts that revoke a link read over parallel connections. Absent:
   * media-load's default. An older media-load ignores it.
   */
  connections?: number;
  /**
   * HLS: other origins serving the same segment paths, tried in order when a segment fails on
   * its own host. Origins only (`https://host`); like any host but the link's own, they get the
   * provider's headers without its cookies and authorization.
   */
  mirrors?: string[];
  /**
   * HLS: segments carry junk before the MPEG-TS data (a fake image header, so a CDN caches
   * them); each is cut at its first run of TS sync bytes.
   */
  stripPrefixUntilTsSync?: boolean;
  /**
   * Provider-supplied subtitle tracks (since 1.9): resolved at playback time with the
   * link, sealed inside the `httpRef`, never persisted raw or sent to the client.
   */
  subtitles?: HttpSubtitle[];
  /**
   * Provider-supplied intro/credits skip windows in seconds (since 1.9): resolved at
   * playback time with the link, never persisted raw.
   */
  skip?: { intro?: SkipWindow; credits?: SkipWindow };
}
/** How a source's bytes are fetched: a swarm download, or a direct http link. */
export type SourceTransport = 'torrent' | 'http';
export interface SourceSearchRequest {
  media: SourceMediaRef;
  season?: number;
  episode?: number;
  airDate?: string | null;
  /**
   * The catalog's episode name (since 1.5). Specials (season 0) are numbered differently by
   * TMDB, IMDb and the anime databases, so the sources service matches them by title.
   */
  episodeTitle?: string | null;
  purpose: 'interactive' | 'background';
  /** Providers already known to have nothing; the planner skips them unless stale. */
  skipProviders?: string[];
  /**
   * Look for releases in this language (ISO 639-1, `it`): title queries only, by the titles in
   * `media.localizedTitles` and by the title with the language's release tag (`… ITA`). Every
   * provider is asked, whatever it already returned for the title.
   */
  language?: string;
  /**
   * Ask every provider and take every release (since 1.6), instead of stopping once a healthy
   * release is found: the title's own search when the caller wants every audio track there is
   * (English, the titles' own language, has no `language` search). A search in a `language` is
   * always exhaustive.
   */
  exhaustive?: boolean;
  /**
   * Providers to ask first, in this order, each on its own before the next (since 1.6): those
   * that brought the most releases in the viewer's audio language for this title or its kind.
   * The others follow in their usual tiers. Ids of providers that can't serve the search are
   * ignored. An interactive search for `transport: 'http'` alone asks everyone at once instead:
   * the order then only decides who comes first when requests queue.
   */
  preferProviders?: string[];
  /**
   * The caller handles http sources (since 1.7): candidates with `transport: 'http'` are sent
   * only when this is set, so an older backend never takes one for a torrent.
   */
  acceptHttp?: boolean;
  /**
   * Ask only for this transport (since 1.8): providers that cannot serve it are not asked at
   * all, and candidates of the other transport are dropped. Absent means either (background
   * searches collect both for the shared pool).
   */
  transport?: SourceTransport;
  /** Prefer HTTP-capable providers without excluding torrent fallbacks. */
  preferHttp?: boolean;
  /** A cached title is refreshing missing coverage. Skip recently completed providers. */
  supplemental?: boolean;
  /** Audio preference for provider ranking and early stopping. */
  audioLanguage?: string;
  /** Leading preferred providers with evidence from this show, ahead of language defaults. */
  showPreferenceCount?: number;
}
export type MatchedBy = 'imdb' | 'tmdb' | 'tvdb' | 'anidb' | 'anilist' | 'kitsu' | 'title';
export type Accuracy = 'high' | 'medium' | 'low';
export interface SourceCandidate {
  /**
   * Torrents: the info hash, lowercase 40-hex (v1) or 64-hex (v2), validated. Http sources: a
   * 40-hex key the service derives from the provider, file name and size, so the same file keeps
   * one identity across searches; it is not an info hash and names no swarm.
   */
  hash: string;
  /** Built with merged trackers; empty for an http source. */
  magnetLink: string;
  /** How the source is fetched (since 1.7); absent means a torrent. */
  transport?: SourceTransport;
  /** Http sources: the opaque reference `resolveHttp` turns into a link; never a raw URL. */
  httpRef?: string;
  /** Http sources: the file's name, as a torrent's file list would give it. */
  filename?: string;
  releaseName: string;
  size: number; // bytes
  broadcasters: number; // seeders
  watchers: number; // leechers
  uploadDate: string; // ISO
  provider: string; // provider id, persisted into content_source.source
  /**
   * Every provider that returned this release in the search (since 1.6), `provider` among them:
   * the same release found by several is merged into one candidate.
   */
  providers?: string[];
  providerKind: 'cardigann' | 'torznab' | 'stremio' | 'http' | 'script';
  matchedBy: MatchedBy;
  accuracy: Accuracy;
  quality: Quality | null;
  videoCodec: VideoCodec | null;
  audioCodec: AudioCodec[];
  language: Language[];
  source: Source | null;
  bitrate: number;
  score: number;
  season?: number;
  episode?: number;
  absoluteEpisode?: number;
  batch?: boolean; // season/range pack
  release?: 'best' | 'alt'; // SeaDex
  /**
   * Other names the files of an anime release may give the searched episode: the episode within
   * its cour (`{season: 2, episode: 7}`), TVDB's numbering, or a number counted from the show's
   * first episode (`{episode: 31}`, no season).
   */
  episodeAliases?: { season?: number; episode: number }[];
  /**
   * Season 0 (since 1.5): what the anime databases call the special searched for, which its
   * files may be named by instead of the catalog's title ("Aizome Kaori-hen 01" for TMDB's
   * "A Heart Without Love Does Not Smoke").
   */
  specialNames?: SpecialNames;
  /**
   * An anime episode's other names for the show and season (since 1.5): the anime databases'
   * titles ("Gintama'", "Gin Tama"). A file naming a title that is none of these nor the
   * catalog's is another work (a spin-off, a special).
   */
  animeTitles?: string[];
  files?: string[];
  /**
   * The file a stream addon chose for one episode: its index in the torrent's file list. It
   * identifies the episode in packs whose file names do not.
   */
  streamFile?: { season: number; episode: number; index: number };
  /** Opaque id the service resolves in torrentFile(); never a raw URL to the backend. */
  fileRef?: string;
  trailerCode?: string; // only some indexers give one
}
/** The anime side's names for a TMDB special (see `SourceCandidate.specialNames`). */
export interface SpecialNames {
  /** The special's own titles (its episode's): a file naming one of them is the special. */
  titles: string[];
  /**
   * The entry of its own the special is (an OVA or special with its own AniList/Kitsu entry).
   * A file naming the entry is the special when the entry has one episode, or when it also
   * gives the special's `number` within it.
   */
  entry?: { titles: string[]; episodes: number; number?: number };
}
/**
 * How one provider took part in a search (since 1.10). `not_needed`: eligible, but the search had
 * enough before its turn. Times are from the search's start, in milliseconds.
 */
export interface ProviderSearchTiming {
  outcome: 'aborted' | 'failed' | 'not_needed' | 'searched' | 'skipped';
  /** Why it was skipped or failed: `cooldown`, `flaresolverr`, `searched_recently`, `budget`, `rate_limited`, `error`. */
  reason?: string;
  startMs?: number;
  durationMs?: number;
  /** Queries answered, and how many of them from the cache. */
  queries?: number;
  cached?: number;
  releases?: number;
  /** A failure's message, without query strings or source identifiers. */
  error?: string;
}
export type SourceSearchItem =
  | { type: 'candidate'; candidate: SourceCandidate }
  | {
      type: 'summary';
      providersSearched: string[];
      providersFailed: string[];
      providersSkipped: string[]; // budget/cooldown/capability
      complete: boolean; // every eligible enabled provider answered (successfully or empty)
      retryAfter: string | null; // ISO; when a background re-search is worthwhile
      /** What the title was searched as (since 1.6): anime is recognised by the service too. */
      category?: 'anime' | 'tv' | 'movie';
      /** Each eligible provider's part in the search, by provider id (since 1.10). */
      providers?: Record<string, ProviderSearchTiming>;
    };

export interface ProviderView {
  id: string;
  name: string;
  /** What the indexer's definition says it is; null when it has none. */
  description: string | null;
  kind: SourceCandidate['providerKind'];
  repositoryId: string | null;
  version: string | null;
  enabled: boolean;
  priority: number;
  caps: { movie: string[]; tv: string[]; anime: string[] };
  requiresFlareSolverr: boolean;
  settingsSchema: ProviderSetting[];
  settings: Record<string, string | boolean>;
  health: {
    state: 'ok' | 'degraded' | 'cooldown' | 'disabled';
    cooldownUntil: string | null;
    lastError: string | null;
    lastSuccessAt: string | null;
  };
  usage: { today: number; dailyBudget: number | null; perMinute: number };
}
export interface ProviderSetting {
  name: string;
  type: 'text' | 'password' | 'checkbox' | 'select';
  label: string;
  default?: string | boolean;
  options?: Record<string, string>;
}
export interface RepositoryView {
  id: string;
  url: string;
  name: string | null;
  builtIn: boolean;
  lastFetchedAt: string | null;
  lastError: string | null;
  providerCount: number;
}

export type CatalogType = 'cardigann' | 'stremio' | 'nuvio' | 'miauwatch';

export interface CatalogAttribution {
  name: string;
  url: string;
}

export interface CatalogReferenceView {
  /** Stable local id of this reference inside its catalog. */
  id: string;
  type: CatalogType;
  /** Null for an inline (pasted) definition. */
  url: string | null;
  attribution: CatalogAttribution | null;
  lastFetchedAt: string | null;
  lastError: string | null;
  entryCount: number;
}

export interface CatalogView {
  id: string;
  name: string;
  /** The URL the catalog document came from, null when pasted. */
  sourceUrl: string | null;
  references: CatalogReferenceView[];
  totalEntries: number;
  /** Snapshot entries by catalog type. */
  entryCounts: Partial<Record<CatalogType, number>>;
}

export interface AddCatalogRequest {
  name?: string;
  /** Remote catalog document URL (exactly one of url/document). */
  url?: string;
  /** Pasted catalog document: a single reference or a mixed array (exactly one of url/document). */
  document?: unknown;
  /** Hash from `previewCatalog`: adding is refused when the document changed since the preview. */
  expectedHash?: string;
}

export interface CatalogPreview {
  /** Hash of the exact document previewed; pass it back as `expectedHash` when adding. */
  hash: string;
  name: string;
  /** Hosts the catalog would contact (document + API endpoints), for approval display. */
  origins: string[];
  references: {
    type: CatalogType;
    url: string | null;
    /** Entries known without fetching (inline static documents); null = counted at refresh. */
    staticCount: number | null;
    attribution: CatalogAttribution | null;
  }[];
}

export interface CatalogBrowseQuery {
  catalogId?: string;
  /** Local (case-insensitive) match over entry id/name. */
  query?: string;
  type?: CatalogType;
  offset: number;
  /** 0 returns only totals. */
  limit: number;
}

export interface CatalogEntryView {
  catalogId: string;
  referenceId: string;
  upstreamId: string;
  type: CatalogType;
  name: string;
  /** Miauwatch provider kind (`cardigann` etc.); null for other types. */
  kind: string | null;
  version: string | null;
  manifestUrl: string | null;
  configureUrl: string | null;
  /** Where installing would send this source (endpoint or definition source), for approval. */
  destination: string | null;
  instanceCount: number;
  supportedTypes: string[];
  attribution: CatalogAttribution | null;
  installed: boolean;
  /** An update of an installed entry is waiting in this snapshot. */
  updateAvailable: boolean;
  available: boolean;
  unavailableReason: string | null;
  snapshotAt: string | null;
  /** Hash of the entry as listed; pass it back when installing so a changed entry is refused. */
  revision: string;
}

export interface CatalogBrowseResult {
  entries: CatalogEntryView[];
  /** Matches for the query, before paging. */
  total: number;
  /** Counts by type within the selection, before the type filter. */
  counts: Partial<Record<CatalogType, number>>;
}

/** An installable Jackett indexer, as last read from the synced definition list. */
export interface CardigannDefinitionEntry {
  id: string;
  /** Which configured definition source it came from (key and readable name). */
  source: string;
  sourceLabel: string;
  name: string | null;
  language: string | null;
  /** `public`, `private` or `semi-private`; null until the definition has been read. */
  type: string | null;
  installed: boolean;
  /** `pending` and `failed` entries have not been read yet; their capabilities are unknown. */
  status: 'ready' | 'pending' | 'failed';
  supported: boolean;
  /** Why it cannot be added (needs an account, uses an unsupported feature, could not be read). */
  reason: string | null;
  supports: {
    imdb: boolean;
    tmdb: boolean;
    tvdb: boolean;
    movies: boolean;
    tv: boolean;
    anime: boolean;
  };
  requiresFlareSolverr: boolean;
}
export interface CardigannCatalogQuery {
  /** Matches the id or name. */
  query?: string;
  /** Only indexers from this definition source (a key from the sync status). */
  source?: string;
  /** Each flag, when true, keeps only indexers that support it. */
  imdb?: boolean;
  tmdb?: boolean;
  tvdb?: boolean;
  movies?: boolean;
  tv?: boolean;
  anime?: boolean;
  publicOnly?: boolean;
  /** Hide indexers Miauwatch cannot use. */
  supportedOnly?: boolean;
  offset: number;
  /** 0 returns only the total and the sync status. */
  limit: number;
}
export interface CardigannSyncStatus {
  lastSyncAt: string | null;
  lastError: string | null;
  syncing: boolean;
  total: number;
  ready: number;
  pending: number;
  failed: number;
  /** What the last run that found changes did. */
  lastChange: { added: number; updated: number; removed: number; failed: number } | null;
  intervalMinutes: number;
  /** One entry per configured definition source. */
  sources: {
    key: string;
    label: string;
    total: number;
    lastSyncAt: string | null;
    lastError: string | null;
  }[];
}
export interface CardigannCatalog {
  entries: CardigannDefinitionEntry[];
  /** Matches for the query, before paging. */
  total: number;
  sync: CardigannSyncStatus;
}

/**
 * One provider's searches in one hour (since 1.10): those that reached it, and of them the ones
 * that answered and the ones that failed (the rest were cut short). Kept for 30 days.
 */
export interface ProviderSearchHour {
  providerId: string;
  /** The hour's start, epoch milliseconds. */
  hour: number;
  searches: number;
  succeeded: number;
  failed: number;
}

export const sources = contract('sources', '1.11', {
  search: stream<SourceSearchRequest, SourceSearchItem, 'vpn_required'>(),
  /** Bytes of the .torrent (base64), or null. Tries fileRef → torrage. */
  torrentFile: call<{ hash: string; fileRef?: string }, string | null, 'vpn_required'>(),
  providers: call<void, ProviderView[]>({ since: 1 }),
  updateProvider: call<
    {
      id: string;
      enabled?: boolean;
      priority?: number;
      settings?: Record<string, string | boolean>;
    },
    ProviderView,
    'not_found' | 'bad_request'
  >({ since: 1 }),
  reorderProviders: call<{ ids: string[] }, ProviderView[], 'bad_request'>({ since: 1 }),
  testProvider: call<{ id: string }, { success: boolean; message: string }, 'not_found'>({
    since: 1,
  }),
  repositories: call<void, RepositoryView[]>({ since: 1 }),
  addRepository: call<{ url: string }, RepositoryView, 'bad_request'>({ since: 1 }),
  removeRepository: call<{ id: string }, void, 'not_found' | 'bad_request'>({ since: 1 }),
  refreshRepository: call<{ id: string }, RepositoryView, 'not_found' | 'bad_request'>({
    since: 1,
  }),
  providersChanged: event<{ at: string }>({ since: 1 }),
  /** The synced Jackett definition list, filtered and paged. */
  cardigannDefinitions: call<CardigannCatalogQuery, CardigannCatalog, 'bad_request'>({ since: 2 }),
  /** Starts a sync now (it keeps running after this returns) and reports the current status. */
  syncCardigannDefinitions: call<void, CardigannSyncStatus>({ since: 3 }),
  addCardigannProvider: call<{ id: string; source?: string }, ProviderView, 'bad_request'>({
    since: 2,
  }),
  addTorznabProvider: call<
    { name: string; baseUrl: string; apiKey?: string },
    ProviderView,
    'bad_request'
  >({ since: 2 }),
  /** Adds a Stremio addon from its install link (`…/manifest.json` or `stremio://…`). */
  addStremioProvider: call<{ url: string; name?: string }, ProviderView, 'bad_request'>({
    since: 4,
  }),
  /** Removes a provider the admin added themselves (not one owned by a repository). */
  removeProvider: call<{ id: string }, void, 'not_found' | 'bad_request'>({ since: 2 }),
  /** Hourly search counts from `since` (epoch ms), of one provider or all, oldest first. */
  searchHistory: call<{ since: number; providerId?: string }, ProviderSearchHour[]>({ since: 10 }),
  /**
   * The current link of an http source, from its candidate's `httpRef`. `not_found`: the
   * reference can't be opened, or its provider is gone or no longer has the file.
   */
  resolveHttp: call<{ ref: string }, HttpLink, 'not_found' | 'vpn_required'>({ since: 7 }),
  /**
   * A fresh link for an http source whose link expired (since 1.9): the provider that found it
   * is asked again for the same file. `not_found`: the reference predates renewal, the provider
   * is gone, can't be asked now, or no longer lists the file.
   */
  renewHttp: call<{ ref: string }, HttpLink, 'not_found' | 'vpn_required'>({ since: 9 }),
  /** Unified source catalogs (since 1.11): discovery snapshots, never auto-installed. */
  catalogs: call<void, CatalogView[]>({ since: 11 }),
  previewCatalog: call<AddCatalogRequest, CatalogPreview, 'bad_request'>({ since: 11 }),
  addCatalog: call<AddCatalogRequest, CatalogView, 'bad_request'>({ since: 11 }),
  refreshCatalog: call<{ id: string }, CatalogView, 'not_found' | 'bad_request'>({ since: 11 }),
  removeCatalog: call<{ id: string }, void, 'not_found' | 'bad_request'>({ since: 11 }),
  browseCatalog: call<CatalogBrowseQuery, CatalogBrowseResult, 'bad_request'>({ since: 11 }),
  installCatalogEntry: call<
    { catalogId: string; referenceId: string; upstreamId: string; revision: string },
    ProviderView,
    'not_found' | 'bad_request'
  >({ since: 11 }),
});
export type Sources = typeof sources;
