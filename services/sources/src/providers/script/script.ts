import { createHash } from 'node:crypto';

import type { HttpLink } from '@miauwatch/service-contracts';
import { z } from 'zod';

import type { ProviderRow, Store } from '../../db/store';
import type { HttpClient } from '../../http/http-client';
import {
  dataPlaylist,
  formerHttpFilename,
  httpFilename,
  httpLink,
  inlineHlsLink,
  MAX_DATA_URL,
  playlistUris,
} from '../../normalize/http-link';
import type { Provider, ProviderCaps, ProviderQuery, RawResult } from '../types';
import { LIMITS } from './protocol';
import { execute, ScriptFailed } from './runtime';
import { approved, checkGrant, fetchForScript, options } from './session';

export interface ScriptDefinition {
  url: string;
  sha256?: string;
  types: string[];
}

export async function installScript(
  store: Store,
  http: HttpClient,
  row: ProviderRow,
  script: ScriptDefinition,
  signal: AbortSignal
) {
  if (store.db.query('SELECT 1 FROM provider_scripts WHERE provider_id=?').get(row.id)) return null;
  const response = await http.request(script.url, {
    signal,
    blockInternal: true,
    redirect: 'error',
    maxBytes: LIMITS.scriptBytes,
  });
  if (!response.ok) return 'Script download failed';
  const bytes = await response.arrayBuffer();
  const digest = createHash('sha256').update(new Uint8Array(bytes)).digest('hex');
  if (script.sha256 && digest !== script.sha256) return 'Script SHA-256 mismatch';
  // The digest stays the downloaded bytes' (the one a repository publishes). SQLite drops a
  // leading byte order mark from stored text, so the code is stored without it and `code()`
  // accepts the digest of the code with one.
  const code = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  signal.throwIfAborted();
  const current = store.provider(row.id);
  if (
    current?.definition !== row.definition ||
    current.version !== row.version ||
    current.repository_id !== row.repository_id
  )
    return 'Provider changed during installation';
  store.db.query('INSERT OR IGNORE INTO provider_scripts VALUES (?,?,?)').run(row.id, digest, code);
  return null;
}

const stream = z.object({
  // A `data:` master playlist can be longer than a URL; `httpLink` caps http(s) URLs at 8192.
  url: z.string().max(MAX_DATA_URL),
  name: z.string().optional(),
  title: z.string().optional(),
  quality: z.union([z.string(), z.number()]).optional(),
  filename: z.string().optional(),
  size: z.number().int().nonnegative().or(z.string()).optional(),
  headers: z.unknown(),
  format: z.string().optional(),
  /** Nuvio scrapers name the format `type` ("hls"). */
  type: z.string().optional(),
  subtitles: z.unknown(),
  skip: z.unknown(),
  behaviorHints: z
    .object({
      filename: z.string().optional(),
      videoSize: z.number().int().nonnegative().optional(),
      headers: z.unknown(),
      proxyHeaders: z.object({ request: z.unknown() }).optional(),
    })
    .optional(),
});
const formatOf = (value?: string) =>
  value === 'm3u8' || value === 'hls' ? 'hls' : value === 'file' ? 'file' : undefined;
