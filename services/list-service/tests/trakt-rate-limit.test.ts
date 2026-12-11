import { describe, expect, it } from 'bun:test';

import { RequestLane, retryAfterMs } from '../src/trakt-rate-limit';

describe('Trakt Retry-After', () => {
  it('honors delays longer than thirty seconds and HTTP dates', () => {
    const now = Date.parse('2026-10-04T10:00:00Z');
    expect(retryAfterMs('120', now)).toBe(120_000);
    expect(retryAfterMs('Sun, 04 Oct 2026 10:02:00 GMT', now)).toBe(120_000);
    expect(retryAfterMs(null, now)).toBe(5_000);
  });

  it('caps excessive provider delays and uses the default for past dates', () => {
    const now = Date.parse('2026-10-04T10:00:00Z');
    expect(retryAfterMs('86400', now)).toBe(5 * 60_000);
    expect(retryAfterMs('Sun, 04 Oct 2026 09:59:00 GMT', now)).toBe(5_000);
  });
});

describe('RequestLane', () => {
  it('runs requests one at a time, spaced, and waits out a cooldown', async () => {
    const lane = new RequestLane();
    const started: number[] = [];
    const request = async () => {
      started.push(Date.now());
    };
    const begin = Date.now();
    await Promise.all([lane.run(request, 40), lane.run(request, 40)]);
    expect(started[1]! - started[0]!).toBeGreaterThanOrEqual(35);
    lane.coolDown(120);
    await lane.run(request, 0);
    expect(started[2]! - begin).toBeGreaterThanOrEqual(150);
  });

  it('keeps going after a failed request', async () => {
    const lane = new RequestLane();
    await expect(
      lane.run(async () => {
        throw new Error('down');
      }, 0)
    ).rejects.toThrow('down');
    await expect(lane.run(async () => 'next', 0)).resolves.toBe('next');
  });

  it('drops a request cancelled while it waits, without using its slot', async () => {
    const lane = new RequestLane();
    const ran: string[] = [];
    await lane.run(async () => ran.push('first'), 200);
    const controller = new AbortController();
    const cancelled = lane.run(async () => ran.push('cancelled'), 200, controller.signal);
    const next = lane.run(async () => ran.push('next'), 0);
    controller.abort(new Error('caller left'));
    await expect(cancelled).rejects.toThrow('caller left');
    await next;
    expect(ran).toEqual(['first', 'next']);
  });
});
