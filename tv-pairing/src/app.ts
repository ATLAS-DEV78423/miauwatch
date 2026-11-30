import { isIP } from 'node:net';

import { RateLimiter } from './rate-limit';

/**
 * Lets a Miauwatch TV app find the Miauwatch servers on its network.
 *
 * One endpoint, `POST /v1/discovery`:
 * - `{ role: 'server', id, urls, name? }`: a server announces the addresses it can be reached at
 *   on its local network, and repeats it every `announceInterval` seconds;
 * - `{ role: 'client' }`: a TV gets the servers announced from its own public IP.
 *
 * Servers and TVs behind the same router share a public IP, so that is what matches them; an
 * IPv6 client is matched by its /64. Announcements are dropped once they are older than the TTL,
 * and they live in memory only.
 */

const MAX_URLS = 8;
const MAX_URL_LENGTH = 256;
const MAX_NAME_LENGTH = 64;
const MAX_BODY_BYTES = 4096;
const MAX_TOTAL_SERVERS = 8000;
const SERVER_ID = /^[A-Za-z0-9_-]{8,64}$/;

export interface AnnouncedServer {
  id: string;
  urls: string[];
  name?: string;
  /** ISO time of the last announcement. */
  lastSeen: string;
}

interface Announcement {
  urls: string[];
  name?: string;
  lastSeen: number;
}

export interface DiscoveryAppOptions {
  /** How long an announcement counts. */
  ttlMs?: number;
  /** How often servers are told to announce again, in seconds. */
  announceIntervalSeconds?: number;
  /** Servers kept per network; the longest silent is dropped beyond it. */
  maxServersPerNetwork?: number;
  /** Networks kept at once; new ones get 503 beyond it. */
  maxNetworks?: number;
  /** Total announced servers across all networks; new ones get 503 beyond it. */
  maxTotalServers?: number;
  /** Requests per network and minute. */
  requestsPerMinute?: number;
  /** Origins allowed to read discovery responses; none by default. */
  allowedOrigins?: readonly string[];
  now?: () => number;
}

