jest.mock('@logger');

import type { PlaybackGrant } from '@entities/playback-grant.entity';

import {
  NEXT_EPISODE_HUNT,
  type NextEpisodePrefetchDependencies,
  type NextEpisodePrefetchEvent,
  NextEpisodePrefetchService,
  PREFETCH_CLAIM_TTL_MS,
} from './next-episode-prefetch.service';

const episode = {
  kind: 'episode' as const,
  showMediaId: 321518,
  seasonNumber: 1,
  episodeNumber: 7,
};
const playableKey = 'e:321518:1:7';
const target = (id: number) => ({
  source: { id },
  filePath: `Show.S01E07.${id}.mkv`,
  matchKind: 'single' as const,
});
const grant = (sourceId: number) =>
  ({ sourceId, userId: 'viewer', playableKind: 'episode', playableKey }) as PlaybackGrant;
const ownerKey = `next:viewer:${playableKey}`;

/** Lets the prefetch's awaited steps run. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const setupTest = ({
  audioLanguage,
  playbackMode,
  ceilingTransport,
  playable = [] as number[],
  ranking = [] as number[],
  probes = {} as Record<number, string[]>,
  huntFinds = null as number | null,
}: {
  audioLanguage?: string;
  playbackMode?: 'streaming' | 'torrent';
  /** The admin ceiling's transport, as SourceService.effectiveTransport would report it. */
  ceilingTransport?: 'http' | 'torrent';
  /** Sources whose file plays (the grant's own included). */
  playable?: number[];
  /** The sources preparation offers, best first. */
  ranking?: number[];
  /** Stored probes' audio languages, by source. */
  probes?: Record<number, string[]>;
  huntFinds?: number | null;
} = {}) => {
  const sessions = {
    preparedSession: jest.fn(() => ({
      userId: 'viewer',
      sessionId: 'tv',
      playable: episode,
      preferences: {
        quality: 'auto' as const,
        allowHevc: false,
        ...(audioLanguage ? { audioLanguage } : {}),
      },
      ...(playbackMode ? { playbackMode } : {}),
    })),
    notePrefetched: jest.fn(),
  };
  const preparation = {
    prepare: jest.fn(
      async (
        _playable: unknown,
        options: { avoidSourceIds?: readonly number[]; sourceId?: number }
      ) => {
        const id =
          options.sourceId ?? ranking.find(item => !options.avoidSourceIds?.includes(item));
        if (id === undefined) return { source: null, target: null, state: 'cold', exhausted: true };
        return {
          source: { id },
          target: playable.includes(id) ? target(id) : null,
          state: 'cold',
        };
      }
    ),
  };
  const downloads = {
    predownload: jest.fn().mockResolvedValue(true),
    releaseClaims: jest.fn().mockResolvedValue(undefined),
  };
  const audioHunt = { hunt: jest.fn(async () => (huntFinds === null ? null : { id: huntFinds })) };
  const audio = {
    knownProbe: jest.fn(async (file: { source: { id: number } }) =>
      probes[file.source.id]
        ? {
            streams: probes[file.source.id].map(language => ({
              codec_type: 'audio',
              tags: { language },
            })),
          }
        : null
    ),
  };
  const remux = { requestWhenDownloaded: jest.fn() };
  const resolveGrant = jest.fn(async (given: PlaybackGrant) =>
    playable.includes(given.sourceId) ? target(given.sourceId) : null
  );
  const service = new NextEpisodePrefetchService({
    sessions,
    resolveGrant,
    preparation,
    downloads,
    audioHunt,
    audio,
    remux,
    ...(ceilingTransport ? { sources: { effectiveTransport: () => ceilingTransport } } : {}),
    ttlMs: 60_000,
  } as unknown as NextEpisodePrefetchDependencies);
  const events: NextEpisodePrefetchEvent[] = [];
  service.onChange(event => events.push(event));
  return { service, sessions, preparation, downloads, audioHunt, remux, resolveGrant, events };
};

