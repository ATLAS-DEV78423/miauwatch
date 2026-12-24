import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient, localTransport, management } from '@miauwatch/contract';
import {
  type SourceCandidate,
  sources,
  type SourceSearchRequest,
} from '@miauwatch/service-contracts';
import { afterEach, expect, it } from 'bun:test';

import { LIMITS, type ScriptRequest, type ScriptResponse } from '../src/providers/script/protocol';
import { execute, FetchRefused, ScriptFailed } from '../src/providers/script/runtime';
import { hostAllowed, options, reply } from '../src/providers/script/session';
import { createSourcesService } from '../src/service';
import { fixtureFetch, fixtureResolver } from './http-fixture';

const BUNDLE = readFileSync(join(import.meta.dir, 'fixtures/scripts/nuvio-shaped.js'), 'utf8');
const never = new AbortController().signal;
type Answer = (request: ScriptRequest) => Promise<ScriptResponse>;
const offline: Answer = async () => {
  throw new FetchRefused('offline');
};
const run = (code: string, args: unknown[] = [], fetch: Answer = offline, signal = never) =>
  execute({ code, settings: {}, args, test: false }, signal, fetch);
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => error as ScriptFailed
  );
const ok = (url: string, text: string, extra: Partial<ScriptResponse> = {}): ScriptResponse => ({
  status: 200,
  statusText: 'OK',
  url,
  redirected: false,
  headers: {},
  cookies: [],
  text,
  binary: null,
  ...extra,
});

it('sees no host globals: no Bun, process, require or real network', async () => {
  const { streams } = await run(`module.exports.getStreams = () => [{
    bun: typeof Bun, process: typeof process, deno: typeof Deno,
    require: (() => { try { require('fs'); return 'loaded'; } catch (e) { return e.message; } })(),
    fetch: typeof fetch, timers: typeof setTimeout, ctor: (function(){ try { return (0).constructor.constructor('return Bun')(); } catch (e) { return 'threw'; } })(),
  }]`);
  expect(streams).toEqual([
    {
      bun: 'undefined',
      process: 'undefined',
      deno: 'undefined',
      require: 'Module fs is not available in this runtime',
      fetch: 'function',
      timers: 'function',
      ctor: 'threw',
    },
  ]);
});

it('provides the web helpers Nuvio bundles rely on', async () => {
  const { streams, logs } = await run(
    `globalThis.getStreams = function (id, type) {
      console.log('asked', id, type);
      return new Promise(function (r) { setTimeout(r, 20); }).then(function () {
        var b = Buffer.from('aGVsbG8=', 'base64');
        return [{
          b64: atob(btoa('ok')), buf: b.toString(), hex: Buffer.from([1, 255]).toString('hex'),
          utf8: new TextDecoder().decode(new TextEncoder().encode('ü€😀')),
          headers: new Headers({ 'X-A': '1' }).get('x-a'),
        }];
      });
    }`,
    ['7', 'movie']
  );
  expect(streams).toEqual([{ b64: 'ok', buf: 'hello', hex: '01ff', utf8: 'ü€😀', headers: '1' }]);
  expect(logs).toEqual(['asked 7 movie']);
});

it('passes binary bodies both ways and answers requests concurrently', async () => {
  let inFlight = 0;
  let peak = 0;
  const { streams } = await run(
    `module.exports.getStreams = function () {
      var urls = ['https://a.example.com/1', 'https://a.example.com/2', 'https://a.example.com/3'];
      return Promise.all(urls.map(function (u) {
        return fetch(u, { method: 'POST', body: new Uint8Array([0, 128, 255]) })
          .then(function (r) { return r.arrayBuffer(); })
          .then(function (b) { return Array.from(new Uint8Array(b)).join(','); });
      }));
    }`,
    [],
    async request => {
      expect(Buffer.from(request.body!, 'latin1')).toEqual(Buffer.from([0, 128, 255]));
      inFlight++;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(20);
      inFlight--;
      return ok(request.url, '', { binary: Buffer.from([0x47, 0xc3, 0x28]).toString('latin1') });
    }
  );
  expect(streams).toEqual(['71,195,40', '71,195,40', '71,195,40']);
  expect(peak).toBe(3);
});

