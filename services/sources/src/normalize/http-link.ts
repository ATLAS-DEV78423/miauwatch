import { createHash } from 'node:crypto';

import type { HttpLink, HttpSubtitle, SkipWindow } from '@miauwatch/service-contracts';

/** Headers a provider may not set: the engine owns the connection, ranges and encoding. */
const RESERVED = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'range',
  'if-range',
  'accept-encoding',
  'te',
  'upgrade',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]{1,64}$/;
const MAX_HEADERS = 20;
const MAX_HEADER_VALUE = 4096;
const MAX_URL = 8192;
// Per-field caps alone multiply past the sealed httpRef cap (32000), so the totals a link may
// carry are budgeted too: url (8192) + headers (8000) + mirrors (4000) stays well under it.
const MAX_HEADER_BYTES = 8000;

// An inline playlist names `url` among its own URIs, so the two share the budget a url alone
// had at its JSON-escaped worst: the sealed media term stays the same size.
const MAX_INLINE_PLAYLIST_TERM = 16384;
/** A `data:` URL carrying a playlist, before decoding. */
export const MAX_DATA_URL = 32768;

const MAX_MIRRORS = 10;
const MAX_MIRROR_BYTES = 512;
const MAX_MIRRORS_BYTES = 4000;
const MAX_SUBTITLES = 10;
const MAX_INTRO_SECONDS = 600;
const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const MAX_TEXT = 128;

/**
 * A provider's direct link, checked: an http(s) URL without credentials, and headers that are
 * plain strings the engine may send (lowercased names; reserved and malformed ones dropped).
 * Whether the host is public is checked when the link is fetched, on every redirect.
 *
 * `extras` may say the link is an HLS playlist (`format`), and give its `mirrors`,
 * `stripPrefixUntilTsSync`, sanitized `subtitles` and `skip` windows; a URL ending in
 * `.m3u8` is HLS unless it says otherwise. Bad subtitles/skip drop individually.
 *
 * `extras.playlist` is an inline HLS master playlist (see `inlineHlsLink`): kept only when it is
 * a master whose URIs are all absolute http(s), `url` is one of them, and the two fit their
 * budget; otherwise the whole link is refused. A link with one is always HLS.
 */
export function httpLink(url: unknown, headers?: unknown, extras?: unknown): HttpLink | null {
  const parsed = httpUrl(url);
  if (!parsed) return null;
  const clean = cleanHeaders(headers);
  const given = (extras && typeof extras === 'object' ? extras : {}) as Record<string, unknown>;
  let playlist: string | undefined;
  if (given.playlist !== undefined) {
    if (typeof given.playlist !== 'string') return null;
    const uris = playlistUris(given.playlist);
    if (!uris?.some(uri => uri.href === parsed.href)) return null;
    const cost =
      Buffer.byteLength(JSON.stringify(given.playlist)) +
      Buffer.byteLength(JSON.stringify(parsed.href));
    if (cost > MAX_INLINE_PLAYLIST_TERM) return null;
    playlist = given.playlist;
  }
  const format = playlist
    ? 'hls'
    : given.format === 'hls' || given.format === 'file'
      ? given.format
      : /\.m3u8$/i.test(parsed.pathname)
        ? 'hls'
        : 'file';
  // Parsed before the file early return, so file links keep subtitles/skip too.
  const subtitles = cleanSubtitles(given.subtitles);
  const skip = cleanSkip(given.skip);
  const extra = {
    ...(subtitles ? { subtitles } : {}),
    ...(skip ? { skip } : {}),
  };
  if (format !== 'hls') {
    // Kept when it overrides the extension, or resolving the sealed link again would infer HLS.
    const explicit = /\.m3u8$/i.test(parsed.pathname) ? { format: 'file' as const } : {};
    return { url: parsed.href, headers: clean, ...explicit, ...extra };
  }
  const mirrors: string[] = [];
  let mirrorBytes = 0;
  for (const mirror of (Array.isArray(given.mirrors) ? given.mirrors : []).map(httpUrl)) {
    if (!mirror || mirror.origin === parsed.origin || mirrors.includes(mirror.origin)) continue;
    // Per-origin cap is raw; the cumulative budget is charged as sealed (JSON-escaped), like headers.
    if (Buffer.byteLength(mirror.origin) > MAX_MIRROR_BYTES) continue;
    const cost = Buffer.byteLength(JSON.stringify(mirror.origin));
    if (mirrorBytes + cost > MAX_MIRRORS_BYTES) continue;
    mirrorBytes += cost;
    mirrors.push(mirror.origin);
    if (mirrors.length >= MAX_MIRRORS) break;
  }
  return {
    url: parsed.href,
    headers: clean,
    format,
    ...(playlist ? { playlist } : {}),
    ...(mirrors.length ? { mirrors } : {}),
    ...(given.stripPrefixUntilTsSync === true ? { stripPrefixUntilTsSync: true } : {}),
    ...extra,
  };
}

