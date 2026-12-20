import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { logger } from '@logger';
import type { HttpSubtitle } from '@miauwatch/service-contracts';
import parseTorrent from 'parse-torrent';

import type { ContentSource } from '@entities/content-source.entity';
import type { ConfigService } from '@mytypes/configuration';
import type { PlaybackSessionService } from '@services/playback/playback-session.service';
import type { StreamService } from '@services/playback/stream.service';
import type { RequestService } from '@services/request/request.service';
import { isHttpSource } from '@services/source/source-transport';
import { isVideoFile } from '@services/source/video-files';
import type { SourcesClientService } from '@services/sources-client/sources-client.service';
import { streamLanguageCode } from '@utils/stream-language.util';

import {
  type ExternalSubtitleFetcher,
  ExternalSubtitleRefusedError,
  fetchExternalSubtitle,
} from './external-subtitle-fetch';
import type {
  ExtractedFont,
  SourceSubtitle,
  SourceSubtitlesService,
  SubtitleFont,
} from './source-subtitles.service';
import { filenameSimilarity } from './subtitle-matching';
import { toWebVtt } from './subtitles.util';

const API_BASE = 'https://api.opensubtitles.com/api/v1';
const MAX_CANDIDATES = 500;
/** Online tracks offered per search, of each kind (plain and SDH). */
const MAX_ONLINE_TRACKS = 30;
const MAX_CACHED_TRACK_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_TRACKS = 256;
const MAX_TRACK_BYTES = 2 * 1024 * 1024;
/** A stored search list: the plain and the SDH answers merged, each up to `MAX_TRACK_BYTES`. */
const MAX_SEARCH_LIST_BYTES = 2 * MAX_TRACK_BYTES;
const MAX_CACHED_FONTS = 4;
/** Every attached font of a few recent tracks, for the full ASS renderer. */
const MAX_CACHED_FONT_SET_BYTES = 96 * 1024 * 1024;
/** How long a partial font read is reused before the attachments are read again. */
const PARTIAL_FONT_SET_TTL_MS = 30_000;

export type SubtitleTrackFormat = 'ass' | 'vtt';

/** An attached font a renderer can request by any of its names. */
export interface SubtitleFontInfo {
  id: number;
  names: string[];
}

export interface SubtitleCandidate {
  id: string;
  provider: 'embedded' | 'http-source' | 'opensubtitles' | 'torrent';
  fileId: number | string;
  language: string;
  languageLabel: string;
  release: string;
  hearingImpaired: boolean;
  trusted: boolean;
  match: 'file' | 'release' | 'title';
  filenameSimilarity: number | null;
  /** The release carries fonts for this track; its dialogue font may be fetched. */
  embeddedFonts?: boolean;
  /** ASS/SSA: the track can also be fetched as ASS, for a full renderer. */
  styled?: boolean;
}

export interface SubtitleSearchResult {
  configured: boolean;
  available: boolean;
  /** OpenSubtitles answered for the language (its stored list counts); false when not asked or failed. */
  searchedOnline: boolean;
  candidates: SubtitleCandidate[];
}

interface OpenSubtitlesFile {
  file_id: number;
  file_name?: string;
}

interface OpenSubtitlesResult {
  attributes: {
    language: string;
    release?: string;
    hearing_impaired?: boolean;
    from_trusted?: boolean;
    moviehash_match?: boolean;
    feature_details?: { imdb_id?: number | string };
    files: OpenSubtitlesFile[];
  };
}

/** A search's tracks; `complete` when both the plain and the SDH lists were had. */
interface SearchResults {
  results: OpenSubtitlesResult[];
  complete: boolean;
}

interface CandidateRecord {
  candidate: SubtitleCandidate;
  fileId: number | string;
  streamingKey: string;
  userId: string;
  sourceId: number;
  playableKey: string;
  expiresAt: number;
  local?: SourceSubtitle;
  /** Resolved http-source track (secrets included) for the guarded fetch in CP2.2; never sent to clients. */
  external?: HttpSubtitle;
}

function makeCandidateId(
  provider: SubtitleCandidate['provider'],
  sourceId: number,
  fileId: number | string,
  playableKey?: string
): string {
  if (provider === 'opensubtitles' && !playableKey)
    return Buffer.from(`v1:${sourceId}:${String(fileId)}`).toString('base64url');
  return createHash('sha256')
    .update(`v1:${provider}:${sourceId}:${String(fileId)}:${playableKey ?? ''}`)
    .digest('base64url')
    .slice(0, 24);
}

function decodeOpenSubtitlesCandidate(id: string): { sourceId: number; fileId: number } | null {
  try {
    const decoded = Buffer.from(id, 'base64url').toString('utf8').split(':');
    if (decoded.length !== 3 || decoded[0] !== 'v1') return null;
    const sourceId = Number(decoded[1]);
    const fileId = Number(decoded[2]);
    if (
      !Number.isSafeInteger(sourceId) ||
      sourceId < 1 ||
      !Number.isSafeInteger(fileId) ||
      fileId < 1
    )
      return null;
    return { sourceId, fileId };
  } catch {
    return null;
  }
}

