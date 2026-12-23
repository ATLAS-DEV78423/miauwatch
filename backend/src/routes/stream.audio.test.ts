import { noRateLimit } from '@__test-utils__/routes';
import { ContractError } from '@miauwatch/contract';

import { ErrorWithStatus } from '@errors/error-with-status.error';
import { handleError } from '@middleware/error-handler.middleware';
import { SeekThumbnailError } from '@services/playback/seek-thumbnail.service';

import { createStreamRoutes } from './stream.routes';

const token = 'a'.repeat(43);
const setupTest = () => {
  const source = { source: { id: 9 }, filePath: 'movie.mkv', matchKind: 'movie' };
  const grant = {
    sourceId: 9,
    playableKind: 'movie',
    playableKey: 'm:123',
    expiresAt: new Date(Date.now() + 60_000),
  };
  const playbackSessionService = {
    prebufferTarget: jest.fn(),
    verify: jest.fn().mockResolvedValue(grant),
    reportStreamStage: jest.fn(),
    noteStreamRequested: jest.fn(),
    noteStreamFile: jest.fn(),
  };
  const streamService = {
    getSourceById: jest.fn(),
    resolvePlaybackTarget: jest.fn().mockResolvedValue({ target: source, movie: { id: 12 } }),
  };
  const mediaLoadClient = { streamFile: jest.fn(), readRemux: jest.fn() };
  const audioPlaybackService = {
    stream: jest
      .fn()
      .mockResolvedValue(new Response('fixture', { headers: { 'Content-Type': 'video/mp4' } })),
  };
  const tvRemuxService = { requestAhead: jest.fn() };
  const seekThumbnailService = {
    thumbnail: jest.fn().mockResolvedValue(new Uint8Array([0xff, 0xd8])),
  };
  const app = createStreamRoutes({
    seekThumbnailService,
    rateLimitGuard: noRateLimit,
    playbackSessionService,
    streamService,
    mediaLoadClient,
    audioPlaybackService,
    tvRemuxService,
  } as never).onError(handleError);
  return {
    seekThumbnailService,
    tvRemuxService,
    app,
    playbackSessionService,
    streamService,
    mediaLoadClient,
    audioPlaybackService,
    source,
    grant,
  };
};

it('observes nonempty media chunks on successful responses only and preserves range headers', async () => {
  const { app, mediaLoadClient, playbackSessionService } = setupTest();
  const delivered = jest.fn();
  playbackSessionService.noteStreamRequested.mockReturnValue(delivered);
  mediaLoadClient.streamFile.mockResolvedValueOnce(new Response('error', { status: 416 }));
  await (await app.request('/' + token)).text();
  expect(delivered).not.toHaveBeenCalled();
  mediaLoadClient.streamFile.mockResolvedValueOnce(
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array());
          c.enqueue(new Uint8Array([1, 2]));
          c.close();
        },
      }),
      { status: 206, headers: { 'content-range': 'bytes 0-1/12' } }
    )
  );
  const result = await app.request('/' + token);
  expect(result.status).toBe(206);
  expect(result.headers.get('content-range')).toBe('bytes 0-1/12');
  expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  expect(delivered).toHaveBeenCalledTimes(1);
});

it('keeps sending media when a diagnostics callback fails and ignores playlists', async () => {
  const { app, mediaLoadClient, playbackSessionService } = setupTest();
  const delivered = jest.fn(() => {
    throw new Error('recorder unavailable');
  });
  playbackSessionService.noteStreamRequested.mockReturnValue(delivered);
  mediaLoadClient.readRemux
    .mockResolvedValueOnce(new Response('playlist'))
    .mockResolvedValueOnce(new Response('media'));
  expect(await (await app.request('/' + token + '/remux/index.m3u8')).text()).toBe('playlist');
  expect(delivered).not.toHaveBeenCalled();
  expect(await (await app.request('/' + token + '/remux/seg00001.ts')).text()).toBe('media');
  expect(delivered).toHaveBeenCalledTimes(1);
  expect(await (await app.request('/' + token + '/audio')).text()).toBe('fixture');
  expect(delivered).toHaveBeenCalledTimes(2);
});

