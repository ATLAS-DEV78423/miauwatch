import { noRateLimit } from '@__test-utils__/routes';
import { ContractError } from '@miauwatch/contract';
import { Hono } from 'hono';

import { UserRole } from '@entities/user.entity';
import { handleError } from '@middleware/error-handler.middleware';
import type { DiagnosticsChartsService } from '@services/diagnostics/diagnostics-charts.service';
import type { SourceJourneyService } from '@services/diagnostics/source-journey.service';

import { createDiagnosticsRoutes } from './diagnostics.routes';

const setupTest = (role: UserRole | null = UserRole.ADMIN) => {
  const charts = {
    transfers: jest.fn().mockResolvedValue({ from: 0, bucketMs: 1, points: [] }),
    vpn: jest.fn().mockResolvedValue({ inUse: false, uptimePercent: null, points: [] }),
    providerSearches: jest.fn().mockResolvedValue({ providers: [], points: [] }),
    sourceTransfer: jest.fn().mockResolvedValue({ sourceId: 7, points: [] }),
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (role)
      c.set('sessionInfo', {
        sessionId: 'session-1',
        user: { id: 'user-1', email: 'admin@example.com', role },
      });
    await next();
  });
  app.onError(handleError);
  app.route(
    '/diagnostics',
    createDiagnosticsRoutes({
      rateLimitGuard: noRateLimit,
      sourceJourneyService: {} as SourceJourneyService,
      diagnosticsChartsService: charts as unknown as DiagnosticsChartsService,
    })
  );
  return { app, charts };
};

describe('diagnostics chart routes', () => {
  it('are for administrators only', async () => {
    for (const path of [
      '/diagnostics/charts/transfers',
      '/diagnostics/charts/vpn',
      '/diagnostics/charts/searches',
      '/diagnostics/charts/sources/7',
    ]) {
      expect((await setupTest(null).app.request(path)).status).toBe(401);
      expect((await setupTest(UserRole.USER).app.request(path)).status).toBe(403);
    }
  });

  it('chart a period of days, one day by default', async () => {
    const { app, charts } = setupTest();
    expect((await app.request('/diagnostics/charts/transfers')).status).toBe(200);
    expect(charts.transfers).toHaveBeenCalledWith(1);
    expect((await app.request('/diagnostics/charts/vpn?days=7')).status).toBe(200);
    expect(charts.vpn).toHaveBeenCalledWith(7);
    expect((await app.request('/diagnostics/charts/transfers?days=31')).status).toBe(400);
  });

  it('chart every provider’s searches, or one provider’s', async () => {
    const { app, charts } = setupTest();
    await app.request('/diagnostics/charts/searches?days=30');
    expect(charts.providerSearches).toHaveBeenCalledWith(30, undefined);
    await app.request('/diagnostics/charts/searches?providerId=test-yts');
    expect(charts.providerSearches).toHaveBeenLastCalledWith(1, 'test-yts');
  });

  it('chart one source over up to a day of hours', async () => {
    const { app, charts } = setupTest();
    const response = await app.request('/diagnostics/charts/sources/7?hours=24');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sourceId: 7, points: [] });
    expect(charts.sourceTransfer).toHaveBeenCalledWith(7, 24);
    expect((await app.request('/diagnostics/charts/sources/0')).status).toBe(400);
    expect((await app.request('/diagnostics/charts/sources/7?hours=25')).status).toBe(400);
  });

  it('answer 503 when a service is too old to record the history, or unreachable', async () => {
    const { app, charts } = setupTest();
    charts.vpn.mockRejectedValue(new ContractError('unsupported', 'needs 1.5'));
    expect((await app.request('/diagnostics/charts/vpn')).status).toBe(503);
    charts.transfers.mockRejectedValue(new ContractError('unavailable', 'not connected'));
    expect((await app.request('/diagnostics/charts/transfers')).status).toBe(503);
  });
});
