const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Convert Retry-After seconds or a future date into a delay in milliseconds, capped at five minutes.
 * Use five seconds for absent, unparseable, or past date values; now is epoch milliseconds.
 */
export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))
    return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
  const at = value ? Date.parse(value) : NaN;
  if (Number.isFinite(at) && at > now) return Math.min(at - now, MAX_RETRY_AFTER_MS);
  return 5_000;
}

/**
 * One provider's request lane: requests run one at a time, each at least its spacing after the
 * previous one ended, and none before a cooldown (a 429's Retry-After) is over.
 */
export class RequestLane {
  private queue: Promise<unknown> = Promise.resolve();
  private nextRequestAt = 0;
  private cooldownUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** Hold every request until `ms` from now (later cooldowns win). */
  coolDown(ms: number): void {
    this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + ms);
  }

  /**
   * Run `request` once the lane is free, `spacingMs` after the previous one. A request whose
   * `signal` aborts while it waits is dropped without using a slot, and the ones behind it move up.
   */
  run<T>(request: () => Promise<T>, spacingMs: number, signal?: AbortSignal): Promise<T> {
    const pending = this.queue
      .catch(() => undefined)
      .then(async () => {
        for (;;) {
          signal?.throwIfAborted();
          const delay = Math.max(this.nextRequestAt, this.cooldownUntil) - this.now();
          if (delay <= 0) break;
          await new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(timer);
              signal?.removeEventListener('abort', done);
              resolve();
            };
            const timer = setTimeout(done, delay);
            signal?.addEventListener('abort', done, { once: true });
          });
        }
        try {
          return await request();
        } finally {
          this.nextRequestAt = this.now() + spacingMs;
        }
      });
    this.queue = pending;
    return pending;
  }
}

const traktLane = new RequestLane();

/** One shared provider lane prevents bursts after a cooldown across all accounts. */
export function withTraktRequestSlot<T>(method: string, request: () => Promise<T>): Promise<T> {
  return traktLane.run(request, method === 'GET' ? 300 : 1_000);
}
