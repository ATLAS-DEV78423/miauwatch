import {
  audioConversionArgs,
  AudioPlaybackError,
  AudioPlaybackService,
  avcCodecBytes,
  conversionSeekSeconds,
  deliveryFromProbe,
  explicitCredits,
  explicitIntro,
  mergeExternalSkip,
  type ProbeResult,
  stageReporter,
} from './audio-playback.service';
import type { PlaybackTarget } from './playback-target';

describe('audio playback delivery', () => {
  const setupTest = (audioCodec = 'ac3', videoCodec = 'h264') => ({
    format: { duration: '120.5' },
    streams: [
      { codec_type: 'video', codec_name: videoCodec, extradata: '\n00000000: 0164 0028 ffe1 00ab' },
      { codec_type: 'audio', codec_name: audioCodec },
    ],
  });

  it('converts actual AC-3 to AAC while advertising the actual H.264 profile', () => {
    expect(deliveryFromProbe(setupTest())).toMatchObject({
      mode: 'audio-transcode',
      audioCodec: 'ac3',
      durationSeconds: 120.5,
      mimeType: 'video/mp4; codecs="avc1.640028, mp4a.40.2"',
    });
  });

  it.each(['aac', 'mp3', 'opus', 'vorbis', 'flac'])(
    'keeps %s on the existing direct path',
    codec => {
      expect(deliveryFromProbe(setupTest(codec)).mode).toBe('direct');
    }
  );

  it('exposes language, title and default disposition for every audio stream', () => {
    const probe = setupTest();
    const delivery = deliveryFromProbe({
      ...probe,
      streams: [
        probe.streams[0],
        { codec_type: 'audio', codec_name: 'ac3', channels: 6, tags: { language: 'fra' } },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          tags: { language: 'eng', title: 'Original' },
          disposition: { default: 1 },
        },
      ],
    });
    expect(delivery.defaultAudioTrackIndex).toBe(1);
    expect(delivery.audioTracks).toMatchObject([
      { index: 0, language: 'fra', title: null, codec: 'ac3', channels: 6, isDefault: false },
      { index: 1, language: 'eng', title: 'Original', codec: 'aac', channels: 2, isDefault: true },
    ]);
    expect(delivery.mode).toBe('direct');
    expect(audioConversionArgs('http://localhost/input', 45, 1)).toContain('0:a:1');
  });

  it('reads the avc1 codec bytes from an avcC header or an Annex B sequence parameter set', () => {
    expect(avcCodecBytes('\n00000000: 0164 0028 ffe1 00ab')).toBe('640028');
    // MPEG-TS: a start code, then the SPS (NAL type 7) with profile 100, level 4.0.
    expect(
      avcCodecBytes("\n00000000: 0000 0001 6764 0028 acd9 4078 0227 e5c0  ....gd.(..@x.'..\n")
    ).toBe('640028');
    expect(avcCodecBytes('\n00000000: 0000 0168 ee3c 80\n00000010: 0000 0167 4d40 1f\n')).toBe(
      '4d401f'
    );
    expect(avcCodecBytes('\n00000000: 0000 0001 68ee 3c80')).toBeUndefined();
    expect(avcCodecBytes(undefined)).toBeUndefined();
  });

  it('plays MPEG-TS as it is only on clients that say so, and copies its video otherwise', () => {
    const probe = {
      format: { duration: '1440', format_name: 'mpegts' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          extradata: '\n00000000: 0000 0001 6764 0028 acd9 4078',
        },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    };
    const browser = deliveryFromProbe(probe);
    expect(browser.mode).not.toBe('direct');
    expect(browser.mimeType).toBe('video/mp4; codecs="avc1.640028, mp4a.40.2"');
    expect(deliveryFromProbe(probe, { nativeMpegTs: true }).mode).toBe('direct');
  });

  it('starts converting MPEG-TS early, as its seek can land on the keyframe after the time', () => {
    const probe = {
      format: { duration: '1440', format_name: 'mpegts' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          extradata: '\n00000000: 0000 0001 6764 0028 acd9 4078',
        },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    };
    expect(deliveryFromProbe(probe).mpegTs).toBe(true);
    expect(
      deliveryFromProbe({ ...probe, format: { duration: '1440', format_name: 'matroska,webm' } })
        .mpegTs
    ).toBeUndefined();
    expect(conversionSeekSeconds(33.5, true)).toBe(25.5);
    expect(conversionSeekSeconds(3, true)).toBe(0);
    expect(conversionSeekSeconds(33.5)).toBe(33.5);
  });

  it('evens out repeated PPS only in copied H.264, which Blu-ray streams vary', () => {
    expect(audioConversionArgs('http://localhost/input', 0)).toContain('h264_redundant_pps');
    expect(audioConversionArgs('http://localhost/input', 0, 0, false, 'hevc')).not.toContain(
      'h264_redundant_pps'
    );
  });

  it('rejects missing duration and video that would require video transcoding', () => {
    expect(() => deliveryFromProbe({ ...setupTest(), format: { duration: 'NaN' } })).toThrow(
      AudioPlaybackError
    );
    expect(() => deliveryFromProbe(setupTest('ac3', 'hevc'))).toThrow('H.264');
  });

  it('never plays 10-bit H.264 as it is: converts it when allowed, refuses it otherwise', () => {
    const hi10 = (pixFmt?: string, profile?: string) => ({
      format: { duration: '1968.9' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          profile,
          pix_fmt: pixFmt,
          extradata: '\n00000000: 016e 001e ffe1 00ab',
        },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    });
    expect(() => deliveryFromProbe(hi10('yuv420p10le', 'High 10'))).toThrow('10-bit H.264');
    expect(() => deliveryFromProbe(hi10(undefined, 'High 10'))).toThrow('10-bit H.264');
    expect(deliveryFromProbe(hi10('yuv420p10le', 'High 10'), {}, true)).toMatchObject({
      mode: 'audio-transcode',
      transcodeVideo: true,
      videoCodec: 'h264',
      mimeType: 'video/mp4; codecs="avc1.640029, mp4a.40.2"',
    });
    expect(deliveryFromProbe(hi10('yuv420p', 'High')).mode).toBe('direct');
  });

  const hevcProbe = (audioCodec = 'ac3', formatName?: string) => ({
    ...setupTest(audioCodec, 'hevc'),
    format: { duration: '120.5', format_name: formatName },
    streams: [
      {
        codec_type: 'video',
        codec_name: 'hevc',
        extradata: '00000000: 0101 6000 0000 b000 0000 0000 5d00 f000',
      },
      { codec_type: 'audio', codec_name: audioCodec },
    ],
  });

  it('returns supported HEVC and audio as-is, even when conversion is enabled', () => {
    expect(deliveryFromProbe(hevcProbe('aac'), { allowHevc: true }, true)).toMatchObject({
      mode: 'direct',
    });
  });

  it('copies supported HEVC while converting unsupported audio', () => {
    expect(
      deliveryFromProbe(
        hevcProbe(),
        {
          allowHevc: true,
          supportedMseVideoCodecs: ['hevc'],
          supportedAudioCodecs: ['aac'],
        },
        true
      )
    ).toMatchObject({
      mode: 'audio-transcode',
      transcodeVideo: false,
      videoCodec: 'hevc',
      mimeType: 'video/mp4; codecs="hvc1.1.6.L93.B0, mp4a.40.2"',
    });
    expect(audioConversionArgs('http://localhost/input', 0, 0, false, 'hevc')).toContain('hvc1');
  });

  it('converts HEVC only when the client needs it and server policy enables it', () => {
    expect(deliveryFromProbe(hevcProbe('aac'), { allowHevc: false }, true)).toMatchObject({
      mode: 'audio-transcode',
      transcodeVideo: true,
      videoCodec: 'h264',
      mimeType: 'video/mp4; codecs="avc1.640029, mp4a.40.2"',
    });
    expect(() => deliveryFromProbe(hevcProbe('aac'), { allowHevc: false }, false)).toThrow(
      'video conversion is disabled'
    );
    const args = audioConversionArgs('http://localhost/input', 0, 0, true, 'transcode');
    expect(args).toContain('libx264');
    expect(args.slice(args.indexOf('-c:a'), args.indexOf('-c:a') + 2)).toEqual(['-c:a', 'copy']);
  });

  it('converts as the CPU allows: at the plan it gives, or not at all when it has no room', () => {
    const plan = { maxHeight: 720 as const, threads: 1, cores: 0.7 };
    expect(deliveryFromProbe(hevcProbe('aac'), { allowHevc: false }, () => plan)).toMatchObject({
      mode: 'audio-transcode',
      transcodeVideo: true,
      videoConversion: plan,
    });
    expect(() => deliveryFromProbe(hevcProbe('aac'), { allowHevc: false }, () => null)).toThrow(
      'no CPU to spare'
    );
    // Video that plays as it is never asks the CPU.
    const policy = jest.fn(() => plan);
    expect(deliveryFromProbe(hevcProbe('aac'), { allowHevc: true }, policy).mode).toBe('direct');
    expect(policy).not.toHaveBeenCalled();
  });

  it('converts to the planned size, frame rate and threads', () => {
    const at = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
    const full = audioConversionArgs('http://localhost/input', 0, 0, false, 'transcode', {
      maxHeight: 1080,
      threads: 2,
    });
    expect(at(full, '-vf')).toContain('min(1920\\,iw):h=min(1080\\,ih)');
    expect(full).not.toContain('-r');
    expect(at(full, '-threads')).toBe('2');
    const smaller = audioConversionArgs('http://localhost/input', 0, 0, false, 'transcode', {
      maxHeight: 720,
      frameRate: 30,
      threads: 1,
    });
    expect(at(smaller, '-vf')).toContain('min(1280\\,iw):h=min(720\\,ih)');
    expect(at(smaller, '-r')).toBe('30');
    // Copied video keeps one thread, whatever the plan.
    expect(at(audioConversionArgs('http://localhost/input', 0), '-threads')).toBe('1');
  });

  it('reads VIDEO_CONVERSION, and the older CONVERT_H265_TO_H264 while it is unset', () => {
    const mode = (values: Record<string, unknown>) =>
      new AudioPlaybackService(
        {} as never,
        {
          get: (key: string) => values[key],
        } as never
      ).videoConversionMode();
    expect(mode({})).toBe('auto');
    expect(mode({ CONVERT_H265_TO_H264: true })).toBe('always');
    expect(mode({ VIDEO_CONVERSION: 'never', CONVERT_H265_TO_H264: true })).toBe('never');
    expect(mode({ VIDEO_CONVERSION: 'auto' })).toBe('auto');
  });

  it('uses the probed container when deciding whether native HEVC is supported', () => {
    const preferences = {
      allowHevc: true,
      nativeHevcContainers: ['mp4'] as ('matroska' | 'mp4')[],
    };
    expect(deliveryFromProbe(hevcProbe('aac', 'mov,mp4,m4a,3gp,3g2,mj2'), preferences).mode).toBe(
      'direct'
    );
    expect(
      deliveryFromProbe(hevcProbe('aac', 'matroska,webm'), {
        ...preferences,
        supportedMseVideoCodecs: ['hevc'],
      })
    ).toMatchObject({ mode: 'audio-transcode', transcodeVideo: false, videoCodec: 'hevc' });
    expect(() => deliveryFromProbe(hevcProbe('aac', 'avi'), preferences)).toThrow(
      'client cannot decode H.265'
    );
    expect(() => deliveryFromProbe(hevcProbe('aac', 'unknown'), preferences)).toThrow(
      'client cannot decode H.265'
    );
  });

  it('preserves the legacy HEVC preference behavior when container capabilities are omitted', () => {
    expect(deliveryFromProbe(hevcProbe('aac', 'avi'), { allowHevc: true }).mode).toBe('direct');
  });

  it('rejects attempts to enable video conversion through a stream URL when disabled', async () => {
    const service = new AudioPlaybackService(
      {} as never,
      { get: (key: string) => (key === 'VIDEO_CONVERSION' ? 'never' : false) } as never
    );
    await expect(
      service.stream(
        {} as never,
        'owner',
        0,
        new Date(Date.now() + 1000),
        new AbortController().signal,
        0,
        false,
        true
      )
    ).rejects.toThrow('Video conversion is disabled');
  });

  it('does not convert an unwanted secondary language, even with Annex B video', () => {
    const probe = setupTest('aac');
    probe.streams[0].extradata = '00000000: 0000 0001 6742';
    probe.streams.push({ codec_type: 'audio', codec_name: 'ac3' });
    expect(
      deliveryFromProbe(probe, { audioLanguages: ['en'], supportedAudioCodecs: ['aac'] }).mode
    ).toBe('direct');
  });

  it('plays a decodable track in the same language on a player that switches tracks', () => {
    const video = setupTest().streams[0];
    const probe = (tracks: Array<[codec: string, language?: string]>) => ({
      format: { duration: '120', format_name: 'matroska,webm' },
      streams: [
        video,
        ...tracks.map(([codec, language], index) => ({
          codec_type: 'audio',
          codec_name: codec,
          ...(language ? { tags: { language } } : {}),
          disposition: { default: index === 0 ? 1 : 0 },
        })),
      ],
    });
    // What the Samsung TV (AVPlay) reports
    const tv = {
      audioLanguages: ['en-GB'],
      supportedAudioCodecs: ['aac', 'mp3', 'ac3', 'eac3', 'flac'],
      nativeAudioTracks: true,
    };

    expect(
      deliveryFromProbe(
        probe([
          ['truehd', 'eng'],
          ['ac3', 'fre'],
          ['ac3', 'eng'],
        ]),
        tv
      )
    ).toMatchObject({ mode: 'direct', defaultAudioTrackIndex: 2, audioCodec: 'ac3' });
    // No decodable track in the wanted language: convert it rather than switch language
    expect(
      deliveryFromProbe(
        probe([
          ['truehd', 'eng'],
          ['ac3', 'fre'],
        ]),
        tv
      )
    ).toMatchObject({ mode: 'audio-transcode', defaultAudioTrackIndex: 0 });
    // Tracks without a language: any decodable one
    expect(deliveryFromProbe(probe([['dts'], ['ac3']]), tv)).toMatchObject({
      mode: 'direct',
      defaultAudioTrackIndex: 1,
    });
    // A browser that can't switch tracks keeps converting the default
    expect(
      deliveryFromProbe(
        probe([
          ['truehd', 'eng'],
          ['ac3', 'eng'],
        ]),
        { ...tv, nativeAudioTracks: false }
      ).mode
    ).toBe('audio-transcode');
  });

  it('selects a preferred language and only converts its unsupported codec', () => {
    const video = setupTest().streams[0];
    const probe = {
      format: { duration: '120' },
      streams: [
        video,
        {
          codec_type: 'audio',
          codec_name: 'aac',
          tags: { language: 'fra' },
          disposition: { default: 1 },
        },
        { codec_type: 'audio', codec_name: 'ac3', tags: { language: 'eng' } },
      ],
    };
    const chrome = deliveryFromProbe(probe, {
      audioLanguages: ['en-GB'],
      supportedAudioCodecs: ['aac'],
    });
    expect(chrome).toMatchObject({
      mode: 'audio-transcode',
      defaultAudioTrackIndex: 1,
      audioCodec: 'ac3',
    });
    expect(chrome.audioTracks?.[1].copyAudio).toBe(false);
    const tv = deliveryFromProbe(probe, {
      audioLanguages: ['en-GB'],
      supportedAudioCodecs: ['aac', 'ac3'],
      nativeAudioTracks: true,
    });
    expect(tv.mode).toBe('direct');
    expect(tv.audioTracks?.[1].copyAudio).toBe(true);
    const remux = deliveryFromProbe(probe, {
      audioLanguages: ['en-GB'],
      supportedAudioCodecs: ['aac', 'ac3'],
    });
    expect(remux.mode).toBe('audio-transcode');
    expect(remux.mimeType).toContain('ac-3');
    const mseFallback = deliveryFromProbe(probe, {
      audioLanguages: ['en'],
      supportedAudioCodecs: ['ac3'],
      supportedMseAudioCodecs: ['aac'],
    });
    expect(mseFallback.audioTracks?.[1]).toMatchObject({ canPlayDirect: true, copyAudio: false });
    expect(mseFallback.mimeType).toContain('mp4a.40.2');
    expect(audioConversionArgs('http://localhost/input', 0, 1, true)).toContain('copy');
    expect(audioConversionArgs('http://localhost/input', 0, 1, true)).not.toContain('aac');
  });

  it('turns copied ADTS AAC into the form a fragmented MP4 takes', () => {
    const at = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
    const copied = audioConversionArgs(
      'http://localhost/input',
      0,
      0,
      true,
      'copy',
      undefined,
      'aac'
    );
    expect(at(copied, '-bsf:a')).toBe('aac_adtstoasc');
    for (const args of [
      audioConversionArgs('http://localhost/input', 0, 0, true, 'copy', undefined, 'ac3'),
      audioConversionArgs('http://localhost/input', 0, 0, false, 'copy', undefined, 'aac'),
    ])
      expect(args).not.toContain('-bsf:a');
  });

  it('builds a seekable, video-copy command with original timestamps', () => {
    const args = audioConversionArgs('http://127.0.0.1:1234/private-input', 45);
    expect(args.slice(args.indexOf('-ss'), args.indexOf('-i'))).toEqual([
      '-ss',
      '45',
      '-noaccurate_seek',
      '-copyts',
      '-start_at_zero',
    ]);
    expect(args.slice(args.indexOf('-c:v'), args.indexOf('-ac'))).toEqual([
      '-c:v',
      'copy',
      '-bsf:v',
      'h264_redundant_pps',
      '-c:a',
      'aac',
    ]);
    expect(args).toContain('delay_moov+frag_keyframe+default_base_moof');
    expect(args).not.toContain('libx264');
  });

  describe('codecs a client reports', () => {
    const tv = {
      allowHevc: true,
      nativeHevcContainers: ['mp4', 'matroska'] as Array<'matroska' | 'mp4'>,
      supportedAudioCodecs: ['aac', 'mp3', 'ac3', 'eac3', 'flac'],
      nativeAudioTracks: true,
      supportedMseVideoCodecs: ['h264', 'hevc'] as Array<'h264' | 'hevc'>,
    };

    it('plays TrueHD as it is for a client that decodes it', () => {
      const probe = {
        format: { duration: '3558.7', format_name: 'matroska,webm' },
        streams: [
          {
            codec_type: 'video',
            codec_name: 'hevc',
            extradata: '00000000: 0102 2000 0000 9000 0000 0000 78f0 00fc',
          },
          { codec_type: 'audio', codec_name: 'truehd', channels: 6 },
        ],
      };
      expect(deliveryFromProbe(probe, tv).mode).toBe('audio-transcode');
      const reported = {
        ...tv,
        supportedAudioCodecs: [...tv.supportedAudioCodecs, 'truehd'],
        supportedVideoCodecs: ['h264', 'hevc'],
      };
      expect(deliveryFromProbe(probe, reported).mode).toBe('direct');
    });

    it('does not play a video codec the client leaves out', () => {
      const probe = {
        format: { duration: '120', format_name: 'matroska,webm' },
        streams: [
          { codec_type: 'video', codec_name: 'av1' },
          { codec_type: 'audio', codec_name: 'aac' },
        ],
      };
      expect(deliveryFromProbe(probe, tv).mode).toBe('direct');
      expect(() => deliveryFromProbe(probe, { ...tv, supportedVideoCodecs: ['h264'] })).toThrow(
        'cannot decode av1 video'
      );
    });
  });
});

