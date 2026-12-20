import { logger } from '@logger';
import { describe, expect, it, jest } from 'bun:test';

import type { ContentSource } from '@entities/content-source.entity';

import { AudioHuntService, audioVerdict } from './audio-hunt.service';
import type { ProbeResult } from './audio-playback.service';

const episode = {
  kind: 'episode' as const,
  showMediaId: 1,
  seasonNumber: 1,
  episodeNumber: 2,
};

type Candidate = Pick<ContentSource, 'audioLangEstimate' | 'audioLangProbed' | 'id'>;

/** Sources the preparation offers in order; each file's probed audio by source id. */
/** `known`: each file's stored probe (its audio), by source id. */
function huntWith(
  candidates: Candidate[],
  tracks: Record<number, Error | string[]>,
  {
    canReachPeers,
    known = {},
    canConvert,
  }: {
    canReachPeers?: () => Promise<boolean>;
    known?: Record<number, string[]>;
    canConvert?: boolean;
  } = {}
) {
  const prepare = jest.fn(
    async (
      _: unknown,
      options: { avoidSourceIds?: number[]; acceptSource?: (s: never) => boolean }
    ) => {
      const source = candidates.find(
        item =>
          !options.avoidSourceIds?.includes(item.id) &&
          (options.acceptSource?.(item as never) ?? true)
      );
      return {
        source: source ?? null,
        target: source ? { source, filePath: 'e02.mkv', matchKind: 'single' } : null,
      };
    }
  );
  const probeFile = jest.fn(async (target: { source: { id: number } }): Promise<ProbeResult> => {
    const languages = tracks[target.source.id];
    if (languages instanceof Error) throw languages;
    return {
      streams: (languages ?? []).map(language => ({ codec_type: 'audio', tags: { language } })),
    };
  });
  const knownProbe = jest.fn(async (target: { source: { id: number } }) => {
    const languages = known[target.source.id];
    return languages
      ? { streams: languages.map(language => ({ codec_type: 'audio', tags: { language } })) }
      : null;
  });
  const mediaLoad = {
    getStorageState: jest.fn().mockResolvedValue(null),
    removeStorageWithResult: jest.fn().mockResolvedValue({ status: 'removed' }),
    predownload: jest.fn().mockResolvedValue(true),
    releaseClaims: jest.fn().mockResolvedValue(undefined),
  };
  const service = new AudioHuntService({
    preparation: { prepare } as never,
    audio: {
      knownProbe,
      probeFile,
      ...(canConvert === undefined ? {} : { canConvertHevc: () => canConvert }),
    } as never,
    mediaLoad: mediaLoad as never,
    canReachPeers,
  });
  return { service, prepare, probeFile, knownProbe, mediaLoad };
}

const request = (overrides: Partial<Parameters<AudioHuntService['hunt']>[0]> = {}) => ({
  key: 'e:1:1:2:en',
  playable: episode,
  preferences: { quality: 'auto' as const, allowHevc: false, audioLanguage: 'en' },
  budget: { concurrency: 1, maxSources: 10, timeoutMs: 60_000 },
  ...overrides,
});

describe('audioVerdict', () => {
  it('tells files with the language from files without it and untagged ones', () => {
    expect(audioVerdict(['ja', 'en'], 'en-US')).toBe('has');
    expect(audioVerdict(['ja'], 'en')).toBe('lacks');
    expect(audioVerdict(['und'], 'en')).toBe('unknown');
    expect(audioVerdict(null, 'en')).toBe('unknown');
    expect(audioVerdict(['en'], 'eng')).toBe('has');
  });
});

