import type { SyncMeasurement, SyncRequest, SyncStatus } from '@miauwatch/service-contracts';
import { syncKey } from '@miauwatch/service-contracts';
import { afterEach, describe, expect, it } from 'bun:test';

import { type Measure, SyncService } from '../../src/av-sync/sync.service';

const request = (a: number, b: number, extra: Partial<SyncRequest> = {}): SyncRequest => ({
  a: { target: { sourceId: a, filePath: 'film.mkv', matchKind: 'single' }, audioIndex: 0 },
  b: { target: { sourceId: b, filePath: 'dub.mkv', matchKind: 'single' }, audioIndex: 1 },
  ...extra,
});

const measured: SyncMeasurement = {
  pieces: [{ aStart: 0, aEnd: 100, bStart: 2, rate: 1 }],
  confidence: 0.9,
  rejected: null,
  method: 'audio-onsets',
  version: 1,
  windows: 16,
  inliers: 15,
};

/** A measurement that waits until released, recording what it was asked. */
function controlled() {
  const calls: Array<{
    request: SyncRequest;
    inputs: { a: string; b: string };
    niceness?: number;
  }> = [];
  const releases: Array<(outcome: SyncMeasurement | Error) => void> = [];
  const run: Measure = (request, inputs, options) => {
    calls.push({ request, inputs, niceness: options.niceness });
    return new Promise((resolve, reject) =>
      releases.push(outcome => (outcome instanceof Error ? reject(outcome) : resolve(outcome)))
    );
  };
  const release = async (outcome: SyncMeasurement | Error = measured) => {
    releases.shift()!(outcome);
    await Bun.sleep(5);
  };
  return { calls, run, release };
}

const services: SyncService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()));
});

const create = (run: Measure, reads: string[] = []) => {
  const service = new SyncService(
    {
      readSource: async (sourceId, filePath, range) => {
        reads.push(`${sourceId}/${filePath} ${range ?? ''}`);
        return new Response(`bytes of ${sourceId}`, { status: range ? 206 : 200 });
      },
    },
    run
  );
  services.push(service);
  return service;
};

