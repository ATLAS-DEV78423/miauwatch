import type { LookupAddress } from 'node:dns';

import {
  type ExternalSubtitleFetchOptions,
  ExternalSubtitleRefusedError,
  fetchExternalSubtitle,
} from './external-subtitle-fetch';

const pub = async (hostname: string): Promise<LookupAddress[]> =>
  hostname === '127.0.0.1' ? [] : [{ address: '93.184.216.34', family: 4 }];

type FetchFn = NonNullable<ExternalSubtitleFetchOptions['fetch']>;
const ok = (body: string) => new Response(body, { status: 200 });

describe('guarded external subtitle fetch', () => {
  it('fetches a public track with its provider headers on its own origin', async () => {
    const fetchFn = jest
      .fn<ReturnType<FetchFn>, Parameters<FetchFn>>()
      .mockResolvedValue(ok('1\n'));
    const resolve = jest.fn(pub);
    const body = await fetchExternalSubtitle(
      {
        url: 'https://subs.example/en.srt?token=x',
        headers: { referer: 'https://ref.example/', cookie: 'a=1', host: 'evil.example' },
      },
      { fetch: fetchFn, resolve }
    );
    expect(body).toBe('1\n');
    expect(resolve).toHaveBeenCalledWith('subs.example');
    const headers = new Headers(fetchFn.mock.calls[0][1].headers);
    expect(headers.get('referer')).toBe('https://ref.example/');
    expect(headers.get('cookie')).toBe('a=1');
    // Reserved headers are never provider-controlled.
    expect(headers.get('host')).toBeNull();
  });

  it.each([
    'http://127.0.0.1/en.srt',
    'http://[::1]/en.srt',
    'http://169.254.169.254/latest/meta-data',
    'http://192.168.1.10/en.srt',
    'http://10.0.0.5/en.srt',
    'http://172.16.0.9/en.srt',
    'http://0.0.0.0/en.srt',
    'http://[fd00::1]/en.srt',
    'http://[fe80::1]/en.srt',
  ])('rejects the non-public IP literal %s without fetching', async url => {
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>();
    await expect(fetchExternalSubtitle({ url }, { fetch: fetchFn, resolve: pub })).rejects.toThrow(
      /internal|not a plain/
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects a hostname resolving to a private address', async () => {
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>();
    const resolve = jest.fn(
      async () => [{ address: '192.168.0.20', family: 4 }] as LookupAddress[]
    );
    await expect(
      fetchExternalSubtitle({ url: 'https://subs.example/en.srt' }, { fetch: fetchFn, resolve })
    ).rejects.toThrow(/internal/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects when any resolved address is private, even beside a public one', async () => {
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>();
    const resolve = jest.fn(
      async () =>
        [
          { address: '93.184.216.34', family: 4 },
          { address: '10.1.2.3', family: 4 },
        ] as LookupAddress[]
    );
    await expect(
      fetchExternalSubtitle({ url: 'https://subs.example/en.srt' }, { fetch: fetchFn, resolve })
    ).rejects.toThrow(/internal/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects a redirect to a private address', async () => {
    const fetchFn = jest
      .fn<ReturnType<FetchFn>, Parameters<FetchFn>>()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/x' } })
      );
    await expect(
      fetchExternalSubtitle(
        { url: 'https://subs.example/en.srt' },
        { fetch: fetchFn, resolve: pub }
      )
    ).rejects.toThrow(/internal|not a plain/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects more than 3 redirects but allows exactly 3', async () => {
    let hops = 0;
    const chain = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>(async () => {
      hops += 1;
      return hops <= 3
        ? new Response(null, {
            status: 302,
            headers: { location: `https://subs.example/r${hops}` },
          })
        : ok('done');
    });
    await expect(
      fetchExternalSubtitle({ url: 'https://subs.example/en.srt' }, { fetch: chain, resolve: pub })
    ).resolves.toBe('done');

    const loop = jest
      .fn<ReturnType<FetchFn>, Parameters<FetchFn>>()
      .mockImplementation(
        async () =>
          new Response(null, { status: 302, headers: { location: 'https://subs.example/again' } })
      );
    await expect(
      fetchExternalSubtitle({ url: 'https://subs.example/en.srt' }, { fetch: loop, resolve: pub })
    ).rejects.toThrow(/redirect/i);
    expect(loop).toHaveBeenCalledTimes(4);
  });

  it.each([
    'https://user:pass@subs.example/en.srt',
    'ftp://subs.example/en.srt',
    'file:///etc/passwd',
  ])('rejects %s without fetching', async url => {
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>();
    await expect(fetchExternalSubtitle({ url }, { fetch: fetchFn, resolve: pub })).rejects.toThrow(
      /not a plain/
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('strips all but non-sensitive provider headers on a cross-origin redirect, keeps them same-origin', async () => {
    const mk = (next: string) => {
      const calls: Headers[] = [];
      const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>(async (_url, init) => {
        calls.push(new Headers(init?.headers));
        return calls.length === 1
          ? new Response(null, { status: 302, headers: { location: next } })
          : ok('body');
      });
      return { fetchFn, calls };
    };
    const track = {
      url: 'https://subs.example/en.srt',
      headers: {
        cookie: 'a=1',
        authorization: 'Bearer x',
        referer: 'https://ref.example/',
        'x-api-key': 'secret',
        'user-agent': 'Provider/1.0',
      },
    };

    const cross = mk('https://other.example/en.srt');
    await fetchExternalSubtitle(track, { fetch: cross.fetchFn, resolve: pub });
    expect(cross.calls[1].get('cookie')).toBeNull();
    expect(cross.calls[1].get('authorization')).toBeNull();
    expect(cross.calls[1].get('referer')).toBeNull();
    expect(cross.calls[1].get('origin')).toBeNull();
    // A custom header may be a credential too: only the non-sensitive allowlist crosses origins.
    expect(cross.calls[1].get('x-api-key')).toBeNull();
    expect(cross.calls[1].get('user-agent')).toBe('Provider/1.0');

    const same = mk('/en2.srt');
    await fetchExternalSubtitle(track, { fetch: same.fetchFn, resolve: pub });
    expect(same.calls[1].get('cookie')).toBe('a=1');
    expect(same.calls[1].get('authorization')).toBe('Bearer x');
    expect(same.calls[1].get('referer')).toBe('https://ref.example/');
    expect(same.calls[1].get('x-api-key')).toBe('secret');
  });

  it('never sends provider credentials over plain http', async () => {
    const fetchFn = jest
      .fn<ReturnType<FetchFn>, Parameters<FetchFn>>()
      .mockResolvedValue(ok('1\n'));
    const credentials: Array<Record<string, string>> = [
      { authorization: 'Bearer x' },
      { cookie: 'a=1' },
      { 'x-api-key': 'k' },
    ];
    for (const headers of credentials)
      await expect(
        fetchExternalSubtitle(
          { url: 'http://subs.example/en.srt', headers },
          { fetch: fetchFn, resolve: pub }
        )
      ).rejects.toThrow(/plain http/);
    expect(fetchFn).not.toHaveBeenCalled();

    // Without credentials plain http is still allowed.
    await expect(
      fetchExternalSubtitle(
        { url: 'http://subs.example/en.srt', headers: { 'user-agent': 'Provider/1.0' } },
        { fetch: fetchFn, resolve: pub }
      )
    ).resolves.toBe('1\n');
  });

  it('drops credentials when an https track redirects to http on the same host', async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>(async (url, init) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) });
      return calls.length === 1
        ? new Response(null, { status: 302, headers: { location: 'http://subs.example/en.srt' } })
        : ok('body');
    });
    await fetchExternalSubtitle(
      { url: 'https://subs.example/en.srt', headers: { authorization: 'Bearer x' } },
      { fetch: fetchFn, resolve: pub }
    );
    expect(calls[1].url).toBe('http://subs.example/en.srt');
    expect(calls[1].headers.get('authorization')).toBeNull();
  });

  it('aborts a body over the size cap', async () => {
    const fetchFn = jest
      .fn<ReturnType<FetchFn>, Parameters<FetchFn>>()
      .mockResolvedValue(ok('x'.repeat(2 * 1024 * 1024 + 1)));
    await expect(
      fetchExternalSubtitle(
        { url: 'https://subs.example/en.srt' },
        { fetch: fetchFn, resolve: pub }
      )
    ).rejects.toThrow(/too large/i);
  });

  it('aborts on timeout', async () => {
    const fetchFn = jest.fn<ReturnType<FetchFn>, Parameters<FetchFn>>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    await expect(
      fetchExternalSubtitle(
        { url: 'https://subs.example/en.srt' },
        { fetch: fetchFn, resolve: pub, timeoutMs: 20 }
      )
    ).rejects.toThrow(/timed out|abort/i);
  });

  it.each([401, 403, 410])('maps %i to the refused (expired link) error', async status => {
    const fetchFn = jest
      .fn<ReturnType<FetchFn>, Parameters<FetchFn>>()
      .mockResolvedValue(new Response(null, { status }));
    const failure = await fetchExternalSubtitle(
      { url: 'https://subs.example/en.srt' },
      { fetch: fetchFn, resolve: pub }
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ExternalSubtitleRefusedError);
    expect((failure as ExternalSubtitleRefusedError).status).toBe(status);
    // The message carries the status only, never the URL.
    expect((failure as Error).message).not.toContain('subs.example');
  });

  it('fails other statuses as a download failure', async () => {
    const fetchFn = jest
      .fn<ReturnType<FetchFn>, Parameters<FetchFn>>()
      .mockResolvedValue(new Response(null, { status: 500 }));
    await expect(
      fetchExternalSubtitle(
        { url: 'https://subs.example/en.srt' },
        { fetch: fetchFn, resolve: pub }
      )
    ).rejects.toThrow(/download failed/);
  });
});
