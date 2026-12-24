jest.mock('parse-torrent');

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import parseTorrent from 'parse-torrent';

import type { EncryptedStorageLayout } from '@entities/storage.entity';

import { deliveryFromProbe, type ProbeResult } from '../playback/audio-playback.service';
import { PlaybackSessionService } from '../playback/playback-session.service';
import type { PlaybackTarget } from '../playback/playback-target';
import { ExternalSubtitleRefusedError } from './external-subtitle-fetch';
import { SourceSubtitlesService } from './source-subtitles.service';
import { SubtitlesService } from './subtitles.service';

const video = 'Movie.Title.2026.1080p.WEB-DL.H264-GROUP.mkv';
const entry = (fileId: number, release: string, extra = {}) => ({
  attributes: {
    language: 'en',
    release,
    files: [{ file_id: fileId, file_name: release + '.srt' }],
    feature_details: { imdb_id: '123' },
    ...extra,
  },
});
/** Answers a search's two provider requests: its plain tracks, then its SDH ones. */
const answerSearch = (request: jest.Mock, results: unknown[]) => {
  const sdh = (result: unknown) =>
    (result as { attributes: { hearing_impaired?: boolean } }).attributes.hearing_impaired === true;
  request.mockResolvedValueOnce({ ok: true, body: { data: results.filter(item => !sdh(item)) } });
  request.mockResolvedValueOnce({ ok: true, body: { data: results.filter(sdh) } });
};

const setupTest = (directory: string) => {
  const grant = {
    sourceId: 9,
    userId: 'user',
    playableKey: 'm:123',
    playableKind: 'movie',
    expiresAt: new Date(Date.now() + 60_000),
  };
  const verify = jest.fn().mockResolvedValue(grant);
  const source = {
    source: { id: 9, file: Buffer.from('mock torrent') },
    filePath: 'Movie.mkv',
    matchKind: 'movie',
  };
  const movie = { id: 12, mediaId: 123, imdbId: 'tt123' };
  const streamService = {
    resolvePlaybackTarget: jest.fn().mockResolvedValue({ target: source, movie }),
  };
  const request = jest.fn();
  const config = {
    get: jest.fn<string | undefined, []>().mockReturnValue('fixture-key'),
    getOrThrow: () => directory,
  };
  const sourceSubtitles = {
    discover: jest.fn().mockResolvedValue([]),
    getTrack: jest.fn().mockResolvedValue('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nLocal cue\n'),
    getAssTrack: jest.fn().mockResolvedValue('[Script Info]\n[Events]\nFormat: Start, End, Text\n'),
    getFonts: jest.fn(),
  };
  const sourcesClient = { resolveHttp: jest.fn(), renewHttp: jest.fn() };
  const externalSubtitleFetch = jest.fn();
  const service = new SubtitlesService({
    config: config as never,
    requestService: { request } as never,
    playbackSessionService: { verify } as never,
    streamService: streamService as never,
    sourceSubtitles: sourceSubtitles as never,
    sourcesClient: sourcesClient as never,
    externalSubtitleFetch: externalSubtitleFetch as never,
  });
  const search = (results: unknown[]) => {
    answerSearch(request, results);
    return service.search('streaming-key', 'user', 'en', true);
  };
  return {
    service,
    request,
    verify,
    source,
    search,
    config,
    sourceSubtitles,
    streamService,
    sourcesClient,
    externalSubtitleFetch,
  };
};

