import { configureFakerSeed } from '@__test-utils__/utils';
import {
  defineService,
  type ManagedConfiguration,
  type RunningServer,
  serve,
} from '@miauwatch/contract';
import { mediaLoad, type SourceDescriptor, syncKey } from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';
import { ErrorWithStatus } from '@errors/error-with-status.error';
import type { ConfigurationService } from '@services/configuration/configuration.service';
import type { PlaybackTarget } from '@services/playback/playback-target';

import {
  type LinkResolver,
  MediaLoadClientService,
  type StorageHandoff,
} from './media-load-client.service';

const until = async (check: () => boolean) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > 3_000) throw new Error('Condition not met in time');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

const SECURITY_KEY = Buffer.alloc(32, 7).toString('base64');

const unused = () => {
  throw new Error('not used by this test');
};

/**
 * A served media-load. Scrapes answer 9 seeders (or time out for hashes starting with f); reads
 * echo the Range they received; sources are known once described, until `forget()`.
 */
const startMediaLoad = async () => {
  const calls: string[] = [];
  const sources = new Map<number, SourceDescriptor>();
  /** Http sources' links, by source id; `refuseLinks()` drops them as a host refusing would. */
  const links = new Map<number, string>();
  const importState = { imported: false, batches: [] as number[][] };
  const playbackListeners = new Set<(payload: { activeSourceIds: number[] }) => void>();
  const configuration: ManagedConfiguration = {
    getSchema: () => ({ groups: [] }),
    ready: true,
    test: async () => ({ success: true, mode: 'validation', message: 'ok' }),
    applyRemote: async () => {
      calls.push('applyConfig');
      return { success: true, activated: true };
    },
    clearRemote: async () => ({ success: true, activated: false }),
    subscribe: () => () => undefined,
  };
  const known = (sourceId: number, fail: (code: 'unknown_source') => never) => {
    if (!sources.has(sourceId)) fail('unknown_source');
  };
  const service = defineService({
    info: { id: 'media-load', name: 'Media load', description: 'Fake', version: '1' },
    configuration,
  }).implement(mediaLoad, {
    attach: ({ securityKey }) => {
      calls.push(`attach:${securityKey}`);
    },
    timeCoverage: async ({ start }) => ({
      verifiedThroughSeconds: 'seconds' in start ? start.seconds + 30 : null,
      covered: false,
      durationSeconds: 100,
      ranges: [],
    }),
    swarmStats: async ({ hash, trackers }, ctx) => {
      if (trackers) calls.push(`trackers:${trackers.join(',')}`);
      if (hash.startsWith('f'))
        return ctx.fail('scrape_timeout', `Scrape request timed out for ${hash}`);
      // No tracker knows a "d" swarm; the DHT found 6 peers
      return hash.startsWith('d')
        ? { complete: 0, incomplete: 0, dhtPeers: 6 }
        : { complete: 9, incomplete: 3 };
    },
    putSource: ({ source }) => {
      calls.push(`put:${source.id}:${source.file ? 'file' : 'nofile'}`);
      sources.set(source.id, source);
    },
    sourceMetadataFile: () => ({ file: Buffer.from('torrent').toString('base64') }),
    putLink: ({ sourceId, link }, ctx) => {
      known(sourceId, ctx.fail);
      calls.push(`link:${sourceId}:${link.url}`);
      links.set(sourceId, link.url);
    },
    predownload: ({ target }, ctx) => {
      known(target.sourceId, ctx.fail);
      if (sources.get(target.sourceId)?.transport === 'http' && !links.has(target.sourceId))
        ctx.fail('source_link_expired', 'No link');
      if (links.get(target.sourceId) === 'https://cdn.invalid/expired') {
        links.delete(target.sourceId);
        ctx.fail('source_link_expired', 'Refused');
      }
      calls.push(`predownload:${target.sourceId}`);
      return true;
    },
    isFileComplete: unused,
    resolveLayout: unused,
    mediaFiles: unused,
    prepareSubtitleFiles: unused,
    playbackHealth: unused,
    releaseClaims: unused,
    warmSource: unused,
    pauseSource: unused,
    promoteSource: unused,
    isRangeVerified: unused,
    rangeProgress: unused,
    playbackActivity: () => ({ activeSourceIds: [] }),
    playbackChanged: emit => {
      playbackListeners.add(emit);
      return () => playbackListeners.delete(emit);
    },
    layoutKnown: () => () => undefined,
    storageStates: ({ sourceIds }) =>
      sourceIds.map(sourceId => ({
        sourceId,
        verifiedBytes: 1,
        allocatedBytes: 2,
        downloaded: 10_000,
        videoComplete: true,
        localOnly: false,
      })),
    storageInventory: unused,
    playbackFits: unused,
    removeStorage: ({ sourceId }) => {
      calls.push(`removeStorage:${sourceId}`);
      return { status: 'not_found' as const };
    },
    storageBitfields: unused,
    piecesChanged: () => () => undefined,
    transferHistory: unused,
    transferBuckets: unused,
    vpnHistory: unused,
    importStatus: () => {
      calls.push('importStatus');
      return { imported: importState.imported };
    },
    importStorage: ({ items }) => {
      importState.batches.push(items.map(item => item.source.id));
      return { imported: items.length, skipped: 0 };
    },
    completeImport: () => {
      calls.push('completeImport');
      importState.imported = true;
      return { imported: importState.batches.flat().length };
    },
    requestRemux: ({ target, plan, priority }, ctx) => {
      known(target.sourceId, ctx.fail);
      calls.push(`remuxSubtitles:${plan.subtitles.length}`);
      calls.push(`requestRemux:${target.sourceId}:${priority}:${plan.audio.length}`);
      return {
        sourceId: target.sourceId,
        filePath: target.filePath,
        state: 'queued' as const,
        priority,
        readySeconds: 0,
        durationSeconds: plan.durationSeconds,
        bytes: 0,
        subtitles: [],
      };
    },
    remuxStatus: () => null,
    remuxChanged: () => () => undefined,
    requestSync: ({ request, priority }) => ({
      key: syncKey(request),
      request,
      state: 'queued' as const,
      priority,
    }),
    syncStatus: () => null,
    syncChanged: () => () => undefined,
    readRemux: ({ name }, ctx) =>
      name === 'index.m3u8'
        ? new Response(`remux range=${ctx.headers.get('range') ?? 'none'}`)
        : ctx.fail('remux_not_found', 'The remux has no such file'),
    read: ({ target }, ctx) => {
      known(target.sourceId, ctx.fail);
      if (target.filePath === 'missing.mkv')
        return ctx.fail('source_file_unavailable', 'Requested file is not part of this source');
      return new Response(`range=${ctx.headers.get('range') ?? 'none'}`, { status: 206 });
    },
  });
  const server = await serve(service, { hostname: '127.0.0.1', port: 0 });
  return {
    server,
    calls,
    importState,
    forget: () => sources.clear(),
    refuseLinks: () => links.clear(),
    emitPlayback: (activeSourceIds: number[]) =>
      playbackListeners.forEach(emit => emit({ activeSourceIds })),
  };
};