/** Streams on unapproved hosts are dropped; their hosts are collected for the provider test. */
function normalize(
  value: unknown,
  hosts: string[],
  query: ProviderQuery,
  dropped?: Set<string>
): RawResult[] {
  const parsed = stream.safeParse(value);
  if (!parsed.success) return [];
  const s = parsed.data;
  const refuse = (raw: string) => {
    const url = URL.parse(raw);
    dropped?.add(url?.protocol === 'https:' ? url.hostname : (url?.protocol ?? 'invalid URL'));
    return [];
  };
  const hints = s.behaviorHints;
  // A `data:` master playlist (DualSync joins a video variant with audio served apart): every
  // URI it names must be on an approved host, as a link's own URL must.
  const inline = /^data:/i.test(s.url);
  if (inline) {
    const text = dataPlaylist(s.url);
    const uris = text === null ? null : playlistUris(text);
    if (!uris) {
      dropped?.add('invalid inline playlist');
      return [];
    }
    const outside = uris.find(uri => !approved(uri.href, hosts));
    if (outside) return refuse(outside.href);
  } else if (!approved(s.url, hosts)) return refuse(s.url);
  const headers = s.headers ?? hints?.headers ?? hints?.proxyHeaders?.request;
  const extras = {
    format: formatOf(s.format ?? s.type),
    subtitles: Array.isArray(s.subtitles)
      ? s.subtitles.map(entry => {
          if (!entry || typeof entry !== 'object') return entry;
          // Nuvio names a track's language and label `language`/`name`, Stremio `lang`.
          const track = entry as Record<string, unknown>;
          return {
            ...track,
            language: track.language ?? track.lang,
            label: track.label ?? track.name,
          };
        })
      : undefined,
    skip: s.skip,
  };
  const link = inline ? inlineHlsLink(s.url, headers, extras) : httpLink(s.url, headers, extras);
  if (!link) return [];
  for (const sub of link.subtitles ?? []) {
    if (!approved(sub.url, hosts)) return refuse(sub.url);
    delete sub.headers;
  }
  for (const key of Object.keys(link.headers))
    if (!/^(referer|origin|user-agent|accept|accept-language)$/.test(key)) delete link.headers[key];
  const title = [s.title || s.name, s.quality]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 512);
  if (!title) return [];
  const name = (s.filename || hints?.filename || title).slice(0, 512);
  const filename = httpFilename(name, link);
  const formerFile = formerHttpFilename(name, link);
  return [
    {
      title,
      files: [filename],
      ...(formerFile !== filename ? { formerFile } : {}),
      link,
      size: hints?.videoSize ?? (typeof s.size === 'number' ? s.size : undefined),
      season: query.season,
      episode: query.ep,
    },
  ];
}

