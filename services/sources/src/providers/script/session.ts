import { isDeepStrictEqual } from 'node:util';

import type { ProviderSetting } from '@miauwatch/service-contracts';
import { CookieJar } from 'tough-cookie';
import { z } from 'zod';

import type { Store } from '../../db/store';
import { BudgetExceeded } from '../../db/store';
import type { HttpClient } from '../../http/http-client';
import { RateLimitError } from '../../http/http-client';
import { LIMITS, type ScriptRequest, type ScriptResponse } from './protocol';
import { FetchRefused } from './runtime';

export const scriptSettings: ProviderSetting[] = [
  {
    name: 'allowedHosts',
    type: 'text',
    label:
      'Approved HTTPS hosts, including media (comma-separated; *.example.com allows its subdomains)',
  },
  {
    name: 'scriptSettings',
    type: 'password',
    label: 'Script settings (JSON visible to the script, no credentials)',
  },
  {
    name: 'session',
    type: 'password',
    label: 'Optional session (https://host followed by a space and name=value)',
  },
];
type Settings = Record<string, string | boolean>;

function parseSettings(settings: Settings) {
  const hosts = String(settings.allowedHosts || '')
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(Boolean);
  if (
    hosts.length > 64 ||
    hosts.some(entry => {
      const host = entry.replace(/^\*\./, '');
      return (
        !/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host) || URL.parse('https://' + host)?.hostname !== host
      );
    })
  )
    throw Error('Enter HTTPS host names (or *.domain) without paths or ports');
  let values: Record<string, unknown>;
  try {
    values = z
      .record(z.string(), z.union([z.string(), z.boolean(), z.number()]))
      .parse(JSON.parse(String(settings.scriptSettings || '{}')));
  } catch {
    throw Error('Script settings must be a JSON object of strings, numbers or booleans');
  }
  return { hosts, values };
}

export function options(settings: Settings) {
  // A new connection revokes in-flight calls. Cookie rotation retains its grant.
  const connection = settings.session
    ? (JSON.parse(String(settings.session)).connection ?? 'legacy')
    : null;
  return { ...parseSettings(settings), connection };
}

function encode(origin: string, jar: CookieJar, connection: string) {
  const value = JSON.stringify({ origin, connection, jar: jar.serializeSync() });
  if (value.length > 32768) throw Error('Session exceeds size limit');
  return value;
}

// Only the encrypted jar is saved. Expired and deleted cookies are never
// recreated from the original administrator input.
export function configureSession(settings: Settings, replace: boolean) {
  const { hosts } = parseSettings(settings);
  if (!settings.session) return;
  if (!replace) {
    const { origin } = JSON.parse(String(settings.session));
    if (!hosts.includes(new URL(origin).hostname))
      throw Error('Clear the session before removing its host');
    return;
  }
  const input = String(settings.session);
  const origin = input.split(' ')[0];
  const url = URL.parse(origin);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.origin !== origin ||
    !hosts.includes(url.host) ||
    !input.includes(' ')
  )
    throw Error('Session requires an approved HTTPS origin and cookie');
  const jar = new CookieJar();
  for (const pair of input.slice(origin.length + 1).split(';')) {
    if (!/^[^\s=;,]+=[^\s;,]+$/.test(pair.trim())) throw Error('Invalid session cookie');
    try {
      jar.setCookieSync(pair.trim() + '; Path=/; Secure; HttpOnly', origin);
    } catch {
      throw Error('Invalid session cookie');
    }
  }
  settings.session = encode(origin, jar, crypto.randomUUID());
}

/** Whether `host` is listed, exactly or under a `*.domain` entry (which excludes the domain itself). */
export function hostAllowed(host: string, hosts: string[]) {
  return hosts.some(entry =>
    entry.startsWith('*.')
      ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1
      : entry === host
  );
}

export function approved(raw: string, hosts: string[]) {
  const url = URL.parse(raw);
  return url?.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    hostAllowed(url.hostname, hosts)
    ? url
    : null;
}

