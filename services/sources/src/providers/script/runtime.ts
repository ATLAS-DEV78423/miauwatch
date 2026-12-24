import {
  type FromWorker,
  LIMITS,
  type ScriptCall,
  type ScriptRequest,
  type ScriptResponse,
  type ToWorker,
} from './protocol';

export type { ScriptCall } from './protocol';

/** A request the script asked for and may recover from (it sees a rejected fetch). */
export class FetchRefused extends Error {}

/** A failed call, with what the script logged before it stopped. */
export class ScriptFailed extends Error {
  constructor(
    message: string,
    readonly logs: string[]
  ) {
    super(message);
  }
}

export interface ScriptOutcome {
  streams: unknown[];
  logs: string[];
}

/**
 * Runs one call in a fresh worker and QuickJS context and terminates the worker afterwards. The
 * parent answers the script's requests through `answerRequest`: a `FetchRefused` reaches the script as a
 * rejected fetch, any other error (a budget, a permission change) ends the call.
 */
export function execute(
  call: ScriptCall,
  signal: AbortSignal,
  answerRequest: (request: ScriptRequest, stop: AbortSignal) => Promise<ScriptResponse>
): Promise<ScriptOutcome> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./worker.ts', import.meta.url).href);
  const ended = new AbortController();
  const stop = AbortSignal.any([signal, AbortSignal.timeout(LIMITS.wallMs), ended.signal]);
  let requests = 0;
  let active = 0;
  const queue: (() => void)[] = [];
  const send = (message: ToWorker) => {
    if (!stop.aborted) worker.postMessage(message);
  };
  return new Promise<ScriptOutcome>((resolve, reject) => {
    stop.addEventListener(
      'abort',
      () =>
        reject(
          signal.aborted ? signal.reason : new ScriptFailed('Script exceeded its time limit', [])
        ),
      { once: true }
    );
    worker.onerror = () => reject(new ScriptFailed('Script runtime failed', []));
    const answer = async (id: number, request: ScriptRequest) => {
      if (++requests > LIMITS.requests)
        return send({ type: 'response', id, error: 'Request limit reached' });
      if (active >= LIMITS.concurrentRequests) await new Promise<void>(go => queue.push(go));
      active++;
      try {
        send({ type: 'response', id, response: await answerRequest(request, stop) });
      } catch (error) {
        if (error instanceof FetchRefused) send({ type: 'response', id, error: error.message });
        else reject(error);
      } finally {
        active--;
        queue.shift()?.();
      }
    };
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'request') void answer(data.id, data.request);
      else if (data.type === 'done') resolve({ streams: data.streams, logs: data.logs });
      else reject(new ScriptFailed(data.reason, data.logs));
    };
    worker.postMessage({ type: 'start', call } satisfies ToWorker);
  }).finally(() => {
    ended.abort();
    worker.terminate();
  });
}
