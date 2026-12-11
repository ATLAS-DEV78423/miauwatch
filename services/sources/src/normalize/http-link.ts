import { createHash } from 'node:crypto';

import type { HttpLink } from '@miauwatch/service-contracts';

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

/**
 * A provider's direct link, checked: an http(s) URL without credentials, and headers that are
 * plain strings the engine may send (lowercased names; reserved and malformed ones dropped).
 * Whether the host is public is checked when the link is fetched, on every redirect.
 *
 * `extras` may say the link is an HLS playlist (`format`), and give its `mirrors` and
 * `stripPrefixUntilTsSync`; a URL ending in `.m3u8` is HLS unless it says otherwise.
 */
export function httpLink(url: unknown, headers?: unknown, extras?: unknown): HttpLink | null {
  const parsed = httpUrl(url);
  if (!parsed) return null;
  const clean: Record<string, string> = {};
  let headerBytes = 0;
  if (headers && typeof headers === 'object')
    for (const [rawName, value] of Object.entries(headers)) {
      const name = rawName.toLowerCase();
      if (Object.keys(clean).length >= MAX_HEADERS) break;
      if (!HEADER_NAME.test(name) || RESERVED.has(name) || typeof value !== 'string') continue;
      if (value.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(value)) continue;
      // Charged as sealed: JSON escaping inflates quotes, backslashes and C0 controls.
      const nameCost = Buffer.byteLength(JSON.stringify(name));
      const cost = nameCost + Buffer.byteLength(JSON.stringify(value));
      const replaced =
        clean[name] === undefined ? 0 : nameCost + Buffer.byteLength(JSON.stringify(clean[name]));
      if (headerBytes - replaced + cost > MAX_HEADER_BYTES) continue;
      headerBytes += cost - replaced;
      clean[name] = value;
    }
  const given = (extras && typeof extras === 'object' ? extras : {}) as Record<string, unknown>;
  const format =
    given.format === 'hls' || given.format === 'file'
      ? given.format
      : /\.m3u8$/i.test(parsed.pathname)
        ? 'hls'
        : 'file';
  if (format !== 'hls') return { url: parsed.href, headers: clean };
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
  };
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