const source = (overrides: Partial<ContentSource> = {}) =>
  ({
    id: 5,
    hash: 'a'.repeat(40),
    magnetLink: `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
    size: 1000,
    ...overrides,
  }) as ContentSource;

const target = (filePath = 'movie.mkv', from = source()): PlaybackTarget => ({
  source: from,
  filePath,
  matchKind: 'movie',
});

describe('MediaLoadClientService', () => {
  const servers: RunningServer[] = [];
  const clients: MediaLoadClientService[] = [];

  beforeAll(() => configureFakerSeed());

  afterEach(async () => {
    clients.splice(0).forEach(client => client.stop());
    await Promise.all(servers.splice(0).map(server => server.stop()));
  });

  const setupTest = async (handoff?: StorageHandoff, linkResolver?: LinkResolver) => {
    const fake = await startMediaLoad();
    servers.push(fake.server);
    const client = new MediaLoadClientService({
      getDynamic: jest.fn(
        (key: string) =>
          ({
            MEDIA_LOAD_SERVICE_URL: `http://127.0.0.1:${fake.server.port}`,
            MEDIA_LOAD_SERVICE_TIMEOUT_MS: '2000',
          })[key]
      ),
      getOrThrow: jest.fn(
        (key: string) => ({ SOURCE_SECURITY_KEY: SECURITY_KEY, PRELOAD_WARM_TARGET: 64n })[key]
      ),
      registerRemoteConfiguration: jest.fn(),
      getServiceConfigSnapshot: jest.fn(() => ({})),
    } as unknown as ConfigurationService);
    clients.push(client);
    if (handoff) client.setStorageHandoff(handoff);
    if (linkResolver) client.setLinkResolver(linkResolver);
    await client.initialize();
    await until(() => client.isReady());
    return { client, ...fake };
  };

  it('sends the security key before the configuration', async () => {
    const { calls } = await setupTest();
    expect(calls.slice(0, 2)).toEqual([`attach:${SECURITY_KEY}`, 'applyConfig']);
  });

  it('returns seeders and leechers as broadcasters and watchers', async () => {
    const { client } = await setupTest();
    await expect(client.swarmStats('a'.repeat(40))).resolves.toEqual({
      broadcasters: 9,
      watchers: 3,
    });
  });

  it("sends the source's own trackers and counts DHT peers as seeders when no tracker knows any", async () => {
    const { client, calls } = await setupTest();
    const tracker = 'udp://own.example:6969/announce';
    await expect(client.swarmStats('d'.repeat(40), [tracker])).resolves.toEqual({
      broadcasters: 6,
      watchers: 0,
    });
    expect(calls).toContain(`trackers:${tracker}`);
  });

  it('turns engine errors into ErrorWithStatus with the contract code', async () => {
    const { client } = await setupTest();
    const scrape = await client.swarmStats('f'.repeat(40)).catch((e: unknown) => e);
    expect(scrape).toBeInstanceOf(ErrorWithStatus);
    expect(scrape).toMatchObject({ status: 'scrape_timeout' });

    const read = await client.streamFile(target('missing.mkv')).catch((e: unknown) => e);
    expect(read).toBeInstanceOf(ErrorWithStatus);
    expect(read).toMatchObject({ status: 'source_file_unavailable' });
  });

  it('describes a source once, again when it gains its file, and after the service forgets it', async () => {
    const { client, calls, forget } = await setupTest();
    await client.predownload(target(), { kind: 'watched', ownerKey: 'user:1' });
    await client.predownload(target(), { kind: 'watched', ownerKey: 'user:1' });
    await client.predownload(target('movie.mkv', source({ file: Buffer.from('torrent') })), {
      kind: 'watched',
      ownerKey: 'user:1',
    });
    forget();
    await client.predownload(target(), { kind: 'watched', ownerKey: 'user:1' });

    expect(calls.filter(call => /^(put|predownload)/.test(call))).toEqual([
      'put:5:nofile',
      'predownload:5',
      'predownload:5',
      'put:5:file',
      'predownload:5',
      'put:5:nofile',
      'predownload:5',
    ]);
  });

  it('describes an http source and sends it a fresh link when it has none or it was refused', async () => {
    let resolved = 0;
    const renewals: boolean[] = [];
    const { client, calls, refuseLinks } = await setupTest(undefined, async (source, renew) => {
      renewals.push(renew);
      return {
        url: `https://cdn.invalid/${source.url}/${++resolved}`,
        headers: { referer: 'https://site.invalid/' },
      };
    });
    const http = source({
      id: 7,
      hash: 'b'.repeat(40),
      magnetLink: '',
      transport: 'http',
      filename: 'Episode 01.mp4',
      url: 'sealed',
    });
    const claim = { kind: 'watched', ownerKey: 'user:1' } as const;
    await client.predownload(target('Episode 01.mp4', http), claim);
    await client.predownload(target('Episode 01.mp4', http), claim);
    refuseLinks();
    await client.predownload(target('Episode 01.mp4', http), claim);

    expect(calls.filter(call => /^(put|link|predownload)/.test(call))).toEqual([
      'put:7:nofile',
      'link:7:https://cdn.invalid/sealed/1',
      'predownload:7',
      'predownload:7',
      'link:7:https://cdn.invalid/sealed/2',
      'predownload:7',
    ]);
    // The stored link first; once refused, a renewed one (the stored link is the refused one).
    expect(renewals).toEqual([false, true]);
  });

  it.each([true, false])('renews a cold expired link once (renewal works=%s)', async works => {
    const renewals: boolean[] = [];
    const { client } = await setupTest(undefined, async (_, renew) => {
      renewals.push(renew);
      return {
        url: renew && works ? 'https://cdn.invalid/fresh' : 'https://cdn.invalid/expired',
        headers: {},
      };
    });
    const http = source({
      id: 8,
      magnetLink: '',
      transport: 'http',
      filename: 'a.mp4',
      url: 'sealed',
    });
    const result = client.predownload(target('a.mp4', http), {
      kind: 'watched',
      ownerKey: 'user:1',
    });
    if (works) await result;
    else await expect(result).rejects.toMatchObject({ status: 'source_link_expired' });
    expect(renewals).toEqual([false, true]);
  });

  it('describes an http source again when the service forgets it while its link resolves', async () => {
    let forgetNow = () => {};
    const { client, calls, forget } = await setupTest(undefined, async () => {
      forgetNow();
      return { url: 'https://cdn.invalid/a.mp4', headers: {} };
    });
    forgetNow = forget;
    const http = source({
      id: 9,
      magnetLink: '',
      transport: 'http',
      filename: 'a.mp4',
      url: 'sealed',
    });
    await client.predownload(target('a.mp4', http), { kind: 'watched', ownerKey: 'user:1' });
    expect(calls.filter(call => /^(put|link|predownload)/.test(call))).toEqual([
      'put:9:nofile',
      'put:9:nofile',
      'link:9:https://cdn.invalid/a.mp4',
      'predownload:9',
    ]);
  });

  it('hands an http source its stored link before its first call, and again after a reconnection', async () => {
    const renewals: boolean[] = [];
    const { client, calls } = await setupTest(undefined, async (_, renew) => {
      renewals.push(renew);
      return { url: `https://cdn.invalid/${renewals.length}.mp4`, headers: {} };
    });
    const http = source({
      id: 10,
      magnetLink: '',
      transport: 'http',
      filename: 'a.mp4',
      url: 'sealed',
    });
    const claim = { kind: 'watched', ownerKey: 'user:1' } as const;
    await client.predownload(target('a.mp4', http), claim);
    // media-load restarted: its links are gone, though its calls may not fail for it (a stream
    // of stored bytes), while the download it starts would
    await (client as unknown as { afterConfigure(): Promise<void> }).afterConfigure();
    await client.predownload(target('a.mp4', http), claim);

    expect(calls.filter(call => /^(link|predownload)/.test(call))).toEqual([
      'link:10:https://cdn.invalid/1.mp4',
      'predownload:10',
      'link:10:https://cdn.invalid/2.mp4',
      'predownload:10',
    ]);
    expect(renewals).toEqual([false, false]);
  });

  it('reports an http source whose link cannot be resolved', async () => {
    const { client } = await setupTest(undefined, async () => {
      throw new ErrorWithStatus('Provider is gone', 'source_link_expired');
    });
    const http = source({ id: 8, magnetLink: '', transport: 'http', filename: 'a.mp4' });
    const error = await client
      .predownload(target('a.mp4', http), { kind: 'watched', ownerKey: 'user:1' })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 'source_link_expired' });
  });

  it('streams bytes with the viewer Range', async () => {
    const { client } = await setupTest();
    const response = await client.streamFile(target(), 'bytes=10-');
    expect(response.status).toBe(206);
    // Routes return it after CORS headers were set: Hono must be able to copy them on.
    expect(() => response.headers.set('access-control-allow-origin', '*')).not.toThrow();
    await expect(response.text()).resolves.toBe('range=bytes=10-');
  });

  it.each([6, 7])('sends file tracks only to capable workers (1.%i)', async minor => {
    const { client, calls } = await setupTest();
    jest
      .spyOn(client as unknown as { peerMinor: () => number }, 'peerMinor')
      .mockReturnValue(minor);
    const track = {
      subtitleIndex: 0,
      kind: 'text' as const,
      codec: 'webvtt',
      language: null,
      title: null,
      isDefault: false,
      forced: false,
      hearingImpaired: false,
    };
    await client.requestRemux(
      target(),
      {
        videoCodec: 'hevc',
        durationSeconds: 60,
        audio: [],
        subtitles: [
          track,
          { ...track, subtitleIndex: 1, source: { kind: 'file', path: 'en.vtt' } },
        ],
      },
      'next'
    );
    expect(calls).toContain(`remuxSubtitles:${minor === 6 ? 1 : 2}`);
  });

  it('requests remuxes for described sources and reads their files with the Range', async () => {
    const { client, calls } = await setupTest();
    const plan = { videoCodec: 'hevc', durationSeconds: 60, audio: [], subtitles: [] };
    await expect(client.requestRemux(target(), plan, 'watching')).resolves.toMatchObject({
      state: 'queued',
      priority: 'watching',
    });
    expect(calls).toContain('requestRemux:5:watching:0');
    await expect(client.getRemuxStatus(5, 'movie.mkv')).resolves.toBeNull();
    const playlist = await client.readRemux(target(), 'index.m3u8', 'bytes=0-');
    expect(() => playlist.headers.set('access-control-allow-origin', '*')).not.toThrow();
    await expect(playlist.text()).resolves.toBe('remux range=bytes=0-');
    await expect(client.readRemux(target(), 'seg00000.ts')).rejects.toMatchObject({
      code: 'remux_not_found',
    });
  });

  it('mirrors the sources with an open stream', async () => {
    const { client, emitPlayback } = await setupTest();
    expect(client.hasActivePlayback()).toBe(false);
    emitPlayback([5]);
    await until(() => client.isPlaybackActive(5));
    expect(client.hasActivePlayback()).toBe(true);
    emitPlayback([]);
    await until(() => !client.hasActivePlayback());
  });

  it('reads storage states and the warmup target', async () => {
    const { client } = await setupTest();
    await expect(client.getStorageState(5)).resolves.toMatchObject({
      sourceId: 5,
      downloaded: 10_000,
    });
    await expect(client.getStorageStates([])).resolves.toEqual([]);
    expect(client.getWarmupTargetBytes()).toBe(64);
  });

  it('refuses a conditional removal on a media-load that would ignore the conditions', async () => {
    const { client, calls } = await setupTest();
    jest
      .spyOn(client as unknown as { peerMinor: () => number | undefined }, 'peerMinor')
      .mockReturnValue(3);

    await expect(
      client.removeStorageWithResult(5, { unclaimedSince: new Date().toISOString() })
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(calls).not.toContain('removeStorage:5');
    // An unconditional removal means the same to it.
    await expect(client.removeStorageWithResult(5)).resolves.toEqual({ status: 'not_found' });
  });

  it('runs the storage handoff after the configuration, also when set later', async () => {
    const { client, calls, importState } = await setupTest();
    await until(() => calls.includes('applyConfig'));

    const handoff = jest.fn(async (remote: MediaLoadClientService) => {
      if ((await remote.importStatus()).imported) return;
      await remote.importStorage([]);
      await remote.completeImport();
    });
    client.setStorageHandoff(handoff);

    await until(() => importState.imported);
    expect(handoff).toHaveBeenCalledWith(client);
    expect(calls.filter(call => /^(importStatus|completeImport)$/.test(call))).toEqual([
      'importStatus',
      'completeImport',
    ]);
  });

  it('runs a handoff registered before the first configuration is accepted', async () => {
    const handoff = jest.fn(async (client: MediaLoadClientService) => {
      await client.completeImport();
    });
    const { client, calls, importState } = await setupTest(handoff);
    await until(() => importState.imported);
    expect(handoff).toHaveBeenCalledWith(client);
    expect(calls.indexOf('completeImport')).toBeGreaterThan(calls.indexOf('applyConfig'));
  });

  it('runs again immediately if configuration is accepted during a failed handoff', async () => {
    let rejectRun!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      rejectRun = reject;
    });
    const handoff = jest.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const { client } = await setupTest(handoff);
    await until(() => handoff.mock.calls.length === 1);

    await client.reload();
    expect(handoff).toHaveBeenCalledTimes(1);
    rejectRun(new Error('Interrupted handoff'));

    await until(() => handoff.mock.calls.length === 2);
    expect(handoff).toHaveBeenLastCalledWith(client);
  });

  it.each([false, true])('cancels handoff retries on stop (pending=%s)', async pending => {
    const { client } = await setupTest();
    let rejectRun!: (error: Error) => void;
    const handoff = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectRun = reject;
          })
      )
      .mockResolvedValue(undefined);
    jest.useFakeTimers();
    try {
      client.setStorageHandoff(handoff);
      await jest.advanceTimersByTimeAsync(0);
      if (pending) client.stop();
      rejectRun(new Error('Handoff failed'));
      await jest.advanceTimersByTimeAsync(0);
      if (!pending) {
        await jest.advanceTimersByTimeAsync(30_000);
        expect(handoff).toHaveBeenCalledTimes(2);
        // A second failure schedules a timer that stop must cancel.
        handoff.mockRejectedValueOnce(new Error('Handoff failed again'));
        client.setStorageHandoff(handoff);
        await jest.advanceTimersByTimeAsync(0);
        client.stop();
      }
      await jest.advanceTimersByTimeAsync(30_000);
      expect(handoff).toHaveBeenCalledTimes(pending ? 1 : 3);
    } finally {
      jest.useRealTimers();
    }
  });
});