const expired = 'Session expired. Replace the session in provider settings.';
const METHODS = new Set(['GET', 'HEAD', 'POST']);
// Connection-level and encoding headers are the client's; the rest are the script's to choose.
const RESERVED =
  /^(host|content-length|connection|keep-alive|transfer-encoding|te|trailer|upgrade|expect|accept-encoding|proxy-.*)$/i;
const MAX_REQUEST_HEADER_BYTES = 16 * 1024;
const MAX_RESPONSE_HEADERS = 64;
const MAX_REDIRECTS = 5;
const isRedirect = (status: number) => [301, 302, 303, 307, 308].includes(status);

// Serialize session use per provider so concurrent responses cannot roll back
// a rotated cookie. Re-read the current encrypted value after acquiring the slot.
const pending = new Map<string, Promise<void>>();
async function exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = pending.get(id);
  let release!: () => void;
  const slot = new Promise<void>(resolve => {
    release = resolve;
  });
  pending.set(id, slot);
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (pending.get(id) === slot) pending.delete(id);
  }
}

export interface ScriptFetchContext {
  store: Store;
  id: string;
  http: HttpClient;
  /** Never let a running bundle inherit a replacement script's grants. */
  digest: string;
  config: ReturnType<typeof options>;
  /** Hosts the script asked for without approval, reported in the provider test. */
  blocked?: Set<string>;
}

export function checkGrant({ store, id, digest, config }: ScriptFetchContext) {
  const row = store.provider(id);
  const settings = row && store.settings(row);
  if (
    !row?.enabled ||
    row.kind !== 'script' ||
    !settings ||
    !isDeepStrictEqual(options(settings), config) ||
    !store.db
      .query('SELECT 1 FROM provider_scripts WHERE provider_id=? AND digest=?')
      .get(id, digest)
  )
    throw Error('Script permissions changed');
  return { row, settings, hosts: config.hosts };
}

/**
 * Answers one script `fetch` through the guarded client: approved HTTPS hosts only (on every
 * redirect hop), public addresses, the provider's budgets. A host session's cookie is attached by
 * the host to its own origin only; its Set-Cookie headers never reach the script. Cookies the
 * script manages itself (from other origins' responses) pass through as it sets them.
 */