export interface SubtitlesServiceOptions {
  config: ConfigService;
  requestService: RequestService;
  playbackSessionService: PlaybackSessionService;
  streamService: StreamService;
  sourceSubtitles: SourceSubtitlesService;
  /** Resolves http sources' sealed links; absent in constructions predating http subtitles. */
  sourcesClient?: SourcesClientService;
  /** Guarded provider fetch for http-source tracks; injectable in tests. */
  externalSubtitleFetch?: ExternalSubtitleFetcher;
}

/** OpenSubtitles search and playback-bound subtitle delivery. */
export class SubtitlesService {
  private readonly candidates = new Map<string, CandidateRecord>();
  private readonly tracks = new Map<string, { body: string; bytes: number }>();
  private cachedTrackBytes = 0;
  private readonly pendingTracks = new Map<string, Promise<string>>();
  /** Fonts by track, null when the release has no font for it; a few playbacks' worth. */
  private readonly fonts = new Map<string, SubtitleFont | null>();
  private readonly pendingFonts = new Map<string, Promise<SubtitleFont | null>>();
  /** Every attached font by track, for the ASS renderer; bounded by total bytes. */
  private readonly fontSets = new Map<
    string,
    { fonts: ExtractedFont[]; bytes: number; expiresAt?: number }
  >();
  private cachedFontSetBytes = 0;
  private readonly pendingFontSets = new Map<string, Promise<ExtractedFont[]>>();

  private readonly config: ConfigService;
  private readonly requestService: RequestService;
  private readonly playbackSessionService: PlaybackSessionService;
  private readonly streamService: StreamService;
  private readonly sourceSubtitles: SourceSubtitlesService;
  private readonly sourcesClient?: SourcesClientService;
  private readonly externalFetch: ExternalSubtitleFetcher;

  constructor({
    config,
    requestService,
    playbackSessionService,
    streamService,
    sourceSubtitles,
    sourcesClient,
    externalSubtitleFetch,
  }: SubtitlesServiceOptions) {
    this.config = config;
    this.requestService = requestService;
    this.playbackSessionService = playbackSessionService;
    this.streamService = streamService;
    this.sourceSubtitles = sourceSubtitles;
    this.sourcesClient = sourcesClient;
    this.externalFetch = externalSubtitleFetch ?? fetchExternalSubtitle;
  }

  /** Populate the same search cache used by authorized playback requests. */
  async warmSearch(imdbId: string | null | undefined, language: string): Promise<void> {
    const apiKey = this.apiKey();
    if (!apiKey || !imdbId || !/^tt\d+$/.test(imdbId) || !/^[a-z]{2,3}$/i.test(language)) return;
    const params = new URLSearchParams({
      imdb_id: String(Number(imdbId.slice(2))),
      languages: language,
      type: 'movie',
      order_by: 'download_count',
      order_direction: 'desc',
    });
    await this.searchResults(imdbId, language, params, apiKey, false);
  }

  async search(
    streamingKey: string,
    userId: string,
    language: string,
    refresh = false,
    localOnly = false
  ): Promise<SubtitleSearchResult> {
    const grant = await this.playbackSessionService.verify(streamingKey);
    if (!grant || grant.userId !== userId) throw new SubtitleAccessError('Playback is unavailable');
    const resolved = await this.streamService.resolvePlaybackTarget(grant);
    if (!resolved) throw new SubtitleAccessError('Playback source is unavailable');
    const { source } = resolved.target;
    const local: SubtitleCandidate[] = [];
    // Both at once: a slow probe of the file doesn't hold back the provider's tracks.
    const discovering = this.sourceSubtitles.discover(resolved.target);
    const providing = this.httpCandidates(source, grant.playableKey);
    // Each is awaited (and its failure reported) below; neither rejects unhandled meanwhile.
    discovering.catch(() => {});
    providing.catch(() => {});
    try {
      for (const track of await discovering) {
        const candidate: SubtitleCandidate = {
          id: makeCandidateId(track.provider, source.id, track.fileId, grant.playableKey),
          provider: track.provider,
          fileId: track.fileId,
          language: track.language,
          languageLabel: this.languageName(track.language),
          release: track.release,
          hearingImpaired: track.hearingImpaired,
          trusted: false,
          match: 'file',
          filenameSimilarity: track.provider === 'torrent' ? 100 : null,
          embeddedFonts: !!track.fonts?.length,
          ...(track.styled ? { styled: true } : {}),
        };
        this.candidates.set(candidate.id, {
          candidate,
          fileId: candidate.fileId,
          local: track,
          streamingKey,
          userId,
          sourceId: grant.sourceId,
          playableKey: grant.playableKey,
          expiresAt: grant.expiresAt.getTime(),
        });
        local.push(candidate);
      }
      this.prune();
    } catch (error) {
      logger.warn(
        'SubtitlesService',
        'Torrent subtitle discovery failed',
        error instanceof Error ? error.message : error
      );
    }
    // CP3.2: a rendition sidecar (local, no expiry) wins over the same track arriving via
    // HttpLink.subtitles; embedded tracks never dedupe (existing no-dedup behavior). The
    // key normalizes both languages (eng/en-US -> en; und/unrecognized -> und) without
    // mutating the displayed candidate languages.
    const dedupeLanguage = (tag: string): string => {
      const code = streamLanguageCode(tag);
      if (code === 'und') return code;
      try {
        return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) === code ? 'und' : code;
      } catch {
        return 'und';
      }
    };
    const sidecarKeys = new Set(
      local
        .filter(candidate => candidate.provider === 'torrent')
        .map(candidate => `${dedupeLanguage(candidate.language)}:${candidate.hearingImpaired}`)
    );
    try {
      for (const { candidate, track } of await providing) {
        if (sidecarKeys.has(`${dedupeLanguage(candidate.language)}:${candidate.hearingImpaired}`))
          continue;
        this.candidates.set(candidate.id, {
          candidate,
          fileId: candidate.fileId,
          external: track,
          streamingKey,
          userId,
          sourceId: grant.sourceId,
          playableKey: grant.playableKey,
          expiresAt: grant.expiresAt.getTime(),
        });
        local.push(candidate);
      }
      this.prune();
    } catch (error) {
      logger.warn(
        'SubtitlesService',
        'HTTP subtitle discovery failed',
        error instanceof Error ? error.message : error
      );
    }
    const apiKey = this.apiKey();
    const localResult = () => ({
      configured: !!apiKey,
      available: local.length > 0 || !!apiKey,
      searchedOnline: false,
      candidates: local,
    });
    if (localOnly || grant.playableKind !== 'movie' || !apiKey) return localResult();
    const { movie } = resolved;
    if (!movie) throw new SubtitleAccessError('Playback source is unavailable');
    if (!movie.imdbId || !/^tt\d+$/.test(movie.imdbId)) return localResult();

