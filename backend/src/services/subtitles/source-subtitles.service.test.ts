import { spawnSync } from 'node:child_process';

import type { ContentSource } from '@entities/content-source.entity';
import type { EncryptedStorageLayout } from '@entities/storage.entity';
import type { PlaybackTarget } from '@services/playback/playback-target';

import { matchingSubtitleFiles, SourceSubtitlesService } from './source-subtitles.service';

const VIDEO = 'Show.S01E02.mkv';
const file = (path: string, length = 100) => ({ path, length, offset: 0 });
const layout = (paths: string[]): EncryptedStorageLayout => ({
  storeName: 'fixture',
  filenameSalt: 'salt',
  pieceLength: 1024,
  files: paths.map(path => file(path)),
});
const target = (filePath = VIDEO): PlaybackTarget => ({
  source: { id: 7 } as ContentSource,
  filePath,
  matchKind: 'single',
});

describe('torrent subtitle matching', () => {
  it('includes exact video sidecars and language/SDH variants but excludes other episodes and executables', () => {
    const matches = matchingSubtitleFiles(
      layout([
        'Show.S01E01.mkv',
        'Show.S01E02.mkv',
        'Show.S01E01.en.srt',
        'Show.S01E02.en.srt',
        'Show.S01E02.fr.sdh.ass',
        'Show.S01E02.srt',
        'en.srt',
        'Show.S01E02.en.exe',
        'Unrelated.en.srt',
      ]),
      VIDEO
    );
    expect(matches.map(item => item.path)).toEqual([
      'Show.S01E02.en.srt',
      'Show.S01E02.fr.sdh.ass',
      'Show.S01E02.srt',
    ]);
    expect(matches[1]).toMatchObject({ language: 'fr', hearingImpaired: true });
  });

  it('accepts generic language files only for a single video or a folder named after the selected video', () => {
    expect(
      matchingSubtitleFiles(layout(['Show.S01E02.mkv', 'Subs/en.srt', 'Subs/fr.forced.vtt']), VIDEO)
    ).toHaveLength(2);
    expect(
      matchingSubtitleFiles(
        layout([
          'Show.S01E01.mkv',
          'Show.S01E02.mkv',
          'Subs/Show.S01E02/en.srt',
          'Subs/Show.S01E01/en.srt',
        ]),
        VIDEO
      ).map(item => item.path)
    ).toEqual(['Subs/Show.S01E02/en.srt']);
  });

  it('recognizes full language names, ISO-3 codes, and regional tags without matching arbitrary filenames', () => {
    const matches = matchingSubtitleFiles(
      layout([
        'Show.S01E02.mkv',
        'Show.S01E02.English.srt',
        'Show.S01E02.fra.ass',
        'Show.S01E02.pt-BR.vtt',
        'Foo.srt',
      ]),
      VIDEO
    );
    expect(matches.map(track => track.language)).toEqual(['en', 'fr', 'pt']);
  });

  it('surfaces the forced filename token, false when absent', () => {
    const matches = matchingSubtitleFiles(
      layout([
        'Show.S01E02.mkv',
        'Show.S01E02.en.forced.vtt',
        'Show.S01E02.fr.srt',
        'Show.S01E02.forced.ass',
      ]),
      VIDEO
    );
    expect(matches.map(track => [track.path, track.forced])).toEqual([
      ['Show.S01E02.en.forced.vtt', true],
      ['Show.S01E02.fr.srt', false],
      ['Show.S01E02.forced.ass', true],
    ]);
  });

  it('rejects oversized subtitle files', () => {
    const media = layout(['Show.S01E02.mkv', 'Show.S01E02.en.srt']);
    media.files[1].length = 3 * 1024 * 1024;
    expect(matchingSubtitleFiles(media, VIDEO)).toEqual([]);
  });

  it('keeps matching torrent files available when embedded inspection fails', async () => {
    const service = new SourceSubtitlesService({
      prepareSubtitleFiles: async () => {},
      getMediaFiles: async () => layout(['Show.S01E02.mkv', 'Show.S01E02.en.srt']),
    } as never);
    const runner = service as unknown as { run: () => Promise<string> };
    jest.useFakeTimers();
    const run = jest.spyOn(runner, 'run').mockRejectedValue(new Error('Missing FFmpeg'));
    const discovered = service.discover(target());
    await jest.advanceTimersByTimeAsync(3_000);
    expect(run).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
    expect(await discovered).toMatchObject([
      { provider: 'torrent', fileId: '7:Show.S01E02.mkv:torrent:Show.S01E02.en.srt' },
    ]);
    service.close();
  });

  it('probes once more a moment after a failed probe', async () => {
    const service = new SourceSubtitlesService({
      prepareSubtitleFiles: async () => {},
      getMediaFiles: async () => layout(['Show.S01E02.mkv']),
    } as never);
    const runner = service as unknown as { run: () => Promise<string> };
    jest.useFakeTimers();
    jest
      .spyOn(runner, 'run')
      .mockRejectedValueOnce(new Error('Subtitle extraction failed'))
      .mockResolvedValueOnce(JSON.stringify({ streams: [{ index: 2, codec_name: 'subrip' }] }));
    const discovered = service.discover(target());
    await jest.advanceTimersByTimeAsync(3_000);
    jest.useRealTimers();
    expect(await discovered).toMatchObject([{ provider: 'embedded', streamIndex: 2 }]);
    service.close();
  });

  it('exposes embedded text tracks while excluding image subtitles', async () => {
    const service = new SourceSubtitlesService({
      prepareSubtitleFiles: async () => {},
      getMediaFiles: async () => layout(['Show.S01E02.mkv']),
    } as never);
    const runner = service as unknown as { run: () => Promise<string> };
    jest.spyOn(runner, 'run').mockResolvedValue(
      JSON.stringify({
        streams: [
          { index: 2, codec_name: 'ass', tags: { language: 'eng', title: 'English' } },
          { index: 3, codec_name: 'hdmv_pgs_subtitle' },
        ],
      })
    );
    expect(await service.discover(target())).toMatchObject([
      { provider: 'embedded', streamIndex: 2, language: 'eng', release: 'English' },
    ]);
    service.close();
  });

  it('scopes tracks to the video so episodes of one pack never share subtitles', async () => {
    const service = new SourceSubtitlesService({
      prepareSubtitleFiles: async () => {},
      getMediaFiles: async () => layout(['Show.S01E01.mkv', 'Show.S01E02.mkv']),
    } as never);
    const runner = service as unknown as { run: () => Promise<string> };
    jest
      .spyOn(runner, 'run')
      .mockResolvedValue(JSON.stringify({ streams: [{ index: 2, codec_name: 'subrip' }] }));

    const [first] = await service.discover(target('Show.S01E01.mkv'));
    const [second] = await service.discover(target('Show.S01E02.mkv'));

    expect(first.fileId).not.toBe(second.fileId);
    expect(second).toMatchObject({ videoFilePath: 'Show.S01E02.mkv' });
    await expect(service.getTrack(target('Show.S01E01.mkv'), second)).rejects.toThrow(
      'Subtitle track belongs to another video'
    );
    service.close();
  });

  // CP3.2: media-load ingests HLS renditions as layout sidecars of a `.ts` video.
  it('matches HLS .ts layout sidecars and discovers them with language/HI from filenames', async () => {
    const enLength = Buffer.byteLength('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nEnglish cue\n\n');
    const sdhLength = Buffer.byteLength(
      'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nEnglish SDH cue\n\n'
    );
    const hlsLayout: EncryptedStorageLayout = {
      storeName: 'fixture',
      filenameSalt: 'salt',
      pieceLength: 1024,
      files: [
        { path: 'movie.ts', length: 4096, offset: 0 },
        { path: 'movie.en.vtt', length: enLength, offset: 4096 },
        { path: 'movie.en.sdh.vtt', length: sdhLength, offset: 4096 + enLength },
      ],
    };
    expect(matchingSubtitleFiles(hlsLayout, 'movie.ts')).toMatchObject([
      { path: 'movie.en.vtt', language: 'en', hearingImpaired: false },
      { path: 'movie.en.sdh.vtt', language: 'en', hearingImpaired: true },
    ]);

    const service = new SourceSubtitlesService({
      prepareSubtitleFiles: async () => {},
      getMediaFiles: async () => hlsLayout,
    } as never);
    const runner = service as unknown as { run: () => Promise<string> };
    jest.spyOn(runner, 'run').mockResolvedValue(JSON.stringify({ streams: [] }));
    try {
      expect(await service.discover(target('movie.ts'))).toMatchObject([
        {
          provider: 'torrent',
          fileId: '7:movie.ts:torrent:movie.en.vtt',
          path: 'movie.en.vtt',
          language: 'en',
          hearingImpaired: false,
        },
        {
          provider: 'torrent',
          fileId: '7:movie.ts:torrent:movie.en.sdh.vtt',
          path: 'movie.en.sdh.vtt',
          language: 'en',
          hearingImpaired: true,
        },
      ]);
    } finally {
      service.close();
    }
  });
});

