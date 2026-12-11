import { once } from 'node:events';
import { connect as netConnect } from 'node:net';
import type { Duplex } from 'node:stream';

import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';

import type { PlaybackTarget } from './playback-target';
import { openSourceInput } from './source-input';

export type ClamAvVerdict = 'found' | 'ok';

/** Anything but a verdict: scanner down, bad reply, or a timed-out stream. */
export class ClamAvUnavailableError extends Error {
  constructor(message = 'ClamAV scanner unavailable', options?: ErrorOptions) {
    super(message, options);
    this.name = 'ClamAvUnavailableError';
  }
}

/** A connected clamd peer. A `node:net` Socket, or a test double. */
export type ClamAvSocket = Duplex;
export type ClamAvConnect = (
  host: string,
  port: number,
  signal?: AbortSignal
) => Promise<ClamAvSocket>;
export type ClamAvFetch = (url: string) => Promise<Response>;

/** Connect to clamd; an abort (the scan timed out) destroys a connection still being made. */
const connectSocket = (host: string, port: number, signal?: AbortSignal): Promise<ClamAvSocket> =>
  new Promise((resolve, reject) => {
    const socket = netConnect({ host, port });
    const abort = () => {
      socket.destroy();
      reject(new ClamAvUnavailableError('ClamAV scan timed out'));
    };
    const settle = () => {
      signal?.removeEventListener('abort', abort);
      socket.off('error', fail);
    };
    const fail = (error: Error) => {
      settle();
      reject(error);
    };
    socket.once('connect', () => {
      settle();
      resolve(socket);
    });
    socket.once('error', fail);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });

/** clamd answers `stream: OK` / `stream: <signature> FOUND`; older peers answer bare `OK` / `FOUND`. */
const verdictFromReply = (reply: string): ClamAvVerdict => {
  // With AlertExceedsMax, clamd reports a skipped oversize file as a heuristic FOUND. It is an
  // incomplete scan, not an infection: fail closed and keep the file instead of deleting it.
  if (reply.includes('Heuristics.Limits.Exceeded.'))
    throw new ClamAvUnavailableError(`Incomplete ClamAV scan: ${reply}`);
  if (reply.includes('FOUND')) return 'found';
  if (reply === 'OK' || reply.endsWith(': OK')) return 'ok';
  throw new ClamAvUnavailableError(`Unexpected ClamAV reply: ${reply}`);
};

export interface ClamAvServiceOptions {
  host: string;
  port: number;
  timeoutMs: number;
  mediaLoad: MediaLoadClientService;
  /** Test seams: no real scanner or loopback fetch is needed to exercise the protocol. */
  connect?: ClamAvConnect;
  fetchFn?: ClamAvFetch;
}

/** Streams a decrypted loopback source into clamd's INSTREAM command without writing a file. */
export class ClamAvService {
  private readonly connect: ClamAvConnect;
  private readonly fetchFn: ClamAvFetch;

  constructor(private readonly options: ClamAvServiceOptions) {
    this.connect = options.connect ?? connectSocket;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async scan(target: PlaybackTarget): Promise<ClamAvVerdict> {
    const input = await openSourceInput(this.options.mediaLoad, target, true);
    let socket: ClamAvSocket | undefined;
    const ignoreSocketError = () => {};
    try {
      const reply = await this.withTimeout(async controller => {
        const response = await this.fetchFn(input.url);
        if (!response.ok || !response.body)
          throw new ClamAvUnavailableError(`Could not read the source: HTTP ${response.status}`);
        socket = await this.connect(this.options.host, this.options.port, controller.signal);
        // A connect that lands after the timeout has already run the outer finally: destroy it here.
        if (controller.signal.aborted) {
          socket.destroy();
          throw new ClamAvUnavailableError('ClamAV scan timed out');
        }
        // A later socket error must not become unhandled when the reply listeners are disposed.
        socket.on('error', ignoreSocketError);
        const pending = this.readReply(socket, controller);
        // The write loop can fail before the reply is awaited; observe its rejection either way.
        void pending.promise.catch(() => {});
        try {
          await this.stream(response.body, socket, controller.signal);
          return await pending.promise;
        } finally {
          pending.dispose();
        }
      });
      return verdictFromReply(reply);
    } catch (error) {
      if (error instanceof ClamAvUnavailableError) throw error;
      throw new ClamAvUnavailableError('ClamAV scan failed', { cause: error });
    } finally {
      socket?.destroy();
      socket?.off('error', ignoreSocketError);
      await input.close();
    }
  }

  private async withTimeout<T>(run: (controller: AbortController) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(controller),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(
              new ClamAvUnavailableError(`ClamAV scan timed out after ${this.options.timeoutMs}ms`)
            );
          }, this.options.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** clamd's INSTREAM framing: command, length-prefixed chunks, and a zero-length terminator. */
  private async stream(
    body: ReadableStream<Uint8Array>,
    socket: ClamAvSocket,
    signal: AbortSignal
  ): Promise<void> {
    const closed = () => new ClamAvUnavailableError('ClamAV connection closed during scan');
    const write = async (data: Buffer) => {
      if (signal.aborted) throw closed();
      if (!socket.write(data)) await once(socket, 'drain');
    };
    await write(Buffer.from('zINSTREAM\0'));
    const reader = body.getReader();
    try {
      for (;;) {
        if (signal.aborted) throw closed();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.length) continue;
        const chunk = Buffer.from(value);
        const header = Buffer.alloc(4);
        header.writeUInt32BE(chunk.length);
        await write(Buffer.concat([header, chunk]));
      }
    } finally {
      reader.releaseLock();
    }
    await write(Buffer.alloc(4));
  }

  /** The reply ends at the first NUL; a closed socket without one is not a verdict. */
  private readReply(
    socket: ClamAvSocket,
    controller: AbortController
  ): { promise: Promise<string>; dispose: () => void } {
    let buffer = Buffer.alloc(0);
    let dispose = () => {};
    const promise = new Promise<string>((resolve, reject) => {
      const finish = (done: () => void) => {
        dispose();
        done();
      };
      const fail = (error: Error) => {
        controller.abort();
        finish(() => reject(error));
      };
      const onData = (chunk: Buffer | string) => {
        buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        const end = buffer.indexOf(0);
        if (end >= 0) finish(() => resolve(buffer.subarray(0, end).toString('utf8')));
      };
      const onError = (error: Error) => fail(error);
      const onEnd = () => fail(new Error('ClamAV closed without a reply'));
      const onClose = () => fail(new Error('ClamAV socket closed without a reply'));
      dispose = () => {
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('end', onEnd);
        socket.off('close', onClose);
      };
      socket.on('data', onData);
      socket.on('error', onError);
      socket.on('end', onEnd);
      socket.on('close', onClose);
    });
    return { promise, dispose };
  }
}