it('keeps byte order marks and decodes Windows-1252 like a browser', async () => {
  const body = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
  const sent = await reply(new Response(body), new URL('https://a.example.com/'), false, true);
  expect(sent.binary).not.toBeNull();
  const { streams } = await run(
    `module.exports.getStreams = function () {
      return fetch('https://a.example.com/').then(function (r) { return r.arrayBuffer().then(function (b) {
          return [Array.from(new Uint8Array(b)).join(','),
            new TextDecoder('windows-1252').decode(new Uint8Array([0x80, 0x92, 0xe9]))];
        }); });
    }`,
    [],
    async () => sent
  );
  expect(streams).toEqual(['239,187,191,123,125', '€’é']);
  // A JSON body with a byte order mark still parses
  const parsed = await run(
    `module.exports.getStreams = () => fetch('https://a.example.com/').then(r => r.json()).then(j => [j]);`,
    [],
    async () => sent
  );
  expect(parsed.streams).toEqual([{}]);
});

it('measures script output in UTF-8 bytes', async () => {
  const wide = await failure(
    run(`module.exports.getStreams = () => [{ title: '€'.repeat(200000) }];`)
  );
  expect(wide?.message).toBe('Script output exceeds its limit');
});

it('stops scripts that spin, allocate, hang or are cancelled', async () => {
  const spin = await failure(run('module.exports.getStreams = () => { for (;;) {} }'));
  expect(spin?.message).toBe('Script exceeded its CPU time');
  const hog = await failure(
    run(
      'module.exports.getStreams = () => { const a = []; for (;;) a.push(new Array(1e6).fill(1)); }'
    )
  );
  expect(hog?.message).toBe('Script exceeded its memory');
  const stalled = await failure(run('module.exports.getStreams = () => new Promise(() => {})'));
  expect(stalled?.message).toBe('Script stopped without returning streams');
  const thrown = await failure(
    run('module.exports.getStreams = () => { console.log("before"); throw new Error("boom"); }')
  );
  expect(thrown).toMatchObject({ message: 'boom', logs: ['before'] });

  const controller = new AbortController();
  const started = Date.now();
  const waiting = failure(
    run(
      'module.exports.getStreams = () => fetch("https://a.example.com/")',
      [],
      () => new Promise<ScriptResponse>(() => {}),
      controller.signal
    )
  );
  setTimeout(() => controller.abort(new Error('cancelled')), 50);
  expect((await waiting)?.message).toBe('cancelled');
  expect(Date.now() - started).toBeLessThan(2000);
}, 20_000);

it('keeps the http.request helper: status, lower-case headers and text', async () => {
  const { streams } = await run(
    `module.exports.getStreams = function () {
      return http.request('https://a.example.com/x', { method: 'POST', body: 'q' }).then(function (r) { return [r]; });
    }`,
    [],
    async request => {
      expect(request).toMatchObject({ url: 'https://a.example.com/x', method: 'POST', body: 'q' });
      return ok(request.url, 'page', { status: 201, headers: { 'Content-Type': 'text/html' } });
    }
  );
  expect(streams).toEqual([
    { status: 201, headers: { 'content-type': 'text/html' }, text: 'page' },
  ]);
});

it('rejects fetches past the request limit without ending the call', async () => {
  let answered = 0;
  const { streams } = await run(
    `module.exports.getStreams = function () {
      var all = [];
      for (var i = 0; i < ${LIMITS.requests + 5}; i++)
        all.push(fetch('https://a.example.com/' + i).then(function () { return 'ok'; }, function (e) { return e.message; }));
      return Promise.all(all).then(function (r) { return r.filter(function (x) { return x !== 'ok'; }); });
    }`,
    [],
    async request => {
      answered++;
      return ok(request.url, 'x');
    }
  );
  expect(answered).toBe(LIMITS.requests);
  expect(streams).toEqual(Array(5).fill('fetch failed: Request limit reached'));
});

it('approves exact hosts and *.domain subdomains only', () => {
  const { hosts } = options({ allowedHosts: 'api.example.com, *.media.example.com' });
  expect(hostAllowed('api.example.com', hosts)).toBe(true);
  expect(hostAllowed('s1.media.example.com', hosts)).toBe(true);
  expect(hostAllowed('media.example.com', hosts)).toBe(false);
  expect(hostAllowed('evilmedia.example.com', hosts)).toBe(false);
  expect(hostAllowed('example.com', hosts)).toBe(false);
  expect(() => options({ allowedHosts: '*' })).toThrow();
  expect(() => options({ allowedHosts: '*.com' })).toThrow();
  expect(() => options({ allowedHosts: 'a.example.com/path' })).toThrow();
});

// ---- through the service: a Nuvio repository, host approval, search and resolution