describe('TV prebuffer', () => {
  it('reads the verified file speculatively until a playback grant takes over', async () => {
    const { app, mediaLoadClient, playbackSessionService, source, grant } = setupTest();
    playbackSessionService.prebufferTarget.mockReturnValueOnce({
      ...grant,
      filePath: source.filePath,
    });
    mediaLoadClient.streamFile.mockImplementation(
      async () => new Response('data', { status: 206 })
    );
    const headers = { range: 'bytes=0-3' };
    expect((await app.request('/' + token, { headers })).status).toBe(206);
    expect(mediaLoadClient.streamFile).toHaveBeenLastCalledWith(source, headers.range, true);
    expect(playbackSessionService.noteStreamRequested).not.toHaveBeenCalled();
    expect((await app.request('/' + token, { headers })).status).toBe(206);
    expect(mediaLoadClient.streamFile).toHaveBeenLastCalledWith(source, headers.range);
    expect(playbackSessionService.noteStreamRequested).toHaveBeenCalledWith(token);
  });
  it('rejects a changed file before reading any bytes', async () => {
    const { app, mediaLoadClient, playbackSessionService, grant } = setupTest();
    playbackSessionService.prebufferTarget.mockReturnValue({ ...grant, filePath: 'different.mkv' });
    expect((await app.request('/' + token)).status).toBe(403);
    expect(mediaLoadClient.streamFile).not.toHaveBeenCalled();
  });
});

describe('direct streaming errors', () => {
  it.each([
    ['source_file_unavailable', 404],
    ['local_media_unavailable', 410],
  ])('returns the playback status for %s', async (code, status) => {
    const { app, mediaLoadClient } = setupTest();
    mediaLoadClient.streamFile.mockRejectedValue(new ErrorWithStatus('Unavailable', code));

    const response = await app.request(`/${token}`);

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: 'Unavailable' });
  });

  it('refuses a key that is not an active playback grant', async () => {
    const { app, playbackSessionService, streamService, mediaLoadClient } = setupTest();
    playbackSessionService.verify.mockResolvedValue(null);

    const response = await app.request(`/${token}`);

    expect(response.status).toBe(401);
    expect(streamService.resolvePlaybackTarget).not.toHaveBeenCalled();
    expect(mediaLoadClient.streamFile).not.toHaveBeenCalled();
  });
});

