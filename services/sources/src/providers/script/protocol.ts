/** Messages between the parent (`runtime.ts`) and a disposable sandbox worker (`worker.ts`). */
export const LIMITS = {
  /** QuickJS heap per call. */
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 512 * 1024,
  /** Time spent running script code, excluding waits on the network and timers. */
  cpuMs: 5_000,
  /** The whole call, enforced by the parent, which terminates the worker. */
  wallMs: 30_000,
  /** Host requests per call. */
  requests: 40,
  /** Requests waiting on the network at once. */
  concurrentRequests: 6,
  /** Each response body handed to the script. */
  responseBytes: 2 * 1024 * 1024,
  /** Each request body the script sends. */
  requestBytes: 256 * 1024,
  /** Bundle size accepted at install. */
  scriptBytes: 1024 * 1024,
  /** JSON the script may return as streams. */
  outputBytes: 512 * 1024,
} as const;

export interface ScriptCall {
  code: string;
  settings: Record<string, unknown>;
  args: unknown[];
  /** Load and find getStreams without calling it. */
  test: boolean;
}

export interface ScriptRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** Latin-1 when `binary`, otherwise text sent as UTF-8. */
  body: string | null;
  binary: boolean;
  redirect: 'follow' | 'manual' | 'error';
}

export interface ScriptResponse {
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: Record<string, string>;
  /** Only for origins without a host session; a session's cookies stay with the host. */
  cookies: string[];
  /** The body decoded as UTF-8 when it is valid UTF-8. */
  text: string;
  /** The body as Latin-1 when it is not valid UTF-8, otherwise null. */
  binary: string | null;
}

export type ToWorker =
  | { type: 'start'; call: ScriptCall }
  | { type: 'response'; id: number; response?: ScriptResponse; error?: string };

export type FromWorker =
  | { type: 'request'; id: number; request: ScriptRequest }
  | { type: 'done'; streams: unknown[]; logs: string[] }
  | { type: 'failed'; reason: string; logs: string[] };
