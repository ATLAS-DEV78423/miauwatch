import type { SourceJourneyEvent } from '@entities/source-journey.entity';
import type { SourceJourneyStats } from '@repositories/source-journey.repository';

import { providerContribution, providerFacts } from './provider-contribution';

const percentiles = (values: number[]) => ({
  count: values.length,
  p50: values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : null,
  p90: null,
});

const step = (
  journeyId: string,
  seq: number,
  type: string,
  data: unknown,
  sourceId: number | null = null
): SourceJourneyEvent => ({
  journeyId,
  seq,
  type,
  status: null,
  reason: null,
  sourceId,
  startedAt: new Date(),
  endedAt: null,
  data: JSON.stringify(data),
});

const play = (id: string, overrides: Partial<SourceJourneyStats> = {}) =>
  ({
    id,
    kind: 'play',
    sessions: 1,
    finalSourceId: 7,
    provenAt: new Date(),
    ...overrides,
  }) as SourceJourneyStats;

describe('providerContribution', () => {
  it("credits each provider's searches, picks and how its sources played", () => {
    const steps = [
      step('j1', 1, 'search', {
        providers: { yts: { candidates: 3, firstMs: 400 }, tpb: { candidates: 1, firstMs: 900 } },
        providersSearched: ['yts', 'tpb'],
        providersFailed: ['eztv'],
        providersSkipped: [],
        providerTimings: {
          yts: { outcome: 'searched', durationMs: 600 },
          tpb: { outcome: 'searched', durationMs: 1_200 },
          eztv: { outcome: 'failed' },
          nyaa: { outcome: 'not_needed' },
        },
      }),
      step(
        'j1',
        2,
        'selection',
        {
          candidates: [
            { id: 7, provider: 'yts' },
            { id: 8, provider: 'tpb' },
          ],
        },
        7
      ),
      step('j1', 3, 'failover', {}, 7),
      step('j1', 4, 'selection', { candidates: [{ id: 8, provider: 'tpb' }] }, 8),
      step('j2', 1, 'selection', { candidates: [{ id: 7, provider: 'yts' }] }, 7),
    ];
    const journeys = [play('j1', { finalSourceId: 8 }), play('j2', { provenAt: null })];
    const result = providerContribution(
      journeys.map(row => ({
        ...row,
        providerFacts: providerFacts(
          row,
          steps.filter(step => step.journeyId === row.id),
          new Set([8])
        ),
      })),
      percentiles
    );
    const by = Object.fromEntries(result.map(entry => [entry.provider, entry]));

    expect(result.map(entry => entry.provider)).toEqual(['yts', 'tpb', 'eztv', 'nyaa']);
    expect(by.yts).toMatchObject({
      searches: 1,
      searched: 1,
      answered: 1,
      releases: 3,
      picked: 2,
      played: 1,
      proven: 0,
      failedOver: 1,
    });
    expect(by.yts!.durationMs.p50).toBe(600);
    expect(by.yts!.firstReleaseMs.p50).toBe(400);
    expect(by.tpb).toMatchObject({ picked: 1, played: 1, proven: 1, failedOver: 0 });
    expect(by.eztv).toMatchObject({ searches: 1, failed: 1, answered: 0 });
    expect(by.nyaa).toMatchObject({ searches: 0, notNeeded: 1 });
  });

  it('counts searches from a sources service without per-provider timing', () => {
    const row = play('j1');
    row.providerFacts = providerFacts(
      row,
      [
        step('j1', 1, 'search', {
          providers: {},
          providersSearched: [],
          providersFailed: [],
          providersSkipped: ['yts'],
        }),
      ],
      new Set()
    );
    const [entry] = providerContribution([row], percentiles);
    expect(entry).toMatchObject({ provider: 'yts', searches: 1, skipped: 1 });
    expect(entry!.durationMs.count).toBe(0);
  });
});
