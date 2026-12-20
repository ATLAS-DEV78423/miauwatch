import { readFileSync } from 'node:fs';

import { getQuickJS, type QuickJSContext, type QuickJSHandle } from 'quickjs-emscripten';

import {
  type FromWorker,
  LIMITS,
  type ScriptCall,
  type ScriptRequest,
  type ToWorker,
} from './protocol';

/**
 * One call per worker; the parent terminates it afterwards. QuickJS starts with no host globals,
 * and only JSON strings cross the boundary: no host object, Promise or function is visible to the
 * bundle. The parent owns the network, the request budget and the wall clock.
 */
// Plain JavaScript for the VM, kept out of TypeScript so it is never mistaken for host code.
const PRELUDE = readFileSync(new URL('./prelude.js', import.meta.url), 'utf8');
const port = self as unknown as Worker;
const inbox: ToWorker[] = [];
let wake: (() => void) | null = null;
port.onmessage = ({ data }: MessageEvent<ToWorker>) => {
  inbox.push(data);
  wake?.();
};

class Stop extends Error {}

function next(timeoutMs: number): Promise<void> {
  if (inbox.length) return Promise.resolve();
  return new Promise(resolve => {
    const timer = timeoutMs >= 0 ? setTimeout(done, timeoutMs) : undefined;
    function done() {
      clearTimeout(timer);
      wake = null;
      resolve();
    }
    wake = done;
  });
}

async function run(call: ScriptCall, logs: string[]): Promise<unknown[]> {
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(LIMITS.memoryBytes);
  runtime.setMaxStackSize(LIMITS.stackBytes);
  let cpu = 0;
  let slice = 0;
  let interrupted = false;
  let closing = false;
  runtime.setInterruptHandler(() => {
    interrupted ||= cpu + (performance.now() - slice) >= LIMITS.cpuMs;
    return interrupted && !closing;
  });
  const vm: QuickJSContext = runtime.newContext();
  let collect = () => {};
  const classify = (message: string) =>
    interrupted
      ? 'Script exceeded its CPU time'
      : /out of memory/i.test(message)
        ? 'Script exceeded its memory'
        : message.slice(0, 300);
  const reason = (error: QuickJSHandle) => {
    const dumped = vm.dump(error) as { message?: string } | string;
    error.dispose();
    return classify(typeof dumped === 'string' ? dumped : String(dumped?.message ?? 'error'));
  };
  function timed<T>(fn: () => T): T {
    slice = performance.now();
    try {
      return fn();
    } finally {
      cpu += performance.now() - slice;
    }
  }
  function evaluate(source: string, filename: string): QuickJSHandle {
    const result = timed(() => vm.evalCode(source, filename));
    if (result.error) throw new Stop(reason(result.error));
    return result.value;
  }
  try {
    const api = evaluate(PRELUDE, 'prelude.js');
    const fn = (name: string) => vm.getProp(api, name);
    const [settings, start, state, reply, tick, readLogs] = [
      'settings',
      'start',
      'state',
      'reply',
      'tick',
      'logs',
    ].map(fn);
    const invoke = (handle: QuickJSHandle, ...args: (string | boolean)[]): string => {
      const values = args.map(a =>
        typeof a === 'string' ? vm.newString(a) : a ? vm.true : vm.false
      );
      try {
        const result = timed(() => vm.callFunction(handle, vm.undefined, ...values));
        if (result.error) throw new Stop(reason(result.error));
        const out = vm.typeof(result.value) === 'string' ? vm.getString(result.value) : '';
        result.value.dispose();
        return out;
      } finally {
        for (const value of values) value.dispose();
      }
    };
    const drain = () => {
      for (;;) {
        const jobs = timed(() => runtime.executePendingJobs(256));
        if (jobs.error) throw new Stop(reason(jobs.error));
        if (interrupted) throw new Stop('Script exceeded its CPU time');
        if (jobs.value < 256) return;
      }
    };
    collect = () => {
      closing = true;
      logs.push(...(JSON.parse(invoke(readLogs)) as string[]));
    };

    invoke(settings, JSON.stringify(call.settings));
    // A Nuvio bundle is CommonJS or assigns globalThis.getStreams; both run as a plain script.
    evaluate(
      '(function(module, exports){\n' + call.code + '\n})(module, exports);',
      'script.js'
    ).dispose();
    invoke(start, JSON.stringify(call.args), call.test);

    for (;;) {
      drain();
      const raw = invoke(state);
      if (raw.length > LIMITS.outputBytes + LIMITS.requestBytes * LIMITS.concurrentRequests * 2)
        throw new Stop('Script output exceeds its limit');
      const current = JSON.parse(raw) as {
        outcome: { error?: string; streams?: string } | null;
        requests: (ScriptRequest & { id: number })[];
        pending: number;
        nextTimer: number;
      };
      if (current.outcome) {
        if (current.outcome.error !== undefined) throw new Stop(classify(current.outcome.error));
        if (Buffer.byteLength(current.outcome.streams ?? '', 'utf8') > LIMITS.outputBytes)
          throw new Stop('Script output exceeds its limit');
        const streams = JSON.parse(current.outcome.streams ?? '[]');
        return Array.isArray(streams) ? streams : [];
      }
      for (const { id, ...request } of current.requests)
        port.postMessage({ type: 'request', id, request } satisfies FromWorker);
      if (!current.pending && current.nextTimer < 0)
        throw new Stop('Script stopped without returning streams');
      await next(current.nextTimer);
      while (inbox.length) {
        const message = inbox.shift()!;
        if (message.type === 'response')
          invoke(
            reply,
            JSON.stringify({ id: message.id, error: message.error, ...message.response })
          );
      }
      invoke(tick);
    }
  } finally {
    try {
      collect();
    } catch {
      // Logs are a diagnostic; a context out of memory may not produce them.
    }
    // Nothing is disposed: the parent terminates this worker, which frees the whole WASM heap, and
    // freeing a runtime that ran out of memory trips QuickJS's leak assertion.
  }
}

const first = (await new Promise<ToWorker>(resolve => {
  if (inbox.length) return resolve(inbox.shift()!);
  wake = () => {
    wake = null;
    resolve(inbox.shift()!);
  };
})) as ToWorker;
if (first.type === 'start') {
  const logs: string[] = [];
  try {
    const streams = await run(first.call, logs);
    port.postMessage({ type: 'done', streams, logs } satisfies FromWorker);
  } catch (error) {
    port.postMessage({
      type: 'failed',
      reason: error instanceof Stop ? error.message : 'Script runtime failed',
      logs,
    } satisfies FromWorker);
  }
}