const REPOSITORY = {
  name: 'Example scrapers',
  version: '1.0.0',
  scrapers: [
    {
      id: 'example-hls',
      name: 'Example HLS',
      filename: 'providers/example.js',
      version: '1.0.0',
      supportedTypes: ['movie', 'tv'],
      formats: ['m3u8'],
    },
  ],
};
const movie: SourceSearchRequest = {
  media: { kind: 'movie', tmdbId: 1, imdbId: 'tt0000001', title: 'Example Movie' },
  purpose: 'interactive',
};
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
const MASTER = 'https://s1.media.example.com/hls/master.m3u8';
const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function site(redirectTo = 'https://site.example.com/home') {
  const seen: { url: string; method: string; cookie: string | null; body?: string }[] = [];
  const handler = async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    seen.push({
      url: url.href,
      method: init.method ?? 'GET',
      cookie: headers.get('cookie'),
      ...(init.body ? { body: new TextDecoder().decode(init.body as Uint8Array) } : {}),
    });
    if (url.host === 'repo.example.com')
      return url.pathname === '/manifest.json'
        ? json(REPOSITORY)
        : new Response(BUNDLE, { headers: { 'content-type': 'text/javascript' } });
    if (url.host === 'api.example.com') return json({ title: 'Example Movie' });
    if (url.pathname === '/go')
      return new Response(null, {
        status: 302,
        headers: { location: redirectTo, 'set-cookie': 'sid=fresh; Path=/; Secure' },
      });
    if (url.pathname === '/api/search') {
      if (!headers.get('cookie')?.includes('sid='))
        return new Response('no session', { status: 403 });
      return json({ embed: btoa(MASTER) });
    }
    if (url.pathname === '/hls/probe')
      return new Response(new Uint8Array([0x47, 0x40, 0xff, 0x10]), {
        status: 206,
        headers: { 'content-type': 'application/octet-stream' },
      });
    return new Response('not found', { status: 404 });
  };
  return { seen, handler };
}

async function install(
  handler: (url: URL, init: RequestInit) => Promise<Response>,
  /** Configuration applied once the repository is installed. */
  later?: Record<string, string>
) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sources-script-'));
  dirs.push(dataDir);
  const created = createSourcesService({
    animeListsUrl: '',
    dataDir,
    resolveHost: fixtureResolver,
    keyFile: join(dataDir, '.key'),
    encryptionKey: 'test',
    fetch: fixtureFetch(handler),
  });
  stops.push(created.stop);
  const transport = localTransport(created.service);
  const config = createClient(management, transport);
  const values = { SOURCES_DISABLE_VPN_CHECK: 'true', SOURCES_HEDGE_MS: '10' };
  await config.applyConfig({ values });
  const client = createClient(sources, transport);
  await client.addRepository({ url: 'https://repo.example.com/manifest.json' });
  if (later) await config.applyConfig({ values: { ...values, ...later } });
  return client;
}

it('runs an installed Nuvio scraper and reports the hosts it still needs', async () => {
  const { seen, handler } = site();
  const client = await install(handler);
  const [provider] = (await client.providers()).filter(p => p.id === 'example-hls');
  expect(provider).toMatchObject({ kind: 'script', enabled: false });

  await client.updateProvider({
    id: 'example-hls',
    enabled: true,
    settings: {
      allowedHosts: 'api.example.com,site.example.com,*.media.example.com',
      scriptSettings: '{"lang":"it"}',
    },
  });
  const test = await client.testProvider({ id: 'example-hls' });
  expect(test.success).toBe(true);
  expect(test.message).toContain('2 streams, 1 usable');
  expect(test.message).toContain('Streams on unapproved hosts: other.example.net');
  expect(test.message).toContain('redirect 302 https://site.example.com/home cookies 1');

  // The script's own cookie, form body and settings reach the site; the host follows nothing.
  const post = seen.find(r => r.url.endsWith('/api/search'))!;
  expect(post).toMatchObject({ method: 'POST', cookie: 'sid=fresh' });
  expect(post.body).toBe('q=Example%20Movie&lang=it');
  expect(seen.some(r => r.url.endsWith('/home'))).toBe(false);

  const found: SourceCandidate[] = [];
  for await (const item of client.search({ ...movie, acceptHttp: true }))
    if (item.type === 'candidate' && item.candidate.transport === 'http')
      found.push(item.candidate);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ provider: 'example-hls' });
  const link = await client.resolveHttp({ ref: found[0]!.httpRef! });
  // Only playback headers survive: the script's cookie stays out of the sealed link.
  expect(link).toMatchObject({
    url: MASTER,
    format: 'hls',
    headers: {
      referer: 'https://site.example.com/',
      'user-agent': 'Mozilla/5.0 (Test) Scraper/1.0',
    },
    subtitles: [
      { url: 'https://s1.media.example.com/hls/en.vtt', language: 'en', label: 'English' },
    ],
  });
  expect(JSON.stringify(link)).not.toContain('sid=');
  const ref = found[0]!.httpRef!;
  expect(await client.renewHttp({ ref })).toEqual(link);
  await client.updateProvider({
    id: provider.id,
    settings: { allowedHosts: 'api.example.com,site.example.com' },
  });
  await expect(client.resolveHttp({ ref })).rejects.toThrow('no longer available');
});

