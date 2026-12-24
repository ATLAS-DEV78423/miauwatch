import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'bun:test';

import { decodeArgs, onsetEnvelopeOf } from '../../src/av-sync/decode';
import { onsetEnvelope } from '../../src/av-sync/onsets';
import { effects } from './synthetic';

const root = await mkdtemp(join(tmpdir(), 'av-sync-decode-'));
afterAll(() => rm(root, { recursive: true, force: true }));
const decoder = join(root, 'ffmpeg');
await writeFile(
  decoder,
  `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, 'fake-decoder.ts')}" "$@"\n`
);
await chmod(decoder, 0o755);

describe('onsetEnvelopeOf', () => {
  it('asks FFmpeg for one track as mono 8 kHz PCM', () => {
    const args = decodeArgs('/media/film.mkv', 2);
    expect(args.slice(args.indexOf('-map'), args.indexOf('-map') + 2)).toEqual(['-map', '0:a:2']);
    expect(args.join(' ')).toContain('-ac 1 -ar 8000 -f s16le pipe:1');
  });

  it('streams the decoded PCM into the onset envelope', async () => {
    const pcm = effects(30, 5).map(v => Math.max(-1, Math.min(32767 / 32768, v)));
    const bytes = Buffer.alloc(pcm.length * 2);
    pcm.forEach((v, i) => bytes.writeInt16LE(Math.round(v * 32768), i * 2));
    const input = join(root, 'film.pcm');
    await writeFile(input, bytes);
    const quantized = Float32Array.from(pcm, v => Math.round(v * 32768) / 32768);

    const envelope = await onsetEnvelopeOf(input, 0, decoder);
    expect(envelope.length).toBe(onsetEnvelope(quantized).length);
    expect(Array.from(envelope)).toEqual(Array.from(onsetEnvelope(quantized)));
  });

  it("fails with FFmpeg's error", async () => {
    process.env.FAKE_DECODER_EXIT = '1';
    try {
      await expect(onsetEnvelopeOf(join(root, 'none'), 3, decoder)).rejects.toThrow(
        'FFmpeg exited with 1: Stream map matches no streams.'
      );
    } finally {
      delete process.env.FAKE_DECODER_EXIT;
    }
  });
});
