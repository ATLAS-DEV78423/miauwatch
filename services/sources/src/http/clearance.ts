/** A cookie as FlareSolverr reports it; `expires` is in Unix seconds, -1 for a session cookie. */
export interface SolverCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  /** Sent only over https. */
  secure?: boolean;
}
export interface Clearance {
  /** The `Cookie` header value to send. */
  cookie: string;
  /** The user agent the clearance was issued to; Cloudflare rejects it with any other. */
  userAgent: string;
}
interface StoredCookie {
  name: string;
  value: string;
  /** Lowercase, without a leading dot. */
  domain: string;
  /** Whether subdomains of `domain` receive it (a `Domain` attribute was set). */
  subdomains: boolean;
  path: string;
  /** Sent only over https. */
  secure: boolean;
  expiresAt: number;
}
interface Solve {
  userAgent: string;
  cookies: StoredCookie[];
}

/** How long a session cookie from a solve is trusted. */
const SESSION_TTL_MS = 30 * 60_000;
/** Longest a clearance is kept, whatever its cookie says: the egress IP may change before. */
const MAX_TTL_MS = 24 * 60 * 60_000;
const MAX_SOLVES = 200;

const domainMatches = (cookie: StoredCookie, hostname: string) =>
  hostname === cookie.domain || (cookie.subdomains && hostname.endsWith(`.${cookie.domain}`));
const pathMatches = (cookie: StoredCookie, path: string) =>
  path === cookie.path ||
  (path.startsWith(cookie.path) && (cookie.path.endsWith('/') || path[cookie.path.length] === '/'));

/**
 * Cookies and user agent from solved bot challenges (Cloudflare, DDoS-Guard), so later requests to
 * the same site pass without solving again. Kept in memory: a restart or a new egress IP just
 * costs one more solve.
 */
export class ClearanceJar {
  /** By the hostname that was solved; insertion order is age, for eviction. */
  private readonly solves = new Map<string, Solve>();

  constructor(private readonly now: () => number = Date.now) {}

  store(url: URL, userAgent: string, cookies: SolverCookie[]): void {
    const hostname = url.hostname.toLowerCase();
    const now = this.now();
    const kept = cookies.flatMap((cookie): StoredCookie[] => {
      if (!cookie.name || typeof cookie.value !== 'string') return [];
      const reported = (cookie.domain ?? '').toLowerCase();
      // A browser reports a `Domain` cookie with a leading dot; a host-only one by its bare host,
      // which its subdomains must not receive.
      const domain = reported.replace(/^\./, '');
      // A solver page may set cookies for other sites (ads, CDNs); keep only ones this host gets.
      const stored: StoredCookie = {
        name: cookie.name,
        value: cookie.value,
        domain: domain || hostname,
        subdomains: reported.startsWith('.'),
        path: cookie.path?.startsWith('/') ? cookie.path : '/',
        secure: cookie.secure === true,
        expiresAt: Math.min(
          cookie.expires && cookie.expires > 0 ? cookie.expires * 1000 : now + SESSION_TTL_MS,
          now + MAX_TTL_MS
        ),
      };
      return stored.expiresAt > now && domainMatches(stored, hostname) ? [stored] : [];
    });
    this.solves.delete(hostname);
    if (!userAgent || !kept.length) return;
    this.solves.set(hostname, { userAgent, cookies: kept });
    while (this.solves.size > MAX_SOLVES) this.solves.delete(this.solves.keys().next().value!);
  }

  /** The clearance for a request to `url`, or null when no unexpired solve covers it. */
  get(url: URL): Clearance | null {
    const hostname = url.hostname.toLowerCase();
    const now = this.now();
    // The host's own solve first, then a parent domain's whose cookies cover subdomains.
    const candidates = [
      this.solves.get(hostname),
      ...[...this.solves.entries()].filter(([key]) => key !== hostname).map(([, solve]) => solve),
    ];
    for (const solve of candidates) {
      if (!solve) continue;
      const cookies = solve.cookies.filter(
        c =>
          c.expiresAt > now &&
          domainMatches(c, hostname) &&
          pathMatches(c, url.pathname || '/') &&
          (!c.secure || url.protocol === 'https:')
      );
      if (cookies.length)
        return {
          cookie: cookies.map(c => `${c.name}=${c.value}`).join('; '),
          userAgent: solve.userAgent,
        };
    }
    return null;
  }

  /** Forgets every solve whose cookies `url` would receive: they were challenged again. */
  invalidate(url: URL): void {
    const hostname = url.hostname.toLowerCase();
    for (const [key, solve] of this.solves)
      if (solve.cookies.some(c => domainMatches(c, hostname))) this.solves.delete(key);
  }
}

/**
 * Whether a response is a bot challenge a browser solver can pass: Cloudflare's managed or JS
 * challenge, or DDoS-Guard's. A WAF block page ("Sorry, you have been blocked") is not one.
 */
export async function isChallenge(response: Response): Promise<boolean> {
  if (response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge') return true;
  if (![403, 429, 503].includes(response.status)) return false;
  return /cf-chl|just a moment|challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform\/|ddos-guard/i.test(
    await response.clone().text()
  );
}
