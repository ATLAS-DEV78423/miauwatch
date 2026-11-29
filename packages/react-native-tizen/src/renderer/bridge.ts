// The link to the .NET runtime (tizen/Miauwatch.Native): operations go out in batches through
// host.commit(), and events come back through the __host* globals defined in events.ts.
//
// Operations (Ops.cs documents them on the native side):
//   ['c', id, type, props]         create a node          ['p', id, props]       replace its props
//   ['a', parent, child]           append or move         ['i', parent, child, before]  insert
//   ['r', parent, child]           remove and destroy
//   ['v', value, initial]          create an animated value
//   ['x', value, number]           set it                 ['d', value]           drop it
//   ['t', animation, value, to, durationMs, frames, delayMs]   animate it natively
//   ['s', value]                   stop its animation     ['m', id, callback]    measure a node
//
// A React commit sends its batch when it ends. Operations queued outside a commit (an animation
// started from an effect or a key handler, a measure) go out in a microtask.

export type NativeProps = Record<string, number | string | boolean>;

export type Operation =
  | ['c', number, string, NativeProps]
  | ['p', number, NativeProps]
  | ['a' | 'r', number, number]
  | ['i', number, number, number]
  | ['v' | 'x', number, number]
  | ['d' | 's', number]
  | ['t', number, number, number, number, number[], number]
  | ['m', number, number];

export interface Host {
  commit(ops: Operation[]): number;
  now(): number;
  log(level: string, message: string): void;
  screenWidth(): number;
  screenHeight(): number;
  exit?(): void;
  platformVersion?(): string;
  /** The TV app's settings (res/config.txt): the server address, and so on. */
  config?(key: string): string | null;
}

declare const host: Host;

/** The .NET host; tests replace it with setHost(). */
let currentHost: Host | undefined = typeof host === 'undefined' ? undefined : host;

export function setHost(next: Host) {
  currentHost = next;
}

export function getHost(): Host {
  if (!currentHost)
    throw new Error('react-native-tizen runs inside the Miauwatch TV runtime (no `host` object)');
  return currentHost;
}

let queue: Operation[] = [];
let inCommit = false;
let flushScheduled = false;

export const stats = { commits: 0, lastOps: 0, lastNativeMs: 0 };

export function enqueue(op: Operation) {
  queue.push(op);
  if (inCommit || flushScheduled) return;
  flushScheduled = true;
  Promise.resolve().then(() => {
    flushScheduled = false;
    if (!inCommit) flush();
  });
}

export function beginCommit() {
  inCommit = true;
}

export function endCommit() {
  inCommit = false;
  flush();
}

export function flush() {
  if (!queue.length) return;
  const batch = queue;
  queue = [];
  stats.commits++;
  stats.lastOps = batch.length;
  stats.lastNativeMs = getHost().commit(batch);
}
