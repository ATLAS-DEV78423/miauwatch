// A fake .NET host for tests: records every batch and lets a test send the runtime's events.
import { flush, type Host, type Operation, setHost } from './renderer/bridge';

export interface FakeHost extends Host {
  batches: Operation[][];
  /** Every operation sent so far, in order. */
  readonly ops: Operation[];
  reset(): void;
}

export function installFakeHost(): FakeHost {
  const fake: FakeHost = {
    batches: [],
    get ops() {
      return fake.batches.flat();
    },
    reset() {
      fake.batches = [];
    },
    commit(ops) {
      fake.batches.push(ops);
      return 0;
    },
    now: () => Date.now(),
    log: () => {},
    screenWidth: () => 1920,
    screenHeight: () => 1080,
  };
  setHost(fake);
  return fake;
}

/** Sends what's queued outside a commit (animations, measures) now, as the microtask would. */
export function flushQueued() {
  flush();
}

/** Calls a callback the runtime would call (__hostKey, __hostAnimationEnd, …). */
export function hostEvent(name: string, ...args: unknown[]) {
  const fn = (globalThis as unknown as Record<string, (...a: unknown[]) => void>)[name];
  if (!fn) throw new Error(`no ${name}`);
  fn(...args);
}