it('refuses a followed redirect to an unapproved host and names it in the test', async () => {
  const { seen, handler } = site('https://tracker.example.org/collect');
  // This bundle follows the redirect itself (the default), unlike the fixture.
  const following = BUNDLE.replace(", redirect: 'manual'", '');
  const client = await install(async (url, init) =>
    url.pathname === '/providers/example.js' ? new Response(following) : handler(url, init)
  );
  await client.updateProvider({
    id: 'example-hls',
    enabled: true,
    settings: { allowedHosts: 'api.example.com,site.example.com,*.media.example.com' },
  });
  const test = await client.testProvider({ id: 'example-hls' });
  expect(test.success).toBe(false);
  expect(test.message).toContain('Requested unapproved hosts: tracker.example.org');
  expect(test.message).toContain('Host tracker.example.org is not approved');
  expect(seen.some(r => new URL(r.url).host === 'tracker.example.org')).toBe(false);
});

it('keeps a host session away from the script while it rotates', async () => {
  const { seen, handler } = site();
  const client = await install(handler);
  await client.updateProvider({
    id: 'example-hls',
    enabled: true,
    settings: {
      allowedHosts: 'api.example.com,site.example.com,*.media.example.com',
      scriptSettings: '{"expectPrivateSession":true}',
      session: 'https://site.example.com sid=secret',
    },
  });
  const test = await client.testProvider({ id: 'example-hls' });
  // The site's Set-Cookie went into the encrypted jar, not to the script.
  expect(test.success).toBe(true);
  expect(test.message).not.toContain('Last log:');
  expect(seen.find(r => r.url.endsWith('/go'))!.cookie).toBe('sid=secret');
  expect(seen.find(r => r.url.endsWith('/api/search'))!.cookie).toBe('sid=fresh');
  // Requests to other origins never carry it.
  expect(seen.filter(r => new URL(r.url).host !== 'site.example.com').every(r => !r.cookie)).toBe(
    true
  );
});

const grant = {
  allowedHosts: 'api.example.com,site.example.com,*.media.example.com',
  session: 'https://site.example.com sid=secret',
};

it('installs and loads a bundle that starts with a byte order mark', async () => {
  const { handler } = site();
  const client = await install(async (url, init) =>
    url.pathname === '/providers/example.js' ? new Response('\uFEFF' + BUNDLE) : handler(url, init)
  );
  const test = await client.testProvider({ id: 'example-hls' });
  expect(test.message).toStartWith('Loaded getStreams');
  expect(test.success).toBe(true);
});

it('checks protection right before the live sample, and still loads the script offline', async () => {
  const { seen, handler } = site();
  const client = await install(
    async (url, init) =>
      url.host === 'api.nordvpn.com' ? Response.json({ protected: false }) : handler(url, init),
    { SOURCES_DISABLE_VPN_CHECK: 'false' }
  );
  const id = 'example-hls';
  expect((await client.testProvider({ id })).success).toBe(true);
  await client.updateProvider({ id, enabled: true, settings: grant });
  expect(await client.testProvider({ id })).toEqual({
    success: false,
    message: 'Live script tests require a protected connection',
  });
  expect(seen.filter(r => new URL(r.url).host === 'site.example.com')).toHaveLength(0);
});

it('charges live script tests against the provider budget', async () => {
  const { handler, seen } = site();
  const client = await install(handler);
  const id = 'example-hls';
  await client.updateProvider({ id, enabled: true, settings: { ...grant, dailyBudget: '1' } });
  expect(await client.testProvider({ id })).toEqual({
    success: false,
    message: 'Daily request budget reached',
  });
  expect(seen.filter(r => new URL(r.url).origin === 'https://site.example.com')).toHaveLength(0);
});