describe('subtitle ranking and durable downloads', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'miauwatch-subtitle-test-'));
    jest.mocked(parseTorrent).mockResolvedValue({
      files: [
        { name: 'sample.mkv', length: 1 },
        { name: video, length: 1000 },
        { name: 'extra.txt', length: 2000 },
      ],
    } as never);
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    jest.clearAllMocks();
  });

  it('reuses details warm-up search results without another provider request', async () => {
    const { service, request } = setupTest(directory);
    answerSearch(request, [entry(1, video)]);
    await service.warmSearch('tt123', 'en');
    const result = await service.search('streaming-key', 'user', 'en');
    expect(result.candidates).toHaveLength(1);
    expect(result.searchedOnline).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('discovers local subtitles without provider configuration and shares authorized cached content', async () => {
    const { service, config, sourceSubtitles, request, verify, source } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:torrent:Movie.en.srt',
        provider: 'torrent',
        language: 'en',
        release: 'Movie.en.srt',
        hearingImpaired: false,
        path: 'Movie.en.srt',
      },
    ]);
    const first = await service.search('streaming-key', 'user', 'en', false, true);
    const second = await service.search('streaming-key', 'user', 'en', false, true);
    expect(first).toMatchObject({
      configured: false,
      available: true,
      candidates: [{ provider: 'torrent' }],
    });
    const bodies = await Promise.all([
      service.getTrack(first.candidates[0].id, 'streaming-key'),
      service.getTrack(second.candidates[0].id, 'streaming-key'),
    ]);
    expect(bodies[0]).toContain('Local cue');
    expect(sourceSubtitles.getTrack).toHaveBeenCalledTimes(1);
    expect(sourceSubtitles.getTrack).toHaveBeenCalledWith(
      source,
      expect.objectContaining({ path: 'Movie.en.srt' }),
      0
    );
    expect(request).not.toHaveBeenCalled();
    verify.mockResolvedValue(null);
    await expect(service.getTrack(first.candidates[0].id, 'streaming-key')).rejects.toThrow(
      'Subtitle is unavailable'
    );
  });

  it('retains local tracks when the remote provider fails and isolates embedded windows', async () => {
    const { service, sourceSubtitles, request } = setupTest(directory);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:embedded:2',
        provider: 'embedded',
        streamIndex: 2,
        language: 'en',
        release: 'Embedded English',
        hearingImpaired: false,
      },
    ]);
    request.mockRejectedValue(new Error('Offline provider'));
    const result = await service.search('streaming-key', 'user', 'en', true);
    expect(result).toMatchObject({ available: true, candidates: [{ provider: 'embedded' }] });
    const candidate = result.candidates[0];
    await service.getTrack(candidate.id, 'streaming-key', 61);
    await service.getTrack(candidate.id, 'streaming-key', 65);
    await service.getTrack(candidate.id, 'streaming-key', 121);
    expect(sourceSubtitles.getTrack.mock.calls.map(call => call[2])).toEqual([60, 120]);
    await expect(service.getTrack(candidate.id, 'streaming-key', -1)).rejects.toThrow(
      'Invalid subtitle position'
    );
  });

  it('serves styled tracks as ASS with every attached font, sharing one font read', async () => {
    const { service, sourceSubtitles, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    const fonts = [
      { streamIndex: 4, names: ['sign display'], data: Buffer.from('sign'), format: 'ttf' },
      { streamIndex: 5, names: ['miauwatch sans'], data: Buffer.from('sans'), format: 'otf' },
    ];
    sourceSubtitles.getFonts.mockResolvedValue({ fonts, complete: true });
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:embedded:2',
        provider: 'embedded',
        streamIndex: 2,
        language: 'en',
        release: 'Signs & Songs',
        hearingImpaired: false,
        styled: true,
        videoFilePath: 'Movie.mkv',
        fonts: [
          { streamIndex: 4, filename: 'Sign.ttf' },
          { streamIndex: 5, filename: 'Sans.otf' },
        ],
      },
      {
        fileId: '9:torrent:Movie.en.srt',
        provider: 'torrent',
        language: 'en',
        release: 'Movie.en.srt',
        hearingImpaired: false,
        path: 'Movie.en.srt',
      },
    ]);
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    expect(candidates.map(candidate => candidate.styled)).toEqual([true, undefined]);
    const [styled, plain] = candidates;

    expect(await service.getTrack(styled.id, 'streaming-key', 65, 'ass')).toContain(
      '[Script Info]'
    );
    expect(sourceSubtitles.getAssTrack).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ streamIndex: 2 }),
      60
    );
    // The VTT and ASS forms of one window are cached apart.
    await service.getTrack(styled.id, 'streaming-key', 65);
    expect(sourceSubtitles.getTrack).toHaveBeenCalledTimes(1);
    await expect(service.getTrack(plain.id, 'streaming-key', 0, 'ass')).rejects.toThrow(
      'Subtitle is unavailable as ASS'
    );

    const [list, file] = await Promise.all([
      service.getFonts(styled.id, 'streaming-key'),
      service.getFontFile(styled.id, 'streaming-key', 5),
    ]);
    expect(list).toEqual([
      { id: 4, names: ['sign display'] },
      { id: 5, names: ['miauwatch sans'] },
    ]);
    expect(file).toEqual({ data: Buffer.from('sans'), format: 'otf' });
    expect(await service.getFontFile(styled.id, 'streaming-key', 9)).toBeNull();
    expect(await service.getFonts(plain.id, 'streaming-key')).toEqual([]);
    expect(sourceSubtitles.getFonts).toHaveBeenCalledTimes(1);
  });

  it('reuses a partial font read briefly, then reads the fonts again', async () => {
    const { service, sourceSubtitles, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    const now = jest.spyOn(Date, 'now');
    const partial = [
      { streamIndex: 4, names: ['sign display'], data: Buffer.from('sign'), format: 'ttf' },
    ];
    sourceSubtitles.getFonts.mockResolvedValue({ fonts: partial, complete: false });
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:embedded:2',
        provider: 'embedded',
        streamIndex: 2,
        language: 'en',
        release: 'Full',
        hearingImpaired: false,
        styled: true,
        fonts: [{ streamIndex: 4, filename: 'Sign.ttf' }],
      },
    ]);
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    const id = candidates[0].id;
    now.mockReturnValue(1_000);
    expect(await service.getFonts(id, 'streaming-key')).toEqual([
      { id: 4, names: ['sign display'] },
    ]);
    now.mockReturnValue(20_000);
    expect(await service.getFontFile(id, 'streaming-key', 4)).toMatchObject({ format: 'ttf' });
    expect(sourceSubtitles.getFonts).toHaveBeenCalledTimes(1);

    // Past 30 seconds the attachments are read again; a complete read then stays cached.
    sourceSubtitles.getFonts.mockResolvedValue({ fonts: partial, complete: true });
    now.mockReturnValue(31_001);
    await service.getFonts(id, 'streaming-key');
    now.mockReturnValue(10_000_000);
    await service.getFonts(id, 'streaming-key');
    expect(sourceSubtitles.getFonts).toHaveBeenCalledTimes(2);
    now.mockRestore();
  });

  it('ranks by the main video filename, ahead of provider popularity and trust', async () => {
    const { search } = setupTest(directory);
    const result = await search([
      entry(1, 'Movie.Title.2026.2160p.BluRay.HEVC-OTHER', { from_trusted: true }),
      entry(2, video.replace('.mkv', '')),
    ]);
    expect(result.candidates.map(candidate => candidate.release)).toEqual([
      video.replace('.mkv', ''),
      'Movie.Title.2026.2160p.BluRay.HEVC-OTHER',
    ]);
    expect(result.candidates[0].filenameSimilarity).toBe(100);
    expect(result.candidates[1].filenameSimilarity).toBeLessThan(100);
  });

  it('keeps provider-confirmed file matches first and uses subtitle filenames too', async () => {
    const { search } = setupTest(directory);
    const result = await search([
      entry(1, 'Movie Title', {
        files: [{ file_id: 1, file_name: video.replace('.mkv', '.srt') }],
      }),
      entry(2, 'Provider file match', { moviehash_match: true }),
    ]);
    expect(result.candidates[0].match).toBe('file');
    expect(result.candidates[1].filenameSimilarity).toBe(100);
  });

  it('returns unknown scores and preserves trust ordering when metadata is missing', async () => {
    const { source, search } = setupTest(directory);
    source.source.file = Buffer.alloc(0);
    const result = await search([entry(1, 'Other'), entry(2, 'Trusted', { from_trusted: true })]);
    expect(result.candidates[0].release).toBe('Trusted');
    expect(result.candidates.every(candidate => candidate.filenameSimilarity === null)).toBe(true);
  });

  it('shares a download across candidates and reuses the saved file after a restart', async () => {
    const { service, request, search } = setupTest(directory);
    const first = (await search([entry(42, 'Movie Title')])).candidates[0];
    const second = (await search([entry(42, 'Movie Title')])).candidates[0];
    request.mockResolvedValueOnce({
      ok: true,
      body: { link: 'https://dl.opensubtitles.com/fixture' },
    });
    const bytes = new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\nHello\n');
    request.mockResolvedValueOnce({ ok: true, body: bytes.buffer });
    const tracks = await Promise.all([
      service.getTrack(first.id, 'streaming-key'),
      service.getTrack(second.id, 'streaming-key'),
    ]);
    expect(tracks[0]).toBe(tracks[1]);
    const cache = service as unknown as { tracks: Map<string, unknown>; cachedTrackBytes: number };
    expect(cache.tracks.size).toBe(1);
    expect(cache.cachedTrackBytes).toBe(Buffer.byteLength(tracks[0]));
    const third = (await search([entry(42, 'Movie Title')])).candidates[0];
    expect(await service.getTrack(third.id, 'streaming-key')).toBe(tracks[0]);
    expect(cache.tracks.size).toBe(1);
    expect(request.mock.calls.filter(([url]) => String(url).endsWith('/download'))).toHaveLength(1);
    expect(await readFile(join(directory, 'subtitles/opensubtitles/42.vtt'), 'utf8')).toBe(
      tracks[0]
    );

    const restarted = setupTest(directory);
    const candidate = (await restarted.search([entry(42, 'Movie Title')])).candidates[0];
    restarted.request.mockClear();
    expect(await restarted.service.getTrack(candidate.id, 'streaming-key')).toBe(tracks[0]);
    expect(restarted.request).not.toHaveBeenCalled();
    restarted.verify.mockResolvedValue(null);
    await expect(restarted.service.getTrack(candidate.id, 'streaming-key')).rejects.toThrow(
      'Subtitle is unavailable'
    );
  });

  it('restores search results with stable access IDs after a restart without a provider request', async () => {
    const original = setupTest(directory);
    const first = (await original.search([entry(42, 'Movie Title')])).candidates[0];
    const restarted = setupTest(directory);
    const restored = await restarted.service.search('new-streaming-key', 'user', 'en');
    expect(restarted.request).not.toHaveBeenCalled();
    expect(restored.candidates[0]).toMatchObject({ fileId: 42, release: 'Movie Title' });
    expect(restored.candidates[0].id).toBe(first.id);
    restarted.verify.mockResolvedValue(null);
    await expect(restarted.service.search('expired-key', 'user', 'en')).rejects.toThrow(
      'Playback is unavailable'
    );
    expect(restarted.request).not.toHaveBeenCalled();
  });

  it('lists SDH tracks with the others, the plain one first of two equal matches', async () => {
    const { request, search } = setupTest(directory);
    const { candidates } = await search([
      entry(51, 'Movie Title', { hearing_impaired: true }),
      entry(52, 'Movie Title'),
    ]);
    expect(candidates.map(({ fileId, hearingImpaired }) => [fileId, hearingImpaired])).toEqual([
      [52, false],
      [51, true],
    ]);
    // Each kind is asked for apart, so neither's first page crowds out the other
    expect(
      request.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('hearing_impaired'))
    ).toEqual(['exclude', 'only']);
  });

  it('keeps up to 30 tracks of each kind, so SDH ones are not pushed out', async () => {
    const { search } = setupTest(directory);
    const plain = Array.from({ length: 40 }, (_, index) => entry(100 + index, 'Movie Title'));
    const sdh = Array.from({ length: 5 }, (_, index) =>
      entry(200 + index, 'Movie Title', { hearing_impaired: true })
    );
    const { candidates } = await search([...plain, ...sdh]);
    expect(candidates.filter(item => !item.hearingImpaired)).toHaveLength(30);
    expect(candidates.filter(item => item.hearingImpaired)).toHaveLength(5);
  });

  it('says whether OpenSubtitles answered', async () => {
    const { service, request, verify, search } = setupTest(directory);
    expect((await search([])).searchedOnline).toBe(true);
    request.mockResolvedValue({ ok: false });
    const failed = await service.search('key', 'user', 'fr', true);
    expect(failed).toMatchObject({ configured: true, searchedOnline: false });
    // Episodes aren't searched online, however the provider is set up
    verify.mockResolvedValue({
      sourceId: 9,
      userId: 'user',
      playableKey: 'e:1:1:1',
      playableKind: 'episode',
      expiresAt: new Date(Date.now() + 60_000),
    });
    const episode = await service.search('key', 'user', 'de', true);
    expect(episode).toMatchObject({ configured: true, available: true, searchedOnline: false });
  });

  it("keeps one kind's tracks when the other's request fails, without calling them all", async () => {
    const { service, request } = setupTest(directory);
    request.mockResolvedValueOnce({ ok: true, body: { data: [entry(1, video)] } });
    request.mockRejectedValueOnce(new Error('timed out'));
    const timedOut = await service.search('streaming-key', 'user', 'en', true);
    expect(timedOut.candidates.map(candidate => candidate.fileId)).toEqual([1]);
    expect(timedOut.searchedOnline).toBe(false);

    request.mockResolvedValueOnce({ ok: false });
    request.mockResolvedValueOnce({
      ok: true,
      body: { data: [entry(2, video, { hearing_impaired: true })] },
    });
    const refused = await service.search('streaming-key', 'user', 'en', true);
    expect(refused.candidates.map(candidate => candidate.fileId)).toEqual([2]);
    expect(refused.searchedOnline).toBe(false);
    // Neither half was stored: the next search asks again
    answerSearch(request, [entry(3, video)]);
    expect((await service.search('streaming-key', 'user', 'en')).searchedOnline).toBe(true);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('stores a merged list it can read back, however large both answers are', async () => {
    const original = setupTest(directory);
    // About 20 KB a track (the name is in the release and the file name)
    const long = 'x'.repeat(10_000);
    const plain = Array.from({ length: 60 }, (_, index) => entry(300 + index, `${long}${index}`));
    const sdh = Array.from({ length: 60 }, (_, index) =>
      entry(400 + index, `${long}${index}`, { hearing_impaired: true })
    );
    const searched = await original.search([...plain, ...sdh]);
    const restarted = setupTest(directory);
    const restored = await restarted.service.search('streaming-key', 'user', 'en');
    expect(restarted.request).not.toHaveBeenCalled();
    expect(restored.searchedOnline).toBe(true);
    expect(restored.candidates.map(item => item.fileId)).toEqual(
      searched.candidates.map(item => item.fileId)
    );
    expect(restored.candidates.some(item => item.hearingImpaired)).toBe(true);
  });

  it('does not let a refresh join a search reading the stored list', async () => {
    const original = setupTest(directory);
    await original.search([entry(42, 'Stored')]);
    const { service, request } = setupTest(directory);
    const warming = service.warmSearch('tt123', 'en');
    answerSearch(request, [entry(43, 'Fresh')]);
    const refreshed = await service.search('streaming-key', 'user', 'en', true);
    await warming;
    expect(refreshed.candidates.map(item => item.fileId)).toEqual([43]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("doesn't store an older search's answer over a refresh that answered first", async () => {
    const { service, request } = setupTest(directory);
    const older: Array<(response: unknown) => void> = [];
    request
      .mockReturnValueOnce(new Promise(resolve => older.push(resolve)))
      .mockReturnValueOnce(new Promise(resolve => older.push(resolve)));
    const warming = service.warmSearch('tt123', 'en');
    // Asking OpenSubtitles once it found no stored list
    while (request.mock.calls.length < 2) await Bun.sleep(1);
    answerSearch(request, [entry(43, 'Fresh')]);
    await service.search('streaming-key', 'user', 'en', true);
    for (const answer of older) answer({ ok: true, body: { data: [entry(42, 'Stale')] } });
    await warming;

    const restarted = setupTest(directory);
    const restored = await restarted.service.search('streaming-key', 'user', 'en');
    expect(restored.candidates.map(item => item.fileId)).toEqual([43]);
    expect(restarted.request).not.toHaveBeenCalled();
  });

  it("doesn't let an older search still writing its list land over a later one's", async () => {
    const { service, request } = setupTest(directory);
    const storeFile = (service as unknown as { storeFile: (...args: unknown[]) => Promise<void> })
      .storeFile;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let writes = 0;
    jest.spyOn(service as never, 'storeFile' as never).mockImplementation((async (
      ...args: unknown[]
    ) => {
      // The older search's write is slow: the refresh answers while it is under way
      if (writes++ === 0) await gate;
      return storeFile.apply(service, args);
    }) as never);
    answerSearch(request, [entry(42, 'Stale')]);
    const older = service.warmSearch('tt123', 'en');
    while (writes < 1) await Bun.sleep(1);
    answerSearch(request, [entry(43, 'Fresh')]);
    const refreshing = service.search('streaming-key', 'user', 'en', true);
    await Bun.sleep(5);
    release();
    await Promise.all([older, refreshing]);

    const restarted = setupTest(directory);
    const restored = await restarted.service.search('streaming-key', 'user', 'en');
    expect(restored.candidates.map(item => item.fileId)).toEqual([43]);
    expect(restarted.request).not.toHaveBeenCalled();
  });

  it('ranks every track of two full answers, and stores no list cut short', async () => {
    // About 20 KB a track (the name is in the release and the file name)
    const long = 'x'.repeat(10_000);
    const filler = (from: number, count: number, extra = {}) =>
      Array.from({ length: count }, (_, index) =>
        entry(from + index, `Other.${long}${index}`, extra)
      );
    // The track made for the video is last of a long answer
    const plain = [...filler(1000, 90), entry(1999, video)];
    const sdh = filler(2000, 90, { hearing_impaired: true });
    const full = setupTest(directory);
    const searched = await full.search([...plain, ...sdh]);
    expect(searched.candidates[0]!.fileId).toBe(1999);
    expect(searched.searchedOnline).toBe(true);

    // Over what a stored list may weigh: used, but neither complete nor stored
    const huge = setupTest(directory);
    const cut = await huge.search([
      ...filler(3000, 150),
      ...filler(4000, 150, { hearing_impaired: true }),
    ]);
    expect(cut.candidates.length).toBeGreaterThan(0);
    expect(cut.searchedOnline).toBe(false);
    const restarted = setupTest(directory);
    expect(
      (await restarted.service.search('streaming-key', 'user', 'en')).candidates[0]!.fileId
    ).toBe(1999);
  });

  it('keeps remembered lists separate by language', async () => {
    const { service, request, search } = setupTest(directory);
    await search([entry(42, 'English')]);
    answerSearch(request, [entry(43, 'French', { language: 'fr' })]);
    expect((await service.search('key', 'user', 'fr')).candidates[0].fileId).toBe(43);
    request.mockClear();
    expect((await service.search('key', 'user', 'en')).candidates[0].fileId).toBe(42);
    expect(request).not.toHaveBeenCalled();
  });

  it('does not spend quota to repair a corrupt stored file', async () => {
    const { service, request, search } = setupTest(directory);
    const candidate = (await search([entry(42, 'Movie Title')])).candidates[0];
    const cacheDirectory = join(directory, 'subtitles/opensubtitles');
    await mkdir(cacheDirectory, { recursive: true });
    await writeFile(join(cacheDirectory, '42.vtt'), 'invalid cached content');
    request.mockClear();
    await expect(service.getTrack(candidate.id, 'streaming-key')).rejects.toThrow('no valid cues');
    expect(request).not.toHaveBeenCalled();
  });

  it('does not leave a stored file after a failed download and allows retry', async () => {
    const { service, request, search } = setupTest(directory);
    const candidate = (await search([entry(42, 'Movie Title')])).candidates[0];
    request.mockResolvedValueOnce({ ok: false });
    await expect(service.getTrack(candidate.id, 'streaming-key')).rejects.toThrow(
      'download request failed'
    );
    request.mockResolvedValueOnce({
      ok: true,
      body: { link: 'https://dl.opensubtitles.com/fixture' },
    });
    request.mockResolvedValueOnce({
      ok: true,
      body: new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\nHello\n').buffer,
    });
    expect(await service.getTrack(candidate.id, 'streaming-key')).toContain('Hello');
  });

  const httpSource = (source: { source: Record<string, unknown> }) =>
    Object.assign(source.source, { transport: 'http', hash: 'hash123', url: 'sealed-ref-1' });
  const httpSha1 = (track: { id?: string; language?: string; label?: string; url: string }) =>
    createHash('sha1')
      .update(
        [
          'hash123',
          track.id ?? '',
          track.language ?? '',
          track.label ?? '',
          new URL(track.url).pathname,
        ].join('\0')
      )
      .digest('hex');

  it('keeps http-source tracks that share a provider id and path apart', async () => {
    const { service, source, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    httpSource(source);
    const tracks = [
      {
        id: 'en',
        language: 'en',
        label: 'English',
        format: 'srt' as const,
        url: 'https://subs.example/download?f=1',
      },
      {
        id: 'en',
        language: 'en',
        label: 'English SDH',
        format: 'srt' as const,
        url: 'https://subs.example/download?f=2',
      },
    ];
    sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://cdn.example/movie.mkv',
      format: 'file',
      headers: {},
      subtitles: tracks,
    });
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    const fileIds = candidates.map(candidate => candidate.fileId);
    expect(new Set(fileIds).size).toBe(2);
    expect(fileIds).toEqual(expect.arrayContaining(tracks.map(httpSha1)));
  });

  it('lists http-source candidates with fileIds stable across re-signed URLs and no raw URL', async () => {
    const { service, source, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    httpSource(source as never);
    const tracks = [
      {
        id: 'en-1',
        language: 'en',
        label: 'English',
        format: 'srt' as const,
        url: 'https://subs.example/subs/en.srt?token=AAA',
        headers: { referer: 'https://ref.example/' },
      },
      {
        label: 'Français SDH',
        format: 'vtt' as const,
        url: 'https://subs.example/fr.vtt?token=AAA',
      },
      { id: 'it-1', format: 'vtt' as const, url: 'https://subs.example/it/track-it.vtt?token=AAA' },
    ];
    sourcesClient.resolveHttp.mockResolvedValueOnce({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: tracks,
    });
    const first = await service.search('streaming-key', 'user', 'en', false, true);
    expect(sourcesClient.resolveHttp).toHaveBeenCalledWith('sealed-ref-1');
    expect(first.candidates).toEqual([
      expect.objectContaining({
        provider: 'http-source',
        fileId: httpSha1(tracks[0]),
        language: 'en',
        release: 'English',
        hearingImpaired: false,
        styled: false,
        trusted: false,
        match: 'file',
        filenameSimilarity: null,
      }),
      expect.objectContaining({
        provider: 'http-source',
        fileId: httpSha1(tracks[1]),
        language: 'und',
        release: 'Français SDH',
        hearingImpaired: true,
        styled: false,
        trusted: false,
        match: 'file',
      }),
      expect.objectContaining({
        provider: 'http-source',
        fileId: httpSha1(tracks[2]),
        language: 'und',
        release: 'track-it.vtt',
        hearingImpaired: false,
      }),
    ]);
    const serialized = JSON.stringify(first.candidates);
    expect(serialized).not.toContain('token=AAA');
    expect(serialized).not.toContain('subs.example');
    expect(first.candidates[0]).not.toHaveProperty('url');

    // A re-resolve of the same tracks with fresh signed URLs gives the same fileIds and ids.
    sourcesClient.resolveHttp.mockResolvedValueOnce({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: tracks.map(track => ({
        ...track,
        url: track.url.replace('token=AAA', 'token=BBB'),
      })),
    });
    const second = await service.search('streaming-key', 'user', 'en', false, true);
    expect(second.candidates.map(candidate => candidate.fileId)).toEqual(
      first.candidates.map(candidate => candidate.fileId)
    );
    expect(second.candidates.map(candidate => candidate.id)).toEqual(
      first.candidates.map(candidate => candidate.id)
    );
  });

  it('offers no http-source candidates for a torrent source', async () => {
    const { service, source, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    Object.assign(source.source, { transport: 'torrent', hash: 'hash123', url: 'sealed-ref-1' });
    sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [{ id: 'en-1', format: 'vtt', url: 'https://subs.example/en.vtt' }],
    });
    const result = await service.search('streaming-key', 'user', 'en', false, true);
    expect(result.candidates).toEqual([]);
    expect(sourcesClient.resolveHttp).not.toHaveBeenCalled();
  });

  it('keeps local candidates and drops external ones when resolveHttp fails', async () => {
    const { service, source, sourceSubtitles, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    httpSource(source as never);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:embedded:2',
        provider: 'embedded',
        streamIndex: 2,
        language: 'en',
        release: 'Embedded English',
        hearingImpaired: false,
      },
    ]);
    sourcesClient.resolveHttp.mockRejectedValue(new Error('not_found'));
    const result = await service.search('streaming-key', 'user', 'en', false, true);
    expect(result.candidates.map(candidate => candidate.provider)).toEqual(['embedded']);
  });

  it('reconstructs an http-source candidate on a fresh service from a re-resolve', async () => {
    const track = {
      id: 'en-1',
      language: 'en',
      label: 'English [sdh]',
      format: 'srt' as const,
      url: 'https://subs.example/en.srt?token=AAA',
      headers: { referer: 'https://ref.example/' },
    };
    const first = setupTest(directory);
    first.config.get.mockReturnValue(undefined);
    httpSource(first.source as never);
    first.sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [track],
    });
    const candidate = (await first.service.search('streaming-key', 'user', 'en', false, true))
      .candidates[0];

    // Fresh instance: no in-memory candidates. Authorization must rebuild deterministically
    // from a fresh resolve (note the changed token), never from the stale search-time URL.
    const restarted = setupTest(directory);
    restarted.config.get.mockReturnValue(undefined);
    httpSource(restarted.source as never);
    restarted.sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [{ ...track, url: track.url.replace('token=AAA', 'token=BBB') }],
    });
    await expect(restarted.service.getFont(candidate.id, 'streaming-key')).resolves.toBeNull();
    const record = (
      restarted.service as unknown as {
        candidates: Map<string, { external?: unknown; candidate: unknown }>;
      }
    ).candidates.get(candidate.id);
    expect(record?.candidate).toMatchObject({ provider: 'http-source', fileId: httpSha1(track) });
    expect(record?.external).toMatchObject({
      url: 'https://subs.example/en.srt?token=BBB',
      format: 'srt',
      language: 'en',
      label: 'English [sdh]',
      headers: { referer: 'https://ref.example/' },
    });
    restarted.verify.mockResolvedValue(null);
    await expect(restarted.service.getFont(candidate.id, 'streaming-key')).rejects.toThrow(
      'Subtitle is unavailable'
    );
  });

  const httpTrack = (token = 'AAA') => ({
    id: 'en-1',
    language: 'en',
    label: 'English',
    format: 'srt' as const,
    url: `https://subs.example/en.srt?token=${token}`,
  });
  /** Searches an http source carrying `track`, returning the service and its candidate. */
  const searchHttpTrack = async (
    setup: ReturnType<typeof setupTest>,
    track: ReturnType<typeof httpTrack>
  ) => {
    setup.config.get.mockReturnValue(undefined);
    httpSource(setup.source as never);
    setup.sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [track],
    });
    return (await setup.service.search('streaming-key', 'user', 'en', false, true)).candidates[0];
  };

  it('serves an http-source SRT as converted VTT and caches it on disk by fileId', async () => {
    const setup = setupTest(directory);
    const candidate = await searchHttpTrack(setup, httpTrack());
    setup.externalSubtitleFetch.mockResolvedValue(
      '1\n00:00:01,000 --> 00:00:02,000\nHello café — 中文\n\n'
    );
    const track = await setup.service.getTrack(candidate.id, 'streaming-key');
    expect(track).toContain('WEBVTT');
    expect(track).toContain('00:00:01.000 --> 00:00:02.000');
    expect(track).toContain('Hello café — 中文');
    expect(
      await readFile(join(directory, `subtitles/http-sources/${candidate.fileId}.vtt`), 'utf8')
    ).toBe(track);
    // Served from the disk cache afterwards, without another fetch.
    expect(await setup.service.getTrack(candidate.id, 'streaming-key')).toBe(track);
    expect(setup.externalSubtitleFetch).toHaveBeenCalledTimes(1);
    expect(setup.externalSubtitleFetch.mock.calls[0][0].url).toContain('subs.example');
  });

  it('keeps non-ASCII VTT cue text intact', async () => {
    const setup = setupTest(directory);
    const candidate = await searchHttpTrack(setup, httpTrack());
    setup.externalSubtitleFetch.mockResolvedValue(
      'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n«Bonjour» — こんにちは 🎬\n'
    );
    const track = await setup.service.getTrack(candidate.id, 'streaming-key');
    expect(track).toContain('«Bonjour» — こんにちは 🎬');
  });

  it('serves an empty track, not a crash, for a garbage body', async () => {
    const setup = setupTest(directory);
    const candidate = await searchHttpTrack(setup, httpTrack());
    setup.externalSubtitleFetch.mockResolvedValue('<html>provider error page</html>');
    await expect(setup.service.getTrack(candidate.id, 'streaming-key')).resolves.toBe('WEBVTT\n\n');
    // The garbage is not cached: a later request fetches again.
    await expect(
      readFile(join(directory, `subtitles/http-sources/${candidate.fileId}.vtt`), 'utf8')
    ).rejects.toThrow();
  });

  it('renews an expired link (403) from its provider once and serves the fresh track', async () => {
    const setup = setupTest(directory);
    const candidate = await searchHttpTrack(setup, httpTrack('AAA'));
    setup.externalSubtitleFetch
      .mockRejectedValueOnce(new ExternalSubtitleRefusedError(403))
      .mockResolvedValueOnce('1\n00:00:01,000 --> 00:00:02,000\nFresh cue\n');
    setup.sourcesClient.renewHttp.mockResolvedValueOnce({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [httpTrack('BBB')],
    });
    const track = await setup.service.getTrack(candidate.id, 'streaming-key');
    expect(track).toContain('Fresh cue');
    // The sealed link can't renew itself: the provider is asked again through renewHttp.
    expect(setup.sourcesClient.resolveHttp).toHaveBeenCalledTimes(1);
    expect(setup.sourcesClient.renewHttp).toHaveBeenCalledWith('sealed-ref-1');
    expect(setup.externalSubtitleFetch).toHaveBeenCalledTimes(2);
    expect(setup.externalSubtitleFetch.mock.calls[1][0].url).toContain('token=BBB');
  });

  it('reports unavailable when the re-resolved link is also refused (second 403)', async () => {
    const setup = setupTest(directory);
    const candidate = await searchHttpTrack(setup, httpTrack('AAA'));
    setup.externalSubtitleFetch.mockRejectedValue(new ExternalSubtitleRefusedError(403));
    setup.sourcesClient.renewHttp.mockResolvedValue({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [httpTrack('BBB')],
    });
    await expect(setup.service.getTrack(candidate.id, 'streaming-key')).rejects.toThrow(
      'Subtitle is unavailable'
    );
    // One retry only: one renewal, two fetches.
    expect(setup.sourcesClient.renewHttp).toHaveBeenCalledTimes(1);
    expect(setup.externalSubtitleFetch).toHaveBeenCalledTimes(2);
  });

  it('reports unavailable without a retry when the link can not be renewed', async () => {
    const setup = setupTest(directory);
    const candidate = await searchHttpTrack(setup, httpTrack('AAA'));
    setup.externalSubtitleFetch.mockRejectedValue(new ExternalSubtitleRefusedError(403));
    setup.sourcesClient.renewHttp.mockRejectedValue(new Error('not_found'));
    await expect(setup.service.getTrack(candidate.id, 'streaming-key')).rejects.toThrow(
      'Subtitle is unavailable'
    );
    expect(setup.externalSubtitleFetch).toHaveBeenCalledTimes(1);
  });

  it('finds a renewed track the provider moved by its id, language and label', async () => {
    const setup = setupTest(directory);
    const candidate = await searchHttpTrack(setup, httpTrack('AAA'));
    setup.externalSubtitleFetch
      .mockRejectedValueOnce(new ExternalSubtitleRefusedError(403))
      .mockResolvedValueOnce('1\n00:00:01,000 --> 00:00:02,000\nMoved cue\n');
    const moved = { ...httpTrack('BBB'), url: 'https://subs2.example/v2/track.srt?token=BBB' };
    setup.sourcesClient.renewHttp.mockResolvedValueOnce({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [moved],
    });
    expect(await setup.service.getTrack(candidate.id, 'streaming-key')).toContain('Moved cue');
    expect(setup.externalSubtitleFetch.mock.calls[1][0].url).toBe(moved.url);
  });

  it('does not take a sibling track for the selection when the selection is gone', async () => {
    const setup = setupTest(directory);
    // Two tracks sharing id, language and label at different paths: the sealed link has both.
    const selected = { ...httpTrack('AAA'), url: 'https://subs.example/a/en.srt?token=AAA' };
    const sibling = { ...httpTrack('AAA'), url: 'https://subs.example/b/en.srt?token=AAA' };
    setup.config.get.mockReturnValue(undefined);
    httpSource(setup.source as never);
    setup.sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [selected, sibling],
    });
    const { candidates } = await setup.service.search('streaming-key', 'user', 'en', false, true);
    const candidate = candidates.find(c => c.fileId === httpSha1(selected))!;
    setup.externalSubtitleFetch.mockRejectedValueOnce(new ExternalSubtitleRefusedError(403));
    // Renewed: the selection is gone, the sibling remains.
    setup.sourcesClient.renewHttp.mockResolvedValueOnce({
      url: 'https://media.example/m.mkv',
      headers: {},
      subtitles: [{ ...sibling, url: 'https://subs.example/b/en.srt?token=BBB' }],
    });
    await expect(setup.service.getTrack(candidate.id, 'streaming-key')).rejects.toThrow(
      'Subtitle is unavailable'
    );
    expect(setup.externalSubtitleFetch).toHaveBeenCalledTimes(1);
  });

  // CP4.1 composed flow: a single fake resolveHttp (subtitles + skip on one HttpLink)
  // drives SubtitlesService search/getTrack and PlaybackSessionService delivery. The
  // playback half reuses the probe/deliveryFromProbe pattern already pinned in
  // playback-session.service.test.ts ('external skip from http sources'); here it is
  // only asserted against the same link and source, not re-proven in isolation.
  const flowProbe: ProbeResult = {
    format: { duration: '3600' },
    chapters: [
      { start_time: '10', tags: { title: 'Intro' } },
      { start_time: '40', tags: { title: 'Part1' } },
      { start_time: '3000', tags: { title: 'Credits' } },
      { start_time: '3300', tags: { title: 'Epilogue' } },
    ],
    streams: [
      { codec_type: 'video', codec_name: 'h264', extradata: '\n00000000: 0164 0028 ffe1 00ab' },
      { codec_type: 'audio', codec_name: 'aac' },
    ],
  };
  const flowChapterSkip = {
    introStartSeconds: 10,
    introEndSeconds: 40,
    creditsStartSeconds: 3000,
    creditsEndSeconds: 3300,
  };
  const flowLink = {
    url: 'https://media.example/m.mkv',
    headers: {},
    subtitles: [httpTrack('AAA')],
    skip: { intro: { start: 5, end: 35 }, credits: { start: 3500, end: 9999 } },
  };
  const flowSession = (source: unknown, resolveHttp: jest.Mock) =>
    new PlaybackSessionService({
      db: { getPlaybackGrantRepository: () => ({ create: jest.fn() }) } as never,
      preparation: {
        prepare: async () => ({
          source,
          target: { source, filePath: 'Movie.mkv', matchKind: 'movie' },
          state: 'cold',
        }),
      } as never,
      config: { getOrThrow: () => 60000 } as never,
      audioPlaybackService: {
        knownDelivery: jest.fn(async (_target: unknown, prefs: never) =>
          deliveryFromProbe(flowProbe, prefs)
        ),
      } as never,
      sourcesClient: { resolveHttp } as never,
    });
  const createFlowSession = (service: PlaybackSessionService) =>
    service.create('user', { kind: 'movie', mediaId: 1 }, { quality: 'auto', allowHevc: false });

  it('CP4.1 http flow: one resolved link lists the track, serves converted VTT, and supplies skip', async () => {
    const setup = setupTest(directory);
    setup.config.get.mockReturnValue(undefined);
    httpSource(setup.source as never);
    setup.sourcesClient.resolveHttp.mockResolvedValue(flowLink);

    // (1) Search lists the http-source candidate from that link, with no raw URL leaked.
    const { candidates } = await setup.service.search('streaming-key', 'user', 'en', false, true);
    expect(setup.sourcesClient.resolveHttp).toHaveBeenCalledWith('sealed-ref-1');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      provider: 'http-source',
      fileId: httpSha1(httpTrack('AAA')),
      language: 'en',
    });
    expect(JSON.stringify(candidates)).not.toContain('subs.example');

    // (2) Track bytes come through the injected fetch seam (SRT body -> converted VTT);
    // no real server is contacted, so the SSRF guard is never in play here.
    setup.externalSubtitleFetch.mockResolvedValue('1\n00:00:01,000 --> 00:00:02,000\nFlow cue\n\n');
    const body = await setup.service.getTrack(candidates[0].id, 'streaming-key');
    expect(body).toContain('WEBVTT');
    expect(body).toContain('00:00:01.000 --> 00:00:02.000');
    expect(body).toContain('Flow cue');
    expect(setup.externalSubtitleFetch).toHaveBeenCalledTimes(1);
    expect(setup.externalSubtitleFetch.mock.calls[0][0].url).toContain('subs.example');

    // (3) Session delivery from the same resolveHttp fake overrides the chapters,
    // with the external credits end clamped to the probed duration.
    const session = await createFlowSession(
      flowSession(setup.source.source, setup.sourcesClient.resolveHttp)
    );
    expect(setup.sourcesClient.resolveHttp).toHaveBeenCalledWith('sealed-ref-1');
    expect(session?.delivery).toMatchObject({
      introStartSeconds: 5,
      introEndSeconds: 35,
      creditsStartSeconds: 3500,
      creditsEndSeconds: 3600,
    });
  });

  it('CP4.1 torrent regression: no external candidate and chapter skip intact', async () => {
    const setup = setupTest(directory);
    setup.config.get.mockReturnValue(undefined);
    Object.assign(setup.source.source, {
      transport: 'torrent',
      hash: 'hash123',
      url: 'sealed-ref-1',
    });
    setup.sourcesClient.resolveHttp.mockResolvedValue(flowLink);

    const result = await setup.service.search('streaming-key', 'user', 'en', false, true);
    expect(result.candidates.filter(candidate => candidate.provider === 'http-source')).toEqual([]);
    expect(setup.sourcesClient.resolveHttp).not.toHaveBeenCalled();

    const session = await createFlowSession(
      flowSession(setup.source.source, setup.sourcesClient.resolveHttp)
    );
    expect(setup.sourcesClient.resolveHttp).not.toHaveBeenCalled();
    expect(session?.delivery).toMatchObject(flowChapterSkip);
  });

  it('keeps full HTTP subtitles alongside a forced sidecar', async () => {
    const { service, source, sourceSubtitles, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    httpSource(source as never);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: 'torrent:movie.en.forced.vtt',
        provider: 'torrent',
        language: 'en',
        release: 'movie.en.forced.vtt',
        forced: true,
        hearingImpaired: false,
      },
    ]);
    sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/movie.ts',
      headers: {},
      subtitles: [
        {
          id: 'en',
          language: 'en',
          label: 'English',
          format: 'vtt' as const,
          url: 'https://subs.example/en.vtt',
        },
      ],
    });
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    expect(candidates.map(candidate => candidate.provider)).toEqual(['torrent', 'http-source']);
  });

  // CP3.2 dedupe: an http-source candidate whose (language, hearingImpaired) matches a
  // sidecar candidate is dropped (sidecar wins); embedded tracks never dedupe.
  it('CP3.2 drops http-source duplicates of sidecars, keeps other languages and und', async () => {
    const { service, source, sourceSubtitles, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    httpSource(source as never);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:movie.ts:torrent:movie.en.vtt',
        provider: 'torrent',
        language: 'en',
        release: 'movie.en.vtt',
        hearingImpaired: false,
        path: 'movie.en.vtt',
      },
      {
        fileId: '9:movie.ts:torrent:movie.en.sdh.vtt',
        provider: 'torrent',
        language: 'en',
        release: 'movie.en.sdh.vtt',
        hearingImpaired: true,
        path: 'movie.en.sdh.vtt',
      },
    ]);
    sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/movie.ts',
      headers: {},
      subtitles: [
        {
          id: 'en-plain',
          language: 'en',
          label: 'English',
          format: 'vtt' as const,
          url: 'https://subs.example/en.vtt?token=AAA',
        },
        {
          id: 'en-sdh',
          language: 'en',
          label: 'English SDH',
          format: 'vtt' as const,
          url: 'https://subs.example/en-sdh.vtt?token=AAA',
        },
        {
          id: 'es-1',
          language: 'es',
          label: 'Español',
          format: 'vtt' as const,
          url: 'https://subs.example/es.vtt?token=AAA',
        },
        {
          id: 'und-1',
          label: 'Mystery',
          format: 'vtt' as const,
          url: 'https://subs.example/und.vtt?token=AAA',
        },
      ],
    });
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    expect(
      candidates.map(candidate => [
        candidate.provider,
        candidate.language,
        candidate.hearingImpaired,
      ])
    ).toEqual([
      ['torrent', 'en', false],
      ['torrent', 'en', true],
      ['http-source', 'es', false],
      ['http-source', 'und', false],
    ]);
  });

  // Fix round 1: the dedupe KEY normalizes both sides (eng/en-US -> en, unrecognized ->
  // und); displayed candidate.language values stay as written.
  it('CP3.2 fix dedupes eng/en-US http tracks against en sidecar and und/unrecognized against und sidecar', async () => {
    const { service, source, sourceSubtitles, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    httpSource(source as never);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:movie.ts:torrent:movie.en.vtt',
        provider: 'torrent',
        language: 'en',
        release: 'movie.en.vtt',
        hearingImpaired: false,
        path: 'movie.en.vtt',
      },
      {
        fileId: '9:movie.ts:torrent:movie.vtt',
        provider: 'torrent',
        language: 'und',
        release: 'movie.vtt',
        hearingImpaired: false,
        path: 'movie.vtt',
      },
    ]);
    sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/movie.ts',
      headers: {},
      subtitles: [
        {
          id: 'eng-1',
          language: 'eng',
          label: 'English',
          format: 'vtt' as const,
          url: 'https://subs.example/eng.vtt?token=AAA',
        },
        {
          id: 'en-us-1',
          language: 'en-US',
          label: 'English (US)',
          format: 'vtt' as const,
          url: 'https://subs.example/en-us.vtt?token=AAA',
        },
        {
          id: 'xx-1',
          language: 'xx',
          label: 'Unknown',
          format: 'vtt' as const,
          url: 'https://subs.example/xx.vtt?token=AAA',
        },
        {
          id: 'und-1',
          language: 'und',
          label: 'Mystery',
          format: 'vtt' as const,
          url: 'https://subs.example/und.vtt?token=AAA',
        },
        {
          id: 'es-1',
          language: 'es',
          label: 'Español',
          format: 'vtt' as const,
          url: 'https://subs.example/es.vtt?token=AAA',
        },
        {
          id: 'fr-1',
          language: 'fr-FR',
          label: 'Français',
          format: 'vtt' as const,
          url: 'https://subs.example/fr.vtt?token=AAA',
        },
      ],
    });
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    expect(
      candidates.map(candidate => [
        candidate.provider,
        candidate.language,
        candidate.hearingImpaired,
      ])
    ).toEqual([
      ['torrent', 'en', false],
      ['torrent', 'und', false],
      ['http-source', 'es', false],
      // Displayed language is not mutated by key normalization.
      ['http-source', 'fr-FR', false],
    ]);
  });

  it('CP3.2 fix keeps und and unrecognized http tracks against an en sidecar only', async () => {
    const { service, source, sourceSubtitles, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    httpSource(source as never);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:movie.ts:torrent:movie.en.vtt',
        provider: 'torrent',
        language: 'en',
        release: 'movie.en.vtt',
        hearingImpaired: false,
        path: 'movie.en.vtt',
      },
    ]);
    sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/movie.ts',
      headers: {},
      subtitles: [
        {
          id: 'und-1',
          language: 'und',
          label: 'Mystery',
          format: 'vtt' as const,
          url: 'https://subs.example/und.vtt?token=AAA',
        },
        {
          id: 'xx-1',
          language: 'xx',
          label: 'Unknown',
          format: 'vtt' as const,
          url: 'https://subs.example/xx.vtt?token=AAA',
        },
      ],
    });
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    expect(
      candidates.map(candidate => [
        candidate.provider,
        candidate.language,
        candidate.hearingImpaired,
      ])
    ).toEqual([
      ['torrent', 'en', false],
      ['http-source', 'und', false],
      ['http-source', 'xx', false],
    ]);
  });

  it('CP3.2 keeps embedded and same-language sidecar both listed (pinned no-dedup)', async () => {
    const { service, sourceSubtitles, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:embedded:2',
        provider: 'embedded',
        streamIndex: 2,
        language: 'en',
        release: 'Embedded English',
        hearingImpaired: false,
      },
      {
        fileId: '9:movie.ts:torrent:movie.en.vtt',
        provider: 'torrent',
        language: 'en',
        release: 'movie.en.vtt',
        hearingImpaired: false,
        path: 'movie.en.vtt',
      },
    ]);
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    expect(
      candidates.map(candidate => [
        candidate.provider,
        candidate.language,
        candidate.hearingImpaired,
      ])
    ).toEqual([
      ['embedded', 'en', false],
      ['torrent', 'en', false],
    ]);
  });

  it('CP3.2 does not dedupe an http-source candidate against an embedded track', async () => {
    const { service, source, sourceSubtitles, sourcesClient, config } = setupTest(directory);
    config.get.mockReturnValue(undefined);
    httpSource(source as never);
    sourceSubtitles.discover.mockResolvedValue([
      {
        fileId: '9:embedded:2',
        provider: 'embedded',
        streamIndex: 2,
        language: 'en',
        release: 'Embedded English',
        hearingImpaired: false,
      },
    ]);
    sourcesClient.resolveHttp.mockResolvedValue({
      url: 'https://media.example/movie.ts',
      headers: {},
      subtitles: [
        {
          id: 'en-1',
          language: 'en',
          label: 'English',
          format: 'vtt' as const,
          url: 'https://subs.example/en.vtt?token=AAA',
        },
      ],
    });
    const { candidates } = await service.search('streaming-key', 'user', 'en', false, true);
    expect(
      candidates.map(candidate => [
        candidate.provider,
        candidate.language,
        candidate.hearingImpaired,
      ])
    ).toEqual([
      ['embedded', 'en', false],
      ['http-source', 'en', false],
    ]);
  });

  // CP3.2 integration: a real SourceSubtitlesService over a fake media-load HLS layout
  // (.ts video + en/en.sdh rendition sidecars) behind SubtitlesService search/getTrack.
  const ffmpegAvailable =
    spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 ? describe : describe.skip;
  ffmpegAvailable('HLS layout integration (CP3.2)', () => {
    it('returns sidecar candidates, serves cues, and reconstructs ids after cache clear', async () => {
      const concat = (firstCue: string, secondCue: string) =>
        Buffer.from(
          'WEBVTT\n' +
            'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n' +
            '\n' +
            '00:00:01.000 --> 00:00:02.000\n' +
            `${firstCue}\n` +
            '\n' +
            'WEBVTT\n' +
            'X-TIMESTAMP-MAP=LOCAL:00:00:06.000,MPEGTS:1440000\n' +
            '\n' +
            '00:00:07.000 --> 00:00:08.000\n' +
            `${secondCue}\n` +
            '\n',
          'utf8'
        );
      const bytesByPath: Record<string, Buffer> = {
        'movie.en.vtt': concat('English cue', 'English continues'),
        'movie.en.sdh.vtt': concat('English SDH cue', 'English SDH continues'),
      };
      const hlsLayout: EncryptedStorageLayout = {
        storeName: 'fixture',
        filenameSalt: 'salt',
        pieceLength: 1024,
        files: [
          { path: 'movie.ts', length: 4096, offset: 0 },
          { path: 'movie.en.vtt', length: bytesByPath['movie.en.vtt']!.length, offset: 4096 },
          {
            path: 'movie.en.sdh.vtt',
            length: bytesByPath['movie.en.sdh.vtt']!.length,
            offset: 4096 + bytesByPath['movie.en.vtt']!.length,
          },
        ],
      };
      const realSourceSubtitles = new SourceSubtitlesService({
        prepareSubtitleFiles: async () => {},
        getMediaFiles: async () => hlsLayout,
        async streamFile(input: PlaybackTarget, range?: string) {
          const raw = bytesByPath[input.filePath];
          if (!raw) throw new Error(`unexpected file ${input.filePath}`);
          const match = range?.match(/^bytes=(\d+)-(\d*)$/);
          const start = match ? Number(match[1]) : 0;
          const end = match?.[2] ? Math.min(raw.length - 1, Number(match[2])) : raw.length - 1;
          return new Response(new Uint8Array(raw.subarray(start, end + 1)), {
            status: match ? 206 : 200,
            headers: {
              'Content-Length': String(end - start + 1),
              'Accept-Ranges': 'bytes',
              ...(match ? { 'Content-Range': `bytes ${start}-${end}/${raw.length}` } : {}),
            },
          });
        },
      } as never);
      // The .ts video carries no embedded streams: stub ffprobe, keep ffmpeg extraction real.
      const runner = realSourceSubtitles as unknown as {
        run: (...args: unknown[]) => Promise<string>;
      };
      const realRun = runner.run.bind(realSourceSubtitles);
      jest
        .spyOn(runner, 'run')
        .mockImplementation(async (...args: unknown[]) =>
          args[1] === 'ffprobe' ? JSON.stringify({ streams: [] }) : realRun(...args)
        );

      const grant = {
        sourceId: 9,
        userId: 'user',
        playableKey: 'm:123',
        playableKind: 'movie',
        expiresAt: new Date(Date.now() + 60_000),
      };
      const target = {
        source: { id: 9, transport: 'http', hash: 'hash123', url: 'sealed-ref-1' },
        filePath: 'movie.ts',
        matchKind: 'movie',
      };
      const service = new SubtitlesService({
        config: {
          get: () => undefined,
          getOrThrow: () => directory,
        } as never,
        requestService: { request: jest.fn() } as never,
        playbackSessionService: { verify: jest.fn().mockResolvedValue(grant) } as never,
        streamService: {
          resolvePlaybackTarget: jest.fn().mockResolvedValue({
            target,
            movie: { id: 12, mediaId: 123, imdbId: 'tt123' },
          }),
        } as never,
        sourceSubtitles: realSourceSubtitles as never,
        sourcesClient: {
          // Fix round 1 real-discover case: an `eng` http track must dedupe against the
          // canonical `en` sidecar language from real discover(), so search below still
          // lists only the two torrent sidecars.
          resolveHttp: jest.fn().mockResolvedValue({
            url: 'https://media.example/movie.ts',
            headers: {},
            subtitles: [
              {
                id: 'eng-1',
                language: 'eng',
                label: 'English',
                format: 'vtt' as const,
                url: 'https://subs.example/en.vtt?token=AAA',
              },
            ],
          }),
        } as never,
        externalSubtitleFetch: jest.fn() as never,
      });

      try {
        const first = await service.search('streaming-key', 'user', 'en', false, true);
        expect(
          first.candidates.map(candidate => [
            candidate.provider,
            candidate.language,
            candidate.hearingImpaired,
            candidate.release,
          ])
        ).toEqual([
          ['torrent', 'en', false, 'movie.en.vtt'],
          ['torrent', 'en', true, 'movie.en.sdh.vtt'],
        ]);
        const [plain, sdh] = first.candidates;
        const plainBody = await service.getTrack(plain!.id, 'streaming-key');
        expect(plainBody).toContain('English cue');
        expect(plainBody).toContain('English continues');
        expect(plainBody).toContain('00:01.000 --> 00:02.000');
        const sdhBody = await service.getTrack(sdh!.id, 'streaming-key');
        expect(sdhBody).toContain('English SDH cue');
        expect(sdhBody).toContain('English SDH continues');

        // Candidate-cache clear: getTrack reconstructs the record by rediscovery, and a
        // fresh search reproduces the same candidate ids.
        (service as unknown as { candidates: Map<string, unknown> }).candidates.clear();
        expect(await service.getTrack(plain!.id, 'streaming-key')).toContain('English cue');
        const second = await service.search('streaming-key', 'user', 'en', false, true);
        expect(second.candidates.map(candidate => candidate.id)).toEqual(
          first.candidates.map(candidate => candidate.id)
        );
      } finally {
        realSourceSubtitles.close();
      }
    }, 30_000);
  });
});