export class ScriptProvider implements Provider {
  readonly kind = 'script' as const;
  readonly transports: Provider['transports'] = ['http'];
  readonly requiresFlareSolverr = false;
  readonly maxPages = 1;
  readonly rate = { perMinute: 60, minIntervalMs: 100, dailyBudget: null };
  readonly caps: ProviderCaps;
  readonly description: string;
  constructor(
    readonly id: string,
    readonly name: string,
    private store: Store,
    private script: ScriptDefinition,
    private config: ReturnType<typeof options>
  ) {
    this.caps = {
      movie: script.types.includes('movie') ? ['tmdbid'] : [],
      tv: script.types.some(t => t === 'series' || t === 'tv') ? ['tmdbid', 'season', 'ep'] : [],
      anime: [],
    };
    this.description =
      'External script from ' +
      new URL(script.url).host +
      '. Review the code and approve hosts before enabling.';
  }
  // A sealed reference may outlive an administrator removing a host.
  allowsLink(link: HttpLink) {
    const playlist = link.playlist === undefined ? [] : playlistUris(link.playlist);
    if (!playlist) return false;
    return [
      link.url,
      ...playlist.map(uri => uri.href),
      ...(link.subtitles ?? []).map(track => track.url),
    ].every(url => approved(url, this.config.hosts));
  }
  private code() {
    const row = this.store.db
      .query<
        { code: string; digest: string },
        [string]
      >('SELECT code,digest FROM provider_scripts WHERE provider_id=?')
      .get(this.id);
    const matches = (text: string) =>
      createHash('sha256').update(text).digest('hex') === row?.digest;
    if (!row || !(matches(row.code) || matches('\uFEFF' + row.code)))
      throw Error('Missing or corrupted script');
    return row;
  }
  /** The arguments a Nuvio bundle (`getStreams(tmdbId, mediaType, season, episode)`) or a native one takes. */
  private args(query: ProviderQuery, settings: Record<string, unknown>) {
    const mediaType = query.kind === 'movie' ? 'movie' : 'tv';
    if (!this.script.sha256)
      return [String(query.tmdbid), mediaType, query.season ?? null, query.ep ?? null];
    return [
      {
        kind: query.kind,
        ids: { tmdb: query.tmdbid, ...(query.imdbid ? { imdb: query.imdbid } : {}) },
        season: query.season,
        episode: query.ep,
        absoluteEpisode: query.absoluteEpisode,
        titles: query.titles,
        settings,
      },
    ];
  }
  private async run(
    query: ProviderQuery,
    signal: AbortSignal,
    http: HttpClient,
    blocked?: Set<string>
  ) {
    const { code, digest } = this.code();
    const settings = this.config.values;
    const context = { store: this.store, id: this.id, http, blocked, digest, config: this.config };
    const result = await execute(
      { code, settings, args: this.args(query, settings), test: false },
      signal,
      (request, stop) => fetchForScript(context, request, stop)
    ).catch(error => {
      // A guest may include authenticated response bodies in its errors or logs.
      if (this.config.connection && error instanceof ScriptFailed)
        throw new ScriptFailed('Authenticated script failed', []);
      throw error;
    });
    checkGrant(context);
    return this.config.connection ? { streams: result.streams, logs: [] } : result;
  }
  /**
   * Loads the bundle offline. An enabled provider also runs one sample title live and reports the
   * hosts it needed but are not approved, which is how an admin finds the list to approve.
   */
  async test({
    signal,
    http,
    isProtected,
  }: {
    signal: AbortSignal;
    http: HttpClient;
    isProtected?: (signal: AbortSignal) => Promise<boolean>;
  }) {
    const { code, digest } = this.code();
    await execute(
      { code, settings: this.config.values, args: [], test: true },
      signal,
      async () => {
        throw Error('Network disabled during script validation');
      }
    );
    const loaded = 'Loaded getStreams. SHA-256 ' + digest;
    if (!this.store.provider(this.id)?.enabled || !this.config.hosts.length)
      return { success: true, message: loaded + '. Enable it to run a live sample.' };
    // Checked here, at the live request: the provider can be enabled while the offline run goes.
    if (isProtected && !(await isProtected(signal)))
      return { success: false, message: 'Live script tests require a protected connection' };
    const query: ProviderQuery = this.caps.movie.length
      ? { kind: 'movie', tmdbid: 603 }
      : { kind: 'tv', tmdbid: 1399, season: 1, ep: 1 };
    const blocked = new Set<string>();
    const dropped = new Set<string>();
    const hostList = (set: Set<string>) => [...set].slice(0, 12).join(', ');
    let found: unknown[] = [];
    let logs: string[] = [];
    let failure: string | null = null;
    try {
      ({ streams: found, logs } = await this.run(query, signal, http, blocked));
    } catch (error) {
      if (!(error instanceof ScriptFailed)) throw error;
      failure = error.message;
      logs = error.logs;
    }
    const kept = found
      .slice(0, 100)
      .flatMap(item => normalize(item, this.config.hosts, query, dropped));
    const parts = [
      loaded,
      failure
        ? `Sample failed: ${failure}`
        : `Sample ${query.kind === 'movie' ? 'movie' : 'episode'} (TMDB ${query.tmdbid}): ${found.length} streams, ${kept.length} usable`,
      blocked.size ? `Requested unapproved hosts: ${hostList(blocked)}` : '',
      dropped.size ? `Streams on unapproved hosts: ${hostList(dropped)}` : '',
      logs.length ? 'Last log: ' + logs.slice(-3).join(' | ').slice(0, 300) : '',
    ];
    return { success: !failure && kept.length > 0, message: parts.filter(Boolean).join('. ') };
  }
  async search(query: ProviderQuery, { signal, http }: { signal: AbortSignal; http: HttpClient }) {
    if (!query.tmdbid || !this.config.hosts.length)
      throw Error('Script needs a TMDB ID and approved hosts');
    const { streams } = await this.run(query, signal, http);
    return {
      hasMore: false,
      results: streams.slice(0, 100).flatMap(item => normalize(item, this.config.hosts, query)),
    };
  }
}
