jest.mock('@logger');

import type { ProgressUpdateRequest } from '@mytypes/progress.types';

import {
  NEXT_EPISODE_RECHECK_MS,
  NextEpisodeTrigger,
  type NextEpisodeTriggerDependencies,
  TRIGGER_CHECK_MS,
  TRIGGER_RETRY_MS,
} from './next-episode-trigger.service';

const episode = (seasonNumber: number, episodeNumber: number) => ({
  kind: 'episode' as const,
  showMediaId: 321518,
  seasonNumber,
  episodeNumber,
});
const preferences = { quality: 'auto' as const, allowHevc: false, audioLanguage: 'ja' };

const setupTest = ({
  playing = episode(1, 9),
  verified = 0.96,
  complete = false,
  playsRemux = false,
  seasons = {
    1: [
      { episodeNumber: 9, airDate: '2026-01-01' },
      { episodeNumber: 10, airDate: '2026-01-08' },
    ],
  } as Record<number, Array<{ episodeNumber: number; airDate: string | null }>>,
}: {
  playing?: ReturnType<typeof episode>;
  /** Fraction of the played file downloaded. */
  verified?: number;
  complete?: boolean;
  playsRemux?: boolean;
  seasons?: Record<number, Array<{ episodeNumber: number; airDate: string | null }>>;
} = {}) => {
  let now = Date.parse('2026-12-12T17:00:00Z');
  const sessions = {
    liveStream: jest.fn((key: string) =>
      key === 'key'
        ? {
            playbackId: 'playback',
            userId: 'viewer',
            sessionId: 'tv',
            playable: playing,
            preferences: { ...preferences, ...(playsRemux ? { playsRemux: true } : {}) },
            sourceId: 7,
            filePath: 'Show/E09.mkv',
          }
        : null
    ),
    preparedSourceFor: jest.fn((): number | undefined => 42),
  };
  const media = {
    getSeason: jest.fn(async (_show: number, seasonNumber: number) =>
      seasons[seasonNumber] ? { episodes: seasons[seasonNumber] } : null
    ),
    getTVShowByMediaId: jest.fn(async () => ({
      detail: {
        seasons: Object.keys(seasons).map(seasonNumber => ({ seasonNumber: Number(seasonNumber) })),
      },
    })),
  };
  const sources = { findById: jest.fn(async (id: number) => ({ id })) };
  const downloads = {
    isFileComplete: jest.fn(async () => complete),
    getMediaFiles: jest.fn(async () => ({
      pieceLength: 10,
      files: [
        { path: 'Show/E08.mkv', offset: 0, length: 100 },
        { path: 'Show/E09.mkv', offset: 100, length: 100 },
      ],
    })),
    getRangeProgress: jest.fn(async () => ({
      verifiedBytes: verified * 100,
      targetBytes: 100,
      progress: verified * 100,
      isComplete: verified === 1,
    })),
    getStorageState: jest.fn(async () => null),
  };
  const prefetch = { start: jest.fn() };
  const trigger = new NextEpisodeTrigger({
    sessions,
    media,
    sources,
    downloads,
    prefetch,
    now: () => now,
  } as unknown as NextEpisodeTriggerDependencies);
  const progress = (fraction: number, overrides: Partial<ProgressUpdateRequest> = {}) =>
    trigger.noteProgress('viewer', {
      playable: playing,
      positionSeconds: fraction * 1_400,
      durationSeconds: 1_400,
      state: 'playing',
      streamingKey: 'key',
      ...overrides,
    });
  const advance = (ms: number) => {
    now += ms;
  };
  return { trigger, progress, advance, sessions, media, downloads, prefetch };
};

