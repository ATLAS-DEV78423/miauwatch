import type { ProviderSetting } from '@miauwatch/service-contracts';
import { z } from 'zod';

import type { HttpClient } from '../../http/http-client';
import {
  formerHttpFilename,
  httpFilename,
  httpLink,
  isUsableSubtitle,
} from '../../normalize/http-link';
import { magnetFromParams, normalizeHash } from '../../normalize/magnet';
import { parseSize } from '../cardigann/filters';
import type {
  Param,
  Provider,
  ProviderCaps,
  ProviderPage,
  ProviderQuery,
  RawResult,
} from '../types';

const ADDON_LANGUAGES = new Map([
  ['community.ilcorsaroviola.ita', ['it']],
  ['com.keopps.peerflix', ['es', 'en']],
]);
const LANGUAGE_HINTS = [
  { code: 'it', suffix: 'ita', content: /\bitalian (?:torrents|streams|movies|content)\b/i },
  { code: 'fr', suffix: 'fra', content: /\bfrench (?:torrents|streams|movies|content)\b/i },
  { code: 'es', suffix: 'spa', content: /\bspanish (?:torrents|streams|movies|content)\b/i },
  { code: 'de', suffix: 'deu', content: /\bgerman (?:torrents|streams|movies|content)\b/i },
  { code: 'en', suffix: 'eng', content: /\benglish (?:torrents|streams|movies|content)\b/i },
];

const MANIFEST_TTL_MS = 24 * 3600_000;
const FAILED_MANIFEST_TTL_MS = 5 * 60_000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_STREAMS_BYTES = 4 * 1024 * 1024;
const MOVIE: Param[] = ['imdbid'];
// `idEp`: the number IMDb gives a special, when it is not TMDB's.
const SERIES: Param[] = ['imdbid', 'season', 'ep', 'idEp'];
/** What an addon is assumed to offer until its manifest has been read: Torrentio's shape. */
const DEFAULT_CAPS: ProviderCaps = { movie: MOVIE, tv: SERIES, anime: [] };

export const stremioSettings: ProviderSetting[] = [
  // The addon's own configuration (providers, filters, debrid keys) is part of the URL.
  { name: 'manifestUrl', type: 'password', label: 'Addon URL (manifest.json)' },
];

const resource = z.union([
  z.string(),
  z.object({
    name: z.string(),
    types: z.array(z.string()).optional(),
    idPrefixes: z.array(z.string()).optional(),
  }),
]);
const manifestSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  version: z.string().max(50).optional(),
  description: z.string().max(2000).optional(),
  types: z.array(z.string()).default([]),
  resources: z.array(resource).default([]),
  idPrefixes: z.array(z.string()).optional(),
  behaviorHints: z
    .object({
      configurable: z.boolean().optional(),
      configurationRequired: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
});
export type StremioManifest = z.infer<typeof manifestSchema>;

