import { Duplex } from 'node:stream';

import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';

import { ClamAvService, ClamAvUnavailableError } from './clamav.service';
import type { PlaybackTarget } from './playback-target';
import { openSourceInput } from './source-input';

jest.mock('./source-input', () => ({ openSourceInput: jest.fn() }));

const url = 'http://127.0.0.1:45678/stream';
const bytes = new Uint8Array([0x1f, 0x8b, 0x00, 0x7f, 0xff]);
const target = {
  source: { id: 1 },
  filePath: 'movie.mkv',
  matchKind: 'movie',
} as PlaybackTarget;

/** A clamd stand-in: what the client writes is captured, the reply is pushed back to it. */
const fakeSocket = (reply?: Buffer, endReply = true) => {
  const written: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      written.push(Buffer.from(chunk));
      callback();
    },
  });
  if (reply) socket.push(reply);
  if (endReply) socket.push(null);
  return { socket, written };
};

/** Parse the INSTREAM frames the client wrote and return the file bytes it carried. */
const streamedBytes = (written: Buffer[]) => {
  const data = Buffer.concat(written);
  expect(data.subarray(0, 10)).toEqual(Buffer.from('zINSTREAM\0'));
  const chunks: Buffer[] = [];
  let offset = 10;
  while (offset < data.length) {
    const length = data.readUInt32BE(offset);
    offset += 4;
    expect(offset + length).toBeLessThanOrEqual(data.length);
    chunks.push(data.subarray(offset, offset + length));
    offset += length;
  }
  expect(chunks.at(-1)?.length).toBe(0);
  return Buffer.concat(chunks.slice(0, -1));
};

const setup = (reply?: Buffer, endReply = true, timeoutMs = 500) => {
  const close = jest.fn(async () => {});
  jest.mocked(openSourceInput).mockResolvedValue({ url, close });
  const { socket, written } = fakeSocket(reply, endReply);
  const connect = jest.fn(async () => socket);
  const chunks = [bytes.subarray(0, 2), bytes.subarray(2)];
  let next = 0;
  const pulled = jest.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled();
      if (next >= chunks.length) return;
      controller.enqueue(chunks[next++]);
      if (next === chunks.length) controller.close();
    },
  });
  const fetchFn = jest.fn(async () => new Response(body));
  const service = new ClamAvService({
    host: 'clamav',
    port: 3310,
    timeoutMs,
    mediaLoad: {} as MediaLoadClientService,
    connect,
    fetchFn,
  });
  return { service, close, socket, written, connect, fetchFn, pulled };
};

afterEach(() => jest.clearAllMocks());