describe('audio streaming authorization', () => {
  it('converts only the pinned source and forwards the seek and expiration', async () => {
    const { app, audioPlaybackService, source, grant } = setupTest();
    const response = await app.request(`/${token}/audio?start=45&audioTrack=1`);
    expect(response.status).toBe(200);
    expect(audioPlaybackService.stream).toHaveBeenCalledWith(
      source,
      token,
      45,
      grant.expiresAt,
      expect.any(AbortSignal),
      1,
      false,
      false,
      expect.any(Function)
    );
  });

  it('marks the session watched before its file is resolved', async () => {
    const { app, playbackSessionService, streamService } = setupTest();
    // Recorded here and asserted after the request: a throw inside would become a 500 response.
    let markedFirst = false;
    streamService.resolvePlaybackTarget.mockImplementation(async () => {
      markedFirst = playbackSessionService.noteStreamRequested.mock.calls.some(
        ([key]: unknown[]) => key === token
      );
      return { target: { source: { id: 9 }, filePath: 'movie.mkv', matchKind: 'movie' } };
    });
    expect((await app.request(`/${token}/audio?start=45`)).status).toBe(200);
    expect(streamService.resolvePlaybackTarget).toHaveBeenCalled();
    expect(markedFirst).toBe(true);
  });

  it("reports the stream's stages to the playback it serves", async () => {
    const { app, audioPlaybackService, playbackSessionService } = setupTest();
    await app.request(`/${token}/audio?start=45`);
    const onStage = audioPlaybackService.stream.mock.calls[0][8] as (stage: string) => void;
    onStage('downloading');
    expect(playbackSessionService.reportStreamStage).toHaveBeenCalledWith(token, 'downloading');
  });

  it('forwards explicit video conversion for the pinned source', async () => {
    const { app, audioPlaybackService, source, grant } = setupTest();
    expect((await app.request(`/${token}/audio?transcodeVideo=true`)).status).toBe(200);
    expect(audioPlaybackService.stream).toHaveBeenCalledWith(
      source,
      token,
      0,
      grant.expiresAt,
      expect.any(AbortSignal),
      undefined,
      false,
      true,
      expect.any(Function)
    );
  });

  it('rejects expired grants before opening the source', async () => {
    const { app, playbackSessionService, audioPlaybackService, streamService } = setupTest();
    playbackSessionService.verify.mockResolvedValue(null);
    expect((await app.request(`/${token}/audio`)).status).toBe(401);
    expect(streamService.resolvePlaybackTarget).not.toHaveBeenCalled();
    expect(audioPlaybackService.stream).not.toHaveBeenCalled();
  });

  it('rejects a source whose movie no longer matches the grant', async () => {
    const { app, streamService, audioPlaybackService } = setupTest();
    streamService.resolvePlaybackTarget.mockResolvedValue(null);
    expect((await app.request(`/${token}/audio`)).status).toBe(403);
    expect(audioPlaybackService.stream).not.toHaveBeenCalled();
  });

  it.each(['-1', 'NaN', 'Infinity', '1.5'])('rejects invalid audio track %s', async audioTrack => {
    const { app, audioPlaybackService } = setupTest();
    expect((await app.request(`/${token}/audio?audioTrack=${audioTrack}`)).status).toBe(400);
    expect(audioPlaybackService.stream).not.toHaveBeenCalled();
  });

  it.each(['-1', 'NaN', 'Infinity'])('rejects invalid seek %s', async start => {
    const { app, audioPlaybackService } = setupTest();
    expect((await app.request(`/${token}/audio?start=${start}`)).status).toBe(400);
    expect(audioPlaybackService.stream).not.toHaveBeenCalled();
  });
});