/**
 * A provider's `data:` HLS master playlist (base64 or percent-encoded) as a link: the playlist
 * travels in `playlist`, and `url` is its first variant, which the link's host, credentials and
 * identity go by. Null when it is not a bounded master with only absolute http(s) URIs.
 */
export function inlineHlsLink(
  dataUrl: string,
  headers?: unknown,
  extras?: Record<string, unknown>
): HttpLink | null {
  const text = dataPlaylist(dataUrl);
  const variant = text === null ? undefined : masterVariants(text)[0];
  if (!variant) return null;
  return httpLink(variant, headers, { ...extras, format: 'hls', playlist: text });
}

/** The text of a `data:` URL holding an M3U playlist, its lines ended by `\n`, or null. */
export function dataPlaylist(dataUrl: string): string | null {
  if (dataUrl.length > MAX_DATA_URL) return null;
  const match = /^data:([^,]*),(.*)$/is.exec(dataUrl);
  if (!match) return null;
  const meta = match[1]!.split(';').map(part => part.trim().toLowerCase());
  const type = meta[0]!;
  if (type && !/mpegurl$/.test(type) && type !== 'text/plain') return null;
  let text: string;
  try {
    if (meta.slice(1).includes('base64')) {
      const payload = match[2]!.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(payload)) return null;
      text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(payload, 'base64'));
    } else text = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  // Some scrapers end lines with a lone carriage return, which players take for a line end too
  text = text.replace(/\r\n?/g, '\n');
  return text.replace(/^\uFEFF/, '').startsWith('#EXTM3U') ? text : null;
}

const playlistLines = (text: string) =>
  text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(line => line.trim());

/** A master playlist's variant URIs, in order, as written. */
function masterVariants(text: string): string[] {
  const lines = playlistLines(text);
  const variants: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const uri = lines.slice(index + 1).find(next => next && !next.startsWith('#'));
    if (uri && !variants.includes(uri)) variants.push(uri);
  }
  return variants;
}

/**
 * Every URI an inline master playlist names (its variants, and the `URI` of any tag: renditions,
 * I-frame streams, session data), each absolute http(s) without credentials. Null when it is not
 * a master playlist, names none, or any URI is relative or another scheme: there is no base to
 * resolve it against.
 */
export function playlistUris(text: string): URL[] | null {
  const lines = playlistLines(text);
  if (lines[0] !== '#EXTM3U' || !lines.some(line => line.startsWith('#EXT-X-STREAM-INF')))
    return null;
  const written: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    if (!line.startsWith('#')) written.push(line);
    else for (const [, uri] of line.matchAll(/(?:^|[:,])URI="([^"]*)"/g)) written.push(uri!);
  }
  const uris: URL[] = [];
  for (const raw of written) {
    const url = /^https?:\/\//i.test(raw) ? httpUrl(raw) : null;
    if (!url) return null;
    if (!uris.some(known => known.href === url.href)) uris.push(url);
  }
  return uris.length ? uris : null;
}

