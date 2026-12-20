import type { SourceJourney, SourceJourneyEvent } from '@entities/source-journey.entity';
import type { PreparationCandidate } from '@repositories/source-journey.repository';

import { recordSearch } from './search-journey';
import { currentJourney, SourceJourneyRecorder, withJourney } from './source-journey.recorder';

const movie = { kind: 'movie', mediaId: 603 } as const;

function setup() {
  const journeys = new Map<string, SourceJourney>();
  const events = new Map<string, SourceJourneyEvent>();
  const save = jest.fn(async (rows: SourceJourney[], steps: SourceJourneyEvent[]) => {
    for (const row of rows) journeys.set(row.id, row);
    for (const step of steps) events.set(`${step.journeyId}:${step.seq}`, step);
  });
  const latestPreparations = jest.fn(
    async (): Promise<PreparationCandidate[]> => [] as PreparationCandidate[]
  );
  const recorder = new SourceJourneyRecorder({ save, latestPreparations });
  const stepsOf = (id: string) =>
    [...events.values()].filter(step => step.journeyId === id).sort((a, b) => a.seq - b.seq);
  return { recorder, journeys, stepsOf, save, latestPreparations };
}

describe('SourceJourneyRecorder', () => {
  afterEach(() => jest.useRealTimers());

  it('records a Watch from its steps to a proven source', async () => {
    const { recorder, journeys, stepsOf } = setup();
    const journey = recorder.beginPlay('user-1', movie)!;
    const lookup = journey.span('lookup', { status: 'running' });
    lookup.end({ status: 'complete', reason: 'search_finished', data: { returned: 4 } });
    journey.event('selection', { reason: 'rank', sourceId: 7 });
    journey.activated(7);
    journey.sessionCreated('playback-1', 7);
    journey.proven(7);
    await recorder.flush();

    const row = journeys.get(journey.id)!;
    expect(row).toMatchObject({
      kind: 'play',
      playable: 'm:603',
      userId: 'user-1',
      status: 'proven',
      sessions: 1,
      sourcesActivated: 1,
      finalSourceId: 7,
    });
    expect(row.sessionAt).toBeInstanceOf(Date);
    expect(stepsOf(journey.id).map(step => [step.type, step.reason])).toEqual([
      ['lookup', 'search_finished'],
      ['selection', 'rank'],
    ]);
    expect(JSON.parse(stepsOf(journey.id)[0]!.data!)).toEqual({ returned: 4 });
    expect(stepsOf(journey.id)[0]!.endedAt).toBeInstanceOf(Date);
  });

  it("continues the viewer's journey when the session is recreated on another source", () => {
    const { recorder } = setup();
    const first = recorder.beginPlay('user-1', movie)!;
    first.sessionCreated('playback-1', 7);
    first.sessionEnded('playback-1');
    expect(recorder.beginPlay('user-1', movie)!.id).not.toBe(first.id);
    expect(recorder.beginPlay('user-2', movie, 'playback-1')!.id).not.toBe(first.id);
    expect(recorder.beginPlay('user-1', movie, 'playback-1', 'other-session')!.id).not.toBe(
      first.id
    );
    const second = recorder.beginPlay('user-1', movie, 'playback-1')!;
    second.sessionCreated('playback-2', 9);

    expect(second.id).toBe(first.id);
    expect(recorder.beginPlay('user-2', movie)!.id).not.toBe(first.id);
    expect(recorder.forPlayback('playback-2')?.id).toBe(first.id);
  });

  it('keeps journey success without crediting a replacement source or letting a late proof change the final source', async () => {
    const { recorder, journeys } = setup();
    const first = recorder.beginPlay('user', movie)!;
    first.sessionCreated('a', 1);
    first.proven(1);
    first.sessionEnded('a');
    const next = recorder.beginPlay('user', movie, 'a')!;
    next.event('selection', { sourceId: 2, data: { pickedProvider: 'second', candidates: [] } });
    next.sessionCreated('b', 2);
    first.proven(1);
    await recorder.flush();
    expect(journeys.get(first.id)).toMatchObject({
      status: 'proven',
      finalSourceId: 2,
      providerFacts: [{ provider: 'second', played: 1, proven: 0 }],
    });
    next.proven(2);
    await recorder.flush();
    expect(journeys.get(first.id)?.providerFacts?.[0]?.proven).toBe(1);
    await recorder.close();
  });

  it('ends a journey that made no session as failed, and starts afresh after it', async () => {
    const { recorder, journeys } = setup();
    const journey = recorder.beginPlay('user-1', movie)!;
    journey.failed('exhausted');
    await recorder.flush();

    expect(journeys.get(journey.id)).toMatchObject({
      status: 'failed',
      outcomeReason: 'exhausted',
    });
    expect(recorder.beginPlay('user-1', movie)!.id).not.toBe(journey.id);
  });

  it('marks a journey abandoned once nobody is on it', async () => {
    jest.useFakeTimers();
    const { recorder, journeys } = setup();
    const journey = recorder.beginPlay('user-1', movie)!;
    journey.sessionCreated('playback-1', 7);
    journey.sessionEnded('playback-1');
    await recorder.flush(Date.now() + 31 * 60_000);

    expect(journeys.get(journey.id)).toMatchObject({
      status: 'abandoned',
      outcomeReason: 'not_proven',
    });
    // Ended journeys leave memory once written
    expect(recorder.forPlayback('playback-1')).toBeUndefined();
    await recorder.close();
  });

  it('ends a preparation with the source it got ready', async () => {
    const { recorder, journeys } = setup();
    const preload = recorder.begin('preload', movie, 'user-1')!;
    preload.activated(7);
    preload.activated(9);
    preload.finish('ready', 'warming');
    await recorder.flush();

    expect(journeys.get(preload.id)).toMatchObject({
      kind: 'preload',
      status: 'ready',
      outcomeReason: 'warming',
      finalSourceId: 9,
      sourcesActivated: 2,
    });
    expect(journeys.get(preload.id)!.endedAt).toBeInstanceOf(Date);
    // A finished preparation is not continued by the next one
    expect(recorder.begin('preload', movie, 'user-1')!.id).not.toBe(preload.id);
  });

  it("links a Watch to the viewer's preload, a hit when it plays the prepared source", async () => {
    const { recorder, journeys, stepsOf } = setup();
    const preload = recorder.begin('preload', movie, 'user-1')!;
    preload.activated(7);
    preload.finish('ready', 'ready');
    const play = recorder.beginPlay('user-1', movie)!;
    play.sessionCreated('playback-1', 7);
    await new Promise(resolve => setTimeout(resolve, 0));
    await recorder.flush();

    expect(journeys.get(play.id)).toMatchObject({ preparedById: preload.id, preparation: 'hit' });
    expect(stepsOf(play.id).at(-1)).toMatchObject({
      type: 'preparation',
      status: 'hit',
      reason: 'used_prepared',
    });
  });

  it('links a Watch to a stored preparation, a miss when it plays another source', async () => {
    const { recorder, journeys, stepsOf, latestPreparations } = setup();
    latestPreparations.mockResolvedValueOnce([
      {
        id: 'watchlist-1',
        kind: 'watchlist',
        status: 'ready',
        startedAt: new Date(Date.now() - 86_400_000),
        finalSourceId: 3,
      },
    ]);
    const play = recorder.beginPlay('user-1', movie)!;
    play.sessionCreated('playback-1', 7);
    await new Promise(resolve => setTimeout(resolve, 0));
    await recorder.flush();

    expect(journeys.get(play.id)).toMatchObject({
      preparedById: 'watchlist-1',
      preparation: 'miss',
    });
    expect(stepsOf(play.id).at(-1)).toMatchObject({ reason: 'different_source' });
  });

  it('records a Watch nothing prepared', async () => {
    const { recorder, journeys } = setup();
    // Another viewer's preload does not count
    recorder.begin('preload', movie, 'user-2')!.activated(7);
    const play = recorder.beginPlay('user-1', movie)!;
    play.sessionCreated('playback-1', 7);
    await new Promise(resolve => setTimeout(resolve, 0));
    await recorder.flush();

    expect(journeys.get(play.id)).toMatchObject({ preparedById: null, preparation: 'none' });
  });

  it('holds a journey back so it can be discarded, but writes it once it ends', async () => {
    const { recorder, journeys, save } = setup();
    const routine = recorder.begin('watchlist', movie, null, { holdMs: 60_000 })!;
    routine.event('lookup', { reason: 'existing' });
    await recorder.flush();
    expect(save).not.toHaveBeenCalled();
    expect(routine.discard()).toBe(true);

    const news = recorder.begin('watchlist', movie, null, { holdMs: 60_000 })!;
    news.finish('failed', 'no_source');
    await recorder.flush();
    expect([...journeys.values()].map(row => row.id)).toEqual([news.id]);
    // Too late to discard once written
    expect(news.discard()).toBe(false);
  });

  it('records nothing new while collection is off, and finishes what is under way', async () => {
    let collecting = true;
    const save = jest.fn(async (_rows: SourceJourney[], _steps: SourceJourneyEvent[]) => undefined);
    const recorder = new SourceJourneyRecorder(
      { save, latestPreparations: async () => [] },
      () => collecting
    );
    const underWay = recorder.beginPlay('user-1', movie)!;
    collecting = false;

    expect(recorder.beginPlay('user-2', movie)).toBeUndefined();
    expect(recorder.begin('watchlist', movie, null)).toBeUndefined();
    underWay.failed('exhausted');
    await recorder.flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ id: underWay.id, status: 'failed' }),
    ]);
  });

  it('writes again what a failed write left out', async () => {
    const { recorder, save } = setup();
    save.mockRejectedValueOnce(new Error('database is locked'));
    const journey = recorder.beginPlay('user-1', movie)!;
    journey.event('selection', { reason: 'rank' });
    await recorder.flush();
    await recorder.flush();

    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![1]).toHaveLength(1);
  });

  it('gives work run within a journey access to it', async () => {
    const { recorder } = setup();
    const journey = recorder.beginPlay('user-1', movie)!;
    expect(currentJourney()).toBeUndefined();
    const seen = await withJourney(journey, async () => {
      await Promise.resolve();
      return currentJourney()?.id;
    });
    expect(seen).toBe(journey.id);
  });

  it("records a search's providers and summary as it streams through", async () => {
    const { recorder, stepsOf } = setup();
    const journey = recorder.beginPlay('user-1', movie)!;
    async function* items() {
      yield { type: 'candidate', candidate: { provider: 'yts', providers: ['yts', 'tpb'] } };
      yield { type: 'candidate', candidate: { provider: 'yts' } };
      yield {
        type: 'summary',
        providersSearched: ['yts', 'tpb', 'eztv'],
        providersFailed: ['eztv'],
        providersSkipped: [],
        complete: false,
        retryAfter: null,
      };
    }
    const seen: unknown[] = [];
    await withJourney(journey, async () => {
      for await (const item of recordSearch(
        { media: { kind: 'movie' }, purpose: 'interactive' } as never,
        items() as never
      ))
        seen.push(item);
    });
    await recorder.flush();

    expect(seen).toHaveLength(3);
    const [search] = stepsOf(journey.id);
    expect(search).toMatchObject({ type: 'search', status: 'complete', reason: 'partial' });
    const data = JSON.parse(search!.data!);
    expect(data.candidates).toBe(2);
    expect(data.providers.yts.candidates).toBe(2);
    expect(data.providers.tpb.candidates).toBe(1);
    expect(data.providersFailed).toEqual(['eztv']);
  });
});
