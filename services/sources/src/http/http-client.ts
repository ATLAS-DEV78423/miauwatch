import { setTimeout as delay } from 'node:timers/promises';
import { checkServerIdentity } from 'node:tls';

import { SingleFlight, withAbort } from '../util/single-flight';
import { type Clearance, ClearanceJar, isChallenge, type SolverCookie } from './clearance';
import { isInternalHost, publicAddress, type ResolveHost, resolveHost } from './destination';

export type Fetch = typeof globalThis.fetch;
export interface HttpOptions extends RequestInit {
  timeoutMs?: number;
  maxBytes?: number;
  minIntervalMs?: number;
  perMinute?: number;
  /** Maximum wait for minute tokens; ordinary minIntervalMs spacing is always honored. */
  maxRateWaitMs?: number;
  requiresFlareSolverr?: boolean;
  /** Refuse loopback, link-local and private destinations (including redirects) unless allowlisted. */
  blockInternal?: boolean;
  allowHosts?: string[];
  /** Called immediately before each wire request, including redirects and retries. */
  beforeRequest?: () => void;
}
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly retryAfter: string | null
  ) {
    super(`Provider HTTP ${status}`);
  }
}
export class RateLimitError extends Error {
  constructor(public readonly retryAt: number) {
    super('Provider request rate limit reached');
  }
}
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
];
const isRedirect = (status: number) => [301, 302, 303, 307, 308].includes(status);
interface SolverSolution {
  status: number;
  response: string;
  headers?: Record<string, string>;
  cookies?: SolverCookie[];
  userAgent?: string;
}
/** Sends the clearance's agent and cookies, after any cookies the caller set itself. */
function withClearance(headers: Headers, own: HeadersInit | undefined, clearance: Clearance) {
  headers.set('user-agent', clearance.userAgent);
  const cookie = new Headers(own).get('cookie');
  headers.set('cookie', cookie ? `${cookie}; ${clearance.cookie}` : clearance.cookie);
}
interface HostState {
  timestamps: number[];
  next: number;
  tail: Promise<void>;
  waiting: number;
}

export class HttpClient {
  private hosts = new Map<string, HostState>();
  private userAgent = 0;
  private readonly gets = new SingleFlight();
  private readonly clearance = new ClearanceJar(() => this.now());
  constructor(
    private readonly config: { timeout: () => number; flareSolverr: () => string },
    private readonly fetchImpl: Fetch = globalThis.fetch,
    private readonly now = Date.now,
    private readonly resolve: ResolveHost = resolveHost
  ) {}

  async request(input: string, options: HttpOptions = {}): Promise<Response> {
    const signal = AbortSignal.any([
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(options.timeoutMs ?? this.config.timeout()),
    ]);
    const url = new URL(input);
    if ((options.method ?? 'GET').toUpperCase() !== 'GET')
      return this.follow(url, options, signal, 0);
    const key = JSON.stringify([
      url.href,
      [...new Headers(options.headers)],
      options.redirect,
      options.maxBytes,
      options.requiresFlareSolverr,
      options.perMinute,
      options.minIntervalMs,
      options.maxRateWaitMs,
      options.blockInternal,
      [...(options.allowHosts ?? [])].sort(),
    ]);
    const result = await this.gets.runCancelable(key, signal, sharedSignal =>
      this.follow(url, options, sharedSignal, 0)
    );
    return result.clone();
  }

  private validUrl(url: URL): void {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('Invalid provider URL');
  }

