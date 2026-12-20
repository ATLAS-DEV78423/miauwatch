import { describe, expect, it } from 'bun:test';

import { ClearanceJar, isChallenge } from '../src/http/clearance';
import { HttpClient } from '../src/http/http-client';
import { fixtureFetch, fixtureResolver } from './http-fixture';

const SOLVER_AGENT = 'Mozilla/5.0 SolverBrowser/1.0';
const challengePage = () =>
  new Response('<title>Just a moment...</title>', {
    status: 403,
    headers: { server: 'cloudflare' },
  });

interface Seen {
  url: URL;
  method: string;
  cookie: string | null;
  userAgent: string | null;
  body: string | null;
}

/** A site behind a challenge that lets through requests carrying `cf_clearance=ok`. */
function setup(
  options: { solverCookies?: unknown[]; clearsReplay?: boolean; open?: boolean } = {}
) {
  const site: Seen[] = [];
  const solves: { cmd: string; url: string }[] = [];
  let now = 1_000_000;
  const handler = async (url: URL, init: RequestInit) => {
    if (url.host === 'solver.invalid') {
      solves.push(JSON.parse(String(init.body)));
      return Response.json({
        status: 'ok',
        solution: {
          status: 200,
          response: 'solved page',
          headers: { 'content-type': 'text/html' },
          userAgent: SOLVER_AGENT,
          cookies: options.solverCookies ?? [
            { name: 'cf_clearance', value: 'ok', domain: '.site.invalid', path: '/', expires: -1 },
          ],
        },
      });
    }
    const headers = new Headers(init.headers);
    const seen: Seen = {
      url,
      method: init.method ?? 'GET',
      cookie: headers.get('cookie'),
      userAgent: headers.get('user-agent'),
      body: init.body === undefined || init.body === null ? null : String(init.body),
    };
    site.push(seen);
    const cleared =
      seen.cookie?.includes('cf_clearance=ok') &&
      seen.userAgent === SOLVER_AGENT &&
      options.clearsReplay !== false;
    return cleared || options.open ? new Response(`page for ${seen.method}`) : challengePage();
  };
  const http = new HttpClient(
    { timeout: () => 1000, flareSolverr: () => 'https://solver.invalid' },
    fixtureFetch(handler),
    () => now,
    fixtureResolver
  );
  return {
    http,
    site,
    solves,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('challenge clearance', () => {
  it('solves once, then sends the clearance cookie and agent instead of solving again', async () => {
    const { http, site, solves } = setup();
    expect(await (await http.request('https://www.site.invalid/a')).text()).toBe('solved page');
    expect(await (await http.request('https://www.site.invalid/b')).text()).toBe('page for GET');
    expect(solves).toHaveLength(1);
    expect(site.at(-1)?.cookie).toBe('cf_clearance=ok');
    expect(site.at(-1)?.userAgent).toBe(SOLVER_AGENT);
    expect(http.clearanceFor('https://cdn.site.invalid/x')).toEqual({
      cookie: 'cf_clearance=ok',
      userAgent: SOLVER_AGENT,
    });
  });

  it('keeps the caller cookies and adds the clearance after them', async () => {
    const { http, site } = setup();
    await http.request('https://www.site.invalid/a');
    await http.request('https://www.site.invalid/b', { headers: { cookie: 'session=1' } });
    expect(site.at(-1)?.cookie).toBe('session=1; cf_clearance=ok');
  });

  it('skips the clearance when the caller sends its own user agent', async () => {
    const { http, site } = setup();
    await http.request('https://www.site.invalid/a');
    await http.request('https://www.site.invalid/b', { headers: { 'user-agent': 'Mine/1' } });
    expect(site.at(-1)?.cookie).toBeNull();
  });

  it('solves again once the clearance is challenged, and after it expires', async () => {
    const { http, solves } = setup({
      solverCookies: [{ name: 'cf_clearance', value: 'stale', domain: '.site.invalid' }],
    });
    await http.request('https://www.site.invalid/a');
    await http.request('https://www.site.invalid/b');
    expect(solves).toHaveLength(2);

    const fresh = setup();
    await fresh.http.request('https://www.site.invalid/a');
    fresh.advance(31 * 60_000);
    await fresh.http.request('https://www.site.invalid/b');
    expect(fresh.solves).toHaveLength(2);
  });

  it('lets a definition that always needs the solver skip it while cleared', async () => {
    const { http, solves } = setup();
    await http.request('https://www.site.invalid/a', { requiresFlareSolverr: true });
    const second = await http.request('https://www.site.invalid/b', { requiresFlareSolverr: true });
    expect(await second.text()).toBe('page for GET');
    expect(solves).toHaveLength(1);
  });

  it('replays a POST with its body after solving with a GET', async () => {
    const { http, site, solves } = setup();
    const response = await http.request('https://www.site.invalid/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"q":1}',
    });
    expect(await response.text()).toBe('page for POST');
    expect(solves).toEqual([
      expect.objectContaining({ cmd: 'request.get', url: 'https://www.site.invalid/api' }),
    ]);
    expect(site.at(-1)).toMatchObject({
      method: 'POST',
      body: '{"q":1}',
      cookie: 'cf_clearance=ok',
    });
  });

  it('sends a POST once when it is not challenged, even to a site marked as needing the solver', async () => {
    const { http, site, solves } = setup({ open: true });
    const response = await http.request('https://www.site.invalid/login', {
      method: 'POST',
      body: 'user=a',
      requiresFlareSolverr: true,
    });
    expect(await response.text()).toBe('page for POST');
    expect(solves).toHaveLength(0);
    expect(site.filter(request => request.method === 'POST')).toHaveLength(1);
  });

  it('fails a replay that is challenged again and forgets that clearance', async () => {
    const { http } = setup({ clearsReplay: false });
    await expect(
      http.request('https://www.site.invalid/api', { method: 'POST', body: 'a=1' })
    ).rejects.toThrow('Challenge not cleared');
    expect(http.clearanceFor('https://www.site.invalid/api')).toBeNull();
  });

  it('refuses the solver for guarded URLs as before', async () => {
    const { http, solves } = setup();
    await expect(
      http.request('https://www.site.invalid/a', { blockInternal: true })
    ).rejects.toThrow('unavailable for guarded');
    expect(solves).toHaveLength(0);
  });
});

describe('ClearanceJar', () => {
  const url = (href: string) => new URL(href);

  it('applies domain cookies to subdomains and host-only cookies to the host alone', () => {
    const jar = new ClearanceJar(() => 0);
    jar.store(url('https://a.example.invalid/'), 'UA', [
      { name: 'wide', value: '1', domain: '.example.invalid' },
      { name: 'own', value: '2' },
    ]);
    expect(jar.get(url('https://a.example.invalid/x'))?.cookie).toBe('wide=1; own=2');
    expect(jar.get(url('https://b.example.invalid/x'))?.cookie).toBe('wide=1');
    expect(jar.get(url('https://other.invalid/'))).toBeNull();
  });

  it('keeps a host-only cookie reported by its bare host off the subdomains', () => {
    const jar = new ClearanceJar(() => 0);
    jar.store(url('https://example.invalid/'), 'UA', [
      { name: 'own', value: '1', domain: 'example.invalid' },
      { name: 'wide', value: '2', domain: '.example.invalid' },
    ]);
    expect(jar.get(url('https://example.invalid/x'))?.cookie).toBe('own=1; wide=2');
    expect(jar.get(url('https://cdn.example.invalid/x'))?.cookie).toBe('wide=2');
  });

  it('sends Secure cookies over https only', () => {
    const jar = new ClearanceJar(() => 0);
    jar.store(url('https://site.invalid/'), 'UA', [
      { name: 'cf_clearance', value: 'ok', secure: true },
      { name: 'plain', value: '1' },
    ]);
    expect(jar.get(url('https://site.invalid/'))?.cookie).toBe('cf_clearance=ok; plain=1');
    expect(jar.get(url('http://site.invalid/'))?.cookie).toBe('plain=1');
  });

  it('drops cookies the solved host would not receive, and honours paths and expiry', () => {
    let now = 0;
    const jar = new ClearanceJar(() => now);
    jar.store(url('https://site.invalid/'), 'UA', [
      { name: 'ad', value: 'x', domain: '.ads.invalid' },
      { name: 'scoped', value: 'y', path: '/api', expires: 60 },
    ]);
    expect(jar.get(url('https://site.invalid/'))).toBeNull();
    expect(jar.get(url('https://site.invalid/api/list'))?.cookie).toBe('scoped=y');
    expect(jar.get(url('https://site.invalid/apix'))).toBeNull();
    now = 61_000;
    expect(jar.get(url('https://site.invalid/api/list'))).toBeNull();
  });

  it('forgets every solve covering a challenged host', () => {
    const jar = new ClearanceJar(() => 0);
    jar.store(url('https://a.example.invalid/'), 'UA', [
      { name: 'c', value: '1', domain: '.example.invalid' },
    ]);
    jar.invalidate(url('https://b.example.invalid/'));
    expect(jar.get(url('https://a.example.invalid/'))).toBeNull();
  });
});

describe('isChallenge', () => {
  it('recognises challenge pages but not block pages or ordinary errors', async () => {
    expect(await isChallenge(challengePage())).toBe(true);
    expect(
      await isChallenge(new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } }))
    ).toBe(true);
    expect(
      await isChallenge(
        new Response('<script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script>', {
          status: 503,
        })
      )
    ).toBe(true);
    expect(await isChallenge(new Response('DDoS-Guard check', { status: 403 }))).toBe(true);
    expect(await isChallenge(new Response('Sorry, you have been blocked', { status: 403 }))).toBe(
      false
    );
    expect(await isChallenge(new Response('Just a moment', { status: 200 }))).toBe(false);
  });
});
