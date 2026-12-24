import { publicAddress, type ResolveHost } from '@miauwatch/vpn-guard';

import { ErrorWithStatus } from '../../lib/errors';

/**
 * The requests an http source makes, to a provider's host: every hop of a redirect leaves for a
 * public address and is connected to the address that was checked.
 */

const MAX_REDIRECTS = 5;
/** Headers a host other than the link's own never gets: they are the provider's credentials. */
const CREDENTIALS = ['cookie', 'authorization'];

export type HttpFetch = (url: URL, init: RequestInit & { tls?: unknown }) => Promise<Response>;

/** The host refused the link (401, 403, 410): it has expired or was never valid. */
export class LinkRefusedError extends Error {}

/** A host answered with a status that may be its own trouble (5xx, 404, 429): another may work. */
export class HostStatusError extends Error {
  constructor(readonly status: number) {
    super(`The http source answered ${status}`);
  }
}

export interface RequestOptions {
  fetch: HttpFetch;
  resolve: ResolveHost;
  /** Allow private addresses (tests, a LAN host the admin trusts). */
  allowInternal?: boolean;
}

export interface HttpAnswer {
  response: Response;
  /** Where the answer came from, after redirects: what relative URIs in it resolve against. */
  url: URL;
}

/** The link's headers for a request to `url`: credentials only go to the link's own origin. */
export function headersFor(url: URL, linkUrl: URL, headers: Record<string, string>): Headers {
  const result = new Headers(headers);
  if (url.origin !== linkUrl.origin) for (const name of CREDENTIALS) result.delete(name);
  return result;
}

/**
 * One request, following redirects; a redirect to another origin drops the credentials and the
 * `referer`/`origin` the provider asked for.
 * @throws LinkRefusedError on 401, 403 and 410; ErrorWithStatus `source_changed` on 416;
 * HostStatusError on any other status but 200 and 206.
 */
export async function guardedRequest(
  start: URL,
  headers: Headers,
  options: RequestOptions,
  signal?: AbortSignal
): Promise<HttpAnswer> {
  let url = start;
  headers = new Headers(headers);
  headers.set('accept-encoding', 'identity');
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new ErrorWithStatus('The http source link is not a plain http(s) URL', 'add_error');
    const init: RequestInit & { tls?: unknown; proxy?: unknown } = {
      headers,
      signal,
      redirect: 'manual',
    };
    let target = url;
    if (!options.allowInternal) {
      const address = await publicAddress(
        url,
        options.resolve,
        signal ?? new AbortController().signal
      ).catch(error => {
        // Cancelled (an attach deadline, a fence) while resolving: the caller's reason, as a
        // cancelled request would give it, not a refused address.
        if (signal?.aborted) throw signal.reason;
        throw new ErrorWithStatus(
          error instanceof Error ? error.message : String(error),
          'add_error'
        );
      });
      target = new URL(url);
      target.hostname = address.includes(':') ? `[${address}]` : address;
      headers.set('host', url.host);
      // Bun checks the certificate against `serverName` itself, and keys its pooled
      // connections by it. A `checkServerIdentity` callback would also stop it reusing them: a
      // stream's layout, thousands of probes, then opens a connection each, which CDNs refuse.
      init.tls = { serverName: url.hostname.replace(/^\[|\]$/g, '') };
      init.proxy = false;
    }
    const response = await options.fetch(target, init);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      void response.body?.cancel().catch(() => undefined);
      if (!location) throw new Error('Redirect without a location');
      const next = new URL(location, url);
      if (next.origin !== url.origin) {
        headers = new Headers(headers);
        for (const name of [...CREDENTIALS, 'referer', 'origin']) headers.delete(name);
      }
      url = next;
      continue;
    }
    if ([401, 403, 410].includes(response.status)) {
      void response.body?.cancel().catch(() => undefined);
      throw new LinkRefusedError(`The http source's host refused the link (${response.status})`);
    }
    if (response.status === 416) {
      void response.body?.cancel().catch(() => undefined);
      throw new ErrorWithStatus('The http source is shorter than expected', 'source_changed');
    }
    if (response.status !== 200 && response.status !== 206) {
      void response.body?.cancel().catch(() => undefined);
      throw new HostStatusError(response.status);
    }
    return { response, url };
  }
  throw new Error('Too many redirects');
}

const contentRange = (response: Response) =>
  /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers.get('content-range') ?? '');

export const isWebPage = (response: Response): boolean =>
  /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(response.headers.get('content-type') ?? '');

export const contentLength = (response: Response): number =>
  Number(response.headers.get('content-length')) || 0;

export const contentRangeStart = (response: Response): number =>
  Number(contentRange(response)?.[1] ?? -1);

export const contentRangeTotal = (response: Response): number => {
  const total = contentRange(response)?.[3];
  return total && total !== '*' ? Number(total) : 0;
};

/** The bytes of a response body, in chunks, after skipping its first `skip` bytes. */
export async function* bodyChunks(
  response: Response,
  skip = 0,
  signal?: AbortSignal
): AsyncGenerator<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty response');
  try {
    for (;;) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) return;
      if (!value?.length) continue;
      if (skip >= value.length) {
        skip -= value.length;
        continue;
      }
      yield skip ? value.subarray(skip) : value;
      skip = 0;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}