export async function fetchForScript(
  context: ScriptFetchContext,
  request: ScriptRequest,
  signal: AbortSignal
): Promise<ScriptResponse> {
  const { store, id, http } = context;
  const method = String(request.method).toUpperCase();
  if (!METHODS.has(method)) throw new FetchRefused(`Method ${method} is not supported`);
  const permitted = () => {
    signal.throwIfAborted();
    return checkGrant(context);
  };
  const check = (raw: string, hosts: string[]) => {
    const url = approved(raw, hosts);
    if (url) return url;
    const parsed = URL.parse(raw);
    if (parsed?.protocol === 'https:' && parsed.hostname) context.blocked?.add(parsed.hostname);
    throw new FetchRefused(
      parsed?.protocol === 'https:'
        ? `Host ${parsed.hostname} is not approved`
        : 'Only approved HTTPS URLs are allowed'
    );
  };
  let url = check(request.url, permitted().hosts);
  let headers: Headers;
  try {
    headers = new Headers();
    let bytes = 0;
    for (const [name, value] of Object.entries(request.headers ?? {})) {
      if (RESERVED.test(name)) continue;
      bytes += name.length + String(value).length;
      headers.set(name, String(value));
    }
    if (bytes > MAX_REQUEST_HEADER_BYTES) throw Error();
  } catch {
    throw new FetchRefused('Invalid request headers');
  }
  let body: Uint8Array<ArrayBuffer> | undefined;
  let current = method;
  if (request.body !== null && request.body !== undefined && method === 'POST') {
    body = new Uint8Array(Buffer.from(String(request.body), request.binary ? 'latin1' : 'utf8'));
    if (body.byteLength > LIMITS.requestBytes) throw new FetchRefused('Request body too large');
  }

  for (let hop = 0; ; hop++) {
    const { settings, hosts } = permitted();
    if (!approved(url.href, hosts)) throw Error('Script permissions changed');
    const session = settings.session ? JSON.parse(String(settings.session)) : null;
    const own = session?.origin === url.origin;
    const send = async (cookie: string | null) => {
      const sent = new Headers(headers);
      if (own) sent.delete('cookie');
      if (cookie) sent.set('cookie', cookie);
      try {
        return await http.request(url.href, {
          signal,
          headers: sent,
          method: current,
          ...(body && current === 'POST' ? { body } : {}),
          blockInternal: true,
          redirect: 'manual',
          maxBytes: LIMITS.responseBytes,
        });
      } catch (error) {
        if (error instanceof BudgetExceeded || error instanceof RateLimitError) throw error;
        signal.throwIfAborted();
        throw new FetchRefused(
          error instanceof Error && /byte limit/.test(error.message)
            ? 'Response too large'
            : 'Network request failed'
        );
      }
    };
    const response = own
      ? await exclusive(id, async () => {
          signal.throwIfAborted();
          const fresh = permitted();
          const saved = fresh.settings.session ? JSON.parse(String(fresh.settings.session)) : null;
          if (saved?.origin !== url.origin) throw Error('Script permissions changed');
          const jar = CookieJar.deserializeSync(saved.jar);
          const cookie = jar.getCookieStringSync(url.href);
          if (!cookie) throw Error(expired);
          const result = await send(cookie);
          signal.throwIfAborted();
          if (store.provider(id)?.settings !== fresh.row.settings)
            throw Error('Script settings changed');
          const cookies = result.headers.getSetCookie();
          if (result.status === 401) jar.removeAllCookiesSync();
          else for (const c of cookies) jar.setCookieSync(c, url.href, { ignoreError: true });
          if (cookies.length || result.status === 401) {
            fresh.settings.session = encode(url.origin, jar, saved.connection ?? 'legacy');
            store.setSettings(id, fresh.settings);
          }
          if (result.status === 401) throw Error(expired);
          return result;
        })
      : await send(null);
    signal.throwIfAborted();
    // Session rotation rewrites the settings too, so recheck the grant rather than the bytes.
    if (!approved(url.href, permitted().hosts)) throw Error('Script permissions changed');

    const location = response.headers.get('location');
    if (isRedirect(response.status) && location && request.redirect !== 'manual') {
      void response.body?.cancel().catch(() => undefined);
      if (request.redirect === 'error') throw new FetchRefused('Redirect refused');
      if (hop >= MAX_REDIRECTS) throw new FetchRefused('Too many redirects');
      const next = check(new URL(location, url).href, hosts);
      if (next.origin !== url.origin) {
        headers.delete('cookie');
        headers.delete('authorization');
      }
      if (response.status === 303 || ([301, 302].includes(response.status) && current === 'POST')) {
        current = current === 'HEAD' ? 'HEAD' : 'GET';
        body = undefined;
        headers.delete('content-type');
      }
      url = next;
      continue;
    }
    return reply(response, url, hop > 0, own);
  }
}

/** A site's response as the script receives it. Exported for tests. */
export async function reply(
  response: Response,
  url: URL,
  redirected: boolean,
  own: boolean
): Promise<ScriptResponse> {
  const headers: Record<string, string> = {};
  let count = 0;
  response.headers.forEach((value, key) => {
    if (key === 'set-cookie' || count++ >= MAX_RESPONSE_HEADERS) return;
    headers[key] = value.slice(0, 8192);
  });
  const cookies = own ? [] : response.headers.getSetCookie().slice(0, 32);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let text = '';
  let binary: string | null = null;
  // A body starting with a byte order mark goes as bytes: decoding as text would drop it, and the
  // script's arrayBuffer() would no longer be what the site sent.
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    if (bom) throw new Error('Byte order mark');
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    binary = Buffer.from(bytes).toString('latin1');
  }
  return {
    status: response.status,
    statusText: response.statusText,
    url: url.href,
    redirected,
    headers,
    cookies,
    text,
    binary,
  };
}