const streamSchema = z
  .object({
    name: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    infoHash: z.string().optional(),
    url: z.string().optional(),
    fileIdx: z.number().optional(),
    sources: z.array(z.string()).optional(),
    // Standard Stremio subtitles (`{id, url, lang}`): read only for http streams, below.
    // `unknown` on purpose: a malformed subtitle must drop alone downstream, never this stream.
    subtitles: z.unknown().optional(),
    behaviorHints: z
      .object({ filename: z.string().optional(), videoSize: z.number().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();
const streamsSchema = z.object({ streams: z.array(z.unknown()).default([]) });

/** `stremio://host/…` (the install link addons show) and a bare base URL both mean the manifest. */
export function normalizeManifestUrl(input: string): URL {
  const url = new URL(input.trim().replace(/^stremio:\/\//i, 'https://'));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('The addon URL must be http(s) without credentials');
  if (!/\/manifest\.json$/i.test(url.pathname))
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/manifest.json`;
  url.hash = '';
  return url;
}

/** Where an addon answers `/stream/…`: the manifest's folder, keeping any query it carries. */
export function addonResource(manifest: URL, path: string): string {
  const url = new URL(manifest.href);
  url.pathname = `${url.pathname.replace(/\/manifest\.json$/i, '')}/${path}`;
  return url.href;
}

/**
 * How an addon's requests are guarded: its destination (and every redirect) must be a public
 * address, pinned for the connection, unless the admin listed the addon's host as trusted.
 */
export function addonGuard(url: URL, trustedHosts: string[]) {
  const trusted = trustedHosts.includes(url.host) || trustedHosts.includes(url.hostname);
  return { blockInternal: true, allowHosts: trusted ? [url.host] : [] };
}

/**
 * Whether an id prefix can match the ids Stremio asks streams for: `tt`, a narrower one such as
 * `tt123`, and for series one reaching into the episode (`tt0944947:1:`).
 */
const imdbPrefix = (prefix: string, type: 'movie' | 'series' | 'anime') =>
  'tt'.startsWith(prefix) ||
  (type === 'movie' ? /^tt\d*$/ : /^tt(?:\d+(?::\d*){0,2}|\d*)$/).test(prefix);

/**
 * Whether the addon answers stream requests of a type for IMDb ids (`tt…`): for some of them, or
 * for `id` when given.
 */
export function streamsFor(
  manifest: StremioManifest,
  type: 'movie' | 'series' | 'anime',
  id?: string | ((prefix: string) => boolean)
): boolean {
  return manifest.resources.some(entry => {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (name !== 'stream') return false;
    // As Stremio reads it: the short form inherits the manifest's prefixes; an object resource
    // without its own prefixes takes every id.
    const types = (typeof entry === 'string' ? undefined : entry.types) ?? manifest.types;
    const prefixes = typeof entry === 'string' ? manifest.idPrefixes : entry.idPrefixes;
    return (
      types.includes(type) &&
      (!prefixes?.length ||
        prefixes.some(p =>
          id === undefined
            ? imdbPrefix(p, type)
            : typeof id === 'function'
              ? id(p)
              : id.startsWith(p)
        ))
    );
  });
}

/** Whether the addon answers anime stream requests by Kitsu id (`kitsu:<id>:<episode>`). */
export function streamsKitsu(manifest: StremioManifest): boolean {
  // A prefix of "kitsu:" itself, or one naming some Kitsu ids ("kitsu:86").
  return streamsFor(
    manifest,
    'anime',
    prefix => 'kitsu:'.startsWith(prefix) || /^kitsu:\d*$/.test(prefix)
  );
}

export function capsOf(manifest: StremioManifest): ProviderCaps {
  // An addon of Kitsu ids alone serves anime movies and series by them, numbered its own way.
  const kitsu = streamsKitsu(manifest);
  const byKitsu = (imdb: boolean, own: Param[]): Param[] =>
    imdb
      ? [...own, ...(kitsu ? (['kitsuId'] as Param[]) : [])]
      : kitsu
        ? ['kitsuId', ...own.filter(p => p !== 'imdbid')]
        : [];
  return {
    movie: byKitsu(streamsFor(manifest, 'movie'), MOVIE),
    tv: byKitsu(streamsFor(manifest, 'series'), SERIES),
    anime: [],
  };
}

/** Why an addon cannot be searched as installed, or null when it can. */
export function unusableReason(manifest: StremioManifest): string | null {
  if (manifest.behaviorHints?.configurationRequired)
    return 'This addon must be configured first: add the link it gives after configuring it';
  const caps = capsOf(manifest);
  if (!caps.movie.length && !caps.tv.length)
    return 'This addon does not offer streams for movies or series by IMDb or Kitsu id';
  return null;
}

export function parseManifest(body: unknown): StremioManifest {
  const parsed = manifestSchema.safeParse(body);
  if (!parsed.success) throw new Error('This is not a Stremio addon manifest');
  return parsed.data;
}

// Addons describe a stream in free text, a line per fact, marked with emoji:
// Torrentio "Release.Name\nfile.mkv\n👤 12 💾 1.4 GB ⚙️ Site", MediaFusion "📂 Release.Name", ...
const FACTS = /👤|💾|⚙️|🔗|🌐|📹|🔊|🔍|🔎|⬇️|⬆️|🧲/u;
const LEADING_SYMBOLS = /^[^\p{L}\p{N}[(]+/u;

/**
 * The release-name word for the language each country's flag stands for: addons mark a stream's
 * audio with flags (`🗣️ 🇮🇹`, `🇬🇧 / 🇮🇹`), which the language estimate reads only as words.
 */
const FLAG_LANGUAGES: Record<string, string> = {
  GB: 'ENG',
  US: 'ENG',
  IT: 'ITA',
  FR: 'FRENCH',
  DE: 'GERMAN',
  AT: 'GERMAN',
  ES: 'SPANISH',
  MX: 'LATINO',
  AR: 'LATINO',
  PT: 'PORTUGUESE',
  BR: 'PORTUGUESE',
  JP: 'JAPANESE',
  KR: 'KOREAN',
  CN: 'CHINESE',
  TW: 'CHINESE',
  RU: 'RUSSIAN',
  UA: 'UKRAINIAN',
  PL: 'POLISH',
  NL: 'DUTCH',
  SE: 'SWEDISH',
  DK: 'DANISH',
  NO: 'NORWEGIAN',
  FI: 'FINNISH',
  CZ: 'CZECH',
  SK: 'SLOVAK',
  HU: 'HUNGARIAN',
  RO: 'ROMANIAN',
  TR: 'TURKISH',
  GR: 'GREEK',
  IL: 'HEBREW',
  SA: 'ARABIC',
  TH: 'THAI',
  VN: 'VIETNAMESE',
  IN: 'HINDI',
  LT: 'LITHUANIAN',
};
const FLAG = /([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/gu;
// A subtitle label ("Subs:", "Subtitles", "Sub ITA", "Sottotitoli"), not a title that merely
// contains the letters ("The Substance").
const SUBTITLES_LINE = /\b(?:subs?|subtitles?|subbed|sottotitoli|vostfr)\b/i;

/** The languages a stream's flags name, as release-name words; a subtitle line's flags aren't. */
export function flaggedLanguages(text: string): string[] {
  const words: string[] = [];
  for (const line of text.split('\n')) {
    if (SUBTITLES_LINE.test(line)) continue;
    for (const [, first, second] of line.matchAll(FLAG)) {
      const country = [first!, second!]
        .map(letter => String.fromCharCode(letter.codePointAt(0)! - 0x1f1e6 + 65))
        .join('');
      const word = FLAG_LANGUAGES[country];
      if (word && !words.includes(word)) words.push(word);
    }
  }
  return words;
}

/** The release name with the languages its stream's flags name and it doesn't. */
function withLanguages(title: string, words: string[]): string {
  const missing = words.filter(word => !new RegExp(`\\b${word}\\b`, 'i').test(title));
  return missing.length ? `${title} ${missing.join(' ')}` : title;
}

/** Words for a language as addons write them on a stream, by the release-name word for it. */
const LANGUAGE_WORDS: ReadonlyArray<[word: string, written: RegExp]> = [
  ['ENG', /\beng(?:lish)?\b/i],
  ['HINDI', /\bhin(?:di)?\b/i],
  ['ITA', /\bita(?:lian)?\b/i],
  ['FRENCH', /\b(?:fre|fra|french)\b/i],
  ['GERMAN', /\b(?:ger|deu|german)\b/i],
  ['SPANISH', /\b(?:spa|spanish)\b/i],
  ['PORTUGUESE', /\b(?:por|portuguese)\b/i],
  ['JAPANESE', /\b(?:jpn|japanese)\b/i],
  ['KOREAN', /\b(?:kor|korean)\b/i],
  ['CHINESE', /\b(?:chi|chinese|mandarin)\b/i],
  ['RUSSIAN', /\b(?:rus|russian)\b/i],
  ['TAMIL', /\b(?:tam|tamil)\b/i],
  ['TELUGU', /\b(?:tel|telugu)\b/i],
];

const LABEL_FACTS = /👤|💾|⚙️|🔗|🌐/u;

/**
 * A line without the bracketed facts before its release name: "[PixelDrain] [💾 2.7GB]
 * The.Departed…". Brackets after the last fact are the name's own. Each group is matched whole
 * before it is looked into: one pattern for all of it takes quadratic time on an unclosed one.
 */
function withoutLabels(line: string): string {
  const group = /\s*\[([^\]]*)\]/uy;
  let end = 0;
  for (let match = group.exec(line); match; match = group.exec(line))
    if (LABEL_FACTS.test(match[1]!)) end = group.lastIndex;
  return end ? line.slice(end).trimStart() : line;
}

/**
 * The languages a direct link's other lines name: those below a labelled release name (which
 * the addon cuts short, often in the middle of its languages) and those after a 🔊.
 */
function writtenLanguages(text: string): string[] {
  const lines = text.split('\n');
  const labelled = lines.findIndex(line => withoutLabels(line) !== line);
  const said = lines
    .map((line, index) =>
      SUBTITLES_LINE.test(line)
        ? ''
        : labelled >= 0 && index > labelled
          ? line
          : (line.split('🔊')[1] ?? '')
    )
    .join('\n');
  return LANGUAGE_WORDS.filter(([, written]) => written.test(said)).map(([word]) => word);
}

/** The release name with the languages written beside it that it doesn't name in any spelling. */
function withWritten(title: string, text: string): string {
  const missing = writtenLanguages(text).filter(
    word => !LANGUAGE_WORDS.find(([known]) => known === word)![1].test(title)
  );
  return missing.length ? `${title} ${missing.join(' ')}` : title;
}

/**
 * The release a stream comes from: its first line of plain text, else its file name. `labelled` also
 * takes what follows the facts bracketed before a name.
 */
function releaseName(text: string, labelled: boolean, filename?: string, name?: string): string {
  for (const whole of text.split('\n')) {
    const line = labelled ? withoutLabels(whole) : whole;
    const clean = line.replace(LEADING_SYMBOLS, '').trim();
    if (clean && !FACTS.test(line)) return clean;
  }
  return filename?.trim() || name?.replace(/\s+/g, ' ').trim() || '';
}

/** The episode a series request asked the addon for (the URL always names one). */
export interface StreamEpisode {
  season: number;
  ep: number;
}

const EPISODE_IN_NAME = /s\d{1,2}[ ._-]*e\d{1,3}/i;

/**
 * One Stremio stream as a search result; streams that are not torrents give none. Every stream an
 * addon returns for an episode holds that episode, so results carry the numbering asked for.
 */
export function streamToResult(
  raw: unknown,
  imdbid: string,
  kind: 'movie' | 'tv',
  asked?: StreamEpisode
): RawResult | null {
  const parsed = streamSchema.safeParse(raw);
  if (!parsed.success) return null;
  const stream = parsed.data;
  const hash = normalizeHash(stream.infoHash ?? '');
  const text = stream.description ?? stream.title ?? '';
  const filename = stream.behaviorHints?.filename;
  // Only direct links are read past their labels: torrents keep the names they always had
  const named = releaseName(text, !hash, filename, stream.name);
  if (!named) return null;
  const title = withLanguages(named, flaggedLanguages(`${stream.name ?? ''}\n${text}`));
  const seeders = /👤\s*(\d+)/u.exec(text)?.[1];
  const size = /💾\s*([\d.,]+\s*[KMGTP]i?B)/iu.exec(text)?.[1];
  if (!hash)
    return stream.url
      ? urlStreamToResult(
          stream,
          withWritten(title, text),
          named,
          releaseName(text, false, filename, stream.name),
          imdbid,
          kind,
          asked
        )
      : null;
  const trackers = (stream.sources ?? [])
    .filter(source => source.startsWith('tracker:'))
    .map(source => source.slice('tracker:'.length));
  // Against the name before the flags' languages were added: a stream named by its own file is no
  // pack because its title gained "ITA".
  const files = filename && filename !== named ? [filename] : undefined;
  const params = new URLSearchParams();
  for (const tracker of trackers) params.append('tr', tracker);
  return {
    title,
    hash,
    magnet: magnetFromParams(`urn:btih:${hash}`, params),
    // The torrent's size when the addon states it; the file's otherwise.
    size: (size ? parseSize(size) : null) ?? stream.behaviorHints?.videoSize,
    seeders: seeders === undefined ? undefined : Number(seeders),
    imdbid,
    category: kind === 'movie' ? 'Movies' : 'TV',
    files,
    ...(kind === 'tv' && asked ? numbering(title, files, asked) : {}),
    // The addon's pick within the torrent: what names a pack's episode when file names do not.
    ...(kind === 'tv' &&
    asked &&
    stream.fileIdx !== undefined &&
    Number.isInteger(stream.fileIdx) &&
    stream.fileIdx >= 0
      ? { streamFile: { season: asked.season, episode: asked.ep, index: stream.fileIdx } }
      : {}),
  };
}

const LANGUAGE_ID = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/**
 * A standard subtitle as an `httpLink` extra, or null when it carries no usable URL. Every field
 * is read defensively: wrong-typed values drop (the schema leaves subtitles `unknown`).
 * Language is the first trimmed, BCP47-shaped candidate of `language`, `lang`, then `id`.
 */
function standardSubtitle(entry: unknown): Record<string, unknown> | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const track = entry as Record<string, unknown>;
  if (typeof track.url !== 'string') return null;
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const language = [track.language, track.lang, track.id].map(text).find(v => LANGUAGE_ID.test(v));
  const headers =
    track.headers && typeof track.headers === 'object' && !Array.isArray(track.headers)
      ? track.headers
      : undefined;
  const id = typeof track.id === 'string' && track.id ? track.id : undefined;
  const label = typeof track.label === 'string' && track.label ? track.label : undefined;
  const format = typeof track.format === 'string' && track.format ? track.format : undefined;
  return {
    ...(id ? { id } : {}),
    ...(language ? { language } : {}),
    ...(label ? { label } : {}),
    ...(format ? { format } : {}),
    url: track.url,
    ...(headers ? { headers } : {}),
  };
}

/** The dedupe key `httpLink` will see: the normalized href, or the raw string when unparsable. */
function urlKey(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/**
 * Extension tracks first, then standard ones, deduped by normalized URL (first wins, so the
 * extension wins a shared URL). Only tracks `httpLink` would keep (http(s) URL, vtt/srt format)
 * reserve a URL, so an unusable entry never shadows a usable one at the same URL.
 */
function mergeSubtitles(standard: unknown, extension: unknown): unknown[] {
  const merged: unknown[] = [];
  const seen = new Set<string>();
  const add = (track: unknown) => {
    if (!isUsableSubtitle(track)) return;
    const key = urlKey((track as { url: string }).url);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(track);
  };
  if (Array.isArray(extension)) for (const track of extension) add(track);
  if (Array.isArray(standard))
    for (const track of standard) {
      const mapped = standardSubtitle(track);
      if (mapped) add(mapped);
    }
  return merged;
}

/**
 * File hosts' pages with a download button, which some addons list among their links for a
 * browser to open: never a video.
 */
const DOWNLOAD_PAGE =
  /^https?:\/\/(?:[\w-]+\.)*hub(?:cloud|drive)\.[a-z]+\/(?:drive|video|file)\//i;

/**
 * A stream served over http (a debrid link, a file host): its file is the one the addon names, of
 * the size it states, fetched with the headers it asks the player to send.
 */
function urlStreamToResult(
  stream: z.infer<typeof streamSchema>,
  title: string,
  /** The release name without the flags' languages: the file is named, and so keyed, by it. */
  named: string,
  /** What `named` was while a line with bracketed facts was passed over. */
  formerly: string,
  imdbid: string,
  kind: 'movie' | 'tv',
  asked?: StreamEpisode
): RawResult | null {
  const hints = stream.behaviorHints ?? {};
  const { proxyHeaders, miauwatch } = hints as {
    proxyHeaders?: { request?: unknown };
    miauwatch?: unknown;
  };
  // `behaviorHints.miauwatch`: what only this server reads (other clients ignore it): `format`,
  // `mirrors`, `stripPrefixUntilTsSync`, `subtitles`, `skip`. Standard subtitles merge with the
  // extension's (extension wins on a shared URL); `httpLink` sanitizes both.
  const ext =
    miauwatch && typeof miauwatch === 'object' && !Array.isArray(miauwatch)
      ? (miauwatch as Record<string, unknown>)
      : {};
  const link = httpLink(stream.url, proxyHeaders?.request, {
    ...ext,
    subtitles: mergeSubtitles(stream.subtitles, ext.subtitles),
  });
  if (!link || DOWNLOAD_PAGE.test(link.url)) return null;
  // A playlist's own name (`index.m3u8`) says nothing: an HLS file is named for its release.
  // The URL's last segment only when it names a file: `/resolve/<token>` or `/stream` don't.
  const segment = link.format === 'hls' ? '' : lastSegment(link.url);
  const nameOr = (release: string) =>
    hints.filename?.trim() || (/\.[a-z0-9]{2,4}$/i.test(segment) ? segment : release);
  const files = [httpFilename(nameOr(named), link)];
  const formerFile = formerHttpFilename(nameOr(formerly), link);
  return {
    title,
    link,
    size: hints.videoSize,
    imdbid,
    category: kind === 'movie' ? 'Movies' : 'TV',
    files,
    ...(formerFile !== files[0] ? { formerFile } : {}),
    // One file, the episode asked for, unless its name says otherwise.
    ...(kind === 'tv' && asked ? numbering(title, undefined, asked, hints.filename) : {}),
  };
}

function lastSegment(url: string): string {
  const segment = new URL(url).pathname.split('/').pop() ?? '';
  try {
    return decodeURIComponent(segment).trim();
  } catch {
    return segment;
  }
}

function numbering(
  title: string,
  files: string[] | undefined,
  asked: StreamEpisode,
  filename?: string
): Pick<RawResult, 'season' | 'episode' | 'batch'> {
  // A file the addon names for an episode is that episode, whatever the release title says.
  const named = filename?.match(/s(\d{1,2})[ ._-]*e(\d{1,3})/i);
  if (named) return { season: Number(named[1]), episode: Number(named[2]) };
  // Named for an episode: its own numbering decides, so a mismatch is still caught.
  if (EPISODE_IN_NAME.test(title)) return {};
  // A release holding a differently named file is a pack; the backend matches the episode to
  // one of its files before using it.
  if (files) return { season: asked.season, batch: true };
  // Nothing says it holds more than the episode asked for.
  return { season: asked.season, episode: asked.ep };
}

export class StremioProvider implements Provider {
  readonly kind = 'stremio' as const;
  readonly transports: Provider['transports'] = ['torrent', 'http'];
  // Public addons are shared services that block abusive addresses: stay well under their limits.
  readonly rate: Provider['rate'] = { perMinute: 20, minIntervalMs: 2000, dailyBudget: null };
  readonly requiresFlareSolverr = false;
  readonly maxPages = 1;
  readonly settingsSchema = stremioSettings;
  readonly hosts: string[];
  private readonly url: URL;
  /** Shared by every copy the registry makes, so the manifest is fetched once per day. */
  private readonly state: { manifest: StremioManifest | null; until: number } = {
    manifest: null,
    until: 0,
  };

  constructor(
    readonly id: string,
    readonly name: string,
    manifestUrl: string,
    private readonly now: () => number = Date.now,
    /** Hosts the admin trusts on the LAN (`SOURCES_TRUSTED_HOSTS`). */
    private readonly trustedHosts: () => string[] = () => []
  ) {
    this.url = normalizeManifestUrl(manifestUrl);
    this.hosts = [this.url.host];
  }

  private get guard() {
    return addonGuard(this.url, this.trustedHosts());
  }

  rememberManifest(manifest: StremioManifest) {
    this.state.manifest = manifest;
    this.state.until = this.now() + MANIFEST_TTL_MS;
  }

  languages(): string[] {
    const manifest = this.state.manifest;
    if (!manifest) return [];
    const id = manifest.id.toLowerCase();
    const known = ADDON_LANGUAGES.get(id);
    if (known) return known;
    const suffix = LANGUAGE_HINTS.find(hint => id.endsWith('.' + hint.suffix));
    if (suffix) return [suffix.code];
    return LANGUAGE_HINTS.filter(hint => hint.content.test(manifest.description ?? '')).map(
      hint => hint.code
    );
  }

  get caps(): ProviderCaps {
    return this.state.manifest ? capsOf(this.state.manifest) : DEFAULT_CAPS;
  }

  /** The manifest's first sentence: addons often follow it with long lists of what they search. */
  get description(): string | undefined {
    const text = this.state.manifest?.description?.split('\n')[0]?.trim();
    return text?.match(/^.{1,200}?[.!?](?=\s|$)/u)?.[0] ?? (text?.slice(0, 200) || undefined);
  }

  private async manifest(ctx: { signal: AbortSignal; http: HttpClient }): Promise<StremioManifest> {
    const response = await ctx.http.request(this.url.href, {
      signal: ctx.signal,
      maxBytes: MAX_MANIFEST_BYTES,
      ...this.guard,
    });
    if (!response.ok) throw new Error(`Addon HTTP ${response.status}`);
    return parseManifest(await response.json());
  }

  /** Reads the manifest when stale; on failure keeps what is known for a few minutes. */
  async prepare(ctx: { signal: AbortSignal; http: HttpClient }): Promise<void> {
    if (this.state.until > this.now()) return;
    try {
      this.rememberManifest(await this.manifest(ctx));
    } catch {
      ctx.signal.throwIfAborted();
      this.state.until = this.now() + FAILED_MANIFEST_TTL_MS;
    }
  }

  async search(
    query: ProviderQuery,
    ctx: { signal: AbortSignal; http: HttpClient }
  ): Promise<ProviderPage> {
    if ((!query.imdbid && !query.kitsuId) || query.kind === 'anime')
      return { results: [], hasMore: false };
    const imdbid = query.imdbid ? `tt${query.imdbid.replace(/^tt/, '')}` : '';
    // Addons answer for one episode; packs holding it are among the results. Without an
    // episode (a season-pack search) the season's first episode finds the packs.
    // An addon serving only some IMDb ids (`tt123…`) is not asked about the others.
    // The id checked is the one requested: for series, the episode's (`tt…:season:episode`).
    // A Kitsu entry is asked as anime (`kitsu:<id>:<episode>`, a movie as `kitsu:<id>`); its
    // results carry the numbering the request used, like the IMDb ones.
    const type = query.kitsuId ? 'anime' : query.kind === 'movie' ? 'movie' : 'series';
    const id = query.kitsuId
      ? `kitsu:${query.kitsuId}${query.idEp === undefined ? '' : `:${query.idEp}`}`
      : type === 'movie'
        ? imdbid
        : `${imdbid}:${query.season ?? 1}:${query.idEp ?? query.ep ?? 1}`;
    if (this.state.manifest && !streamsFor(this.state.manifest, type, id))
      return { results: [], hasMore: false };
    const path = `${type}/${id}`;
    const response = await ctx.http.request(addonResource(this.url, `stream/${path}.json`), {
      signal: ctx.signal,
      maxBytes: MAX_STREAMS_BYTES,
      ...this.guard,
    });
    if (!response.ok) throw new Error(`Addon HTTP ${response.status}`);
    const parsed = streamsSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error('The addon returned an unreadable stream list');
    return {
      results: parsed.data.streams.flatMap(
        stream =>
          (query.kind === 'movie'
            ? streamToResult(stream, imdbid, 'movie')
            : streamToResult(
                stream,
                imdbid,
                'tv',
                query.season === undefined ? undefined : { season: query.season, ep: query.ep ?? 1 }
              )) ?? []
      ),
      hasMore: false,
    };
  }

  async test(ctx: { signal: AbortSignal; http: HttpClient }) {
    try {
      const manifest = await this.manifest(ctx);
      const unusable = unusableReason(manifest);
      if (unusable) return { success: false, message: unusable };
      return { success: true, message: `Connected to ${manifest.name}` };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message.slice(0, 300) : 'Test failed',
      };
    }
  }
}
