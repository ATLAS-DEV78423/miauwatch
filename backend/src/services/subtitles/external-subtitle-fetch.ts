import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

import type { HttpSubtitle } from '@miauwatch/service-contracts';

/**
 * The guarded fetch for a provider subtitle URL: plain http(s), no credentials in the URL,
 * every resolved address public, redirects re-validated per hop, provider headers stripped
 * cross-origin (all but a non-sensitive allowlist), never sent over plain http, time and size capped. Mirrors the media-load/vpn-guard semantics locally
 * (the backend has no SSRF guard and `RequestService` has none either — never use it here).
 */

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
/**
 * The only provider headers a host other than the track's own gets on a redirect, and the only
 * ones sent over plain http: any other provider header may be a credential (x-api-key, a token).
 */
const NON_SENSITIVE = new Set(['user-agent', 'accept', 'accept-language']);
const REDIRECTS = [301, 302, 303, 307, 308];
const REFUSED = [401, 403, 410];
/** Headers an engine owns, never provider-controlled (mirrors the sources header cleaner). */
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

// ponytail: validated addresses are not pinned for the connection (global fetch re-resolves),
// so a DNS-rebinding TOCTOU residual remains between check and connect. Upgrade path = the
// media-load IP pinning (vpn-guard `publicAddress` + TLS SNI/cert check) if a pinned fetch
// plumbing lands in the backend.
const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  privateAddresses.addSubnet(address, prefix, 'ipv4');
// IPv6 must be global unicast, excluding special-use and IPv4 transition ranges.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
privateAddresses.addSubnet('2001::', 23, 'ipv6');
privateAddresses.addSubnet('2001:db8::', 32, 'ipv6');
privateAddresses.addSubnet('2002::', 16, 'ipv6');

export type ResolveHost = (hostname: string) => Promise<LookupAddress[]>;

export interface ExternalSubtitleFetchOptions {
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  resolve?: ResolveHost;
  timeoutMs?: number;
  maxBytes?: number;
}

export type ExternalSubtitleFetcher = (
  track: Pick<HttpSubtitle, 'headers' | 'url'>
) => Promise<string>;

/** The host refused the link (401, 403, 410): expired or never valid; the caller may re-resolve once. */
export class ExternalSubtitleRefusedError extends Error {
  constructor(readonly status: number) {
    super(`External subtitle host refused the link (${status})`);
  }
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !privateAddresses.check(address, 'ipv4');
  if (family === 6)
    return globalV6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6');
  return false;
}

function parseTrackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('External subtitle URL is not a plain http(s) URL');
  }
  assertPlainHttpUrl(url);
  return url;
}

function assertPlainHttpUrl(url: URL): void {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname)
    throw new Error('External subtitle URL is not a plain http(s) URL');
}

/** Provider credentials never travel in cleartext: plain http only carries non-sensitive headers. */
function assertNoCleartextCredentials(url: URL, headers: Headers): void {
  if (url.protocol !== 'http:') return;
  for (const name of headers.keys())
    if (name !== 'accept-encoding' && !NON_SENSITIVE.has(name))
      throw new Error('External subtitle URL would send credentials over plain http');
}

/** The headers kept when a redirect leaves the track's origin. */
function crossOriginHeaders(headers: Headers): Headers {
  const result = new Headers();
  for (const [name, value] of headers)
    if (name === 'accept-encoding' || NON_SENSITIVE.has(name)) result.set(name, value);
  return result;
}

function hostnameOf(url: URL): string {
  return url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

/** The host must be public: a literal public IP, or a name whose every answer is public. */
async function assertPublicHost(
  url: URL,
  resolve: ResolveHost,
  signal: AbortSignal
): Promise<void> {
  const host = hostnameOf(url);
  if (isIP(host)) {
    if (!isPublicAddress(host))
      throw new Error('External subtitle URL targets an internal address');
    return;
  }
  if (!host.includes('.') || /\.(localhost|local|internal)$/.test(host))
    throw new Error('External subtitle URL targets an internal address');
  signal.throwIfAborted();
  const addresses = await abortable(Promise.resolve(resolve(host)), signal);
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address)))
    throw new Error('External subtitle URL resolves to an internal or invalid address');
}

const abortable = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    // Handled even when no one waits for it any more: a lookup failing later must not go unheard.
    promise.catch(() => undefined);
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });

/** Provider headers for the track's own origin: reserved/malformed names and values dropped. */
function trackHeaders(headers: Record<string, string> | undefined): Headers {
  const result = new Headers();
  if (!headers || typeof headers !== 'object') return result;
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (RESERVED.has(name) || !HEADER_NAME.test(name)) continue;
    if (typeof value !== 'string' || value.length > 4096 || /[\r\n\0]/.test(value)) continue;
    result.set(name, value);
  }
  return result;
}

async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('External subtitle download failed');
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      total += value.length;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new Error('External subtitle body is too large');
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/** Fetches one provider subtitle track's text, following at most 3 validated redirects. */
export async function fetchExternalSubtitle(
  track: Pick<HttpSubtitle, 'headers' | 'url'>,
  options: ExternalSubtitleFetchOptions = {}
): Promise<string> {
  const fetchFn = options.fetch ?? fetch;
  const resolve =
    options.resolve ?? ((hostname: string) => lookup(hostname, { all: true, verbatim: true }));
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    let url = parseTrackUrl(track.url);
    let headers = trackHeaders(track.headers);
    headers.set('accept-encoding', 'identity');
    let redirects = 0;
    for (;;) {
      assertPlainHttpUrl(url);
      assertNoCleartextCredentials(url, headers);
      await assertPublicHost(url, resolve, controller.signal);
      let response: Response;
      try {
        response = await fetchFn(url, { headers, signal: controller.signal, redirect: 'manual' });
      } catch (error) {
        if (timedOut) throw new Error('External subtitle download timed out');
        throw error;
      }
      if (REDIRECTS.includes(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        if (redirects >= MAX_REDIRECTS) throw new Error('Too many external subtitle redirects');
        redirects += 1;
        const location = response.headers.get('location');
        if (!location) throw new Error('External subtitle redirect without a location');
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new Error('External subtitle redirect without a location');
        }
        if (next.origin !== url.origin) headers = crossOriginHeaders(headers);
        url = next;
        continue;
      }
      if (REFUSED.includes(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        throw new ExternalSubtitleRefusedError(response.status);
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error('External subtitle download failed');
      }
      try {
        return await readBodyCapped(response, maxBytes);
      } catch (error) {
        if (timedOut && !(error instanceof Error && /too large/.test(error.message)))
          throw new Error('External subtitle download timed out');
        throw error;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