describe('credits chapters', () => {
  const chapters = (...titles: Array<[number, string]>) => ({
    chapters: titles.map(([start, title]) => ({ start_time: String(start), tags: { title } })),
  });

  it('recognizes end-credits chapter titles', () => {
    expect(explicitCredits(chapters([0, 'Intro'], [5400, 'End Credits']), 5600)).toEqual({
      start: 5400,
    });
    expect(explicitCredits(chapters([0, 'Chapter 1'], [600, 'Credits']), 700)).toEqual({
      start: 600,
    });
  });

  it('ends the episode at an anime ED when only a preview follows it', () => {
    expect(
      explicitCredits(
        chapters(
          [0, 'Prologue'],
          [90, 'Opening'],
          [180, 'Part A'],
          [720, 'Part B'],
          [1290, 'Ending'],
          [1380, 'Preview']
        ),
        1420
      )
    ).toEqual({ start: 1290 });
    expect(
      explicitCredits(chapters([0, 'Part A'], [1300, 'ED'], [1390, 'Next Episode Preview']), 1420)
    ).toEqual({ start: 1300 });
  });

  it('resumes at a scene after the credits, past any preview in between', () => {
    // Tokyo Revengers S4E4 (DSNP WEB-DL) chapters
    expect(
      explicitCredits(
        chapters(
          [0, 'Prologue'],
          [114.031, 'Intro'],
          [203.954, 'Part1'],
          [1331.038, 'Credits'],
          [1421.002, 'Post-Credits']
        ),
        1469.051
      )
    ).toEqual({ start: 1331.038, end: 1421.002 });
    expect(
      explicitCredits(
        chapters([0, 'Part A'], [1200, 'Ending'], [1290, 'Preview'], [1320, 'Epilogue']),
        1420
      )
    ).toEqual({ start: 1200, end: 1320 });
  });

  it('never skips opening credits, the opening, or files without credits', () => {
    expect(
      explicitCredits(chapters([0, 'Credits'], [60, 'Part A'], [1300, 'Part B']), 1420)
    ).toBeUndefined();
    expect(explicitCredits(chapters([0, 'Opening'], [90, 'Part A']), 1420)).toBeUndefined();
    expect(explicitCredits({})).toBeUndefined();
  });

  it('orders chapters by start time', () => {
    expect(
      explicitCredits(chapters([1380, 'Preview'], [0, 'Part A'], [1290, 'Ending']), 1420)
    ).toEqual({ start: 1290 });
  });

  it('finds the opening, joining consecutive opening chapters', () => {
    // Tokyo Revengers S4E4 (DSNP WEB-DL) chapters
    expect(
      explicitIntro(
        chapters(
          [0, 'Prologue'],
          [114.031, 'Intro'],
          [203.954, 'Part1'],
          [1331.038, 'Credits'],
          [1421.002, 'Post-Credits']
        ),
        1469.051
      )
    ).toEqual({ start: 114.031, end: 203.954 });
    expect(
      explicitIntro(chapters([0, 'OP'], [60, 'Opening Credits'], [90, 'Part A']), 1420)
    ).toEqual({ start: 0, end: 90 });
  });

  it('ignores openings without an end, too long, or in the second half', () => {
    expect(explicitIntro(chapters([0, 'Part A'], [100, 'Opening']), 1420)).toBeUndefined();
    expect(explicitIntro(chapters([0, 'Intro'], [900, 'Part A']), 1420)).toBeUndefined();
    expect(
      explicitIntro(chapters([0, 'Part A'], [1000, 'Intro'], [1090, 'Part B']), 1420)
    ).toBeUndefined();
    expect(explicitIntro({})).toBeUndefined();
  });

  it('exposes the resume point on the delivery', () => {
    const delivery = deliveryFromProbe(
      {
        format: { duration: '1469.051' },
        chapters: chapters(
          [0, 'Prologue'],
          [114, 'Intro'],
          [204, 'Part1'],
          [1331, 'Credits'],
          [1421, 'Post-Credits']
        ).chapters,
        streams: [
          { codec_type: 'video', codec_name: 'h264', extradata: '\n00000000: 0164 0028 ffe1 00ab' },
          { codec_type: 'audio', codec_name: 'aac' },
        ],
      },
      { supportedAudioCodecs: ['aac'] }
    );
    expect(delivery).toMatchObject({
      creditsStartSeconds: 1331,
      creditsEndSeconds: 1421,
      introStartSeconds: 114,
      introEndSeconds: 204,
    });
  });
});

