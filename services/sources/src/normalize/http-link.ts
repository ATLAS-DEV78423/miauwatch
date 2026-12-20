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
 */
export function httpLink(url: unknown, headers?: unknown, extras?: unknown): HttpLink | null {
  const parsed = httpUrl(url);
  if (!parsed) return null;
  const clean = cleanHeaders(headers);
  const given = (extras && typeof extras === 'object' ? extras : {}) as Record<string, unknown>;
  const format =
    given.format === 'hls' || given.format === 'file'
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
    ...(mirrors.length ? { mirrors } : {}),
    ...(given.stripPrefixUntilTsSync === true ? { stripPrefixUntilTsSync: true } : {}),
    ...extra,
  };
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

/** The file an http source is stored as: an HLS stream's segments make one MPEG-TS file. */
export function httpFilename(name: string, link: HttpLink): string {
  const clean = name.replace(/[\\/\0]+/g, ' ').trim() || 'video';
  if (link.format !== 'hls' || /\.ts$/i.test(clean)) return clean;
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
  const url = new URL(link.url);
  return createHash('sha1')
    .update(
      [
        'http',
        provider,
        filename,
        size,
        url.origin + url.pathname,
        episode?.tmdbId ?? '',
        episode?.season ?? '',
        episode?.episode ?? '',
      ].join('\0')
    )
    .digest('hex');
}