describe('AudioHuntService', () => {
  it('inspects sources in order until one has the language', async () => {
    const { service, probeFile, mediaLoad } = huntWith(
      [
        { id: 1, audioLangEstimate: ['ja', 'en'] },
        { id: 2, audioLangEstimate: ['ja', 'en'] },
        { id: 3, audioLangEstimate: ['ja'] },
      ],
      { 1: ['ja'], 2: ['jpn', 'eng'], 3: ['ja', 'en'] }
    );
    const found = await service.hunt(request());
    expect(found?.id).toBe(2);
    expect(probeFile.mock.calls.map(([target]) => target.source.id)).toEqual([1, 2]);
    // Each source is claimed for its head while inspected, then released.
    expect(mediaLoad.predownload).toHaveBeenCalledWith(
      expect.objectContaining({ source: expect.objectContaining({ id: 1 }) }),
      expect.objectContaining({ kind: 'warmup', ownerKey: 'audio-hunt:e:1:1:2:en', rangeStart: 0 })
    );
    expect(mediaLoad.releaseClaims).toHaveBeenCalledWith(1, 'audio-hunt:e:1:1:2:en', 'warmup');
    expect(mediaLoad.releaseClaims).toHaveBeenCalledWith(2, 'audio-hunt:e:1:1:2:en', 'warmup');
  });

  it("decides by the file's own probe when it is known, not by the source's", async () => {
    const { service, probeFile } = huntWith(
      [
        { id: 1 },
        // A pack: another of its files has English, this episode's doesn't.
        { id: 2, audioLangProbed: ['ja', 'en'] },
        { id: 3, audioLangEstimate: ['en'] },
        { id: 4, audioLangProbed: ['ja'] },
      ],
      { 3: ['ja'] },
      { known: { 2: ['ja'], 4: ['ja', 'en'] } }
    );
    const found = await service.hunt(request({ exclude: [1] }));
    expect(found?.id).toBe(4);
    expect(probeFile.mock.calls.map(([target]) => target.source.id)).toEqual([3]);
  });

  it('deletes only new rejected probe data, preserving existing storage and the exact winner', async () => {
    const { service, mediaLoad, prepare } = huntWith([{ id: 1 }, { id: 2 }, { id: 3 }], {
      1: ['ja'],
      2: ['ja'],
      3: ['eng'],
    });
    mediaLoad.getStorageState.mockResolvedValueOnce({ sourceId: 1 });
    const result = await service.huntWithStatus(
      request({ preparedSourceId: 1, discardRejected: true })
    );
    expect(prepare.mock.calls[0][1]).toMatchObject({ sourceId: 1 });
    expect(result.target).toMatchObject({ source: { id: 3 }, filePath: 'e02.mkv' });
    await Bun.sleep(0);
    expect(mediaLoad.releaseClaims).toHaveBeenCalledTimes(3);
    expect(mediaLoad.removeStorageWithResult.mock.calls).toEqual([[2, { allowClaims: [] }]]);
  });

  it('reports a probe whose data could not be removed', async () => {
    const { service, mediaLoad } = huntWith([{ id: 1 }, { id: 2 }], { 1: ['ja'], 2: ['en'] });
    mediaLoad.removeStorageWithResult.mockResolvedValueOnce({ status: 'cleanup_failed' });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      await service.huntWithStatus(request({ discardRejected: true }));
      await Bun.sleep(0);
      expect(mediaLoad.removeStorageWithResult).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('AudioHunt', expect.stringContaining('source 1'));
    } finally {
      warn.mockRestore();
    }
  });

  it('cleans up a losing probe admitted after the parallel winner', async () => {
    const { service, mediaLoad } = huntWith([{ id: 1 }, { id: 2 }], { 2: ['en'] });
    let admit!: (ok: boolean) => void;
    mediaLoad.predownload.mockReturnValueOnce(
      new Promise(resolve => {
        admit = resolve;
      })
    );
    const result = await service.huntWithStatus(
      request({ discardRejected: true, budget: { concurrency: 2, maxSources: 2, timeoutMs: 1000 } })
    );
    expect(result.target?.source.id).toBe(2);
    admit(true);
    await Bun.sleep(0);
    expect(mediaLoad.removeStorageWithResult.mock.calls).toEqual([[1, { allowClaims: [] }]]);
  });

  it('uses the next preferred audio language across cached and fresh probes', async () => {
    const { service } = huntWith([{ id: 1 }, { id: 2 }], { 1: ['ja'] }, { known: { 2: ['ita'] } });
    const result = await service.huntWithStatus(
      request({
        discardRejected: true,
        preferences: { ...request().preferences, audioLanguages: ['en', 'it-IT', 'ja'] },
      })
    );
    expect(result.fallback?.target.source.id).toBe(2);
    expect(result.target).toBeNull();
  });

  it('prefers matching subtitles, then direct playback over conversion', async () => {
    const { service, probeFile } = huntWith([{ id: 1 }, { id: 2 }, { id: 3 }], {});
    probeFile.mockImplementation(async ({ source }) => ({
      format: { duration: '1200', format_name: 'matroska' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', extradata: '00000000: 01640029' },
        {
          codec_type: 'audio',
          codec_name: source.id === 2 ? 'dts' : 'aac',
          tags: { language: 'jpn' },
        },
        { codec_type: 'subtitle', tags: { language: source.id === 1 ? 'fre' : 'eng' } },
      ],
    }));
    const result = await service.huntWithStatus(request({ discardRejected: true }));
    expect(result.fallback).toMatchObject({
      target: { source: { id: 3 } },
      subtitles: true,
      delivery: 'direct',
    });
  });

  it('keeps a file that cannot play without a conversion the server refuses out of the fallbacks', async () => {
    // Source 2's probe has no duration: its delivery can't be told
    const hevc = (id: number): ProbeResult => ({
      format: id === 1 ? { duration: '1200', format_name: 'matroska' } : {},
      streams: [
        { codec_type: 'video', codec_name: 'hevc' },
        { codec_type: 'audio', codec_name: 'aac', tags: { language: 'jpn' } },
      ],
    });
    const hunt = async (canConvert: boolean, sources: Candidate[]) => {
      const { service, probeFile } = huntWith(sources, {}, { canConvert });
      probeFile.mockImplementation(async ({ source }) => hevc(source.id));
      return service.huntWithStatus(request({ discardRejected: true }));
    };
    // VIDEO_CONVERSION=never: the H.265 file is no fallback; one whose metadata is incomplete is
    expect((await hunt(false, [{ id: 1 }])).fallback).toBeUndefined();
    expect((await hunt(false, [{ id: 1 }, { id: 2 }])).fallback).toMatchObject({
      target: { source: { id: 2 } },
      delivery: 'unknown',
    });
    expect((await hunt(true, [{ id: 1 }])).fallback).toMatchObject({
      target: { source: { id: 1 } },
      delivery: 'convert',
    });
  });

  it('passes over a file with the language that cannot play here', async () => {
    const file = (videoCodec: string, audioCodec: string): ProbeResult => ({
      format: { duration: '1200', format_name: 'matroska' },
      streams: [
        { codec_type: 'video', codec_name: videoCodec },
        { codec_type: 'audio', codec_name: 'aac', tags: { language: 'eng' } },
        { codec_type: 'audio', codec_name: audioCodec, tags: { language: 'ita' } },
      ],
    });
    const { service, probeFile } = huntWith([{ id: 1 }, { id: 2 }], {});
    // Source 1: AV1 with Italian DTS, which the TV doesn't decode and nothing converts (audio
    // conversion needs H.264 video). Source 2: H.264 with Italian AC-3.
    probeFile.mockImplementation(async ({ source }) =>
      source.id === 1 ? file('av1', 'dts') : file('h264', 'ac3')
    );
    const found = await service.hunt(
      request({
        key: 'm:1:it',
        // A session's preferences carry the client's audio codecs too
        preferences: {
          quality: 'auto',
          allowHevc: true,
          audioLanguage: 'it',
          supportedAudioCodecs: ['aac', 'ac3'],
          nativeAudioTracks: true,
        } as ReturnType<typeof request>['preferences'],
      })
    );
    expect(found?.id).toBe(2);
    expect(probeFile.mock.calls.map(([target]) => target.source.id)).toEqual([1, 2]);
  });

  it('remembers the first candidate even when its probe finishes last', async () => {
    const { service, probeFile } = huntWith([{ id: 1 }, { id: 2 }], { 2: ['ja'] });
    probeFile.mockImplementationOnce(async () => {
      await Bun.sleep(5);
      return { streams: [{ codec_type: 'audio', tags: { language: 'ja' } }] };
    });
    const result = await service.huntWithStatus(
      request({
        discardRejected: true,
        budget: { concurrency: 2, maxSources: 10, timeoutMs: 1000 },
      })
    );
    expect(result).toMatchObject({
      target: null,
      incomplete: false,
      fallback: { target: { source: { id: 1 } } },
    });
  });

  it('leaves a hunt with no room to store its sources incomplete, not exhausted', async () => {
    const { service, prepare } = huntWith([{ id: 1 }], { 1: ['ja'] });
    prepare.mockResolvedValueOnce({ source: null, target: null, noRoom: true } as never);
    const short = await service.huntWithStatus(request());
    expect(short).toMatchObject({ target: null, incomplete: true, covered: false });
    // Stopped short: which sources went unchecked is not known
    expect(short.unsettled).toBeUndefined();
    // Nothing left to try: complete
    prepare.mockResolvedValueOnce({ source: null, target: null } as never);
    expect(await service.huntWithStatus(request())).toMatchObject({
      target: null,
      incomplete: false,
    });
  });

  it('distinguishes an unreachable file from a file known to lack English', async () => {
    const unavailable = huntWith([{ id: 1 }], { 1: new Error('no peers') });
    const japanese = huntWith([{ id: 1 }], { 1: ['ja'] });
    expect(await unavailable.service.huntWithStatus(request())).toEqual({
      target: null,
      incomplete: true,
      settled: [],
      unsettled: [1],
      covered: true,
    });
    expect(await japanese.service.huntWithStatus(request())).toEqual({
      target: null,
      incomplete: false,
      settled: [1],
      unsettled: [],
      covered: true,
    });
  });

  it('moves on from sources that cannot be reached, and stops at its budget', async () => {
    const { service, probeFile } = huntWith([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }], {
      1: new Error('no peers'),
      2: ['ja'],
      3: ['ja'],
      4: ['en'],
    });
    const found = await service.hunt(
      request({ budget: { concurrency: 2, maxSources: 3, timeoutMs: 60_000 } })
    );
    expect(found).toBeNull();
    expect(probeFile).toHaveBeenCalledTimes(3);
  });

  it('shares one hunt between requests for the same playable and language', async () => {
    const { service, prepare } = huntWith([{ id: 1 }], {}, { known: { 1: ['en'] } });
    const [first, second] = await Promise.all([service.hunt(request()), service.hunt(request())]);
    expect(first?.id).toBe(1);
    expect(second?.id).toBe(1);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('keeps a shared hunt going while one of its viewers still wants it', async () => {
    const { service, probeFile } = huntWith([{ id: 1 }, { id: 2 }], { 1: ['ja'], 2: ['en'] });
    let firstWatching = true;
    const first = service.hunt(request({ wanted: () => firstWatching }));
    const second = service.hunt(request({ wanted: () => true }));
    firstWatching = false;
    expect((await first)?.id).toBe(2);
    expect((await second)?.id).toBe(2);
    expect(probeFile).toHaveBeenCalledTimes(2);
  });

  it('stays within its budget while workers wait for the peers', async () => {
    const { service, probeFile } = huntWith(
      [{ id: 1 }, { id: 2 }, { id: 3 }],
      { 1: ['ja'], 2: ['ja'], 3: ['ja'] },
      { canReachPeers: () => new Promise(resolve => setTimeout(() => resolve(true), 5)) }
    );
    await service.hunt(request({ budget: { concurrency: 3, maxSources: 1, timeoutMs: 60_000 } }));
    expect(probeFile).toHaveBeenCalledTimes(1);
  });

  it('answers once a source is confirmed, aborting the probes still running', async () => {
    const { service, probeFile, mediaLoad } = huntWith([{ id: 1 }, { id: 2 }], { 2: ['en'] });
    let slowAborted = false;
    probeFile.mockImplementationOnce(
      (_target: unknown, signal?: AbortSignal) =>
        new Promise((_, reject) =>
          signal?.addEventListener('abort', () => {
            slowAborted = true;
            reject(new Error('aborted'));
          })
        ) as never
    );
    const found = await service.hunt(
      request({ budget: { concurrency: 2, maxSources: 10, timeoutMs: 60_000 } })
    );
    expect(found?.id).toBe(2);
    expect(slowAborted).toBe(true);
    await Bun.sleep(0);
    expect(mediaLoad.releaseClaims).toHaveBeenCalledWith(1, 'audio-hunt:e:1:1:2:en', 'warmup');
  });

  it('stops waiting for media-load once the hunt runs out of time', async () => {
    const { service, mediaLoad } = huntWith([{ id: 1 }], { 1: ['en'] });
    mediaLoad.predownload.mockReturnValue(new Promise(() => undefined));
    const found = await service.hunt(
      request({ budget: { concurrency: 1, maxSources: 10, timeoutMs: 20 } })
    );
    expect(found).toBeNull();
    expect(mediaLoad.releaseClaims).toHaveBeenCalledWith(1, 'audio-hunt:e:1:1:2:en', 'warmup');
  });

  it('answers by its deadline while a source lookup is still pending', async () => {
    const { service, prepare } = huntWith([{ id: 1 }], { 1: ['en'] });
    prepare.mockReturnValue(new Promise(() => undefined));
    const found = await service.hunt(
      request({ budget: { concurrency: 1, maxSources: 10, timeoutMs: 20 } })
    );
    expect(found).toBeNull();
    // A later request starts a hunt of its own instead of joining the stuck one
    prepare.mockClear();
    await service.hunt(request({ budget: { concurrency: 1, maxSources: 10, timeoutMs: 20 } }));
    expect(prepare).toHaveBeenCalled();
  });

  it('claims nothing for a source whose probe lookup outlasted the hunt', async () => {
    const { service, mediaLoad, probeFile, knownProbe } = huntWith([{ id: 1 }], { 1: ['en'] });
    let lookedUp!: () => void;
    knownProbe.mockReturnValue(new Promise(resolve => (lookedUp = () => resolve(null))));
    const found = await service.hunt(
      request({ budget: { concurrency: 1, maxSources: 10, timeoutMs: 20 } })
    );
    expect(found).toBeNull();
    lookedUp();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(mediaLoad.predownload).not.toHaveBeenCalled();
    expect(probeFile).not.toHaveBeenCalled();
  });

  it('stops when the viewer is gone', async () => {
    const { service, probeFile } = huntWith([{ id: 1 }], { 1: ['en'] });
    expect(await service.hunt(request({ wanted: () => false }))).toBeNull();
    expect(probeFile).not.toHaveBeenCalled();
  });
});