describe('external skip merge', () => {
  const chapter = {
    introStartSeconds: 10,
    introEndSeconds: 40,
    creditsStartSeconds: 3000,
    creditsEndSeconds: 3300,
  };
  const duration = 3600;

  it('external intro beats chapter intro while chapter credits stand', () => {
    expect(
      mergeExternalSkip(chapter, { introStartSeconds: 5, introEndSeconds: 35 }, duration)
    ).toEqual({ ...chapter, introStartSeconds: 5, introEndSeconds: 35 });
  });

  it('external credits beats chapter credits while chapter intro stands', () => {
    expect(
      mergeExternalSkip(chapter, { creditsStartSeconds: 3400, creditsEndSeconds: 3550 }, duration)
    ).toEqual({ ...chapter, creditsStartSeconds: 3400, creditsEndSeconds: 3550 });
  });

  it('each pair is independent: valid external credits survive an invalid external intro', () => {
    expect(
      mergeExternalSkip(
        chapter,
        { introStartSeconds: Number.NaN, introEndSeconds: 40, creditsStartSeconds: 3400 },
        duration
      )
    ).toEqual({ ...chapter, creditsStartSeconds: 3400, creditsEndSeconds: undefined });
  });

  it.each([
    ['negative start', { introStartSeconds: -1, introEndSeconds: 40 }],
    ['NaN start', { introStartSeconds: Number.NaN, introEndSeconds: 40 }],
    ['infinite end', { introStartSeconds: 10, introEndSeconds: Infinity }],
    ['end before start', { introStartSeconds: 40, introEndSeconds: 10 }],
    ['end equals start', { introStartSeconds: 30, introEndSeconds: 30 }],
    ['start at duration', { introStartSeconds: 3600, introEndSeconds: 3650 }],
    ['intro longer than 600s', { introStartSeconds: 0, introEndSeconds: 601 }],
    ['intro start only', { introStartSeconds: 5 }],
  ])('drops an invalid external intro (%s) and keeps the chapter intro', (_label, intro) => {
    expect(mergeExternalSkip(chapter, intro, duration)).toEqual(chapter);
  });

  it('keeps an intro of exactly 600s', () => {
    expect(
      mergeExternalSkip(chapter, { introStartSeconds: 0, introEndSeconds: 600 }, duration)
    ).toMatchObject({ introStartSeconds: 0, introEndSeconds: 600 });
  });

  it.each([
    ['negative start', { creditsStartSeconds: -5, creditsEndSeconds: 3500 }],
    ['NaN end', { creditsStartSeconds: 3400, creditsEndSeconds: Number.NaN }],
    ['end before start', { creditsStartSeconds: 3500, creditsEndSeconds: 3400 }],
    ['start beyond duration', { creditsStartSeconds: 3700, creditsEndSeconds: 3800 }],
    ['end only', { creditsEndSeconds: 3500 }],
  ])('drops invalid external credits (%s) and keeps the chapter credits', (_label, credits) => {
    expect(mergeExternalSkip(chapter, credits, duration)).toEqual(chapter);
  });

  it('clamps ends to the duration when it is known', () => {
    expect(
      mergeExternalSkip(
        chapter,
        {
          introStartSeconds: 3550,
          introEndSeconds: 3700,
          creditsStartSeconds: 3500,
          creditsEndSeconds: 4000,
        },
        duration
      )
    ).toEqual({
      introStartSeconds: 3550,
      introEndSeconds: 3600,
      creditsStartSeconds: 3500,
      creditsEndSeconds: 3600,
    });
  });

  it('credits start-only sets only the start, dropping any chapter end', () => {
    expect(mergeExternalSkip(chapter, { creditsStartSeconds: 3500 }, duration)).toEqual({
      introStartSeconds: 10,
      introEndSeconds: 40,
      creditsStartSeconds: 3500,
    });
    expect(mergeExternalSkip({}, { creditsStartSeconds: 3500 }, duration)).toEqual({
      creditsStartSeconds: 3500,
    });
  });

  it('without a known duration nothing is clamped or dropped for exceeding it', () => {
    expect(
      mergeExternalSkip(
        {},
        {
          introStartSeconds: 0,
          introEndSeconds: 90,
          creditsStartSeconds: 5000,
          creditsEndSeconds: 99999,
        },
        0
      )
    ).toEqual({
      introStartSeconds: 0,
      introEndSeconds: 90,
      creditsStartSeconds: 5000,
      creditsEndSeconds: 99999,
    });
  });

  it('no external skip leaves the chapter fields untouched', () => {
    expect(mergeExternalSkip(chapter, undefined, duration)).toEqual(chapter);
  });

  const probed = (audioCodec = 'aac'): ProbeResult => ({
    format: { duration: '3600' },
    chapters: [
      { start_time: '10', tags: { title: 'Intro' } },
      { start_time: '40', tags: { title: 'Part1' } },
      { start_time: '3000', tags: { title: 'Credits' } },
      { start_time: '3300', tags: { title: 'Epilogue' } },
    ],
    streams: [
      { codec_type: 'video', codec_name: 'h264', extradata: '\n00000000: 0164 0028 ffe1 00ab' },
      { codec_type: 'audio', codec_name: audioCodec },
    ],
  });

  it('deliveryFromProbe applies external skip over chapters on the direct path', () => {
    expect(
      deliveryFromProbe(probed(), {
        externalSkip: {
          introStartSeconds: 5,
          introEndSeconds: 35,
          creditsStartSeconds: 3500,
          creditsEndSeconds: 9999,
        },
      })
    ).toMatchObject({
      mode: 'direct',
      introStartSeconds: 5,
      introEndSeconds: 35,
      creditsStartSeconds: 3500,
      creditsEndSeconds: 3600,
    });
  });

  it('deliveryFromProbe falls back per pair on the audio-transcode path', () => {
    expect(
      deliveryFromProbe(probed('ac3'), {
        externalSkip: { introStartSeconds: -1, introEndSeconds: 35, creditsStartSeconds: 3500 },
      })
    ).toMatchObject({
      mode: 'audio-transcode',
      introStartSeconds: 10,
      introEndSeconds: 40,
      creditsStartSeconds: 3500,
    });
  });
});