/** Headers the engine may send: lowercased plain strings; reserved/malformed dropped. */
function cleanHeaders(headers: unknown): Record<string, string> {
  const clean: Record<string, string> = {};
  let headerBytes = 0;
  if (headers && typeof headers === 'object')
    for (const [rawName, value] of Object.entries(headers)) {
      const name = rawName.toLowerCase();
      if (Object.keys(clean).length >= MAX_HEADERS) break;
      if (!HEADER_NAME.test(name) || RESERVED.has(name) || typeof value !== 'string') continue;
      // A fetch header value is a ByteString: tab, printable Latin-1, no other controls.
      if (value.length > MAX_HEADER_VALUE || /[^\t\x20-\x7e\x80-\xff]/.test(value)) continue;
      // Charged as sealed: JSON escaping inflates quotes, backslashes and C0 controls.
      const nameCost = Buffer.byteLength(JSON.stringify(name));
      const cost = nameCost + Buffer.byteLength(JSON.stringify(value));
      const replaced = !Object.hasOwn(clean, name)
        ? 0
        : nameCost + Buffer.byteLength(JSON.stringify(clean[name]));
      if (headerBytes - replaced + cost > MAX_HEADER_BYTES) continue;
      headerBytes += cost - replaced;
      clean[name] = value;
    }
  return clean;
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && text.length <= MAX_TEXT && !/[\0-\x1f\x7f]/.test(text) ? text : undefined;
}

function cleanLanguage(value: unknown): string | undefined {
  const text = cleanText(value);
  return text && LANGUAGE.test(text) ? text : undefined;
}

/**
 * Provider subtitle tracks, sanitized fail-soft per track: http(s) URL without credentials,
 * a WebVTT/SRT format (declared, else from the pathname extension), capped and deduped by
 * (id, language, label, pathname). No cumulative URL budget: the seal site (candidate.ts) trims
 * trailing tracks to the sealed ref's measured fit. Bad entries drop alone.
 */