    const params = new URLSearchParams({
      imdb_id: String(Number(movie.imdbId.slice(2))),
      languages: language,
      type: 'movie',
      order_by: 'download_count',
      order_direction: 'desc',
    });

    try {
      const found = await this.searchResults(movie.imdbId, language, params, apiKey, refresh);
      if (!found)
        return {
          configured: true,
          available: local.length > 0,
          searchedOnline: false,
          candidates: local,
        };
      const videoFilename = await this.getSelectedVideoFilename(source.file);
      const sorted = found.results
        .map(result => {
          const candidate = result.attributes;
          const release = candidate.release || candidate.files[0].file_name || 'Subtitle';
          const score = filenameSimilarity(
            videoFilename,
            [candidate.release, candidate.files[0].file_name].filter(
              (name): name is string => !!name
            )
          );
          const match: SubtitleCandidate['match'] = candidate.moviehash_match
            ? 'file'
            : score !== null && score >= 60
              ? 'release'
              : 'title';
          return { result, candidate, match, release, score };
        })
        .sort(
          (left, right) =>
            Number(right.match === 'file') - Number(left.match === 'file') ||
            (right.score ?? -1) - (left.score ?? -1) ||
            Number(right.candidate.from_trusted ?? false) -
              Number(left.candidate.from_trusted ?? false) ||
            // Of two equal matches, the plain one first: it is the one turned on by itself
            Number(left.candidate.hearing_impaired ?? false) -
              Number(right.candidate.hearing_impaired ?? false)
        );
      // Each kind keeps its own share, so SDH tracks aren't pushed out by plain ones
      const kept = { plain: 0, sdh: 0 };
      const ranked = sorted.filter(({ candidate }) => {
        const kind = candidate.hearing_impaired ? 'sdh' : 'plain';
        return kept[kind]++ < MAX_ONLINE_TRACKS;
      });

      this.prune();
      const candidates = ranked.map(({ result, candidate, match, release, score }) => {
        const id = makeCandidateId('opensubtitles', source.id, result.attributes.files[0].file_id);
        const item: SubtitleCandidate = {
          id,
          provider: 'opensubtitles',
          fileId: result.attributes.files[0].file_id,
          language: candidate.language,
          languageLabel: this.languageName(candidate.language),
          release,
          hearingImpaired: candidate.hearing_impaired ?? false,
          trusted: candidate.from_trusted ?? false,
          match,
          filenameSimilarity: score,
        };
        this.candidates.set(id, {
          candidate: item,
          fileId: result.attributes.files[0].file_id,
          streamingKey,
          userId,
          sourceId: grant.sourceId,
          playableKey: grant.playableKey,
          expiresAt: grant.expiresAt.getTime(),
        });
        return item;
      });
      this.prune();
      return {
        configured: true,
        available: true,
        // Half an answer isn't the language's list: nothing is said to be all there is
        searchedOnline: found.complete,
        candidates: [...local, ...candidates],
      };
    } catch (error) {
      logger.warn(
        'SubtitlesService',
        'OpenSubtitles search failed',
        error instanceof Error ? error.message : error
      );
      return {
        configured: true,
        available: local.length > 0,
        searchedOnline: false,
        candidates: local,
      };
    }
  }

  /** Searches in progress by title and language; `refresh` when it asks OpenSubtitles anew. */
  private readonly pendingSearches = new Map<
    string,
    { refresh: boolean; result: Promise<SearchResults | null> }
  >();

  /**
   * The latest provider search by stored list: one finishing after a later one started doesn't
   * store its older answer over the later one's.
   */
  private readonly latestProviderSearch = new Map<string, symbol>();
  /** Stored-list writes by file, one at a time. */
  private readonly listStores = new Map<string, Promise<void>>();

  private async searchResults(
    imdbId: string,
    language: string,
    params: URLSearchParams,
    apiKey: string,
    refresh: boolean
  ): Promise<SearchResults | null> {
    const key = `${imdbId}:${language.toLowerCase()}`;
    const pending = this.pendingSearches.get(key);
    // A refresh joins only a search that asks OpenSubtitles too, not one reading the stored list
    if (pending && (pending.refresh || !refresh)) return pending.result;
    const result = this.fetchSearchResults(imdbId, language, params, apiKey, refresh);
    const entry = { refresh, result };
    this.pendingSearches.set(key, entry);
    try {
      return await result;
    } finally {
      if (this.pendingSearches.get(key) === entry) this.pendingSearches.delete(key);
    }
  }

  private async fetchSearchResults(
    imdbId: string,
    language: string,
    params: URLSearchParams,
    apiKey: string,
    refresh: boolean
  ): Promise<SearchResults | null> {
    const directory = resolve(this.config.getOrThrow('DATA_DIR'), 'subtitles', 'searches');
    const filename = resolve(
      directory,
      // Lists stored apart (`-standard`, `-sdh`) or from one mixed page (`-all`) are not read
      `${imdbId}-${language.toLowerCase()}.json`
    );
    if (!refresh) {
      try {
        const file = await open(filename, 'r');
        try {
          if ((await file.stat()).size > MAX_SEARCH_LIST_BYTES)
            throw new Error('Stored subtitle list is too large');
          const results = this.parseSearchResponse(JSON.parse(await file.readFile('utf8')), imdbId);
          return { results, complete: true };
        } finally {
          await file.close();
        }
      } catch (error) {
        if (
          typeof error !== 'object' ||
          error === null ||
          !('code' in error) ||
          error.code !== 'ENOENT'
        )
          throw error;
      }
    }
    const token = Symbol(filename);
    this.latestProviderSearch.set(filename, token);
    // Plain and SDH tracks are asked for apart, so neither kind's first page crowds out the other.
    // A kind that failed (an error status, a timeout, too large) leaves the other's answer usable.
    const responses = await Promise.allSettled(
      (['exclude', 'only'] as const).map(hearingImpaired => {
        const query = new URLSearchParams(params);
        query.set('hearing_impaired', hearingImpaired);
        return this.requestService.request<unknown>(`${API_BASE}/subtitles?${query}`, {
          headers: this.headers(apiKey),
          timeout: 10_000,
          maxResponseBytes: MAX_TRACK_BYTES,
        });
      })
    );
    const answered = responses.flatMap(response =>
      response.status === 'fulfilled' && response.value.ok ? [response.value] : []
    );
    const release = () => {
      if (this.latestProviderSearch.get(filename) === token)
        this.latestProviderSearch.delete(filename);
    };
    if (!answered.length) {
      release();
      return null;
    }
    const lists = answered.map(response => this.parseSearchResponse(response.body, imdbId));
    // Taken from both lists in turn, within what a stored list may weigh (it is read back with the
    // same limit). Each answer is within half of it, so nothing is normally left out: ranking by
    // the video's file name then sees every track either answer had.
    const seen = new Set<number>();
    const results: OpenSubtitlesResult[] = [];
    let bytes = Buffer.byteLength('{"data":[]}');
    let truncated = false;
    const longest = Math.max(...lists.map(list => list.length));
    fill: for (let index = 0; index < longest; index++) {
      for (const list of lists) {
        const result = list[index];
        if (!result) continue;
        const fileId = result.attributes.files[0].file_id;
        if (seen.has(fileId)) continue;
        const size = Buffer.byteLength(JSON.stringify(result)) + 1;
        if (bytes + size > MAX_SEARCH_LIST_BYTES) {
          truncated = true;
          break fill;
        }
        seen.add(fileId);
        results.push(result);
        bytes += size;
      }
    }
    // Half a list, or one cut short, is used, not stored: the next search asks again
    if (answered.length < responses.length || truncated) {
      release();
      return { results, complete: false };
    }
    try {
      await this.storeLatestList(directory, filename, token, JSON.stringify({ data: results }));
    } finally {
      release();
    }
    return { results, complete: true };
  }

  /**
   * Stores a search's list unless a later search (a refresh) started meanwhile. Writes to one file
   * go one at a time, and whether this search is still the latest is checked just before its
   * write, so an older answer never lands over a later one.
   */
  private async storeLatestList(
    directory: string,
    filename: string,
    token: symbol,
    body: string
  ): Promise<void> {
    const previous = this.listStores.get(filename) ?? Promise.resolve();
    const store = previous
      .catch(() => undefined)
      .then(async () => {
        if (this.latestProviderSearch.get(filename) !== token) return;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await this.storeFile(filename, body);
      });
    this.listStores.set(filename, store);
    try {
      await store;
    } finally {
      if (this.listStores.get(filename) === store) this.listStores.delete(filename);
    }
  }

  private async storeFile(filename: string, body: string): Promise<void> {
    const temporary = `${filename}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, filename);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** The candidate, revalidated against a live grant for the same source, user and title. */
  private async authorizedCandidate(candidateId: string, streamingKey: string) {
    let record = this.candidates.get(candidateId);
    if (record && record.streamingKey !== streamingKey) {
      this.removeCandidate(candidateId);
      record = undefined;
    }
    let grant = streamingKey ? await this.playbackSessionService.verify(streamingKey) : null;
    if (!record && grant) {
      const resolved = await this.streamService.resolvePlaybackTarget(grant);
      const source = resolved?.target.source;
      if (source && resolved) {
        const remote = decodeOpenSubtitlesCandidate(candidateId);
        if (grant.playableKind === 'movie' && remote?.sourceId === source.id) {
          record = {
            candidate: {
              id: candidateId,
              provider: 'opensubtitles',
              fileId: remote.fileId,
              language: 'und',
              languageLabel: 'Unknown',
              release: 'Subtitle',
              hearingImpaired: false,
              trusted: false,
              match: 'title',
              filenameSimilarity: null,
            },
            fileId: remote.fileId,
            streamingKey,
            userId: grant.userId,
            sourceId: source.id,
            playableKey: grant.playableKey,
            expiresAt: grant.expiresAt.getTime(),
          };
        } else {
          try {
            const local = await this.sourceSubtitles.discover(resolved.target);
            const track = local.find(
              item =>
                makeCandidateId(item.provider, source.id, item.fileId, grant!.playableKey) ===
                candidateId
            );
            if (track) {
              record = {
                candidate: {
                  id: candidateId,
                  provider: track.provider,
                  fileId: track.fileId,
                  language: track.language,
                  languageLabel: this.languageName(track.language),
                  release: track.release,
                  hearingImpaired: track.hearingImpaired,
                  trusted: false,
                  match: 'file',
                  filenameSimilarity: track.provider === 'torrent' ? 100 : null,
                  embeddedFonts: !!track.fonts?.length,
                  ...(track.styled ? { styled: true } : {}),
                },
                fileId: track.fileId,
                local: track,
                streamingKey,
                userId: grant.userId,
                sourceId: source.id,
                playableKey: grant.playableKey,
                expiresAt: grant.expiresAt.getTime(),
              };
            }
          } catch {
            // Preserve the normal unavailable response for failed rediscovery.
          }
        }
        if (!record) {
          try {
            const found = (await this.httpCandidates(source, grant.playableKey)).find(
              item => item.candidate.id === candidateId
            );
            if (found) {
              record = {
                candidate: found.candidate,
                fileId: found.candidate.fileId,
                external: found.track,
                streamingKey,
                userId: grant.userId,
                sourceId: source.id,
                playableKey: grant.playableKey,
                expiresAt: grant.expiresAt.getTime(),
              };
            }
          } catch {
            // Preserve the normal unavailable response for failed rediscovery.
          }
        }
        if (record) this.candidates.set(candidateId, record);
      }
    }
    grant = record ? await this.playbackSessionService.verify(record.streamingKey) : null;
    const resolved = grant ? await this.streamService.resolvePlaybackTarget(grant) : null;
    if (
      !grant ||
      !resolved ||
      !record ||
      record.expiresAt <= Date.now() ||
      grant.sourceId !== record.sourceId ||
      grant.userId !== record.userId ||
      grant.playableKey !== record.playableKey
    ) {
      if (record) this.removeCandidate(candidateId);
      throw new SubtitleAccessError('Subtitle is unavailable');
    }
    return { record, resolved };
  }

  /**
   * The track as WebVTT, or as ASS for a styled local track. Embedded tracks are read in
   * windows around `startSeconds`.
   */
  async getTrack(
    candidateId: string,
    streamingKey: string,
    startSeconds = 0,
    format: SubtitleTrackFormat = 'vtt'
  ): Promise<string> {
    const { record, resolved } = await this.authorizedCandidate(candidateId, streamingKey);

    if (!Number.isSafeInteger(startSeconds) || startSeconds < 0 || startSeconds > 7 * 24 * 3600)
      throw new SubtitleAccessError('Invalid subtitle position');
    if (format === 'ass' && !record.local?.styled)
      throw new SubtitleAccessError('Subtitle is unavailable as ASS');
    if (record.external) return this.loadExternalTrack(record, resolved.target.source);
    const window = record.local?.provider === 'embedded' ? Math.floor(startSeconds / 60) * 60 : 0;
    const key = `${record.sourceId}:${record.playableKey}:${record.candidate.provider}:${record.fileId}:${format}${record.local?.provider === 'embedded' ? `:${window}` : ''}`;
    const cached = this.tracks.get(key);
    if (cached) {
      this.tracks.delete(key);
      this.tracks.set(key, cached);
      return cached.body;
    }
    const pending = this.pendingTracks.get(key);
    if (pending) return pending;

    const loading = (
      record.local
        ? Promise.resolve().then(() => {
            if (resolved.target.source.id !== record.sourceId)
              throw new SubtitleAccessError('Playback source is unavailable');
            return format === 'ass'
              ? this.sourceSubtitles.getAssTrack(resolved.target, record.local!, window)
              : this.sourceSubtitles.getTrack(resolved.target, record.local!, window);
          })
        : this.loadStoredTrack(record.fileId as number)
    )
      .then(body => {
        const bytes = Buffer.byteLength(body);
        if (bytes <= MAX_CACHED_TRACK_BYTES && !this.tracks.has(key)) {
          this.tracks.set(key, { body, bytes });
          this.cachedTrackBytes += bytes;
          this.trimTrackCache();
        }
        return body;
      })
      .finally(() => {
        this.pendingTracks.delete(key);
      });
    this.pendingTracks.set(key, loading);
    return loading;
  }

  /** The attached font the track's dialogue style uses, or null when the release has none. */
  async getFont(candidateId: string, streamingKey: string): Promise<SubtitleFont | null> {
    const { record, resolved } = await this.authorizedCandidate(candidateId, streamingKey);
    const local = record.local;
    if (!local?.fonts?.length) return null;
    if (resolved.target.source.id !== record.sourceId)
      throw new SubtitleAccessError('Playback source is unavailable');
    const key = `${record.sourceId}:${record.playableKey}:${record.fileId}`;
    if (this.fonts.has(key)) {
      const cached = this.fonts.get(key) ?? null;
      this.fonts.delete(key);
      this.fonts.set(key, cached);
      return cached;
    }
    const pending = this.pendingFonts.get(key);
    if (pending) return pending;
    const loading = this.sourceSubtitles
      .getFont(resolved.target, local)
      .then(({ font, complete }) => {
        // A miss after a failed read may be transient: try again next time.
        if (!font && !complete) return null;
        this.fonts.set(key, font);
        while (this.fonts.size > MAX_CACHED_FONTS)
          this.fonts.delete(this.fonts.keys().next().value!);
        return font;
      })
      .finally(() => this.pendingFonts.delete(key));
    this.pendingFonts.set(key, loading);
    return loading;
  }

  /** The fonts the release attaches to a styled track, by the names a renderer looks up. */
  async getFonts(candidateId: string, streamingKey: string): Promise<SubtitleFontInfo[]> {
    const fonts = await this.loadFontSet(candidateId, streamingKey);
    return fonts.map(font => ({ id: font.streamIndex, names: font.names }));
  }

  /** One attached font of a styled track, by the id `getFonts` lists. */
  async getFontFile(
    candidateId: string,
    streamingKey: string,
    fontId: number
  ): Promise<SubtitleFont | null> {
    const fonts = await this.loadFontSet(candidateId, streamingKey);
    const font = fonts.find(item => item.streamIndex === fontId);
    return font ? { data: font.data, format: font.format } : null;
  }

  private async loadFontSet(candidateId: string, streamingKey: string): Promise<ExtractedFont[]> {
    const { record, resolved } = await this.authorizedCandidate(candidateId, streamingKey);
    const local = record.local;
    if (!local?.styled || !local.fonts?.length) return [];
    if (resolved.target.source.id !== record.sourceId)
      throw new SubtitleAccessError('Playback source is unavailable');
    // Every styled track of a video shares its attachments.
    const key = `${record.sourceId}:${record.playableKey}:${local.videoFilePath ?? ''}`;
    const cached = this.fontSets.get(key);
    if (cached && (cached.expiresAt === undefined || cached.expiresAt > Date.now())) {
      this.fontSets.delete(key);
      this.fontSets.set(key, cached);
      return cached.fonts;
    }
    const pending = this.pendingFontSets.get(key);
    if (pending) return pending;
    const loading = this.sourceSubtitles
      .getFonts(resolved.target, local)
      .then(({ fonts, complete }) => {
        const bytes = fonts.reduce((total, font) => total + font.data.length, 0);
        // An expired partial read is replaced by this one.
        const previous = this.fontSets.get(key);
        if (previous?.expiresAt !== undefined && previous.expiresAt <= Date.now()) {
          this.cachedFontSetBytes -= previous.bytes;
          this.fontSets.delete(key);
        }
        if (bytes <= MAX_CACHED_FONT_SET_BYTES && !this.fontSets.has(key)) {
          // A partial read may be transient: reuse it briefly, so the renderer's per-font
          // requests share it, then read the attachments again.
          this.fontSets.set(key, {
            fonts,
            bytes,
            ...(complete ? {} : { expiresAt: Date.now() + PARTIAL_FONT_SET_TTL_MS }),
          });
          this.cachedFontSetBytes += bytes;
          while (this.cachedFontSetBytes > MAX_CACHED_FONT_SET_BYTES && this.fontSets.size > 1) {
            const oldest = this.fontSets.keys().next().value!;
            this.cachedFontSetBytes -= this.fontSets.get(oldest)?.bytes ?? 0;
            this.fontSets.delete(oldest);
          }
        }
        return fonts;
      })
      .finally(() => this.pendingFontSets.delete(key));
    this.pendingFontSets.set(key, loading);
    return loading;
  }

  private async loadStoredTrack(fileId: number): Promise<string> {
    const directory = resolve(this.config.getOrThrow('DATA_DIR'), 'subtitles', 'opensubtitles');
    const filename = resolve(directory, `${fileId}.vtt`);
    try {
      const file = await open(filename, 'r');
      try {
        const stats = await file.stat();
        if (stats.size > MAX_TRACK_BYTES) throw new Error('Stored subtitle file is too large');
        return toWebVtt((await file.readFile('utf8')).trimEnd());
      } finally {
        await file.close();
      }
    } catch (error) {
      // Never spend quota to mask permission, corruption or storage failures.
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
    }

    await mkdir(directory, { recursive: true, mode: 0o700 });
    const body = await this.downloadTrack(fileId);
    await this.storeFile(filename, body);
    return body;
  }

  private async downloadTrack(fileId: number): Promise<string> {
    const apiKey = this.apiKey();
    if (!apiKey) throw new Error('OpenSubtitles is not configured');

    const download = await this.requestService.request<unknown>(`${API_BASE}/download`, {
      method: 'POST',
      headers: { ...this.headers(apiKey), 'content-type': 'application/json' },
      body: JSON.stringify({ file_id: fileId, sub_format: 'srt' }),
      timeout: 10_000,
      maxResponseBytes: 64 * 1024,
    });
    if (!download.ok || !download.body || typeof download.body !== 'object') {
      throw new Error('OpenSubtitles download request failed');
    }
    const link = (download.body as { link?: unknown }).link;
    if (typeof link !== 'string') throw new Error('OpenSubtitles returned no download link');
    const url = new URL(link);
    if (
      url.protocol !== 'https:' ||
      !url.hostname.endsWith('.opensubtitles.com') ||
      (url.port !== '' && url.port !== '443')
    ) {
      throw new Error('OpenSubtitles returned an invalid download host');
    }

    const file = await this.requestService.request(url, {
      asBuffer: true,
      redirect: 'error',
      timeout: 10_000,
      maxResponseBytes: MAX_TRACK_BYTES,
    });
    if (!file.ok || !(file.body instanceof ArrayBuffer)) {
      throw new Error('Subtitle file download failed');
    }
    return toWebVtt(Buffer.from(file.body).toString('utf8'));
  }

  private parseSearchResponse(body: unknown, imdbId: string): OpenSubtitlesResult[] {
    if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)) {
      return [];
    }
    const imdbNumber = String(Number(imdbId.slice(2)));
    return body.data.flatMap((entry: unknown) => {
      if (!entry || typeof entry !== 'object' || !('attributes' in entry)) return [];
      const attributes = entry.attributes;
      if (!attributes || typeof attributes !== 'object') return [];
      const value = attributes as Record<string, unknown>;
      const files = value['files'];
      const language = value['language'];
      if (
        !Array.isArray(files) ||
        files.length !== 1 ||
        typeof language !== 'string' ||
        !/^[a-z]{2,3}$/i.test(language)
      ) {
        return [];
      }
      const file = files[0] as Record<string, unknown> | null;
      if (!file || !Number.isSafeInteger(file['file_id']) || Number(file['file_id']) <= 0)
        return [];
      const details = value['feature_details'];
      if (details && typeof details === 'object' && 'imdb_id' in details) {
        if (String(details.imdb_id) !== imdbNumber) return [];
      }
      return [
        {
          attributes: {
            language: language.toLowerCase(),
            release: typeof value['release'] === 'string' ? value['release'] : undefined,
            hearing_impaired: value['hearing_impaired'] === true,
            from_trusted: value['from_trusted'] === true,
            moviehash_match: value['moviehash_match'] === true,
            feature_details: details as { imdb_id?: number | string } | undefined,
            files: [
              {
                file_id: file['file_id'] as number,
                file_name: typeof file['file_name'] === 'string' ? file['file_name'] : undefined,
              },
            ],
          },
        },
      ];
    });
  }

  /**
   * Provider tracks of an http source, resolved at playback time. The fileId is a sha1 of the
   * source hash and the track's identity — provider id, language, label and URL pathname, each
   * delimited (ingestion dedupes on the same id+language+label+pathname, so each kept track has
   * its own fileId) — never the query, so re-signed URLs of one track keep one fileId.
   */
  private httpSubtitleCandidate(
    source: Pick<ContentSource, 'hash' | 'id'>,
    track: HttpSubtitle,
    playableKey: string
  ): SubtitleCandidate | null {
    let pathname: string;
    let filename: string;
    try {
      pathname = new URL(track.url).pathname;
      const base = pathname.split('/').filter(Boolean).pop() ?? '';
      try {
        filename = decodeURIComponent(base);
      } catch {
        filename = base;
      }
    } catch {
      return null;
    }
    const fileId = createHash('sha1')
      .update(
        [source.hash, track.id ?? '', track.language ?? '', track.label ?? '', pathname].join('\0')
      )
      .digest('hex');
    const language = track.language ?? 'und';
    return {
      id: makeCandidateId('http-source', source.id, fileId, playableKey),
      provider: 'http-source',
      fileId,
      language,
      languageLabel: this.languageName(language),
      release: track.label || filename || 'Subtitle',
      hearingImpaired: /sdh/i.test(track.label ?? ''),
      trusted: false,
      match: 'file',
      filenameSimilarity: null,
      styled: false,
    };
  }

  /** External candidates of an http source; none for torrent sources or without a resolver. */
  private async httpCandidates(
    source: Pick<ContentSource, 'hash' | 'id' | 'transport' | 'url'>,
    playableKey: string
  ): Promise<Array<{ candidate: SubtitleCandidate; track: HttpSubtitle }>> {
    if (!isHttpSource(source) || !source.url || !this.sourcesClient) return [];
    const link = await this.sourcesClient.resolveHttp(source.url);
    return (link.subtitles ?? []).flatMap(track => {
      const candidate = this.httpSubtitleCandidate(source, track, playableKey);
      return candidate ? [{ candidate, track }] : [];
    });
  }

  /**
   * One http-source track as WebVTT, through the guarded fetch: the converted track is cached
   * on disk by fileId (the OpenSubtitles pattern); an expired link (401/403/410) is renewed
   * from its provider once and retried; a garbage body serves an empty track. Raw URLs/headers are never logged.
   */
  private async loadExternalTrack(
    record: CandidateRecord,
    source: Pick<ContentSource, 'hash' | 'id' | 'transport' | 'url'>
  ): Promise<string> {
    if (source.id !== record.sourceId)
      throw new SubtitleAccessError('Playback source is unavailable');
    const fileId = String(record.fileId);
    if (!/^[a-f0-9]+$/.test(fileId)) throw new SubtitleAccessError('Subtitle is unavailable');
    const directory = resolve(this.config.getOrThrow('DATA_DIR'), 'subtitles', 'http-sources');
    const filename = resolve(directory, `${fileId}.vtt`);
    try {
      const file = await open(filename, 'r');
      try {
        if ((await file.stat()).size > MAX_TRACK_BYTES)
          throw new Error('Stored subtitle file is too large');
        return toWebVtt((await file.readFile('utf8')).trimEnd());
      } finally {
        await file.close();
      }
    } catch (error) {
      // Never mask permission, corruption or storage failures with a fresh fetch.
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
    }

    let body: string;
    try {
      body = await this.externalFetch(record.external!);
    } catch (error) {
      if (!(error instanceof ExternalSubtitleRefusedError))
        throw new SubtitleAccessError('Subtitle is unavailable');
      const fresh = await this.freshExternalTrack(source, record);
      if (!fresh) throw new SubtitleAccessError('Subtitle is unavailable');
      record.external = fresh;
      try {
        body = await this.externalFetch(fresh);
      } catch {
        // A second refusal (or any other failure of the fresh link) is a failed track.
        throw new SubtitleAccessError('Subtitle is unavailable');
      }
    }

    let converted: string;
    try {
      converted = toWebVtt(body);
    } catch {
      // A garbage or HTML error body is an empty track, not a broken player.
      return 'WEBVTT\n\n';
    }
    // Escaping can grow a track past what the cache reader accepts: serve it, don't store it.
    if (Buffer.byteLength(converted) > MAX_TRACK_BYTES) return converted;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await this.storeFile(filename, converted);
    } catch (error) {
      logger.warn(
        'SubtitlesService',
        'HTTP subtitle cache write failed',
        error instanceof Error ? error.message : error
      );
    }
    return converted;
  }

  /**
   * The track from a renewed link (its provider asked again: the sealed link only holds the
   * expired URL), matched by its stable fileId; else, when the provider moved the file, by the
   * one track with the same id, language and label that wasn't already another track of the
   * sealed link (a sibling surviving the selection's removal is not the selection moved).
   */
  private async freshExternalTrack(
    source: Pick<ContentSource, 'hash' | 'id' | 'transport' | 'url'>,
    record: CandidateRecord
  ): Promise<HttpSubtitle | undefined> {
    if (!isHttpSource(source) || !source.url || !this.sourcesClient) return undefined;
    let link;
    try {
      link = await this.sourcesClient.renewHttp(source.url);
    } catch {
      return undefined;
    }
    const tracks = link.subtitles ?? [];
    const exact = tracks.find(
      track =>
        this.httpSubtitleCandidate(source, track, record.playableKey)?.fileId === record.fileId
    );
    if (exact) return exact;
    const old = record.external;
    // Language alone names no track: only an id or a label tells two tracks apart.
    if (!old || (old.id === undefined && old.label === undefined)) return undefined;
    let known: Set<string>;
    try {
      const sealed = await this.sourcesClient.resolveHttp(source.url);
      known = new Set(
        (sealed.subtitles ?? []).flatMap(track => {
          const fileId = this.httpSubtitleCandidate(source, track, record.playableKey)?.fileId;
          return fileId ? [String(fileId)] : [];
        })
      );
    } catch {
      return undefined;
    }
    const same = tracks.filter(
      track =>
        track.id === old.id &&
        track.language === old.language &&
        track.label === old.label &&
        !known.has(String(this.httpSubtitleCandidate(source, track, record.playableKey)?.fileId))
    );
    return same.length === 1 ? same[0] : undefined;
  }

  private async getSelectedVideoFilename(metadata?: Buffer): Promise<string | undefined> {
    if (!metadata?.length) return undefined;
    try {
      const parsed = await parseTorrent(metadata);
      return (parsed.files ?? [])
        .filter(file => isVideoFile(file.name.toLowerCase()))
        .sort((left, right) => right.length - left.length)[0]?.name;
    } catch {
      return undefined;
    }
  }

  private languageName(code: string): string {
    try {
      return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code.toUpperCase();
    } catch {
      return code.toUpperCase();
    }
  }

  private headers(apiKey: string): Record<string, string> {
    return { 'api-key': apiKey, 'user-agent': 'Miauwatch v1.0.0', accept: 'application/json' };
  }

  private apiKey(): string | undefined {
    return this.config.get('OPENSUBTITLES_API_KEY')?.trim() || undefined;
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, candidate] of this.candidates) {
      if (candidate.expiresAt <= now) this.removeCandidate(id);
    }
    while (this.candidates.size > MAX_CANDIDATES) {
      const oldest = this.candidates.keys().next().value as string | undefined;
      if (!oldest) break;
      this.removeCandidate(oldest);
    }
  }

  private trimTrackCache(): void {
    while (
      (this.cachedTrackBytes > MAX_CACHED_TRACK_BYTES || this.tracks.size > MAX_CACHED_TRACKS) &&
      this.tracks.size > 0
    ) {
      const oldest = this.tracks.keys().next().value as string | undefined;
      if (!oldest) break;
      const removed = this.tracks.get(oldest);
      this.tracks.delete(oldest);
      this.cachedTrackBytes -= removed?.bytes ?? 0;
    }
  }

  private removeCandidate(id: string): void {
    this.candidates.delete(id);
  }
}

export class SubtitleAccessError extends Error {}
