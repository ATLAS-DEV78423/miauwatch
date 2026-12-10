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

const MAX_MIRRORS = 10;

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
  if (headers && typeof headers === 'object')
    for (const [rawName, value] of Object.entries(headers)) {
      const name = rawName.toLowerCase();
      if (Object.keys(clean).length >= MAX_HEADERS) break;
      if (!HEADER_NAME.test(name) || RESERVED.has(name) || typeof value !== 'string') continue;
      if (value.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(value)) continue;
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
  const mirrors = (Array.isArray(given.mirrors) ? given.mirrors : [])
    .map(httpUrl)
    .filter((mirror): mirror is URL => !!mirror)
    .map(mirror => mirror.origin)
    .filter((origin, index, all) => origin !== parsed.origin && all.indexOf(origin) === index)
    .slice(0, MAX_MIRRORS);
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
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password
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