describe('TV remux files', () => {
  it('reads a file of the pinned source remux with the viewer Range', async () => {
    const { app, mediaLoadClient, source } = setupTest();
    mediaLoadClient.readRemux.mockResolvedValue(new Response('#EXTM3U'));
    const response = await app.request(`/${token}/remux/index.m3u8`, {
      headers: { range: 'bytes=0-' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('#EXTM3U');
    expect(mediaLoadClient.readRemux).toHaveBeenCalledWith(
      source,
      'index.m3u8',
      'bytes=0-',
      expect.any(Number)
    );
  });

  it('serves a carried sidecar by its allocated name as WebVTT', async () => {
    const { app, mediaLoadClient, source } = setupTest();
    // Index 4: allocated past the embedded tracks, over a gap the remux never wrote.
    const vtt = 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n';
    mediaLoadClient.readRemux.mockResolvedValue(
      new Response(vtt, { headers: { 'Content-Type': 'text/vtt; charset=utf-8' } })
    );
    const response = await app.request(`/${token}/remux/s4.vtt`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/vtt; charset=utf-8');
    expect(await response.text()).toBe(vtt);
    expect(mediaLoadClient.readRemux).toHaveBeenCalledWith(
      source,
      's4.vtt',
      undefined,
      expect.any(Number)
    );
  });

  it('starts the playlist a playback opens at its start, and serves later reloads whole', async () => {
    const { app, mediaLoadClient } = setupTest();
    const playlist = [
      '#EXTM3U',
      ...Array.from({ length: 20 }, (_, index) => [
        '#EXTINF:6.000000,',
        `seg${String(index).padStart(5, '0')}.ts`,
      ]).flat(),
      '',
    ].join('\n');
    mediaLoadClient.readRemux.mockImplementation(async () => new Response(playlist));
    const lastSegment = async () =>
      (await (await app.request(`/${token}/remux/index.m3u8?start=31`)).text())
        .trimEnd()
        .split('\n')
        .at(-1);
    expect(await lastSegment()).toBe('seg00007.ts');
    // AVPlay reads the playlist twice as it opens, and starts from the second.
    expect(await lastSegment()).toBe('seg00007.ts');
    mediaLoadClient.readRemux.mockImplementationOnce(async () => new Response('segment'));
    await app.request(`/${token}/remux/seg00005.ts`);
    expect(await lastSegment()).toBe('seg00019.ts');
  });

  it('sends a shortened playlist with its own length', async () => {
    const { app, mediaLoadClient } = setupTest();
    const playlist = [
      '#EXTM3U',
      ...Array.from({ length: 20 }, (_, index) => [
        '#EXTINF:6.000000,',
        `seg${String(index).padStart(5, '0')}.ts`,
      ]).flat(),
      '',
    ].join('\n');
    mediaLoadClient.readRemux.mockResolvedValue(
      new Response(playlist, {
        headers: {
          'content-type': 'application/vnd.apple.mpegurl',
          'content-length': String(playlist.length),
        },
      })
    );
    const response = await app.request(`/${token}/remux/index.m3u8?start=31`);
    const body = await response.text();
    expect(body.length).toBeLessThan(playlist.length);
    const length = response.headers.get('content-length');
    expect(length === null || Number(length) === new TextEncoder().encode(body).length).toBe(true);
    expect(response.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
  });

  it('reads a playlist it shortens whole, whatever range was asked for', async () => {
    const { app, mediaLoadClient, source } = setupTest();
    mediaLoadClient.readRemux.mockResolvedValue(new Response('#EXTM3U\n'));
    await app.request(`/${token}/remux/index.m3u8?start=31`, {
      headers: { range: 'bytes=10-20' },
    });
    expect(mediaLoadClient.readRemux).toHaveBeenCalledWith(
      source,
      'index.m3u8',
      undefined,
      expect.any(Number)
    );
  });

  it('answers 404 for a file the remux does not have', async () => {
    const { app, mediaLoadClient } = setupTest();
    mediaLoadClient.readRemux.mockRejectedValue(
      new ContractError('remux_not_found', 'The remux has no such file')
    );
    expect((await app.request(`/${token}/remux/seg00009.ts`)).status).toBe(404);
  });

  it.each(['..%2Fsecret', 'index.m3u', 'seg1.ts', 'seg00001.m4s', 'init.mp4', 's1.srt'])(
    'refuses a name that is not a remux file: %s',
    async name => {
      const { app, mediaLoadClient } = setupTest();
      expect((await app.request(`/${token}/remux/${name}`)).status).toBe(400);
      expect(mediaLoadClient.readRemux).not.toHaveBeenCalled();
    }
  );

  it('rejects expired grants', async () => {
    const { app, playbackSessionService, mediaLoadClient } = setupTest();
    playbackSessionService.verify.mockResolvedValue(null);
    expect((await app.request(`/${token}/remux/index.m3u8`)).status).toBe(401);
    expect(mediaLoadClient.readRemux).not.toHaveBeenCalled();
  });
});

describe('seek thumbnails', () => {
  it('serves a JPEG of the pinned source at the asked moment', async () => {
    const { app, seekThumbnailService, source } = setupTest();
    const response = await app.request(`/${token}/thumbnail?t=125.5`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8]));
    expect(seekThumbnailService.thumbnail).toHaveBeenCalledWith(
      source,
      125.5,
      expect.any(AbortSignal)
    );
  });

  it('refuses a key that is not an active playback grant', async () => {
    const { app, playbackSessionService, seekThumbnailService } = setupTest();
    playbackSessionService.verify.mockResolvedValue(null);
    expect((await app.request(`/${token}/thumbnail?t=10`)).status).toBe(401);
    expect(seekThumbnailService.thumbnail).not.toHaveBeenCalled();
  });

  it("answers with the thumbnailer's own status when there is no frame", async () => {
    const { app, seekThumbnailService } = setupTest();
    seekThumbnailService.thumbnail.mockRejectedValue(new SeekThumbnailError('No frame', 404));
    expect((await app.request(`/${token}/thumbnail?t=99999`)).status).toBe(404);
  });
});