for (const status of [401, 200]) {
  it(
    'requires reconnection after ' +
      (status === 401 ? 'a 401' : 'cookie deletion') +
      ' even when the script catches errors',
    async () => {
      const { handler } = site();
      const id = 'example-hls';
      let valid = false;
      const cookies: string[] = [];
      const client = await install(async (url, init) => {
        if (url.pathname === '/go') {
          cookies.push(new Headers(init.headers).get('cookie') ?? '');
          if (!valid)
            return new Response(null, {
              status,
              headers: { 'Set-Cookie': 'sid=; Max-Age=0; Path=/; Secure' },
            });
        }
        return handler(url, init);
      });
      const view = await client.updateProvider({ id, enabled: true, settings: grant });
      expect(JSON.stringify(view)).not.toContain('sid=secret');
      for (let i = 0; i < 2; i++) {
        const result = await client.testProvider({ id });
        expect(result.success).toBe(false);
        expect(result.message).toContain('Session expired');
      }
      expect(cookies).toEqual(['sid=secret']);
      valid = true;
      await client.updateProvider({
        id,
        settings: { session: 'https://site.example.com sid=replacement' },
      });
      expect((await client.testProvider({ id })).success).toBe(true);
      expect(cookies).toEqual(['sid=secret', 'sid=replacement']);
    }
  );
}

it('pins a bundle until its version changes, then requires fresh grants', async () => {
  const { handler, seen } = site();
  let version = '1';
  const client = await install(async (url, init) =>
    url.pathname === '/manifest.json'
      ? json({ ...REPOSITORY, scrapers: [{ ...REPOSITORY.scrapers[0], version }] })
      : handler(url, init)
  );
  const id = 'example-hls';
  const installed = await client.updateProvider({ id, enabled: true, settings: grant });
  const refresh = () => client.refreshRepository({ id: installed.repositoryId! });
  await refresh();
  expect((await client.testProvider({ id })).success).toBe(true);
  expect(seen.filter(r => r.url.endsWith('example.js'))).toHaveLength(1);
  version = '2';
  await refresh();
  const changed = (await client.providers()).find(p => p.id === id)!;
  expect(changed.enabled).toBe(false);
  expect(changed.settings).toEqual({});
  expect((await client.testProvider({ id })).success).toBe(true);
  expect(seen.filter(r => r.url.endsWith('example.js'))).toHaveLength(2);
});

// A real repository can be supplied locally. No remote bundle is imported by
// Bun, and even a malicious manifest can only name files in the fixture map.
const external = process.env.NUVIO_PROVIDERS_DIR;
it.skipIf(!external)(
  'imports and validates every advertised external Nuvio bundle offline',
  async () => {
    const manifest = JSON.parse(readFileSync(join(external!, '..', 'manifest.json'), 'utf8'));
    const client = await install(async url => {
      if (url.hostname !== 'repo.example.com') throw Error('Network disabled');
      if (url.pathname === '/manifest.json') return json(manifest);
      if (!/^\/providers\/[a-zA-Z0-9._-]+\.js$/.test(url.pathname))
        throw Error('Unexpected bundle path');
      return new Response(readFileSync(join(external!, url.pathname.slice('/providers/'.length))));
    });
    const scripts = (await client.providers()).filter(p => p.kind === 'script');
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts).toHaveLength(manifest.scrapers.length);
    for (const provider of scripts) {
      expect(provider.enabled).toBe(false);
      const result = await client.testProvider({ id: provider.id });
      expect(result.success, provider.name + ' ' + result.message).toBe(true);
    }
  },
  30000
);

// A synthetic scraper returning generated `data:` master playlists, as DualSync-style scrapers do:
// a video variant joined with audio and subtitles served apart. Example hosts only.
const INLINE_BUNDLE = `
function master(token, audioHost) {
  var q = '?t=' + token;
  return '#EXTM3U\\n' +
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Italiano",LANGUAGE="it",DEFAULT=YES,URI="https://' + audioHost + '/a/it.m3u8' + q + '"\\n' +
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="Italiano",LANGUAGE="it",URI="https://cdn.media.example.com/s/it.m3u8' + q + '"\\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AUDIO="aud",SUBTITLES="sub"\\n' +
    'https://cdn.media.example.com/v/1080.m3u8' + q + '\\n';
}
function getStreams() {
  return fetch('https://api.example.com/3/token').then(function (res) { return res.json(); })
    .then(function (found) {
      var data = 'data:application/vnd.apple.mpegurl;base64,';
      return [
        { name: 'Dual', title: 'Example Movie 1080p', type: 'hls',
          url: data + btoa(master(found.token, 'audio.media.example.com')),
          headers: { Referer: 'https://site.example.com/' } },
        { name: 'Elsewhere', title: 'Example Movie other audio',
          url: data + btoa(master(found.token, 'other.example.net')) },
        { name: 'Relative', title: 'Example Movie relative',
          url: data + btoa('#EXTM3U\\n#EXT-X-STREAM-INF:BANDWIDTH=1\\nv.m3u8\\n') },
      ];
    });
}
globalThis.getStreams = getStreams;
`;