describe('NextEpisodeTrigger', () => {
  it('starts the next episode with the stream’s preferences past 40% of a downloaded file', async () => {
    const { progress, prefetch, downloads } = setupTest({ playsRemux: true });

    await progress(0.39);
    expect(downloads.isFileComplete).not.toHaveBeenCalled();
    await progress(0.4);

    // The played file's own pieces: 10–19, after the pack's first episode.
    expect(downloads.getRangeProgress).toHaveBeenCalledWith(7, 'Show/E09.mkv', 10, 19);
    expect(prefetch.start).toHaveBeenCalledWith({
      userId: 'viewer',
      sessionId: 'tv',
      playable: episode(1, 10),
      preferences: expect.objectContaining({ audioLanguage: 'ja', playsRemux: true }),
      preparedSourceId: 42,
      remux: true,
    });
  });

  it('waits for the current file to be 95% downloaded, looking again every 30 seconds', async () => {
    const { progress, advance, prefetch, downloads } = setupTest({ verified: 0.5 });

    await progress(0.5);
    await progress(0.51);
    expect(downloads.getRangeProgress).toHaveBeenCalledTimes(1);

    downloads.getRangeProgress.mockResolvedValue({
      verifiedBytes: 95,
      targetBytes: 100,
      progress: 95,
      isComplete: false,
    });
    advance(TRIGGER_CHECK_MS);
    await progress(0.52);
    expect(prefetch.start).toHaveBeenCalledTimes(1);
  });

  it('counts a complete file as downloaded without measuring it', async () => {
    const { progress, prefetch, downloads } = setupTest({ verified: 0, complete: true });
    await progress(0.6);
    expect(downloads.getRangeProgress).not.toHaveBeenCalled();
    expect(prefetch.start).toHaveBeenCalledTimes(1);
  });

  it('asks once, and again only after a while (joining or retrying the prefetch)', async () => {
    const { progress, advance, prefetch } = setupTest();
    await progress(0.5);
    advance(TRIGGER_CHECK_MS);
    await progress(0.6);
    expect(prefetch.start).toHaveBeenCalledTimes(1);
    advance(TRIGGER_RETRY_MS);
    await progress(0.7);
    expect(prefetch.start).toHaveBeenCalledTimes(2);
  });

  it('prefetches in the audio language chosen for the show, asking again when it changes', async () => {
    const { progress, prefetch, advance } = setupTest();

    await progress(0.5, { audioLanguage: 'en' });
    expect(prefetch.start).toHaveBeenCalledTimes(1);
    expect(prefetch.start.mock.calls[0]![0].preferences).toMatchObject({ audioLanguage: 'en' });

    advance(1_000);
    await progress(0.51, { audioLanguage: 'en' });
    expect(prefetch.start).toHaveBeenCalledTimes(1);

    // Another language picked mid-episode: asked again at once, replacing the prefetch
    advance(1_000);
    await progress(0.52, { audioLanguage: 'it' });
    expect(prefetch.start).toHaveBeenCalledTimes(2);
    expect(prefetch.start.mock.calls[1]![0].preferences).toMatchObject({ audioLanguage: 'it' });
  });

  it('lets a language check outdated by a newer one ask for nothing', async () => {
    const { progress, prefetch, advance, downloads } = setupTest();
    await progress(0.5, { audioLanguage: 'en' });
    expect(prefetch.start).toHaveBeenCalledTimes(1);

    let measured!: () => void;
    const slow = new Promise<void>(resolve => (measured = resolve));
    const measure = downloads.getRangeProgress.getMockImplementation()!;
    downloads.getRangeProgress.mockImplementationOnce(async (...args) => {
      await slow;
      return measure(...args);
    });
    advance(1_000);
    const older = progress(0.51, { audioLanguage: 'it' });
    advance(1_000);
    await progress(0.52, { audioLanguage: 'fr' });
    measured();
    await older;

    expect(prefetch.start).toHaveBeenCalledTimes(2);
    expect(prefetch.start.mock.calls[1]![0].preferences).toMatchObject({ audioLanguage: 'fr' });
  });

  it('drops a check for a language the viewer went back from', async () => {
    const { progress, prefetch, advance, downloads } = setupTest();
    await progress(0.5, { audioLanguage: 'en' });
    expect(prefetch.start).toHaveBeenCalledTimes(1);

    let measured!: () => void;
    const slow = new Promise<void>(resolve => (measured = resolve));
    const measure = downloads.getRangeProgress.getMockImplementation()!;
    downloads.getRangeProgress.mockImplementationOnce(async (...args) => {
      await slow;
      return measure(...args);
    });
    advance(1_000);
    const italian = progress(0.51, { audioLanguage: 'it' });
    // Back to English, already asked for: nothing new is asked, but the Italian check is stale.
    advance(1_000);
    await progress(0.52, { audioLanguage: 'en' });
    measured();
    await italian;

    expect(prefetch.start).toHaveBeenCalledTimes(1);
  });

  it('puts the chosen language first among the ones the delivery picks its track by', async () => {
    const { progress, prefetch, sessions } = setupTest();
    const stream = sessions.liveStream('key')!;
    sessions.liveStream.mockReturnValue({
      ...stream,
      preferences: { ...stream.preferences, audioLanguages: ['ja', 'en', 'it'] } as never,
    });

    await progress(0.5, { audioLanguage: 'en' });

    expect(prefetch.start.mock.calls[0]![0].preferences).toMatchObject({
      audioLanguage: 'en',
      audioLanguages: ['en', 'ja', 'it'],
    });
  });

  it('looks again, after a while, for a next episode there was none of', async () => {
    const seasons = { 1: [{ episodeNumber: 9, airDate: '2026-01-01' }] };
    const { progress, prefetch, advance, media } = setupTest({ seasons });
    await progress(0.5);
    expect(prefetch.start).not.toHaveBeenCalled();

    seasons[1].push({ episodeNumber: 10, airDate: '2026-12-12' });
    advance(TRIGGER_CHECK_MS);
    await progress(0.6);
    expect(prefetch.start).not.toHaveBeenCalled();

    advance(NEXT_EPISODE_RECHECK_MS);
    await progress(0.7);
    expect(prefetch.start).toHaveBeenCalledWith(
      expect.objectContaining({ playable: episode(1, 10) })
    );
    const lookups = media.getSeason.mock.calls.length;
    advance(TRIGGER_RETRY_MS);
    await progress(0.8);
    expect(prefetch.start).toHaveBeenCalledTimes(2);
    // The episode found is kept.
    expect(media.getSeason).toHaveBeenCalledTimes(lookups);
  });

  it('moves on to the next regular season’s first aired episode', async () => {
    const { progress, prefetch } = setupTest({
      playing: episode(1, 12),
      seasons: {
        0: [{ episodeNumber: 1, airDate: '2026-01-01' }],
        1: [{ episodeNumber: 12, airDate: '2026-03-01' }],
        2: [
          { episodeNumber: 1, airDate: '2026-10-01' },
          { episodeNumber: 2, airDate: '2027-01-01' },
        ],
      },
    });
    await progress(0.5);
    expect(prefetch.start).toHaveBeenCalledWith(
      expect.objectContaining({ playable: episode(2, 1) })
    );
  });

  it('prefetches nothing after the last aired episode', async () => {
    const { progress, prefetch } = setupTest({
      seasons: {
        1: [
          { episodeNumber: 9, airDate: '2026-12-01' },
          { episodeNumber: 10, airDate: '2026-12-19' },
        ],
      },
    });
    await progress(0.5);
    expect(prefetch.start).not.toHaveBeenCalled();
  });

  it('ignores progress that is not the stream’s own: another user, episode or key', async () => {
    const { trigger, progress, sessions, prefetch } = setupTest();
    await trigger.noteProgress('someone else', {
      playable: episode(1, 9),
      positionSeconds: 900,
      durationSeconds: 1_400,
      state: 'playing',
      streamingKey: 'key',
    });
    await progress(0.5, { playable: episode(1, 3) });
    await progress(0.5, { streamingKey: 'unknown' });
    await progress(0.5, { streamingKey: undefined });
    expect(sessions.liveStream).toHaveBeenCalledTimes(3);
    expect(prefetch.start).not.toHaveBeenCalled();
  });
});