  private async gate(url: URL, options: HttpOptions, signal: AbortSignal): Promise<void> {
    // Spacing protects public sites; an internal host (mock, LAN indexer) has nothing to protect.
    if (isInternalHost(url.hostname)) {
      signal.throwIfAborted();
      options.beforeRequest?.();
      return;
    }
    const state = this.hosts.get(url.host) ?? {
      timestamps: [],
      next: 0,
      tail: Promise.resolve(),
      waiting: 0,
    };
    this.hosts.set(url.host, state);
    const maxWait = options.maxRateWaitMs ?? Infinity;
    const previous = state.tail;
    let release!: () => void;
    const slot = new Promise<void>(resolve => {
      release = resolve;
    });
    // A canceled queued caller must not let later callers bypass an earlier reservation.
    state.tail = previous.then(() => slot);
    state.waiting++;
    try {
      await withAbort(previous, signal);
      signal.throwIfAborted();
      state.timestamps = state.timestamps.filter(t => t > this.now() - 60_000);
      const perMinute = Math.max(1, Math.floor(options.perMinute ?? 90));
      const tokenWait = Math.max(
        0,
        state.timestamps.length >= perMinute
          ? state.timestamps[state.timestamps.length - perMinute] + 60_000 - this.now()
          : 0
      );
      if (tokenWait > maxWait) throw new RateLimitError(this.now() + tokenWait);
      // Ordinary request spacing is mandatory even when background token waits are disabled.
      const wait = Math.max(0, state.next - this.now(), tokenWait);
      if (wait) await delay(wait, undefined, { signal });
      signal.throwIfAborted();
      options.beforeRequest?.();
      state.timestamps.push(this.now());
      state.next = this.now() + (options.minIntervalMs ?? 0);
    } finally {
      state.waiting--;
      release();
    }
  }

  private async follow(
    url: URL,
    options: HttpOptions,
    signal: AbortSignal,
    depth: number
  ): Promise<Response> {
    this.validUrl(url);
    const guarded = options.blockInternal && !options.allowHosts?.includes(url.host);
    const address = guarded ? await publicAddress(url, this.resolve, signal) : undefined;
    await this.gate(url, options, signal);
    const headers = new Headers(options.headers);
    // A clearance is bound to the user agent it was issued to, so a caller's own agent skips it.
    const clearance = headers.has('user-agent') ? null : this.clearance.get(url);
    if (clearance) withClearance(headers, options.headers, clearance);
    else if (!headers.has('user-agent'))
      headers.set('user-agent', USER_AGENTS[this.userAgent++ % USER_AGENTS.length]);
    const init: BunFetchRequestInit = {
      method: options.method,
      body: options.body,
      signal,
      redirect: 'manual',
      headers,
    };
    const destination = new URL(url);
    if (address) {
      // Connect to the checked IP, retaining virtual hosting and TLS identity.
      destination.hostname = address.includes(':') ? `[${address}]` : address;
      headers.set('host', url.host);
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      init.tls = {
        serverName: hostname,
        checkServerIdentity: (_hostname, certificate) => checkServerIdentity(hostname, certificate),
      };
      // An ambient proxy could resolve the hostname again or redirect outside this guard.
      // An empty string means "no option" and keeps the environment proxy; `false` forces a direct connection.
      init.proxy = false as unknown as string;
    }
    const cap = options.maxBytes ?? 10 * 1024 * 1024;
    let response = await this.bounded(
      await withAbort(this.fetchImpl(destination, init), signal),
      cap,
      signal
    );
    const challenged = await isChallenge(response);
    const method = (options.method ?? 'GET').toUpperCase();
    // A stored clearance lets even a site marked as always needing the solver skip it. Other
    // methods than GET go to the solver only when challenged: an answered POST has done its work,
    // and a challenge page means the server did not, so only then is replaying it safe.
    if (challenged || (method === 'GET' && options.requiresFlareSolverr && !clearance)) {
      if (challenged && clearance) this.clearance.invalidate(url);
      const endpoint = this.config.flareSolverr();
      if (endpoint) {
        // The external solver follows redirects and resolves DNS outside our pinned connection.
        if (guarded) throw new Error('FlareSolverr is unavailable for guarded provider URLs');
        // Checked before paying for a solve: the first request used the stream up.
        if (method !== 'GET' && options.body instanceof ReadableStream)
          throw new Error('A streamed request body cannot be replayed after a challenge');
        const solution = await this.solve(endpoint, url, headers, cap, options, signal);
        if (solution.userAgent && Array.isArray(solution.cookies))
          this.clearance.store(url, solution.userAgent, solution.cookies);
        if (method === 'GET')
          response = new Response(solution.response, {
            status: solution.status,
            headers: solution.headers,
          });
        else {
          // The solver only browses with GET; replay the request itself with the clearance it won.
          const replay = this.clearance.get(url);
          if (!replay) throw new Error('FlareSolverr returned no clearance to replay the request');
          withClearance(headers, options.headers, replay);
          await this.gate(url, options, signal);
          response = await this.bounded(
            await withAbort(this.fetchImpl(destination, init), signal),
            cap,
            signal
          );
          if (await isChallenge(response)) {
            this.clearance.invalidate(url);
            throw new Error('Challenge not cleared by FlareSolverr');
          }
        }
      }
    }
    if (isRedirect(response.status) && response.headers.has('location')) {
      if (options.redirect === 'manual') return response;
      if (options.redirect === 'error') throw new Error('Provider redirect refused');
      if (depth >= 5) throw new Error('Too many redirects');
      const next = new URL(response.headers.get('location')!, url);
      const nextHeaders = new Headers(options.headers);
      if (next.origin !== url.origin)
        for (const key of ['authorization', 'cookie', 'proxy-authorization'])
          nextHeaders.delete(key);
      const get =
        response.status === 303 ||
        ([301, 302].includes(response.status) && options.method?.toUpperCase() === 'POST');
      if (get) {
        nextHeaders.delete('content-type');
        nextHeaders.delete('content-length');
      }
      return this.follow(
        next,
        { ...options, headers: nextHeaders, ...(get ? { method: 'GET', body: undefined } : {}) },
        signal,
        depth + 1
      );
    }
    return response;
  }