function cleanSubtitles(value: unknown): HttpSubtitle[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: HttpSubtitle[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (out.length >= MAX_SUBTITLES) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const track = entry as Record<string, unknown>;
    const url = httpUrl(track.url);
    if (!url) continue;
    const format = subtitleFormat(track.format, url);
    if (!format) continue;
    const language = cleanLanguage(track.language);
    const label = cleanText(track.label);
    const id = cleanText(track.id);
    // The query is left out (a re-signed URL is the same track), as in the backend's stable
    // fileId; the track's own id keeps tracks served from one generic path apart.
    const key = `${id ?? ''}\0${language ?? ''}\0${label ?? ''}\0${url.pathname}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const headers = cleanHeaders(track.headers);
    out.push({
      ...(id ? { id } : {}),
      ...(language ? { language } : {}),
      ...(label ? { label } : {}),
      format,
      url: url.href,
      ...(Object.keys(headers).length ? { headers } : {}),
    });
  }
  return out.length ? out : undefined;
}

/** A subtitle track `cleanSubtitles` would keep on its URL and format alone. */
export function isUsableSubtitle(track: unknown): boolean {
  if (!track || typeof track !== 'object' || Array.isArray(track)) return false;
  const { url, format } = track as Record<string, unknown>;
  const parsed = httpUrl(url);
  return !!parsed && subtitleFormat(format, parsed) !== null;
}

function subtitleFormat(declared: unknown, url: URL): 'vtt' | 'srt' | null {
  if (typeof declared === 'string') {
    const format = declared.trim().toLowerCase();
    if (format === 'vtt' || format === 'webvtt') return 'vtt';
    if (format === 'srt') return 'srt';
    if (format) return null;
  }
  if (/\.vtt$/i.test(url.pathname)) return 'vtt';
  if (/\.srt$/i.test(url.pathname)) return 'srt';
  return null;
}

function cleanWindow(value: unknown, maxSeconds?: number): SkipWindow | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { start, end } = value as Record<string, unknown>;
  if (typeof start !== 'number' || typeof end !== 'number') return undefined;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start)
    return undefined;
  if (maxSeconds !== undefined && end - start > maxSeconds) return undefined;
  return { start, end };
}

function cleanSkip(value: unknown): HttpLink['skip'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const given = value as Record<string, unknown>;
  const intro = cleanWindow(given.intro, MAX_INTRO_SECONDS);
  const credits = cleanWindow(given.credits);
  if (!intro && !credits) return undefined;
  return { ...(intro ? { intro } : {}), ...(credits ? { credits } : {}) };
}

const VIDEO_EXTENSION = /\.(?:mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|m2ts)$/i;
/** Files that are no video, whatever offered them as one: their name is left to say so. */
const OTHER_EXTENSION =
  /\.(?:zip|rar|7z|tar|gz|iso|exe|msi|apk|scr|bat|html?|php|aspx?|jsp|json|txt|nfo|pdf|srt|vtt|ass|jpe?g|png|mp3|aac|flac|torrent)$/i;
/** What is left of an extension when an addon cuts a long name short: ".mk", ".m", ".". */
const CUT_EXTENSION = /\.(?:m|mk|mp)?$/i;

const safeFilename = (name: string) => name.replace(/[\\/\0]+/g, ' ').trim() || 'video';

/** The name `httpFilename` gave before it added a video's extension: links saved then have it. */
export const formerHttpFilename = (name: string, link: HttpLink): string =>
  link.format === 'hls' ? httpFilename(name, link) : safeFilename(name);

/**
 * The file an http source is stored as: an HLS stream's segments make one MPEG-TS file. Any other
 * is named as the video it is offered as, since a file without a video's extension is taken for a
 * fake: many addons give a release's name without one, or cut it short.
 */
export function httpFilename(name: string, link: HttpLink): string {
  const clean = safeFilename(name);
  if (link.format !== 'hls')
    return VIDEO_EXTENSION.test(clean) || OTHER_EXTENSION.test(clean)
      ? clean
      : `${clean.replace(CUT_EXTENSION, '').trim().slice(0, 500)}.mkv`;
  if (/\.ts$/i.test(clean)) return clean;
  return `${clean.replace(/\.(?:m3u8|mp4|mkv)$/i, '')}.ts`;
}

function httpUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > MAX_URL) return null;
  try {
    const parsed = new URL(value);
    // The cap applies to the stored href: percent-encoding can expand non-ASCII input several-fold.
    return ['http:', 'https:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      Buffer.byteLength(parsed.href) <= MAX_URL
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Every location a link names, without queries (they change as it is re-signed): an inline
 * playlist's are all its URIs, so a master with another audio or subtitles differs.
 */
export function linkLocations(link: Pick<HttpLink, 'playlist' | 'url'>): string[] {
  return (link.playlist ? (playlistUris(link.playlist) ?? []) : [new URL(link.url)])
    .map(url => url.origin + url.pathname)
    .filter((location, index, all) => all.indexOf(location) === index)
    .sort();
}

/**
 * The key an http source is known by where sources are keyed by info hash: the provider, the
 * file (name, size, and the link's path, as a size and name alone say little of an HLS stream)
 * and the title and episode it was found for, so two titles' files at one generic path differ. Stable across link refreshes that only change the query
 * (an expiring token); a refresh that moves the file makes a new source.
 */
export function httpSourceHash(
  provider: string,
  filename: string,
  size: number,
  link: HttpLink,
  episode?: { tmdbId?: number; season?: number; episode?: number }
): string {
  return createHash('sha1')
    .update(
      [
        'http',
        provider,
        filename,
        size,
        linkLocations(link).join('\n'),
        episode?.tmdbId ?? '',
        episode?.season ?? '',
        episode?.episode ?? '',
      ].join('\0')
    )
    .digest('hex');
}