describe('stream stages', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('tells only the stages that last, then ready, then nothing more', () => {
    const told = jest.fn();
    const stages = stageReporter(told, 400);

    // FFmpeg's quick reads before the position: nothing worth telling
    stages.tell('downloading');
    jest.advanceTimersByTime(100);
    stages.tell('converting');
    jest.advanceTimersByTime(100);
    stages.tell('downloading');
    jest.advanceTimersByTime(400);
    expect(told.mock.calls).toEqual([['downloading']]);

    stages.tell('converting');
    jest.advanceTimersByTime(400);
    stages.tell('ready');
    stages.tell('downloading');
    jest.advanceTimersByTime(1000);
    expect(told.mock.calls).toEqual([['downloading'], ['converting'], ['ready']]);
  });

  it('tells ready even when no stage lasted, and nothing once stopped', () => {
    const told = jest.fn();
    const quick = stageReporter(told, 400);
    quick.tell('downloading');
    quick.tell('ready');
    jest.advanceTimersByTime(1000);
    expect(told.mock.calls).toEqual([['ready']]);

    const cancelled = stageReporter(told, 400);
    cancelled.tell('downloading');
    cancelled.stop();
    jest.advanceTimersByTime(1000);
    expect(told).toHaveBeenCalledTimes(1);
  });
});