  /** Has FlareSolverr open `url` in its browser; the result carries the page and its clearance. */
  private async solve(
    endpoint: string,
    url: URL,
    headers: Headers,
    cap: number,
    options: HttpOptions,
    signal: AbortSignal
  ): Promise<SolverSolution> {
    const solverUrl = new URL(`${endpoint.replace(/\/$/, '')}/v1`);
    this.validUrl(solverUrl);
    await this.gate(solverUrl, options, signal);
    const solver = await withAbort(
      this.fetchImpl(solverUrl, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          'user-agent': headers.get('user-agent')!,
        },
        body: JSON.stringify({
          cmd: 'request.get',
          url: url.href,
          maxTimeout: Math.min(options.timeoutMs ?? this.config.timeout(), 60_000),
        }),
      }),
      signal
    );
    // JSON escaping can expand every source byte sixfold; cap both the envelope and solution.
    const payload = (await (await this.bounded(solver, cap * 6 + 64 * 1024, signal)).json()) as {
      status: string;
      solution?: SolverSolution;
    };
    if (
      payload.status !== 'ok' ||
      !payload.solution ||
      typeof payload.solution.response !== 'string'
    )
      throw new Error('FlareSolverr failed');
    if (Buffer.byteLength(payload.solution.response) > cap)
      throw new Error('Response exceeds byte limit');
    return payload.solution;
  }

  /**
   * The cookie and user agent that pass `url`'s bot challenge, from an earlier solve. Requests for
   * the same site made outside this client (playlists, media) need both, from the same egress IP.
   */
  clearanceFor(url: string): Clearance | null {
    return this.clearance.get(new URL(url));
  }

  private async bounded(response: Response, cap: number, signal: AbortSignal): Promise<Response> {
    if (Number(response.headers.get('content-length')) > cap) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('Response exceeds byte limit');
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      if (reader)
        while (true) {
          const { done, value } = await withAbort(reader.read(), signal);
          if (done) break;
          length += value.byteLength;
          if (length > cap) throw new Error('Response exceeds byte limit');
          chunks.push(value);
        }
    } catch (error) {
      void reader?.cancel().catch(() => undefined);
      throw error;
    } finally {
      reader?.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return new Response([204, 205, 304].includes(response.status) ? null : bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  async json<T>(url: string, options?: HttpOptions): Promise<T> {
    const response = await this.request(url, options);
    if (!response.ok) throw new HttpError(response.status, response.headers.get('retry-after'));
    return response.json() as Promise<T>;
  }
}
