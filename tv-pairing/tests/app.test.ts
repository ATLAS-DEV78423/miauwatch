import { describe, expect, it } from 'bun:test';

import {
  type AnnouncedServer,
  clientIpFrom,
  createDiscoveryApp,
  networkKey,
  normalizeServerUrl,
} from '../src/app';
import { RateLimiter } from '../src/rate-limit';

const HOME = '203.0.113.1';
const NEIGHBOUR = '198.51.100.7';

const setupTest = (options: Parameters<typeof createDiscoveryApp>[0] = {}) => {
  let time = 1_000_000;
  const app = createDiscoveryApp({ now: () => time, ...options });
  const post = (body: unknown, ip = HOME, headers: Record<string, string> = {}) =>
    app.fetch(
      new Request('https://pair.test/v1/discovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
      ip
    );
  const announce = (body: Record<string, unknown>, ip?: string) =>
    post({ role: 'server', id: 'server-one', urls: ['http://192.168.1.10:3000'], ...body }, ip);
  const lookup = async (ip?: string) =>
    ((await (await post({ role: 'client' }, ip)).json()) as { servers: AnnouncedServer[] }).servers;
  return {
    app,
    post,
    announce,
    lookup,
    advance: (ms: number) => {
      time += ms;
    },
  };
};

describe('tv discovery', () => {
  it('gives a TV the servers announced from its public IP', async () => {
    const { announce, lookup } = setupTest();

    const response = await announce({ name: 'Home', urls: ['http://192.168.1.10:3000/'] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ announceInterval: 120 });

    expect(await lookup()).toEqual([
      {
        id: 'server-one',
        name: 'Home',
        urls: ['http://192.168.1.10:3000'],
        lastSeen: new Date(1_000_000).toISOString(),
      },
    ]);
    expect(await lookup(NEIGHBOUR)).toEqual([]);
  });

  it('forgets a server that stops announcing', async () => {
    const { announce, lookup, advance, app } = setupTest();
    await announce({});

    advance(4 * 60_000);
    await announce({});
    advance(4 * 60_000);
    expect(await lookup()).toHaveLength(1);

    advance(60_000);
    expect(await lookup()).toEqual([]);
    expect(app.networks).toBe(0);
  });

  it('replaces a server announcement and lists the latest first', async () => {
    const { announce, lookup, advance } = setupTest();
    await announce({ id: 'server-one' });
    advance(1000);
    await announce({ id: 'server-two' });
    advance(1000);
    await announce({ id: 'server-one', urls: ['http://192.168.1.11:3000'] });

    const servers = await lookup();
    expect(servers.map(server => server.id)).toEqual(['server-one', 'server-two']);
    expect(servers[0]).toMatchObject({ urls: ['http://192.168.1.11:3000'] });
  });

  it('keeps a bounded number of servers per network', async () => {
    const { announce, lookup } = setupTest({ maxServersPerNetwork: 2 });
    await announce({ id: 'server-one' });
    await announce({ id: 'server-two' });
    await announce({ id: 'server-three' });

    expect((await lookup()).map(server => server.id)).toEqual(['server-three', 'server-two']);
  });

  it('matches IPv6 clients by their /64', async () => {
    const { announce, lookup } = setupTest();
    await announce({}, '2001:db8:1:2::10');

    expect(await lookup('2001:0db8:0001:0002:aaaa::1')).toHaveLength(1);
    expect(await lookup('2001:db8:1:3::10')).toEqual([]);
  });

  it('rejects malformed announcements', async () => {
    const { announce, post } = setupTest();

    expect((await announce({ id: 'short' })).status).toBe(400);
    expect((await announce({ urls: [] })).status).toBe(400);
    expect((await announce({ urls: ['http://x.example/path'] })).status).toBe(400);
    expect((await announce({ urls: ['http://8.8.8.8:3000'] })).status).toBe(400);
    expect((await announce({ urls: ['ftp://x.example'] })).status).toBe(400);
    expect((await post({ role: 'admin' })).status).toBe(400);
  });

  it('rate limits each network', async () => {
    const { lookup, post } = setupTest({ requestsPerMinute: 2 });
    await lookup();
    await lookup();

    expect((await post({ role: 'client' })).status).toBe(429);
    expect((await post({ role: 'client' }, NEIGHBOUR)).status).toBe(200);
  });

  it('caps the networks it keeps', async () => {
    const { announce } = setupTest({ maxNetworks: 1 });
    await announce({});

    expect((await announce({}, NEIGHBOUR)).status).toBe(503);
  });

  it('defaults to 2000 networks', async () => {
    const { announce } = setupTest();
    for (let i = 0; i < 2000; i++) {
      expect((await announce({}, `10.0.${i >> 8}.${i & 255}`)).status).toBe(200);
    }

    expect((await announce({}, '10.4.0.1')).status).toBe(503);
  });

  it('caps total announced servers across networks', async () => {
    const { announce, lookup } = setupTest({ maxTotalServers: 2 });
    expect((await announce({ id: 'server-one' }, '10.0.0.1')).status).toBe(200);
    expect((await announce({ id: 'server-two' }, '10.0.0.2')).status).toBe(200);
    expect((await announce({ id: 'server-three' }, '10.0.0.3')).status).toBe(503);

    expect((await announce({ id: 'server-one' }, '10.0.0.1')).status).toBe(200);
    expect(await lookup('10.0.0.3')).toEqual([]);
  });

  it('sends no CORS headers by default', async () => {
    const { app, post } = setupTest();
    const options = await app.fetch(
      new Request('https://pair.test/v1/discovery', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
      HOME
    );

    expect(options.status).toBe(204);
    expect(options.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(
      (await post({ role: 'client' }, HOME, { Origin: 'https://evil.example' })).headers.get(
        'Access-Control-Allow-Origin'
      )
    ).toBeNull();
  });

  it('allows the opaque origin used by the packaged TV app', async () => {
    const { app, post } = setupTest();
    const options = await app.fetch(
      new Request('https://pair.test/v1/discovery', {
        method: 'OPTIONS',
        headers: { Origin: 'null' },
      }),
      HOME
    );

    expect(options.headers.get('Access-Control-Allow-Origin')).toBe('null');
    expect(
      (await post({ role: 'client' }, HOME, { Origin: 'null' })).headers.get(
        'Access-Control-Allow-Origin'
      )
    ).toBe('null');
  });

  it('only allows exact configured origins', async () => {
    const { app, post } = setupTest({ allowedOrigins: ['https://tv.example'] });
    const options = (origin: string) =>
      app.fetch(
        new Request('https://pair.test/v1/discovery', {
          method: 'OPTIONS',
          headers: { Origin: origin },
        }),
        HOME
      );

    expect((await options('https://tv.example')).status).toBe(204);
    expect((await options('https://tv.example')).headers.get('Access-Control-Allow-Origin')).toBe(
      'https://tv.example'
    );
    expect(
      (await post({ role: 'client' }, HOME, { Origin: 'https://tv.example' })).headers.get(
        'Access-Control-Allow-Origin'
      )
    ).toBe('https://tv.example');
    expect(
      (await options('https://tv.example.evil')).headers.get('Access-Control-Allow-Origin')
    ).toBeNull();
    expect(
      (await post({ role: 'client' }, HOME, { Origin: 'https://tv.example.evil' })).headers.get(
        'Access-Control-Allow-Origin'
      )
    ).toBeNull();
  });
});

describe('clientIpFrom', () => {
  it('ignores the client IP header unless the peer is trusted', () => {
    expect(clientIpFrom('9.9.9.9', '203.0.113.1', [])).toBe('203.0.113.1');
    expect(clientIpFrom('9.9.9.9', '203.0.113.1', ['203.0.113.1'])).toBe('9.9.9.9');
    expect(clientIpFrom(' 1.1.1.1, 9.9.9.9 ', '203.0.113.1', ['203.0.113.0/24'])).toBe('9.9.9.9');
    expect(clientIpFrom('9.9.9.9', undefined, ['203.0.113.1'])).toBe('unknown');
    expect(clientIpFrom(null, '203.0.113.1', ['203.0.113.1'])).toBe('203.0.113.1');
  });

  it('matches IPv4 and IPv6 CIDRs without mixing address families', () => {
    expect(clientIpFrom('9.9.9.9', '10.1.2.3', ['10.0.0.0/8'])).toBe('9.9.9.9');
    expect(clientIpFrom('9.9.9.9', '11.1.2.3', ['10.0.0.0/8'])).toBe('11.1.2.3');
    expect(clientIpFrom('9.9.9.9', '192.168.1.9', ['192.168.1.0/24'])).toBe('9.9.9.9');
    expect(clientIpFrom('9.9.9.9', '2001:db8:1::5', ['2001:db8::/32'])).toBe('9.9.9.9');
    expect(clientIpFrom('9.9.9.9', '2001:db9::5', ['2001:db8::/32'])).toBe('2001:db9::5');
    expect(clientIpFrom('9.9.9.9', '10.0.0.1', ['::1/128'])).toBe('10.0.0.1');
    expect(clientIpFrom('9.9.9.9', 'nope', ['10.0.0.0/8'])).toBe('nope');
  });
});

describe('RateLimiter', () => {
  it('keeps its window map bounded', () => {
    const limiter = new RateLimiter(30, 60_000, () => 0, 2);
    expect(limiter.take('a')).toBe(true);
    expect(limiter.take('b')).toBe(true);
    expect(limiter.take('c')).toBe(true);
    expect(limiter.size).toBe(2);
    expect(limiter.take('a')).toBe(true);
  });
});

describe('networkKey', () => {
  it('keeps IPv4 addresses and the /64 of IPv6 ones', () => {
    expect(networkKey('203.0.113.1')).toBe('203.0.113.1');
    expect(networkKey('::ffff:203.0.113.1')).toBe('203.0.113.1');
    expect(networkKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(networkKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });
});

describe('normalizeServerUrl', () => {
  it('keeps the origin', () => {
    expect(normalizeServerUrl('http://192.168.1.10:3000/')).toBe('http://192.168.1.10:3000');
    expect(normalizeServerUrl('http://u:p@x.example')).toBeNull();
    expect(normalizeServerUrl('http://192.168.1.10/' + 'x'.repeat(300))).toBeNull();
  });

  it('allows loopback, RFC1918, link-local, ULA and mDNS hosts', () => {
    for (const url of [
      'http://10.0.0.1',
      'http://172.16.5.4:3000',
      'http://172.31.255.255',
      'http://192.168.1.10:3000',
      'http://127.0.0.1:3000',
      'http://169.254.1.1',
      'http://[::1]:3000',
      'http://[fe80::1]',
      'http://[fc00::1]',
      'http://[fd12:3456::1]',
      'http://localhost:3000',
      'http://nas.local:3000',
    ]) {
      expect(normalizeServerUrl(url)).not.toBeNull();
    }
  });

  it('rejects public hosts', () => {
    for (const url of [
      'http://8.8.8.8',
      'http://203.0.113.1',
      'http://172.32.0.1',
      'http://[2001:4860:4860::8888]',
      'http://example.com',
    ]) {
      expect(normalizeServerUrl(url)).toBeNull();
    }
  });
});