describe('probeFresh for the watch-once gate', () => {
  const target = {
    source: { id: 9 },
    filePath: 'movie.mkv',
    matchKind: 'movie',
  } as PlaybackTarget;
  const fresh: ProbeResult = {
    format: { duration: '120' },
    streams: [{ codec_type: 'video', codec_name: 'h264' }],
  };
  const stale: ProbeResult = { streams: [{ codec_type: 'audio', codec_name: 'aac' }] };
  const internals = (service: AudioPlaybackService) =>
    service as unknown as {
      probes: Map<string, { expires: number; value: Promise<ProbeResult>; result?: ProbeResult }>;
      probe: (
        target: PlaybackTarget,
        speculative?: boolean,
        signal?: AbortSignal
      ) => Promise<ProbeResult>;
    };
  const store = (result: ProbeResult | null) => ({
    find: jest.fn(async () => (result ? JSON.stringify(result) : null)),
    save: jest.fn(async () => undefined),
  });

  it('reads the file again even when an in-memory probe is cached', async () => {
    const mediaProbes = store(stale);
    const service = new AudioPlaybackService({} as never, undefined, mediaProbes);
    const state = internals(service);
    state.probes.set('9:movie.mkv', {
      expires: Date.now() + 60_000,
      value: Promise.resolve(stale),
      result: stale,
    });
    const probe = jest.fn(async () => fresh);
    state.probe = probe;

    await expect(service.probeFresh(target)).resolves.toEqual(fresh);

    expect(probe).toHaveBeenCalledWith(target, true, undefined);
    expect(mediaProbes.find).not.toHaveBeenCalled();
    expect(mediaProbes.save).not.toHaveBeenCalled();
    expect(state.probes.get('9:movie.mkv')?.result).toBe(stale);
  });

  it('reads the file again even when a probe is stored from an earlier session', async () => {
    const mediaProbes = store(stale);
    const service = new AudioPlaybackService({} as never, undefined, mediaProbes);
    const probe = jest.fn(async () => fresh);
    internals(service).probe = probe;

    await expect(service.probeFresh(target)).resolves.toEqual(fresh);

    expect(probe).toHaveBeenCalled();
    expect(mediaProbes.find).not.toHaveBeenCalled();
    expect(mediaProbes.save).not.toHaveBeenCalled();
  });

  it('keeps reusing stored probes for ordinary playback', async () => {
    const mediaProbes = store(fresh);
    const service = new AudioPlaybackService({} as never, undefined, mediaProbes);
    const probe = jest.fn(async () => stale);
    internals(service).probe = probe;

    await expect(service.probeFile(target)).resolves.toEqual(fresh);

    expect(probe).not.toHaveBeenCalled();
  });

  it('reads an unprobed file once for callers asking at the same time', async () => {
    const service = new AudioPlaybackService({} as never, undefined, store(null));
    const probe = jest.fn(async () => fresh);
    internals(service).probe = probe;

    const both = await Promise.all([service.probeFile(target), service.probeFile(target)]);

    expect(both).toEqual([fresh, fresh]);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('probes that fail', () => {
  const target = { source: { id: 7 }, filePath: 'special.mkv' } as never;

  afterEach(() => jest.useRealTimers());

  it('are tried again in the background, and the listeners told once one succeeds', async () => {
    jest.useFakeTimers();
    const store = { find: jest.fn(async () => null), save: jest.fn(async () => undefined) };
    const service = new AudioPlaybackService({} as never, undefined, store);
    const probe = jest
      .fn()
      .mockRejectedValueOnce(new AudioPlaybackError('timed out'))
      .mockRejectedValueOnce(new AudioPlaybackError('timed out'))
      .mockResolvedValueOnce({ format: { duration: '60' }, streams: [] });
    Object.assign(service, { probe });
    const probed = jest.fn();
    service.onProbed(probed);

    await expect(service.probeFile(target)).rejects.toThrow('timed out');
    await jest.advanceTimersByTimeAsync(30_000);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(probed).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2 * 60_000);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(store.save).toHaveBeenCalledTimes(1);
    expect(probed).toHaveBeenCalledWith(target);
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    expect(probe).toHaveBeenCalledTimes(3);
    await service.close();
  });

  it('are given up after six attempts', async () => {
    jest.useFakeTimers();
    const service = new AudioPlaybackService({} as never);
    const probe = jest.fn().mockRejectedValue(new AudioPlaybackError('timed out'));
    Object.assign(service, { probe });
    await expect(service.probeFile(target)).rejects.toThrow('timed out');
    await jest.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(probe).toHaveBeenCalledTimes(6);
    await service.close();
  });

  it('another failure meanwhile does not hurry the retry', async () => {
    jest.useFakeTimers();
    const service = new AudioPlaybackService({} as never);
    const probe = jest.fn().mockRejectedValue(new AudioPlaybackError('timed out'));
    Object.assign(service, { probe });
    await expect(service.probeFile(target)).rejects.toThrow('timed out');
    await expect(service.probeFile(target)).rejects.toThrow('timed out');
    await jest.advanceTimersByTimeAsync(29_000);
    expect(probe).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(probe).toHaveBeenCalledTimes(3);
    await service.close();
  });
});
