import { zValidator } from '@hono/zod-validator';
import { ContractError } from '@miauwatch/contract';
import { Hono } from 'hono';
import { z } from 'zod';

import { ErrorWithStatus } from '@errors/error-with-status.error';
import { HttpError } from '@errors/http.error';
import { AudioPlaybackError } from '@services/playback/audio-playback.service';
import { SeekThumbnailError } from '@services/playback/seek-thumbnail.service';
import { OpenedPlaylists, playlistStartingAt } from '@services/playback/tv-remux.service';

import type { RouteDeps } from './common.types';

function observeMedia(response: Response, delivered?: () => void): Response {
  if (!delivered || !response.ok || !response.body) return response;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        if (!chunk.byteLength || !delivered) return;
        try {
          delivered();
        } catch {
          // A failed observation must never interrupt the stream.
          delivered = undefined;
        }
      },
    })
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export const createStreamRoutes = ({
  rateLimitGuard,
  audioPlaybackService,
  mediaLoadClient,
  playbackSessionService,
  seekThumbnailService,
  streamService,
}: RouteDeps) => {
  const openedPlaylists = new OpenedPlaylists();
  /** A fake source surfaces as `source_file_unavailable`; `null` lets the route answer 404. */
  const resolveTarget = async (
    token: string,
    grant: Parameters<typeof streamService.resolvePlaybackTarget>[0]
  ): Promise<{
    resolved?: Awaited<ReturnType<typeof streamService.resolvePlaybackTarget>>;
    unavailable?: string;
  }> => {
    try {
      const resolved = await streamService.resolvePlaybackTarget(grant);
      if (resolved) playbackSessionService.noteStreamFile(token, resolved.target.filePath);
      return { resolved };
    } catch (error) {
      if (error instanceof ErrorWithStatus && error.status === 'source_file_unavailable')
        return { unavailable: error.message };
      throw error;
    }
  };

  return new Hono()
    .get(
      '/:token/remux/:name',
      // AVPlay reads the playlist again every segment, and segments quickly while it buffers.
      rateLimitGuard(600),
      zValidator(
        'param',
        z.object({
          token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
          name: z.string().regex(/^(?:index\.m3u8|seg\d{5}\.ts|s\d{1,3}\.(?:vtt|mkv|sup))$/),
        })
      ),
      zValidator('query', z.object({ start: z.coerce.number().finite().min(0).optional() })),
      async c => {
        const { token, name } = c.req.valid('param');
        const { start } = c.req.valid('query');
        const grant = await playbackSessionService.verify(token);
        if (!grant) throw new HttpError(401, 'Invalid or expired streaming key');
        const delivered = playbackSessionService.noteStreamRequested(token);
        const { resolved, unavailable } = await resolveTarget(token, grant);
        if (unavailable) throw new HttpError(404, unavailable);
        if (!resolved) throw new HttpError(403, 'Playback grant does not match source');
        if (name.endsWith('.ts')) openedPlaylists.segmentRequested(token);
        // A playback opening its playlist starts where the viewer is; once playing, it is whole.
        const cutting = name === 'index.m3u8' && start !== undefined && openedPlaylists.cut(token);
        try {
          // A playlist being shortened is read whole: a range of it would be cut as if complete.
          const response = await mediaLoadClient.readRemux(
            resolved.target,
            name,
            cutting ? undefined : c.req.header('range'),
            grant.expiresAt.getTime()
          );
          if (name.endsWith('.ts')) return observeMedia(response, delivered);
          if (!cutting || start === undefined) return response;
          // A shorter body: its length and range are recomputed, not the upstream ones.
          const headers = new Headers(response.headers);
          for (const name of ['content-length', 'content-range', 'content-encoding', 'etag'])
            headers.delete(name);
          return new Response(playlistStartingAt(await response.text(), start), {
            status: response.status === 206 ? 200 : response.status,
            headers,
          });
        } catch (error) {
          if (error instanceof ContractError && error.code === 'remux_not_found')
            throw new HttpError(404, 'This file has no TV version');
          throw error;
        }
      }
    )
    .get(
      '/:token/audio',
      rateLimitGuard(60),
      zValidator('param', z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })),
      zValidator(
        'query',
        z.object({
          start: z.coerce.number().finite().min(0).default(0),
          audioTrack: z.coerce.number().int().min(0).optional(),
          audioCopy: z.enum(['true', 'false']).optional(),
          transcodeVideo: z.enum(['true', 'false']).optional(),
        })
      ),
      async c => {
        const { token } = c.req.valid('param');
        const grant = await playbackSessionService.verify(token);
        if (!grant) throw new HttpError(401, 'Invalid or expired streaming key');
        const delivered = playbackSessionService.noteStreamRequested(token);
        const { resolved, unavailable } = await resolveTarget(token, grant);
        if (unavailable) throw new HttpError(404, unavailable);
        if (!resolved) {
          throw new HttpError(403, 'Playback grant does not match source');
        }
        try {
          return observeMedia(
            await audioPlaybackService.stream(
              resolved.target,
              token,
              c.req.valid('query').start,
              grant.expiresAt,
              c.req.raw.signal,
              c.req.valid('query').audioTrack,
              c.req.valid('query').audioCopy === 'true',
              c.req.valid('query').transcodeVideo === 'true',
              stage => playbackSessionService.reportStreamStage(token, stage)
            ),
            delivered
          );
        } catch (error) {
          if (error instanceof AudioPlaybackError) throw new HttpError(error.status, error.message);
          throw new HttpError(503, 'Audio conversion could not start. Retry playback.', {
            cause: error,
          });
        }
      }
    )
    .get(
      '/:token/thumbnail',
      // Scrubbing asks for a frame each time it stops; the player waits a moment between them.
      rateLimitGuard(600),
      zValidator('param', z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })),
      zValidator('query', z.object({ t: z.coerce.number().finite().min(0) })),
      async c => {
        const { token } = c.req.valid('param');
        const grant = await playbackSessionService.verify(token);
        if (!grant) throw new HttpError(401, 'Invalid or expired streaming key');
        playbackSessionService.noteStreamRequested(token);
        const { resolved, unavailable } = await resolveTarget(token, grant);
        if (unavailable) throw new HttpError(404, unavailable);
        if (!resolved) throw new HttpError(403, 'Playback grant does not match source');
        try {
          const image = await seekThumbnailService.thumbnail(
            resolved.target,
            c.req.valid('query').t,
            c.req.raw.signal
          );
          return c.body(new Uint8Array(image), 200, {
            'Content-Type': 'image/jpeg',
            // The key is the grant's own: the frame is the viewer's while the session lasts
            'Cache-Control': 'private, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          });
        } catch (error) {
          if (error instanceof SeekThumbnailError) throw new HttpError(error.status, error.message);
          throw error;
        }
      }
    )
    .get(
      '/:token',
      rateLimitGuard(60), // 60 requests per minute for streaming (allows seeking, pausing)
      zValidator(
        'param',
        z.object({
          token: z.string().min(10, 'Invalid key format'),
        })
      ),
      async c => {
        try {
          const { token } = c.req.valid('param');

          // Playback grants are pinned to the exact source the preparation pipeline selected;
          // they never fall back to source ranking.
          const buffer = playbackSessionService.prebufferTarget(token);
          if (buffer) {
            const resolved = await streamService.resolvePlaybackTarget(buffer);
            if (!resolved || resolved.target.filePath !== buffer.filePath)
              throw new HttpError(403, 'Prebuffer file no longer matches');
            return await mediaLoadClient.streamFile(resolved.target, c.req.header('range'), true);
          }
          const playbackGrant = await playbackSessionService.verify(token);
          if (!playbackGrant) throw new HttpError(401, 'Invalid or expired streaming key');
          const delivered = playbackSessionService.noteStreamRequested(token);
          const resolved = await streamService.resolvePlaybackTarget(playbackGrant);
          if (!resolved) {
            throw new HttpError(403, 'Playback grant does not match source');
          }
          playbackSessionService.noteStreamFile(token, resolved.target.filePath);
          return observeMedia(
            await mediaLoadClient.streamFile(resolved.target, c.req.header('range')),
            delivered
          );
        } catch (error: unknown) {
          if (error instanceof ErrorWithStatus) {
            if (error.status === 'source_file_unavailable') {
              // A fake source: the player moves on to the next one.
              throw new HttpError(404, error.message);
            }
            if (error.status === 'local_media_unavailable') {
              throw new HttpError(410, error.message);
            }
          }
          // The global error handler logs it and maps service errors (timeouts, ...) to a status.
          throw error;
        }
      }
    );
};