// CP3.1 spike (outcome a): a raw concatenation of encoder-style HLS WebVTT segments — each
// with its own WEBVTT header and X-TIMESTAMP-MAP (LOCAL = segment start on the continuing
// cue timeline, MPEGTS = LOCAL*90k + 900000, i.e. the TS clock's base offset) — served
// through the whole-file sidecar path (ffmpeg extraction -> toWebVtt) keeps every cue's
// text and timestamp. Mid-file headers must not leak into cues or retime them.
const ffmpegAvailable =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 ? describe : describe.skip;

ffmpegAvailable('HLS WebVTT segment concatenation (CP3.1)', () => {
  it('serves raw concatenated segments with correct cue texts and timestamps', async () => {
    const segments = [
      'WEBVTT\n' +
        'REGION id:fred\n' +
        'X-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:900000\n' +
        '\n' +
        'cue-1\n' +
        '00:00:01.000 --> 00:00:02.500\n' +
        'First segment cue\n' +
        '\n' +
        '00:00:03.000 --> 00:00:04.000\n' +
        'Opening continues\n' +
        '\n',
      'WEBVTT\n' +
        'X-TIMESTAMP-MAP=LOCAL:00:00:06.000,MPEGTS:1440000\n' +
        '\n' +
        '00:00:07.000 --> 00:00:08.500\n' +
        'Second segment cue\n' +
        '\n',
      'WEBVTT\n' +
        'NOTE encoder segment\n' +
        'X-TIMESTAMP-MAP=LOCAL:00:00:12.000,MPEGTS:1980000\n' +
        '\n' +
        '00:00:13.000 --> 00:00:14.500\n' +
        'Third segment cue\n' +
        '\n',
    ];
    // Exactly what CP2.2 stores as the sidecar file: the segments concatenated raw.
    const raw = Buffer.from(segments.join(''), 'utf8');
    const sidecarPath = 'Show.S01E02.en.vtt';
    const layoutWithSidecar: EncryptedStorageLayout = {
      storeName: 'fixture',
      filenameSalt: 'salt',
      pieceLength: 1024,
      files: [file(VIDEO), { path: sidecarPath, length: raw.length, offset: 100 }],
    };
    const track = matchingSubtitleFiles(layoutWithSidecar, VIDEO)[0]!;
    expect(track.path).toBe(sidecarPath);
    const service = new SourceSubtitlesService({
      prepareSubtitleFiles: async () => {},
      getMediaFiles: async () => layoutWithSidecar,
      async streamFile(input: PlaybackTarget, range?: string) {
        if (input.filePath !== sidecarPath) throw new Error(`unexpected file ${input.filePath}`);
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
    try {
      const served = await service.getTrack(target(), track);
      expect(served).toMatch(/^WEBVTT\n\n/);
      expect(served.match(/^WEBVTT$/gm)).toHaveLength(1);
      expect(served).not.toContain('X-TIMESTAMP-MAP');
      expect(served).not.toContain('REGION');
      expect(served).not.toContain('NOTE');
      const lines = served.split('\n');
      expect(lines.filter(line => line.includes('-->'))).toEqual([
        '00:01.000 --> 00:02.500',
        '00:03.000 --> 00:04.000',
        '00:07.000 --> 00:08.500',
        '00:13.000 --> 00:14.500',
      ]);
      expect(lines.filter(line => line && line !== 'WEBVTT' && !line.includes('-->'))).toEqual([
        'First segment cue',
        'Opening continues',
        'Second segment cue',
        'Third segment cue',
      ]);
    } finally {
      service.close();
    }
  }, 30_000);

  // CP3.2: the HLS layout shape (.ts video + en/en.sdh rendition sidecars) serves both
  // sidecars through the same whole-file path, bytes being raw-concatenated segments.
  it('serves .ts layout en and en.sdh sidecars from concatenated segment bytes', async () => {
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
    const service = new SourceSubtitlesService({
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
    try {
      const tracks = matchingSubtitleFiles(hlsLayout, 'movie.ts');
      expect(tracks.map(track => [track.path, track.language, track.hearingImpaired])).toEqual([
        ['movie.en.vtt', 'en', false],
        ['movie.en.sdh.vtt', 'en', true],
      ]);
      const [plain, sdh] = await Promise.all([
        service.getTrack(target('movie.ts'), tracks[0]!),
        service.getTrack(target('movie.ts'), tracks[1]!),
      ]);
      expect(plain).toContain('English cue');
      expect(plain).toContain('English continues');
      expect(plain).toContain('00:01.000 --> 00:02.000');
      expect(plain).toContain('00:07.000 --> 00:08.000');
      expect(sdh).toContain('English SDH cue');
      expect(sdh).toContain('English SDH continues');
      expect(sdh).toContain('00:01.000 --> 00:02.000');
    } finally {
      service.close();
    }
  }, 30_000);
});
