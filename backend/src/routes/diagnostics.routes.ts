import { zValidator } from '@hono/zod-validator';
import { isContractError } from '@miauwatch/contract';
import { Hono } from 'hono';
import { z } from 'zod';

import { UserRole } from '@entities/user.entity';
import { HttpError } from '@errors/http.error';
import { authGuard } from '@middleware/auth.middleware';
import { handleError } from '@middleware/error-handler.middleware';

import type { RouteDeps } from './common.types';

const listQuerySchema = z.object({
  kind: z.enum(['next_episode', 'play', 'preload', 'watchlist']).optional(),
  status: z
    .enum(['abandoned', 'failed', 'playing', 'proven', 'ready', 'running', 'skipped'])
    .optional(),
  userId: z.string().uuid().optional(),
  playable: z
    .string()
    .regex(/^(m:\d+|e:\d+:\d+:\d+|s:\d+)$/)
    .optional(),
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const idSchema = z.object({ id: z.string().uuid() });

const statsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
});

const chartQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(30).default(1),
});

const searchesQuerySchema = chartQuerySchema.extend({
  providerId: z.string().min(1).max(400).optional(),
});

const sourceParamSchema = z.object({
  sourceId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().positive().safe()),
});

const sourceQuerySchema = z.object({
  hours: z.coerce.number().int().min(1).max(24).default(6),
});

/**
 * Source journeys and the services' history charts, for administrators investigating how sources
 * are found and played.
 */
export const createDiagnosticsRoutes = (
  deps: Pick<RouteDeps, 'diagnosticsChartsService' | 'rateLimitGuard' | 'sourceJourneyService'>
) => {
  const { rateLimitGuard } = deps;
  const charts = deps.diagnosticsChartsService;
  return new Hono()
    .onError((error, c) => {
      // A service older than the history it would need, or not reachable now
      if (isContractError(error, 'unsupported'))
        return handleError(new HttpError(503, 'The service does not record this yet'), c);
      if (isContractError(error, 'unavailable'))
        return handleError(new HttpError(503, 'The service is unavailable'), c);
      throw error;
    })
    .get(
      '/charts/transfers',
      rateLimitGuard(30),
      authGuard(UserRole.ADMIN),
      zValidator('query', chartQuerySchema),
      async c => c.json(await charts.transfers(c.req.valid('query').days))
    )
    .get(
      '/charts/vpn',
      rateLimitGuard(30),
      authGuard(UserRole.ADMIN),
      zValidator('query', chartQuerySchema),
      async c => c.json(await charts.vpn(c.req.valid('query').days))
    )
    .get(
      '/charts/searches',
      rateLimitGuard(30),
      authGuard(UserRole.ADMIN),
      zValidator('query', searchesQuerySchema),
      async c => {
        const { days, providerId } = c.req.valid('query');
        return c.json(await charts.providerSearches(days, providerId));
      }
    )
    .get(
      '/charts/sources/:sourceId',
      rateLimitGuard(30),
      authGuard(UserRole.ADMIN),
      zValidator('param', sourceParamSchema),
      zValidator('query', sourceQuerySchema),
      async c =>
        c.json(
          await charts.sourceTransfer(c.req.valid('param').sourceId, c.req.valid('query').hours)
        )
    )
    .get(
      '/journeys',
      rateLimitGuard(30),
      authGuard(UserRole.ADMIN),
      zValidator('query', listQuerySchema),
      async c => {
        const { limit, before, ...filter } = c.req.valid('query');
        return c.json(
          await deps.sourceJourneyService.list(
            { ...filter, ...(before ? { before: new Date(before) } : {}) },
            limit
          )
        );
      }
    )
    .get(
      '/journeys/:id',
      rateLimitGuard(30),
      authGuard(UserRole.ADMIN),
      zValidator('param', idSchema),
      async c => {
        const detail = await deps.sourceJourneyService.get(c.req.valid('param').id);
        if (!detail) throw new HttpError(404, 'Journey not found');
        return c.json(detail);
      }
    )
    .get(
      '/summary',
      rateLimitGuard(10),
      authGuard(UserRole.ADMIN),
      zValidator('query', statsQuerySchema),
      async c => {
        const { days } = c.req.valid('query');
        return c.json(
          await deps.sourceJourneyService.stats(new Date(Date.now() - days * 24 * 60 * 60 * 1000))
        );
      }
    );
};
