jest.mock('@logger');

import type { SourceJourney } from '@entities/source-journey.entity';
import { SourceJourneyRecorder } from '@services/diagnostics/source-journey.recorder';

import {
  NEXT_EPISODE_HUNT,
  type NextEpisodePrefetchDependencies,
  type NextEpisodePrefetchEvent,
  type NextEpisodePrefetchRequest,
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
const fallback = (id: number, subtitles = false) => ({
  target: target(id),
  audioRank: 1,
  subtitles,
  delivery: 'direct' as const,
});
const ownerKey = `next:viewer:${playableKey}`;

/** Lets the prefetch's awaited steps run. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const setupTest = ({
  audioLanguage,
  playable = [] as number[],
  ranking = [] as number[],
  probes = {} as Record<number, string[]>,
  huntFinds = null as number | null,
}: {
  audioLanguage?: string;
  /** Sources whose file plays (the grant's own included). */
  playable?: number[];
  /** The sources preparation offers, best first. */
  ranking?: number[];
  /** Stored probes' audio languages, by source. */
  probes?: Record<number, string[]>;
  huntFinds?: number | null;
} = {}) => {
  const sessions = {
    notePrefetched: jest.fn(),
    conversionFreeAhead: jest.fn(
      async (): Promise<{ incomplete: true } | { sourceId: number } | null> => null
    ),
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
  const audioHunt = {
    huntWithStatus: jest.fn(
      async (): Promise<{
        target: ReturnType<typeof target> | null;
        incomplete: boolean;
        fallback?: ReturnType<typeof fallback>;
        settled?: number[];
        unsettled?: number[];
        covered?: boolean;
      }> => ({
        ...(playable.length ? { fallback: fallback(playable[0]) } : {}),
        target: huntFinds === null ? null : target(huntFinds),
        incomplete: false,
      })
    ),
  };
  const stored = (file: { source: { id: number } }) =>
    probes[file.source.id]
      ? {
          streams: probes[file.source.id].map(language => ({
            codec_type: 'audio',
            tags: { language },
          })),
        }
      : null;
  const audio = {
    probeFile: jest.fn(async (file: { source: { id: number } }, _signal?: AbortSignal) =>
      stored(file)
    ),
    knownProbe: jest.fn(async (file: { source: { id: number } }) => stored(file)),
  };
  const subtitles = { discover: jest.fn(async () => []) };
  const languageSearch = { search: jest.fn(async () => ({ sources: [] })) };
  const remux = { requestAhead: jest.fn(async () => undefined) };
  const journeyRows = new Map<string, SourceJourney>();
  const journeys = new SourceJourneyRecorder({
    save: async rows => {
      for (const row of rows) journeyRows.set(row.id, row);
    },
    latestPreparations: async () => [],
  });
  const service = new NextEpisodePrefetchService({
    journeys,
    sessions,
    preparation,
    downloads,
    audioHunt,
    languageSearch,
    audio,
    subtitles,
    remux,
    ttlMs: 60_000,
  } as unknown as NextEpisodePrefetchDependencies);
  const events: NextEpisodePrefetchEvent[] = [];
  service.onChange(event => events.push(event));
  /** What the trigger asks for: the prepared session's source first, in the stream's language. */
  const start = (preparedSourceId?: number, overrides: Partial<NextEpisodePrefetchRequest> = {}) =>
    service.start({
      userId: 'viewer',
      sessionId: 'tv',
      playable: episode,
      preferences: {
        quality: 'auto',
        allowHevc: false,
        ...(audioLanguage ? { audioLanguage } : {}),
      },
      ...(preparedSourceId !== undefined ? { preparedSourceId } : {}),
      remux: false,
      ...overrides,
    });
  return {
    start,
    service,
    sessions,
    preparation,
    downloads,
    audioHunt,
    languageSearch,
    audio,
    subtitles,
    remux,
    events,
    /** The journeys written, as last saved. */
    savedJourneys: async () => {
      await journeys.flush();
      return [...journeyRows.values()];
    },
  };
};

describe('NextEpisodePrefetchService', () => {
  it('downloads the prepared source when it plays, and tells the player', async () => {
    const { start, downloads, sessions, events } = setupTest({ playable: [10] });

    start(10);
    await settle();

    expect(downloads.predownload).toHaveBeenCalledWith(target(10), {
      kind: 'prefetch',
      ownerKey,
      ttlMs: PREFETCH_CLAIM_TTL_MS,
    });
    expect(sessions.notePrefetched).toHaveBeenCalledWith('viewer', playableKey, 10, undefined);
    expect(events).toEqual([
      { userId: 'viewer', sessionId: 'tv', playable: episode, state: 'ready', sourceId: 10 },
    ]);
  });

  it('probes the downloading file so playback finds its streams stored', async () => {
    const { start, audio, events } = setupTest({ playable: [10] });
    audio.probeFile.mockRejectedValueOnce(new Error('no peers'));

    start(10);
    await settle();

    expect(audio.probeFile).toHaveBeenCalledWith(target(10));
    // A probe that fails leaves the download ready all the same.
    expect(events).toEqual([
      { userId: 'viewer', sessionId: 'tv', playable: episode, state: 'ready', sourceId: 10 },
    ]);
  });

  it('lists the downloading file’s subtitles ahead of playback', async () => {
    const { start, subtitles } = setupTest({ playable: [10] });

    start(10);
    await settle();

    expect(subtitles.discover).toHaveBeenCalledWith(target(10), true);
  });

  it('moves the download to a source that plays without conversion, leaving its check to the session', async () => {
    const { start, sessions, downloads, events } = setupTest({
      playable: [10, 30],
      probes: { 10: ['ja'], 30: ['ja'] },
    });
    sessions.conversionFreeAhead.mockResolvedValueOnce({ sourceId: 30 });

    start(10);
    await settle();
    await settle();

    expect(downloads.predownload).toHaveBeenLastCalledWith(target(30), expect.anything());
    // The stand-in's own delivery is not known to play: the session checks it.
    expect(sessions.notePrefetched.mock.calls).toEqual([
      ['viewer', playableKey, 10, undefined],
      ['viewer', playableKey, 30, undefined],
    ]);
    expect(events.map(event => event.sourceId)).toEqual([30]);
  });

  it('settles a probed file that plays as it is, for the preferences it was checked with', async () => {
    const { start, sessions } = setupTest({ playable: [10], probes: { 10: ['ja'] } });

    start(10);
    await settle();
    await settle();

    expect(sessions.notePrefetched).toHaveBeenLastCalledWith('viewer', playableKey, 10, undefined, {
      quality: 'auto',
      allowHevc: false,
    });
  });

  it('leaves the conversion choice open when the stand-in cannot be downloaded, and retries it', async () => {
    const { start, sessions, downloads, events } = setupTest({
      playable: [10, 30],
      probes: { 10: ['ja'], 30: ['ja'] },
    });
    sessions.conversionFreeAhead.mockResolvedValue({ sourceId: 30 });
    downloads.predownload.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('no room'));

    start(10);
    await settle();
    await settle();

    // 10 keeps downloading, not settled: the session still looks for a stand-in.
    expect(sessions.notePrefetched.mock.calls).toEqual([['viewer', playableKey, 10, undefined]]);
    expect(events.map(event => event.sourceId)).toEqual([10]);

    // Asked again in the same language, the prefetch looks again instead of joining.
    start(10);
    await settle();
    await settle();
    expect(downloads.predownload).toHaveBeenLastCalledWith(target(30), expect.anything());
    expect(sessions.notePrefetched).toHaveBeenLastCalledWith('viewer', playableKey, 30, undefined);
  });

  it('leaves the conversion choice open when the search for a stand-in could not finish', async () => {
    const { start, sessions, downloads, events } = setupTest({
      playable: [10],
      probes: { 10: ['ja'] },
    });
    sessions.conversionFreeAhead.mockResolvedValueOnce({ incomplete: true });

    start(10);
    await settle();
    await settle();

    // 10 keeps downloading, not settled: the session still looks for a stand-in.
    expect(sessions.notePrefetched.mock.calls).toEqual([['viewer', playableKey, 10, undefined]]);
    expect(events.map(event => event.sourceId)).toEqual([10]);
    expect(downloads.releaseClaims).not.toHaveBeenCalled();

    // Asked again, the prefetch looks again, and settles what it found this time.
    start(10);
    await settle();
    await settle();
    expect(sessions.conversionFreeAhead).toHaveBeenCalledTimes(2);
    expect(sessions.notePrefetched).toHaveBeenLastCalledWith(
      'viewer',
      playableKey,
      10,
      undefined,
      expect.anything()
    );
  });

  it('asks for the TV version before deciding the file needs another source', async () => {
    const { start, sessions, remux } = setupTest({ playable: [10], probes: { 10: ['ja'] } });
    const order: string[] = [];
    remux.requestAhead.mockImplementationOnce(async () => {
      await settle();
      order.push('remux asked');
    });
    sessions.conversionFreeAhead.mockImplementationOnce(async () => {
      order.push('conversion checked');
      return null;
    });

    start(10, { remux: true });
    await settle();
    await settle();

    expect(remux.requestAhead).toHaveBeenCalledWith(target(10));
    expect(order).toEqual(['remux asked', 'conversion checked']);
  });

  it('leaves the conversion choice to the session when the file could not be probed', async () => {
    const { start, sessions, events } = setupTest({ playable: [10] });

    start(10);
    await settle();

    expect(sessions.conversionFreeAhead).not.toHaveBeenCalled();
    expect(sessions.notePrefetched.mock.calls).toEqual([['viewer', playableKey, 10, undefined]]);
    expect(events.map(event => event.sourceId)).toEqual([10]);
  });

  it('joins the prefetch under way when asked again for the episode', async () => {
    const { start, preparation, downloads, remux, events } = setupTest({ playable: [10] });

    start(10);
    start(10);
    await settle();
    start(10, { remux: true });
    await settle();

    expect(preparation.prepare).toHaveBeenCalledTimes(1);
    expect(downloads.predownload).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    // A TV asking for the remux later still gets it for the file being downloaded.
    expect(remux.requestAhead).toHaveBeenCalledWith(target(10));
  });

  it('joins the prefetch under way once its prepared session is gone', async () => {
    const { start, preparation, audioHunt } = setupTest({
      audioLanguage: 'en',
      playable: [10],
      probes: { 10: ['en'] },
      huntFinds: 10,
    });
    start(10);
    await settle();

    // A source judged fake fails the prepared session over: it is no longer known.
    start();
    await settle();

    expect(preparation.prepare).not.toHaveBeenCalled();
    expect(audioHunt.huntWithStatus).toHaveBeenCalledTimes(1);
  });

  it('looks past every source that cannot play until one does', async () => {
    const { start, preparation, downloads, events } = setupTest({
      playable: [14],
      ranking: [11, 12, 13, 14],
    });

    start(10);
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
    const { start, downloads, events } = setupTest({ ranking: [11, 12] });

    start(10);
    await settle();

    expect(downloads.predownload).not.toHaveBeenCalled();
    expect(events).toEqual([
      { userId: 'viewer', sessionId: 'tv', playable: episode, state: 'exhausted' },
    ]);
  });

  it('records the prefetch as a next-episode journey, ready on the source downloading', async () => {
    const { start, savedJourneys } = setupTest({ playable: [10] });

    start(10);
    await settle();

    expect(await savedJourneys()).toEqual([
      expect.objectContaining({
        kind: 'next_episode',
        userId: 'viewer',
        status: 'ready',
        finalSourceId: 10,
        sourcesActivated: 1,
      }),
    ]);
  });

  it('records a prefetch that found no source as failed', async () => {
    const { start, savedJourneys } = setupTest({ ranking: [11, 12] });

    start(10);
    await settle();

    expect(await savedJourneys()).toEqual([
      expect.objectContaining({ status: 'failed', outcomeReason: 'exhausted' }),
    ]);
  });

  it('checks again when asked after reporting no source plays', async () => {
    const { start, preparation, events } = setupTest({ ranking: [11] });
    start(10);
    await settle();
    expect(events).toEqual([expect.objectContaining({ state: 'exhausted' })]);

    // A search still running when it was checked found 12 since.
    preparation.prepare.mockImplementation(async (_playable, options) =>
      options.avoidSourceIds?.includes(12)
        ? { source: null, target: null, state: 'cold', exhausted: true }
        : { source: { id: 12 }, target: target(12), state: 'cold' }
    );
    start(10);
    await settle();
    expect(events.at(-1)).toMatchObject({ state: 'ready', sourceId: 12 });
  });

  it('keeps a source confirmed to have the viewer’s language without searching', async () => {
    const { start, audioHunt, events } = setupTest({
      audioLanguage: 'en',
      playable: [10],
      probes: { 10: ['ja', 'en'] },
      huntFinds: 10,
    });

    start(10);
    await settle();

    expect(audioHunt.huntWithStatus).toHaveBeenCalledWith(
      expect.objectContaining({ preparedSourceId: 10, discardRejected: true })
    );
    expect(events[0]).toMatchObject({ sourceId: 10, audioLanguage: 'en', hasAudioLanguage: true });
  });

  it('searches every source for the viewer’s language and moves the download to it', async () => {
    const { start, audioHunt, downloads, sessions, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      probes: { 10: ['ja'] },
      huntFinds: 20,
    });

    start(10);
    await settle();

    expect(audioHunt.huntWithStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        playable: episode,
        preferences: expect.objectContaining({ audioLanguage: 'en' }),
        budget: NEXT_EPISODE_HUNT,
      })
    );
    expect(NEXT_EPISODE_HUNT.maxSources).toBe(Number.POSITIVE_INFINITY);
    expect(downloads.predownload).toHaveBeenCalledTimes(1);
    expect(downloads.predownload).toHaveBeenCalledWith(target(20), expect.anything());
    expect(downloads.releaseClaims).not.toHaveBeenCalled();
    expect(sessions.notePrefetched).toHaveBeenLastCalledWith('viewer', playableKey, 20, 'en');
    expect(events).toEqual([
      expect.objectContaining({ state: 'ready', sourceId: 20, hasAudioLanguage: true }),
    ]);
  });

  it('prepares the next episode with no per-user mode', async () => {
    const { start, preparation } = setupTest({
      playable: [11],
      ranking: [11],
    });

    start(10);
    await settle();

    expect(preparation.prepare).toHaveBeenCalledWith(
      episode,
      expect.objectContaining({ resolveOnly: true })
    );
  });

  it('does not replace confirmed English with a Japanese-only conversion alternative', async () => {
    const { start, sessions, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      probes: { 10: ['en'], 20: ['ja'] },
      huntFinds: 10,
    });
    sessions.conversionFreeAhead.mockResolvedValue({ sourceId: 20 });
    start(10);
    await settle();
    expect(downloads.predownload).toHaveBeenCalledTimes(1);
    expect(downloads.predownload).toHaveBeenCalledWith(target(10), expect.anything());
    expect(events.at(-1)).toMatchObject({ sourceId: 10, hasAudioLanguage: true });
  });

  it('claims a stand-in only while probing it, keeping the download until it is confirmed', async () => {
    const { start, sessions, downloads, audio, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20, 30],
      probes: { 10: ['en'], 20: ['ja'], 30: ['en'] },
      huntFinds: 10,
    });
    audio.knownProbe.mockResolvedValue(null);
    const probeClaim = expect.objectContaining({ kind: 'warmup', rangeStart: 0 });
    // A stand-in without English: probed under a claim, released, the download kept
    sessions.conversionFreeAhead.mockResolvedValueOnce({ sourceId: 20 });
    start(10);
    await settle();
    await settle();
    expect(downloads.predownload.mock.calls.map(([file]) => file.source.id)).toEqual([10, 20]);
    expect(downloads.predownload).toHaveBeenLastCalledWith(target(20), probeClaim);
    expect(downloads.releaseClaims).toHaveBeenCalledWith(20, expect.any(String), 'warmup');
    expect(downloads.releaseClaims).not.toHaveBeenCalledWith(10, expect.anything(), 'prefetch');
    expect(events.at(-1)).toMatchObject({ sourceId: 10 });
  });

  it('takes a confirmed stand-in, releasing its probe claim and then the download it replaces', async () => {
    const { start, sessions, downloads, audio, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 30],
      probes: { 10: ['en'], 30: ['en'] },
      huntFinds: 10,
    });
    audio.knownProbe.mockResolvedValue(null);
    sessions.conversionFreeAhead.mockResolvedValueOnce({ sourceId: 30 });
    start(10);
    await settle();
    await settle();
    expect(
      downloads.predownload.mock.calls.map(([file, claim]) => [file.source.id, claim.kind])
    ).toEqual([
      [10, 'prefetch'],
      [30, 'warmup'],
      [30, 'prefetch'],
    ]);
    expect(downloads.releaseClaims).toHaveBeenCalledWith(30, expect.any(String), 'warmup');
    expect(downloads.releaseClaims).toHaveBeenCalledWith(10, expect.any(String), 'prefetch');
    expect(events.at(-1)).toMatchObject({ sourceId: 30 });
  });

  it('releases the probe claim of a stand-in whose job was replaced meanwhile', async () => {
    const { start, sessions, downloads, audio, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 30],
      probes: { 10: ['en'], 30: ['en'] },
      huntFinds: 10,
    });
    audio.knownProbe.mockResolvedValue(null);
    let admit!: (ok: boolean) => void;
    downloads.predownload
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(new Promise(resolve => (admit = resolve)));
    sessions.conversionFreeAhead.mockResolvedValueOnce({ sourceId: 30 });
    start(10);
    await settle();
    await settle();
    // Another language replaces the job while the stand-in's claim is pending
    start(10, { preferences: { quality: 'auto', allowHevc: false, audioLanguage: 'it' } });
    admit(true);
    await settle();
    await settle();
    expect(audio.probeFile).not.toHaveBeenCalledWith(target(30), expect.anything());
    expect(downloads.releaseClaims).toHaveBeenCalledWith(30, expect.any(String), 'warmup');
    expect(events.some(event => event.sourceId === 30)).toBe(false);
  });

  it('asks the providers for releases in the language when no known source has it', async () => {
    const { start, audioHunt, languageSearch, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 30],
      probes: { 10: ['ja'] },
      huntFinds: null,
    });
    // The release the providers return is the one found next
    languageSearch.search.mockImplementationOnce(async () => {
      audioHunt.huntWithStatus.mockResolvedValueOnce({ target: target(30), incomplete: false });
      return { sources: [] };
    });

    start(10);
    await settle();

    expect(languageSearch.search).toHaveBeenCalledWith(episode, 'en');
    expect(audioHunt.huntWithStatus).toHaveBeenCalledTimes(2);
    expect(downloads.predownload).toHaveBeenLastCalledWith(target(30), expect.anything());
    expect(events).toEqual([
      expect.objectContaining({ state: 'ready', sourceId: 30, hasAudioLanguage: true }),
    ]);
  });

  it('searches the providers again when asked again after their search failed', async () => {
    const { start, languageSearch, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10],
      probes: { 10: ['ja'] },
      huntFinds: null,
    });
    languageSearch.search.mockRejectedValueOnce(new Error('provider down'));

    start(10);
    await settle();
    expect(downloads.predownload).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    start(10);
    await settle();
    expect(languageSearch.search).toHaveBeenCalledTimes(2);

    // A search that ran and found nothing is not repeated
    start(10);
    await settle();
    expect(languageSearch.search).toHaveBeenCalledTimes(2);
  });

  it('asks no provider when a known source has the language', async () => {
    const { start, languageSearch } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      probes: { 10: ['ja'] },
      huntFinds: 20,
    });
    start(10);
    await settle();
    expect(languageSearch.search).not.toHaveBeenCalled();
  });

  it('retries an inconclusive language hunt and downloads only the confirmed English file', async () => {
    const { start, audioHunt, downloads, events, sessions } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      probes: { 10: ['ja'], 20: ['en'] },
    });
    audioHunt.huntWithStatus.mockResolvedValue({ target: null, incomplete: true });
    start(10);
    await settle();
    expect(events).toEqual([]);
    expect(downloads.predownload).not.toHaveBeenCalled();
    expect(sessions.notePrefetched).not.toHaveBeenCalled();
    expect(downloads.releaseClaims).not.toHaveBeenCalled();
    audioHunt.huntWithStatus.mockResolvedValue({ target: target(20), incomplete: false });
    start(10);
    await settle();
    expect(events.at(-1)).toMatchObject({ sourceId: 20, hasAudioLanguage: true });
    expect(downloads.predownload).toHaveBeenCalledTimes(1);
    expect(sessions.notePrefetched).toHaveBeenLastCalledWith(
      'viewer',
      playableKey,
      20,
      'en',
      expect.objectContaining({ audioLanguage: 'en' })
    );
  });

  it('returns to the original first file when the provider search also lacks English', async () => {
    const { start, audioHunt, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10],
      probes: { 10: ['ja'] },
    });

    audioHunt.huntWithStatus
      .mockResolvedValueOnce({ target: null, fallback: fallback(10), incomplete: false })
      .mockResolvedValueOnce({ target: null, fallback: fallback(20), incomplete: false });
    start(10);
    await settle();
    expect(downloads.predownload).toHaveBeenCalledTimes(1);
    expect(downloads.predownload).toHaveBeenCalledWith(target(10), expect.anything());
    expect(events).toEqual([
      expect.objectContaining({ state: 'ready', sourceId: 10, hasAudioLanguage: false }),
    ]);
  });

  it('settles on the Japanese fallback once a later hunt checked what the first could not', async () => {
    const { start, audioHunt, downloads, events, service } = setupTest({
      audioLanguage: 'en',
      playable: [10],
      probes: { 10: ['ja'] },
    });
    const first = { target: null, fallback: fallback(10), incomplete: true, unsettled: [20] };
    audioHunt.huntWithStatus
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ target: null, incomplete: false, settled: [10, 20] });
    start(10);
    await settle();
    expect(downloads.predownload).toHaveBeenCalledWith(target(10), expect.anything());
    expect(events).toEqual([
      expect.objectContaining({ state: 'ready', sourceId: 10, hasAudioLanguage: false }),
    ]);
    service['jobs'].clear();
    events.length = 0;

    // The later hunt judged other sources but not 20: still incomplete, retried when asked again
    audioHunt.huntWithStatus
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ target: null, incomplete: false, settled: [10, 30] });
    start(10);
    await settle();
    expect(events).toEqual([]);
    // An earlier hunt that stopped short (no `unsettled`) is answered for only by one that ran out
    // of candidates
    audioHunt.huntWithStatus
      .mockResolvedValueOnce({ target: null, fallback: fallback(10), incomplete: true })
      .mockResolvedValueOnce({ target: null, incomplete: false, settled: [10], covered: true });
    start(10);
    await settle();
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 10 })]);
  });

  it('prefers a newly discovered fallback with matching subtitles over the original file', async () => {
    const { start, audioHunt, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
    });
    audioHunt.huntWithStatus
      .mockResolvedValueOnce({ target: null, fallback: fallback(10), incomplete: false })
      .mockResolvedValueOnce({ target: null, fallback: fallback(20, true), incomplete: false });
    start(10);
    await settle();
    expect(downloads.predownload).toHaveBeenCalledTimes(1);
    expect(downloads.predownload).toHaveBeenCalledWith(target(20), expect.anything());
    expect(events.at(-1)).toMatchObject({ sourceId: 20, hasAudioLanguage: false });
  });

  it('starts over in another language, handing the download over', async () => {
    const { start, downloads, events } = setupTest({
      playable: [10, 20],
      probes: { 20: ['en'] },
      ranking: [20],
      huntFinds: 20,
    });
    start(10);
    await settle();

    start(20, {
      preferences: { quality: 'auto', allowHevc: false, audioLanguage: 'en' },
    });
    await settle();

    expect(downloads.releaseClaims).toHaveBeenCalledWith(10, ownerKey, 'prefetch');
    expect(events.map(event => event.sourceId)).toEqual([10, 20]);
  });
  it('reports nothing when the download cannot start, and retries when asked again', async () => {
    const { start, downloads, events } = setupTest({ playable: [10] });
    downloads.predownload.mockRejectedValueOnce(new Error('engine down'));

    start(10);
    await settle();
    expect(events).toEqual([]);

    start(10);
    await settle();
    expect(downloads.predownload).toHaveBeenCalledTimes(2);
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 10 })]);
  });

  it('releases the replaced download only once its replacement is admitted', async () => {
    const { start, sessions, downloads, events } = setupTest({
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
    start(10);
    await settle();

    start(20, {
      preferences: { quality: 'auto', allowHevc: false, audioLanguage: 'en' },
    });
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
    // Probed, the last one also tells the session the conversion choice is made.
    expect(sessions.notePrefetched.mock.calls).toEqual([
      ['viewer', playableKey, 10, undefined],
      ['viewer', playableKey, 20, 'en'],
      ['viewer', playableKey, 20, 'en', { quality: 'auto', allowHevc: false, audioLanguage: 'en' }],
    ]);
    expect(events.map(event => event.sourceId)).toEqual([20]);
  });

  it('releases a fenced language match without downloading the wrong language', async () => {
    const { start, sessions, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      huntFinds: 20,
    });
    downloads.predownload.mockResolvedValueOnce(false);
    start(10);
    await settle();
    expect(downloads.releaseClaims.mock.calls.map(call => call[0])).toEqual([20]);
    expect(sessions.notePrefetched).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('reports nothing for a first download claimed while fenced', async () => {
    const { start, sessions, downloads, events } = setupTest({ playable: [10] });
    downloads.predownload.mockResolvedValueOnce(false);

    start(10);
    await settle();

    expect(sessions.notePrefetched).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("retries the prepared session's source when it could not be checked, instead of ruling it out", async () => {
    const { start, preparation, events } = setupTest({ playable: [10] });
    preparation.prepare.mockRejectedValueOnce(new Error('torrent_not_ready'));

    start(10);
    await settle();
    expect(events).toEqual([]);

    start(10);
    await settle();
    expect(preparation.prepare).toHaveBeenLastCalledWith(
      episode,
      expect.objectContaining({ sourceId: 10 })
    );
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 10 })]);
  });

  it('asks for the remux of a joined download only once it is admitted', async () => {
    const { start, downloads, remux } = setupTest({ playable: [10, 20], huntFinds: 20 });
    start(10);
    await settle();

    // Another language replaces the job; 10 is still the slot's while 20 is being admitted.
    let admit!: () => void;
    downloads.predownload.mockImplementationOnce(
      () => new Promise(resolve => (admit = () => resolve(true)))
    );
    const english = { quality: 'auto' as const, allowHevc: false, audioLanguage: 'en' };
    start(20, { preferences: english });
    await settle();
    start(20, { preferences: english, remux: true });
    expect(remux.requestAhead).not.toHaveBeenCalled();

    admit();
    await settle();
    expect(remux.requestAhead.mock.calls).toEqual([[target(20)]]);
  });

  it('checks again once storage may be freed, instead of reporting nothing plays', async () => {
    const { start, preparation, events } = setupTest({ playable: [11], ranking: [11] });
    preparation.prepare.mockResolvedValueOnce({
      source: null,
      target: null,
      state: 'cold',
      noRoom: true,
    } as never);

    start(10);
    await settle();
    expect(events).toEqual([]);

    start(10);
    await settle();
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 11 })]);
  });

  it('checks a source again when its file could not be checked, instead of reporting nothing plays', async () => {
    const { start, preparation, events } = setupTest({ playable: [11], ranking: [11] });
    preparation.prepare.mockResolvedValueOnce({
      source: { id: 11 },
      target: null,
      state: 'cold',
      unresolved: true,
    } as never);

    start(10);
    await settle();
    expect(events).toEqual([]);

    start(10);
    await settle();
    expect(events).toEqual([expect.objectContaining({ state: 'ready', sourceId: 11 })]);
  });

  it('points the session at a download only once it is admitted', async () => {
    const { start, sessions, downloads } = setupTest({ playable: [10] });
    downloads.predownload.mockRejectedValueOnce(new Error('engine down'));

    start(10);
    await settle();
    expect(sessions.notePrefetched).not.toHaveBeenCalled();
  });

  it('downloads nothing when looking for the language fails', async () => {
    const { start, audioHunt, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      ranking: [20],
    });
    audioHunt.huntWithStatus.mockRejectedValueOnce(new Error('hunt failed'));
    start(10);
    await settle();

    expect(downloads.predownload).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('releases what a failed job claimed when the retry picks another source', async () => {
    const { start, downloads } = setupTest({ playable: [10, 20], ranking: [20] });
    // Admitting 10 fails after claiming part of it, and so does releasing that claim.
    downloads.predownload.mockRejectedValueOnce(new Error('engine down'));
    downloads.releaseClaims.mockRejectedValueOnce(new Error('engine down'));
    start(10);
    await settle();

    // The retry's prepared source doesn't play: the ranking offers 20.
    start(30);
    await settle();
    await settle();
    expect(downloads.predownload).toHaveBeenLastCalledWith(target(20), expect.anything());
    expect(downloads.releaseClaims).toHaveBeenLastCalledWith(10, ownerKey, 'prefetch');
  });

  it('retries a release that failed at the next handoff', async () => {
    const { start, downloads, audioHunt } = setupTest({
      playable: [10, 20, 30],
      probes: { 20: ['en'], 30: ['fr'] },
      huntFinds: 20,
    });
    downloads.releaseClaims.mockRejectedValueOnce(new Error('engine down'));
    start(10);
    await settle();

    const prefer = (audioLanguage: string) => ({
      preferences: { quality: 'auto' as const, allowHevc: false, audioLanguage },
    });
    start(20, prefer('en'));
    await settle();
    audioHunt.huntWithStatus.mockResolvedValueOnce({ target: target(30), incomplete: false });
    start(30, prefer('fr'));
    await settle();
    await settle();

    const released = downloads.releaseClaims.mock.calls.map(call => call[0]);
    // 10's first release failed; the next handoff releases it with 20.
    expect(released).toEqual([10, 10, 20]);
  });
  it('releases a failed language match without downloading the wrong language', async () => {
    const { start, sessions, downloads, events } = setupTest({
      audioLanguage: 'en',
      playable: [10, 20],
      huntFinds: 20,
    });
    downloads.predownload.mockRejectedValueOnce(new Error('no room'));
    start(10);
    await settle();
    expect(downloads.releaseClaims.mock.calls.map(call => call[0])).toEqual([20]);
    expect(sessions.notePrefetched).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('forgets an idle download slot once its claims have expired', async () => {
    const now = jest.spyOn(Date, 'now');
    try {
      const { start, downloads, preparation } = setupTest({ playable: [10, 20] });
      now.mockReturnValue(0);
      start(10);
      await settle();

      // The job expired; its claim on 10 still lives, so the next one releases it.
      now.mockReturnValue(2 * 60_000);
      start(20);
      await settle();
      expect(downloads.releaseClaims).toHaveBeenCalledWith(10, ownerKey, 'prefetch');

      // A day on, media-load has dropped the claim on 20: the slot is gone, nothing to release.
      downloads.releaseClaims.mockClear();
      preparation.prepare.mockClear();
      now.mockReturnValue(2 * 60_000 + PREFETCH_CLAIM_TTL_MS);
      start(10);
      await settle();
      expect(preparation.prepare).toHaveBeenCalled();
      expect(downloads.releaseClaims).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
});