describe('NextEpisodePrefetchService', () => {
  it('downloads the prepared source when it plays, and tells the player', async () => {
    const { service, downloads, sessions, events } = setupTest({ playable: [10] });

    service.start(grant(10), 'key');
    await settle();

    expect(downloads.predownload).toHaveBeenCalledWith(target(10), {
      kind: 'prefetch',
      ownerKey,
      ttlMs: PREFETCH_CLAIM_TTL_MS,
    });
    expect(sessions.notePrefetched).toHaveBeenCalledWith('viewer', playableKey, 10);
    expect(events).toEqual([
      { userId: 'viewer', sessionId: 'tv', playable: episode, state: 'ready', sourceId: 10 },
    ]);
  });

  it('joins the prefetch under way when asked again for the episode', async () => {
    const { service, downloads, resolveGrant, remux, events } = setupTest({ playable: [10] });

    service.start(grant(10), 'key');
    service.start(grant(10), 'key');
    await settle();
    service.start(grant(10), 'another-key', { remux: true });
    await settle();

    expect(resolveGrant).toHaveBeenCalledTimes(1);
    expect(downloads.predownload).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    // A TV asking for the remux later still gets it for the file being downloaded.
    expect(remux.requestWhenDownloaded).toHaveBeenCalledWith(target(10));
  });

  it('joins the prefetch under way once its prepared session is gone', async () => {
    const { service, sessions, resolveGrant, audioHunt } = setupTest({
      audioLanguage: 'en',
      playable: [10],
      probes: { 10: ['en'] },
    });
    service.start(grant(10), 'key');
    await settle();

    // A source judged fake fails the prepared session over: it is no longer known.
    sessions.preparedSession.mockReturnValue(null as never);
    service.start(grant(10), 'key');
    await settle();

    expect(resolveGrant).toHaveBeenCalledTimes(1);
    expect(audioHunt.hunt).not.toHaveBeenCalled();
  });

  it('looks past every source that cannot play until one does', async () => {
    const { service, preparation, downloads, events } = setupTest({
      playable: [14],
      ranking: [11, 12, 13, 14],
    });

    service.start(grant(10), 'key');
    await settle();

    expect(preparation.prepare).toHaveBeenLastCalledWith(
      episode,
      expect.objectContaining({ resolveOnly: true, avoidSourceIds: [10, 11, 12, 13] })
    );
    expect(downloads.predownload).toHaveBeenCalledWith(target(14), {
      kind: 'prefetch',
      ownerKey,
      ttlMs: PREFETCH_CLAIM_TTL_MS,
    });
    expect(events[0]).toMatchObject({ state: 'ready', sourceId: 14 });
  });

  it('tells the player once no source of the episode plays', async () => {
    const { service, downloads, events } = setupTest({ ranking: [11, 12] });

    service.start(grant(10), 'key');
    await settle();

    expect(downloads.predownload).not.toHaveBeenCalled();
    expect(events).toEqual([
      { userId: 'viewer', sessionId: 'tv', playable: episode, state: 'exhausted' },
    ]);
  });

  it('checks again when asked after reporting no source plays', async () => {
    const { service, preparation, events } = setupTest({ ranking: [11] });
    service.start(grant(10), 'key');
    await settle();
    expect(events).toEqual([expect.objectContaining({ state: 'exhausted' })]);

    // A search still running when it was checked found 12 since.
    preparation.prepare.mockImplementation(async (_playable, options) =>
      options.avoidSourceIds?.includes(12)
        ? { source: null, target: null, state: 'cold', exhausted: true }
        : { source: { id: 12 }, target: target(12), state: 'cold' }
    );
    service.start(grant(10), 'key');
    await settle();
    expect(events.at(-1)).toMatchObject({ state: 'ready', sourceId: 12 });
  });

  it('keeps a source confirmed to have the viewer’s language without searching', async () => {
    const { service, audioHunt, events } = setupTest({
      audioLanguage: 'en',
      playable: [10],
      probes: { 10: ['ja', 'en'] },
    });

    service.start(grant(10), 'key');
    await settle();

    expect(audioHunt.hunt).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ sourceId: 10, audioLanguage: 'en', hasAudioLanguage: true });
  });

  it('searches every source for the viewer’s language and moves the download to it', async () => {
    const { service, audioHunt, downloads, sessions, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      probes: { 10: ['ja'] },
      huntFinds: 20,
    });

    service.start(grant(10), 'key');
    await settle();

    expect(audioHunt.hunt).toHaveBeenCalledWith(
      expect.objectContaining({
        playable: episode,
        preferences: expect.objectContaining({ audioLanguage: 'en' }),
        budget: NEXT_EPISODE_HUNT,
      })
    );
    expect(NEXT_EPISODE_HUNT.maxSources).toBe(Number.POSITIVE_INFINITY);
    // The prepared source downloads while the search runs, then gives way.
    expect(downloads.predownload).toHaveBeenNthCalledWith(1, target(10), expect.anything());
    expect(downloads.releaseClaims).toHaveBeenCalledWith(10, ownerKey, 'prefetch');
    expect(downloads.predownload).toHaveBeenNthCalledWith(2, target(20), expect.anything());
    expect(sessions.notePrefetched).toHaveBeenLastCalledWith('viewer', playableKey, 20);
    expect(events).toEqual([
      expect.objectContaining({ state: 'ready', sourceId: 20, hasAudioLanguage: true }),
    ]);
  });

  it('holds the language hunt to the prepared session’s playback mode', async () => {
    const { service, audioHunt } = setupTest({
      audioLanguage: 'en',
      playbackMode: 'torrent',
      playable: [10],
      probes: { 10: ['ja'] },
    });

    service.start(grant(10), 'key');
    await settle();

    const hunt = (audioHunt.hunt as jest.Mock).mock.calls[0][0] as {
      key: string;
      acceptSource: (source: { transport?: string }) => boolean;
    };
    expect(hunt.key).toContain('torrent');
    expect(hunt.acceptSource({ transport: 'torrent' })).toBe(true);
    expect(hunt.acceptSource({})).toBe(true);
    expect(hunt.acceptSource({ transport: 'http' })).toBe(false);
  });

  it('holds the hunt to http for a torrent viewer under a streaming-only ceiling', async () => {
    const { service, audioHunt } = setupTest({
      audioLanguage: 'en',
      playbackMode: 'torrent',
      ceilingTransport: 'http',
      playable: [10],
      probes: { 10: ['ja'] },
    });

    service.start(grant(10), 'key');
    await settle();

    const hunt = (audioHunt.hunt as jest.Mock).mock.calls[0][0] as {
      acceptSource: (source: { transport?: string }) => boolean;
    };
    expect(hunt.acceptSource({ transport: 'http' })).toBe(true);
    expect(hunt.acceptSource({ transport: 'torrent' })).toBe(false);
  });

  it('prepares the next episode in the prepared session’s playback mode', async () => {
    const { service, preparation } = setupTest({
      playbackMode: 'streaming',
      playable: [11],
      ranking: [11],
    });

    service.start(grant(10), 'key');
    await settle();

    expect(preparation.prepare).toHaveBeenCalledWith(
      episode,
      expect.objectContaining({ resolveOnly: true, playbackMode: 'streaming' })
    );
  });

  it('keeps the playable source when no source has the language', async () => {
    const { service, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10],
      probes: { 10: ['ja'] },
    });

    service.start(grant(10), 'key');
    await settle();

    expect(downloads.releaseClaims).not.toHaveBeenCalled();
    expect(events).toEqual([
      expect.objectContaining({ state: 'ready', sourceId: 10, hasAudioLanguage: false }),
    ]);
  });

  it('starts over in another language, handing the download over', async () => {
    const { service, sessions, downloads, events } = setupTest({
      playable: [10, 20],
      probes: { 20: ['en'] },
      ranking: [20],
      huntFinds: 20,
    });
    service.start(grant(10), 'key');
    await settle();

    sessions.preparedSession.mockReturnValue({
      userId: 'viewer',
      sessionId: 'tv',
      playable: episode,
      preferences: { quality: 'auto', allowHevc: false, audioLanguage: 'en' },
    });
    service.start(grant(20), 'english-key');
    await settle();

    expect(downloads.releaseClaims).toHaveBeenCalledWith(10, ownerKey, 'prefetch');
    expect(events.map(event => event.sourceId)).toEqual([10, 20]);
  });
  it('reports nothing when the download cannot start, and retries when asked again', async () => {
    const { service, downloads, events } = setupTest({ playable: [10] });
    downloads.predownload.mockRejectedValueOnce(new Error('engine down'));

    service.start(grant(10), 'key');
    await settle();
    expect(events).toEqual([]);

    service.start(grant(10), 'key');
    await settle();
    expect(downloads.predownload).toHaveBeenCalledTimes(2);
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 10 })]);
  });

  it('releases the replaced download only once its replacement is admitted', async () => {
    const { service, sessions, downloads, events } = setupTest({
      playable: [10, 20],
      probes: { 20: ['en'] },
      ranking: [20],
      huntFinds: 20,
    });
    let admitTen!: () => void;
    let admitTwenty!: () => void;
    downloads.predownload
      .mockImplementationOnce(() => new Promise(resolve => (admitTen = () => resolve(true))))
      .mockImplementationOnce(() => new Promise(resolve => (admitTwenty = () => resolve(true))));
    service.start(grant(10), 'key');
    await settle();

    sessions.preparedSession.mockReturnValue({
      userId: 'viewer',
      sessionId: 'tv',
      playable: episode,
      preferences: { quality: 'auto', allowHevc: false, audioLanguage: 'en' },
    });
    service.start(grant(20), 'english-key');
    await settle();

    // 10 lands, 20 starts: 10 stays claimed until 20 is admitted.
    admitTen();
    await settle();
    expect(downloads.predownload).toHaveBeenLastCalledWith(target(20), expect.anything());
    expect(downloads.releaseClaims).not.toHaveBeenCalled();

    admitTwenty();
    await settle();
    await settle();
    expect(downloads.releaseClaims.mock.calls).toEqual([[10, ownerKey, 'prefetch']]);
    // The session follows what is downloading; only the current job tells the player.
    expect(sessions.notePrefetched.mock.calls.map(call => call[2])).toEqual([10, 20]);
    expect(events.map(event => event.sourceId)).toEqual([20]);
  });

  it('keeps the download under way when the next source is claimed while fenced', async () => {
    const { service, sessions, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      huntFinds: 20,
    });
    downloads.predownload.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    service.start(grant(10), 'key');
    await settle();
    await settle();

    // 20 downloads nothing until the network is back: its claim goes, 10 stays.
    expect(downloads.releaseClaims.mock.calls.map(call => call[0])).toEqual([20]);
    expect(sessions.notePrefetched.mock.calls.map(call => call[2])).toEqual([10]);
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 10 })]);
  });

  it('reports nothing for a first download claimed while fenced', async () => {
    const { service, sessions, downloads, events } = setupTest({ playable: [10] });
    downloads.predownload.mockResolvedValueOnce(false);

    service.start(grant(10), 'key');
    await settle();

    expect(sessions.notePrefetched).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("retries the grant's source when it could not be checked, instead of ruling it out", async () => {
    const { service, preparation, resolveGrant, events } = setupTest({ playable: [10] });
    resolveGrant.mockRejectedValueOnce(new Error('torrent_not_ready'));

    service.start(grant(10), 'key');
    await settle();
    expect(preparation.prepare).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    service.start(grant(10), 'key');
    await settle();
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 10 })]);
  });

  it('asks for the remux of a joined download only once it is admitted', async () => {
    const { service, sessions, downloads, remux } = setupTest({ playable: [10, 20] });
    service.start(grant(10), 'key');
    await settle();

    // Another language replaces the job; 10 is still the slot's while 20 is being admitted.
    let admit!: () => void;
    downloads.predownload.mockImplementationOnce(
      () => new Promise(resolve => (admit = () => resolve(true)))
    );
    const english = {
      userId: 'viewer',
      sessionId: 'tv',
      playable: episode,
      preferences: { quality: 'auto' as const, allowHevc: false, audioLanguage: 'en' },
    };
    sessions.preparedSession.mockReturnValue(english);
    service.start(grant(20), 'english-key');
    await settle();
    service.start(grant(20), 'english-key', { remux: true });
    expect(remux.requestWhenDownloaded).not.toHaveBeenCalled();

    admit();
    await settle();
    expect(remux.requestWhenDownloaded.mock.calls).toEqual([[target(20)]]);
  });

  it('checks again once storage may be freed, instead of reporting nothing plays', async () => {
    const { service, preparation, events } = setupTest({ playable: [11], ranking: [11] });
    preparation.prepare.mockResolvedValueOnce({
      source: null,
      target: null,
      state: 'cold',
      noRoom: true,
    } as never);

    service.start(grant(10), 'key');
    await settle();
    expect(events).toEqual([]);

    service.start(grant(10), 'key');
    await settle();
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 11 })]);
  });

  it('checks a source again when its file could not be checked, instead of reporting nothing plays', async () => {
    const { service, preparation, events } = setupTest({ playable: [11], ranking: [11] });
    preparation.prepare.mockResolvedValueOnce({
      source: { id: 11 },
      target: null,
      state: 'cold',
      unresolved: true,
    } as never);

    service.start(grant(10), 'key');
    await settle();
    expect(events).toEqual([]);

    service.start(grant(10), 'key');
    await settle();
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 11 })]);
  });

  it('points the session at a download only once it is admitted', async () => {
    const { service, sessions, downloads } = setupTest({ playable: [10] });
    downloads.predownload.mockRejectedValueOnce(new Error('engine down'));

    service.start(grant(10), 'key');
    await settle();
    expect(sessions.notePrefetched).not.toHaveBeenCalled();
  });

  it('keeps and reports the download under way when looking for the language fails', async () => {
    const { service, audioHunt, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      ranking: [20],
    });
    audioHunt.hunt.mockRejectedValueOnce(new Error('hunt failed'));
    service.start(grant(10), 'key');
    await settle();

    expect(downloads.releaseClaims).not.toHaveBeenCalled();
    expect(events).toEqual([
      expect.objectContaining({ state: 'ready', sourceId: 10, hasAudioLanguage: false }),
    ]);
  });

  it('releases what a failed job claimed when the retry picks another source', async () => {
    const { service, sessions, downloads } = setupTest({ playable: [10, 20], ranking: [20] });
    // Admitting 10 fails after claiming part of it, and so does releasing that claim.
    downloads.predownload.mockRejectedValueOnce(new Error('engine down'));
    downloads.releaseClaims.mockRejectedValueOnce(new Error('engine down'));
    service.start(grant(10), 'key');
    await settle();

    // The retry's grant no longer plays: the ranking offers 20.
    sessions.preparedSession.mockReturnValue(null as never);
    service.start(grant(30), 'key');
    await settle();
    await settle();
    expect(downloads.predownload).toHaveBeenLastCalledWith(target(20), expect.anything());
    expect(downloads.releaseClaims).toHaveBeenLastCalledWith(10, ownerKey, 'prefetch');
  });

  it('retries a release that failed at the next handoff', async () => {
    const { service, sessions, downloads } = setupTest({
      playable: [10, 20, 30],
      probes: { 20: ['en'], 30: ['fr'] },
    });
    downloads.releaseClaims.mockRejectedValueOnce(new Error('engine down'));
    service.start(grant(10), 'key');
    await settle();

    const prefer = (audioLanguage: string) =>
      sessions.preparedSession.mockReturnValue({
        userId: 'viewer',
        sessionId: 'tv',
        playable: episode,
        preferences: { quality: 'auto', allowHevc: false, audioLanguage },
      });
    prefer('en');
    service.start(grant(20), 'english-key');
    await settle();
    prefer('fr');
    service.start(grant(30), 'french-key');
    await settle();
    await settle();

    const released = downloads.releaseClaims.mock.calls.map(call => call[0]);
    // 10's first release failed; the next handoff releases it with 20.
    expect(released).toEqual([10, 10, 20]);
  });
  it('keeps downloading the playable source when the switch to the language cannot start', async () => {
    const { service, sessions, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      huntFinds: 20,
    });
    downloads.predownload.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('no room'));

    service.start(grant(10), 'key');
    await settle();
    await settle();

    // 20's partial claim is undone; 10 is never released and stays the session's.
    expect(downloads.releaseClaims.mock.calls.map(call => call[0])).toEqual([20]);
    expect(sessions.notePrefetched.mock.calls.map(call => call[2])).toEqual([10]);
    expect(events).toEqual([
      expect.objectContaining({ state: 'ready', sourceId: 10, hasAudioLanguage: false }),
    ]);
  });

  it('forgets an idle download slot once its claims have expired', async () => {
    const now = jest.spyOn(Date, 'now');
    try {
      const { service, downloads, resolveGrant } = setupTest({ playable: [10, 20] });
      now.mockReturnValue(0);
      service.start(grant(10), 'key');
      await settle();

      // The job expired; its claim on 10 still lives, so the next one releases it.
      now.mockReturnValue(2 * 60_000);
      service.start(grant(20), 'key');
      await settle();
      expect(downloads.releaseClaims).toHaveBeenCalledWith(10, ownerKey, 'prefetch');

      // A day on, media-load has dropped the claim on 20: the slot is gone, nothing to release.
      downloads.releaseClaims.mockClear();
      resolveGrant.mockClear();
      now.mockReturnValue(2 * 60_000 + PREFETCH_CLAIM_TTL_MS);
      service.start(grant(10), 'key');
      await settle();
      expect(resolveGrant).toHaveBeenCalled();
      expect(downloads.releaseClaims).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
});