describe('SyncService', () => {
  it('runs one measurement at a time, sooner ones first, at the lowest priority', async () => {
    const { calls, run, release } = controlled();
    const service = create(run);
    const events: string[] = [];
    service.onChange(status => events.push(`${JSON.parse(status.key)[0]} ${status.state}`));

    service.request(request(1, 2), 'background');
    service.request(request(3, 4), 'background');
    service.request(request(5, 6), 'next');
    await Bun.sleep(5);
    expect(calls.map(call => call.request.a.target.sourceId)).toEqual([1]);
    expect(calls[0].niceness).toBe(19);

    await release();
    expect(calls.map(call => call.request.a.target.sourceId)).toEqual([1, 5]);
    await release();
    await release();
    expect(calls.map(call => call.request.a.target.sourceId)).toEqual([1, 5, 3]);
    expect(events).toEqual([
      '1 queued',
      '1 running',
      '3 queued',
      '5 queued',
      '1 complete',
      '5 running',
      '5 complete',
      '3 running',
      '3 complete',
    ]);
    expect(service.find(syncKey(request(5, 6)))!.result).toEqual(measured);
  });

  it('measures a finished pair again when asked for dense windows', async () => {
    const { calls, run, release } = controlled();
    const service = create(run);
    service.request(request(1, 2), 'background');
    await Bun.sleep(5);
    await release();
    expect(service.request(request(1, 2), 'background').state).toBe('complete');

    const dense = service.request(request(1, 2, { dense: true }), 'next');
    expect(dense.key).not.toBe(syncKey(request(1, 2)));
    await Bun.sleep(5);
    expect(calls).toHaveLength(2);
    expect(calls[1].request.dense).toBe(true);
    await release();
  });

  it('keeps one job per request and raises its priority', async () => {
    const { calls, run, release } = controlled();
    const service = create(run);
    service.request(request(1, 2), 'background');
    const first = service.request(request(3, 4), 'background');
    const again = service.request(request(3, 4), 'next');
    expect(again).toBe(first);
    expect(again.priority).toBe('next');
    await release();
    await release();
    expect(calls).toHaveLength(2);
    // A finished measurement is answered, not run again.
    expect(service.request(request(3, 4), 'next').state).toBe('complete');
    expect(calls).toHaveLength(2);
  });

  it('records a failure, and runs it again when asked again', async () => {
    const { calls, run, release } = controlled();
    const service = create(run);
    const key = service.request(request(1, 2), 'next').key;
    await Bun.sleep(5);
    await release(new Error('FFmpeg exited with 1: Invalid data'));
    expect(service.find(key)).toMatchObject({
      state: 'failed',
      error: 'FFmpeg exited with 1: Invalid data',
    });
    expect(service.request(request(1, 2), 'next').state).toBe('running');
    await Bun.sleep(5);
    expect(calls).toHaveLength(2);
  });

  it('serves the two files to FFmpeg while the measurement runs', async () => {
    const reads: string[] = [];
    let seen: Array<{ status: number; body: string }> = [];
    let inputs = { a: '', b: '' };
    const service = create(async (_request, given) => {
      inputs = given;
      seen = await Promise.all(
        [
          fetch(given.a, { headers: { range: 'bytes=0-99' } }),
          fetch(given.b),
          fetch(given.a.replace(/\/[0-9a-f]+\/a$/, '/wrong/a')),
        ].map(async response => {
          const r = await response;
          return { status: r.status, body: await r.text() };
        })
      );
      return measured;
    }, reads);
    const done = new Promise<SyncStatus>(resolve =>
      service.onChange(status => status.state === 'complete' && resolve(status))
    );
    service.request(request(7, 8), 'next');
    await done;
    expect(seen).toEqual([
      { status: 206, body: 'bytes of 7' },
      { status: 200, body: 'bytes of 8' },
      { status: 404, body: '' },
    ]);
    expect(reads).toEqual(['7/film.mkv bytes=0-99', '8/dub.mkv ']);
    // Once finished, its files are no longer served.
    expect((await fetch(inputs.a)).status).toBe(404);
  });

  it('keeps both sources attached while measuring, and releases them after', async () => {
    const claims: string[] = [];
    let duringRun: string[] = [];
    const service = new SyncService(
      {
        readSource: async () => new Response('bytes'),
        attach: async (sourceId, filePath, ownerKey) => {
          claims.push(`attach ${sourceId}/${filePath} ${ownerKey.split(':')[0]}`);
        },
        release: async (sourceId, ownerKey) => {
          claims.push(`release ${sourceId} ${ownerKey.split(':')[0]}`);
        },
      },
      async () => {
        duringRun = [...claims];
        return measured;
      }
    );
    services.push(service);
    const done = new Promise<SyncStatus>(resolve =>
      service.onChange(status => status.state === 'complete' && resolve(status))
    );
    service.request(request(7, 8), 'next');
    await done;
    await Bun.sleep(5);
    expect(duringRun).toEqual(['attach 7/film.mkv sync', 'attach 8/dub.mkv sync']);
    expect(claims.slice(2)).toEqual(['release 7 sync', 'release 8 sync']);
  });

  it('joins a request made while its sources are released, and survives a release that throws', async () => {
    let released!: () => void;
    let runs = 0;
    const service = new SyncService(
      {
        readSource: async () => new Response('bytes'),
        attach: async () => undefined,
        release: sourceId => {
          if (sourceId === 8) throw new Error('gone');
          return new Promise<void>(resolve => (released = resolve));
        },
      },
      async () => {
        runs++;
        return measured;
      }
    );
    services.push(service);
    const { key } = service.request(request(7, 8), 'next');
    await Bun.sleep(5);
    expect(service.find(key)).toMatchObject({ state: 'running' });
    expect(service.request(request(7, 8), 'next').state).toBe('running');
    released();
    await Bun.sleep(5);
    expect(service.find(key)).toMatchObject({ state: 'complete', result: measured });
    expect(runs).toBe(1);
  });

  it('fails a rejection measured while a file could not be read, so it is asked again', async () => {
    const reject = (accepted: boolean) =>
      new SyncService(
        {
          readSource: async sourceId => {
            if (sourceId === 7) throw new Error('Requested range is not stored');
            return new Response('bytes');
          },
        },
        async (_request, inputs) => {
          await fetch(inputs.a);
          return accepted
            ? measured
            : { ...measured, pieces: [], confidence: 0, rejected: 'no-match', inliers: 0 };
        }
      );
    for (const accepted of [false, true]) {
      const service = reject(accepted);
      services.push(service);
      const done = new Promise<SyncStatus>(resolve =>
        service.onChange(
          status => (status.state === 'complete' || status.state === 'failed') && resolve(status)
        )
      );
      service.request(request(7, 8), 'next');
      const status = await done;
      if (accepted) expect(status.state).toBe('complete');
      else
        expect(status).toMatchObject({
          state: 'failed',
          error: 'Reading source 7 failed: Requested range is not stored',
        });
    }
  });

  it('stops the running measurement on close', async () => {
    let aborted = false;
    const service = create(
      (_request, _inputs, options) =>
        new Promise((_, reject) =>
          options.signal!.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          })
        )
    );
    service.request(request(1, 2), 'next');
    await Bun.sleep(5);
    await service.close();
    expect(aborted).toBe(true);
    expect(() => service.request(request(1, 2), 'next')).toThrow('shut down');
  });
});