describe('ClamAvService', () => {
  it('returns ok for an OK verdict', async () => {
    const { service, close, written, connect, fetchFn } = setup(Buffer.from('OK\0'));
    expect(await service.scan(target)).toBe('ok');
    expect(connect).toHaveBeenCalledWith('clamav', 3310, expect.any(AbortSignal));
    expect(fetchFn).toHaveBeenCalledWith(url);
    expect(streamedBytes(written)).toEqual(Buffer.from(bytes));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns found for a FOUND verdict', async () => {
    const { service, close } = setup(Buffer.from('FOUND: Win.Test.EICAR_HDB-1\0'));
    expect(await service.scan(target)).toBe('found');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns ok for a real prefixed clamd reply', async () => {
    const { service, close } = setup(Buffer.from('stream: OK\0'));
    expect(await service.scan(target)).toBe('ok');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns found for a real prefixed clamd detection', async () => {
    const { service, close } = setup(Buffer.from('stream: Eicar-Test-Signature FOUND\0'));
    expect(await service.scan(target)).toBe('found');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('treats a limit-exceeded alert as an incomplete scan, not a detection', async () => {
    const { service, close } = setup(
      Buffer.from('stream: Heuristics.Limits.Exceeded.MaxFileSize FOUND\0')
    );
    await expect(service.scan(target)).rejects.toBeInstanceOf(ClamAvUnavailableError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('treats ERROR as an infrastructure failure', async () => {
    const { service, close } = setup(Buffer.from('ERROR\0'));
    await expect(service.scan(target)).rejects.toBeInstanceOf(ClamAvUnavailableError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('treats a reply without a NUL terminator as an infrastructure failure', async () => {
    const { service, close } = setup(Buffer.from('OK'));
    await expect(service.scan(target)).rejects.toBeInstanceOf(ClamAvUnavailableError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('treats a refused connection as an infrastructure failure', async () => {
    const close = jest.fn(async () => {});
    jest.mocked(openSourceInput).mockResolvedValue({ url, close });
    const service = new ClamAvService({
      host: 'clamav',
      port: 3310,
      timeoutMs: 500,
      mediaLoad: {} as MediaLoadClientService,
      connect: jest.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
      fetchFn: jest.fn(async () => new Response(new Uint8Array(bytes))),
    });
    await expect(service.scan(target)).rejects.toBeInstanceOf(ClamAvUnavailableError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('treats a reply that never arrives as a timeout failure', async () => {
    const { service, close, socket } = setup(undefined, false, 25);
    await expect(service.scan(target)).rejects.toBeInstanceOf(ClamAvUnavailableError);
    expect(close).toHaveBeenCalledTimes(1);
    expect(socket.destroyed).toBe(true);
  });

  it('destroys a socket that connects after the scan timed out', async () => {
    const close = jest.fn(async () => {});
    jest.mocked(openSourceInput).mockResolvedValue({ url, close });
    const { socket } = fakeSocket();
    let release!: (peer: Duplex) => void;
    let onConnect!: () => void;
    const connectCalled = new Promise<void>(resolve => {
      onConnect = resolve;
    });
    const connect = jest.fn(() => {
      onConnect();
      return new Promise<Duplex>(resolve => {
        release = resolve;
      });
    });
    const service = new ClamAvService({
      host: 'clamav',
      port: 3310,
      timeoutMs: 10,
      mediaLoad: {} as MediaLoadClientService,
      connect,
      fetchFn: jest.fn(async () => new Response(new Uint8Array(bytes))),
    });
    const scanning = service.scan(target);
    await connectCalled;
    await expect(scanning).rejects.toBeInstanceOf(ClamAvUnavailableError);
    release(socket);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(socket.destroyed).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('survives a second socket error after the reply listener is removed mid-write', async () => {
    const close = jest.fn(async () => {});
    jest.mocked(openSourceInput).mockResolvedValue({ url, close });
    let errored = false;
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, callback) {
        if (!errored) {
          errored = true;
          socket.emit('error', new Error('clamd died'));
          socket.emit('error', new Error('clamd died again'));
        }
        callback();
      },
    });
    const service = new ClamAvService({
      host: 'clamav',
      port: 3310,
      timeoutMs: 500,
      mediaLoad: {} as MediaLoadClientService,
      connect: jest.fn(async () => socket),
      fetchFn: jest.fn(async () => new Response(new Uint8Array(bytes))),
    });
    await expect(service.scan(target)).rejects.toBeInstanceOf(ClamAvUnavailableError);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the loopback source for every outcome and streams bytes to the socket, not a file', async () => {
    const outcomes: Array<[Buffer | undefined, 'error' | 'found' | 'ok']> = [
      [Buffer.from('OK\0'), 'ok'],
      [Buffer.from('FOUND: EICAR\0'), 'found'],
      [Buffer.from('ERROR\0'), 'error'],
    ];
    for (const [reply, outcome] of outcomes) {
      const { service, close, written, pulled } = setup(reply);
      const verdict = await service.scan(target).catch(() => 'error');
      expect(verdict).toBe(outcome);
      expect(pulled).toHaveBeenCalledTimes(2);
      expect(streamedBytes(written)).toEqual(Buffer.from(bytes));
      expect(close).toHaveBeenCalledTimes(1);
    }
  });
});