/** No CORS at all unless the request's Origin is explicitly configured. */
function corsHeadersFor(
  origin: string | null,
  allowed: ReadonlySet<string>
): Record<string, string> {
  if (!origin || !allowed.has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

type Headers = Record<string, string>;

function json(body: unknown, headers: Headers = {}, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function error(status: number, message: string, headers: Headers = {}): Response {
  return json({ error: message }, headers, status);
}

/**
 * What matches a TV with its servers: an IPv4 address as it is (an IPv4-mapped IPv6 one too),
 * an IPv6 address by its /64, which a home network gets as a whole.
 */
export function networkKey(ip: string): string {
  const address = ip.replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1];
  if (!address.includes(':')) return address;
  const [head = '', tail = ''] = address.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const groups = address.includes('::')
    ? [
        ...headGroups,
        ...Array<string>(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'),
        ...tailGroups,
      ]
    : headGroups;
  const prefix = groups
    .slice(0, 4)
    .map(group => group.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':');
  return `${prefix}::/64`;
}

/** Expand an IPv6 address to eight 16-bit words (including IPv4-mapped tails). */
function ipv6Words(address: string): number[] {
  const full = address.replace(/(\d+\.\d+\.\d+\.\d+)$/, (_match, ipv4: string) =>
    ipv4
      .split('.')
      .map(part => Number(part).toString(16).padStart(2, '0'))
      .join(':')
  );
  const [head = '', tail = ''] = full.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const groups = full.includes('::')
    ? [
        ...headGroups,
        ...Array<string>(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'),
        ...tailGroups,
      ]
    : headGroups;
  return groups.length === 8 ? groups.map(group => parseInt(group, 16)) : [];
}

/** Only LAN hosts: an announced URL must never point a TV at the internet. */
function isPrivateHost(host: string): boolean {
  const name = host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.local')) return true;
  const version = isIP(name);
  if (version === 4) {
    const [a = 0, b = 0] = name.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (version !== 6) return false;
  const words = ipv6Words(name);
  return (
    words.length === 8 &&
    ((words.slice(0, 7).every(word => word === 0) && words[7] === 1) ||
      (words[0] & 0xffc0) === 0xfe80 ||
      (words[0] & 0xfe00) === 0xfc00)
  );
}

/** An address as a fixed-width number, so CIDRs can be compared by shifting. */
function parseIp(value: string): { version: 4 | 6; value: bigint } | null {
  const address = value.trim().replace(/^\[|\]$/g, '');
  const version = isIP(address);
  if (version === 4) {
    return {
      version: 4,
      value: address.split('.').reduce((n, part) => (n << 8n) | BigInt(Number(part)), 0n),
    };
  }
  if (version !== 6) return null;
  const words = ipv6Words(address);
  if (words.length !== 8 || words.some(word => Number.isNaN(word))) return null;
  return { version: 6, value: words.reduce((n, word) => (n << 16n) | BigInt(word), 0n) };
}

/** True only for peers listed as IPs or CIDRs in `trustedProxies`. */
export function isTrustedProxy(
  peer: string | undefined,
  trustedProxies: readonly string[]
): boolean {
  const address = peer ? parseIp(peer) : null;
  if (!address) return false;
  return trustedProxies.some(entry => {
    const [value, prefix, ...rest] = entry.split('/');
    if (rest.length) return false;
    const network = parseIp(value);
    if (!network || network.version !== address.version) return false;
    const bits = network.version === 4 ? 32 : 128;
    const prefixBits = prefix === undefined ? bits : Number(prefix);
    if (!Number.isInteger(prefixBits) || prefixBits < 0 || prefixBits > bits) return false;
    const shift = BigInt(bits - prefixBits);
    return network.value >> shift === address.value >> shift;
  });
}

/** Honor a proxy-supplied client IP only when the peer itself is trusted. */
export function clientIpFrom(
  headerValue: string | null,
  peer: string | undefined,
  trustedProxies: readonly string[]
): string {
  const forwarded = headerValue?.split(',').pop()?.trim();
  return forwarded && isTrustedProxy(peer, trustedProxies) ? forwarded : peer || 'unknown';
}

/** The server's origin when `value` is a plain http(s) origin (an optional trailing slash). */
export function normalizeServerUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const plainOrigin =
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username &&
    !url.password &&
    url.pathname === '/' &&
    !url.search &&
    !url.hash;
  return plainOrigin && isPrivateHost(url.hostname) ? url.origin : null;
}

async function readJson(request: Request): Promise<Record<string, unknown> | undefined> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function createDiscoveryApp(options: DiscoveryAppOptions = {}) {
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  const announceInterval = options.announceIntervalSeconds ?? 120;
  const maxServersPerNetwork = options.maxServersPerNetwork ?? 16;
  const maxNetworks = options.maxNetworks ?? 2000;
  const maxTotalServers = options.maxTotalServers ?? MAX_TOTAL_SERVERS;
  // The packaged Tizen app runs from file:// and sends Origin: null; keep that one
  // opaque origin working while all normal web origins stay blocked unless configured.
  const allowedOrigins = new Set([...(options.allowedOrigins ?? []), 'null']);
  const now = options.now ?? Date.now;
  const limiter = new RateLimiter(options.requestsPerMinute ?? 30, 60_000, now);
  /** Network key → server id → its latest announcement. */
  const networks = new Map<string, Map<string, Announcement>>();

  /** The live announcements of a network; stale ones are dropped. */
  const live = (network: string): Map<string, Announcement> | undefined => {
    const servers = networks.get(network);
    if (!servers) return undefined;
    const time = now();
    for (const [id, announcement] of servers) {
      if (announcement.lastSeen + ttlMs <= time) servers.delete(id);
    }
    if (servers.size === 0) {
      networks.delete(network);
      return undefined;
    }
    return servers;
  };

  const announce = (network: string, body: Record<string, unknown>, headers: Headers): Response => {
    const id = typeof body['id'] === 'string' && SERVER_ID.test(body['id']) ? body['id'] : null;
    if (!id) return error(400, 'id must be 8 to 64 letters, digits, _ or -', headers);
    const rawUrls = Array.isArray(body['urls']) ? body['urls'] : [];
    const urls = [...new Set(rawUrls.map(normalizeServerUrl))].filter(
      (url): url is string => url !== null
    );
    if (urls.length === 0 || urls.length > MAX_URLS || urls.length !== rawUrls.length) {
      return error(400, `urls must be 1 to ${MAX_URLS} http(s) origins`, headers);
    }
    const name =
      typeof body['name'] === 'string' && body['name'].trim()
        ? body['name'].trim().slice(0, MAX_NAME_LENGTH)
        : undefined;

    let servers = live(network);
    if (!servers?.has(id)) {
      let total = 0;
      for (const existing of networks.values()) total += existing.size;
      if (total >= maxTotalServers) return error(503, 'Too many servers, try again later', headers);
    }
    if (!servers) {
      if (networks.size >= maxNetworks)
        return error(503, 'Too many networks, try again later', headers);
      servers = new Map();
      networks.set(network, servers);
    }
    servers.delete(id);
    // A Map keeps insertion order: the first entry is the one silent the longest
    while (servers.size >= maxServersPerNetwork) servers.delete(servers.keys().next().value!);
    servers.set(id, name ? { urls, name, lastSeen: now() } : { urls, lastSeen: now() });
    return json({ announceInterval }, headers);
  };

  const lookup = (network: string, headers: Headers): Response => {
    const servers: AnnouncedServer[] = [...(live(network) ?? new Map<string, Announcement>())]
      .map(([id, { urls, name, lastSeen }]) => ({
        id,
        urls,
        ...(name ? { name } : {}),
        lastSeen: new Date(lastSeen).toISOString(),
      }))
      .reverse();
    return json({ servers }, headers);
  };

  return {
    /** Handle a request from `clientIp`, the address servers and TVs are matched by. */
    async fetch(request: Request, clientIp: string): Promise<Response> {
      const { pathname } = new URL(request.url);
      const headers = corsHeadersFor(request.headers.get('origin'), allowedOrigins);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      if (pathname === '/health' && request.method === 'GET')
        return json({ status: 'ok' }, headers);
      if (pathname !== '/v1/discovery') return error(404, 'Not found', headers);
      if (request.method !== 'POST') return error(405, 'Use POST', headers);

      const network = networkKey(clientIp);
      if (!limiter.take(network)) return error(429, 'Too many requests', headers);
      const body = await readJson(request);
      if (body?.['role'] === 'server') return announce(network, body, headers);
      if (body?.['role'] === 'client') return lookup(network, headers);
      return error(400, "role must be 'server' or 'client'", headers);
    },

    /** Drop stale announcements and finished rate-limit windows. */
    sweep(): void {
      for (const network of [...networks.keys()]) live(network);
      limiter.sweep();
    },

    get networks(): number {
      return networks.size;
    },
  };
}