it('takes a data: master playlist whose URIs are all on approved hosts, and renews it', async () => {
  let token = 0;
  const client = await install(async url => {
    if (url.host === 'repo.example.com')
      return url.pathname === '/manifest.json' ? json(REPOSITORY) : new Response(INLINE_BUNDLE);
    if (url.href === 'https://api.example.com/3/token') return json({ token: ++token });
    return new Response('not found', { status: 404 });
  });
  const id = 'example-hls';
  await client.updateProvider({
    id,
    enabled: true,
    settings: { allowedHosts: 'api.example.com,*.media.example.com' },
  });
  const test = await client.testProvider({ id });
  expect(test.message).toContain('3 streams, 1 usable');
  expect(test.message).toContain(
    'Streams on unapproved hosts: other.example.net, invalid inline playlist'
  );

  const found: SourceCandidate[] = [];
  for await (const item of client.search({ ...movie, acceptHttp: true }))
    if (item.type === 'candidate') found.push(item.candidate);
  expect(found).toHaveLength(1);
  const ref = found[0]!.httpRef!;
  const link = await client.resolveHttp({ ref });
  expect(link).toMatchObject({
    url: `https://cdn.media.example.com/v/1080.m3u8?t=${token}`,
    format: 'hls',
    headers: { referer: 'https://site.example.com/' },
  });
  expect(link.playlist).toContain(`https://audio.media.example.com/a/it.m3u8?t=${token}`);
  expect(link.playlist).toContain('#EXT-X-MEDIA:TYPE=SUBTITLES');

  // Renewal asks the script again and picks the same master, with its fresh tokens.
  const renewed = await client.renewHttp({ ref });
  expect(renewed.url).toBe(`https://cdn.media.example.com/v/1080.m3u8?t=${token}`);
  expect(renewed.playlist).toContain(`/a/it.m3u8?t=${token}`);
  expect(renewed.playlist).not.toBe(link.playlist);

  // Revoking a host only the master's audio is on revokes the sealed link.
  await client.updateProvider({
    id,
    settings: { allowedHosts: 'api.example.com,cdn.media.example.com' },
  });
  await expect(client.resolveHttp({ ref })).rejects.toThrow('no longer available');
});

it('renews inline masters that share their video but not their audio, each its own', async () => {
  let token = 0;
  const bundle = INLINE_BUNDLE.replace(
    /return \[\n[\s\S]*?\n {6}\];/,
    `return ['audio-a', 'audio-b'].map(function (host) {
        return { name: 'Dual', title: 'Example Movie 1080p', type: 'hls',
          url: data + btoa(master(found.token, host + '.media.example.com')) };
      });`
  );
  const client = await install(async url => {
    if (url.host === 'repo.example.com')
      return url.pathname === '/manifest.json' ? json(REPOSITORY) : new Response(bundle);
    if (url.href === 'https://api.example.com/3/token') return json({ token: ++token });
    return new Response('not found', { status: 404 });
  });
  await client.updateProvider({
    id: 'example-hls',
    enabled: true,
    settings: { allowedHosts: 'api.example.com,*.media.example.com' },
  });
  const refs: string[] = [];
  for await (const item of client.search({ ...movie, acceptHttp: true }))
    if (item.type === 'candidate') refs.push(item.candidate.httpRef!);
  expect(refs).toHaveLength(2);
  const hosts: string[] = [];
  for (const ref of refs) {
    const before = /audio-[ab]/.exec((await client.resolveHttp({ ref })).playlist!)![0];
    const renewed = await client.renewHttp({ ref });
    expect(renewed.playlist).toContain(`https://${before}.media.example.com/a/it.m3u8?t=${token}`);
    hosts.push(before);
  }
  expect(hosts.sort()).toEqual(['audio-a', 'audio-b']);
});
