/**
 * A synced track built by real FFmpeg lines up with A: B (a dub, cut, shifted and sped up) goes
 * through `syncedFilter` with the map of its edit, and the result is measured against A, which
 * must find one piece with no offset and no speed change. Skipped where FFmpeg is not installed
 * (it is in the media-load image).
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { syncedFilter, syncedReadStart } from '@miauwatch/service-contracts';
import { afterAll, describe, expect, it } from 'bun:test';

import { measureAudio } from '../../src/av-sync/measure';
import { onsetEnvelope, PCM_RATE } from '../../src/av-sync/onsets';
import type { SyncPiece } from '../../src/av-sync/types';
import { dialogue, edit, effects, mix } from '../av-sync/synthetic';

const ffmpeg = process.env.FFMPEG_PATH ?? Bun.which('ffmpeg');
const LENGTH = 600;

/** 16-bit mono WAV of `pcm` at the envelope's rate. */
function wav(pcm: Float32Array): Buffer {
  const data = Buffer.alloc(pcm.length * 2);
  pcm.forEach((v, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(PCM_RATE, 24);
  header.writeUInt32LE(PCM_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe.skipIf(!ffmpeg)('synced track through FFmpeg', () => {
  const root = mkdtemp(join(tmpdir(), 'synced-ffmpeg-'));
  afterAll(async () => rm(await root, { recursive: true, force: true }));

  const stem = effects(LENGTH, 1);
  const original = mix(stem, dialogue(LENGTH, 2));
  const dub = mix(stem, dialogue(LENGTH, 3));
  const other = mix(effects(LENGTH + 120, 11), dialogue(LENGTH + 120, 12));

  /** B's audio laid onto A's timeline by FFmpeg, as mono PCM at the envelope's rate. */
  /**
   * B's audio laid onto A's timeline by FFmpeg, as mono PCM at the envelope's rate; from `start`
   * as a live conversion runs it (B seeked, `-copyts -start_at_zero`), with the first frame's
   * time on A's timeline.
   */
  async function laid(
    b: Float32Array,
    pieces: SyncPiece[],
    start = 0
  ): Promise<{ pcm: Float32Array; firstSeconds: number }> {
    const dir = await root;
    const input = join(dir, 'b.wav');
    await writeFile(input, wav(b));
    const output = join(dir, 'out.pcm');
    const live =
      start > 0
        ? ['-copyts', '-start_at_zero', '-ss', String(syncedReadStart({ pieces }, LENGTH, start))]
        : [];
    const graph = syncedFilter({ audioIndex: 0, pieces, channels: 2 }, 0, LENGTH, 's0', start);
    const run = async (...out: string[]) => {
      const child = Bun.spawn(
        [
          ffmpeg!,
          '-nostdin',
          '-loglevel',
          'error',
          '-y',
          ...live,
          '-i',
          input,
          '-filter_complex',
          graph,
          '-map',
          '[s0]',
          '-ac',
          '1',
          '-ar',
          String(PCM_RATE),
          ...out,
        ],
        { stdout: 'pipe', stderr: 'pipe' }
      );
      const text = await new Response(child.stdout).text();
      if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
      return text;
    };
    await run('-f', 's16le', output);
    // The first frame's time, in the stream's time base (`#tb 0: 1/8000`)
    const crc = await run('-c:a', 'pcm_s16le', '-f', 'framecrc', '-');
    const base = /#tb 0: (\d+)\/(\d+)/.exec(crc)!;
    const first = crc
      .split('\n')
      .find(line => /^0,/.test(line))!
      .split(',')
      .map(x => x.trim());
    const firstSeconds = (Number(first[1]) * Number(base[1])) / Number(base[2]);
    const bytes = await readFile(output);
    const pcm = new Float32Array(bytes.length / 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readInt16LE(i * 2) / 32768;
    return { pcm, firstSeconds };
  }

  it('undoes an offset, a PAL speed-up and a cut', async () => {
    const rate = 25 / 24;
    const firstEnd = -3 + 200 * rate;
    // B starts 3 s into A, runs 4% fast, and has 8 s of its own between the pieces; A has 15 s
    // B lacks.
    const truth: SyncPiece[] = [
      { aStart: 0, aEnd: 200, bStart: -3, rate },
      { aStart: 215, aEnd: LENGTH, bStart: firstEnd + 8, rate },
    ];
    const duration = truth[1]!.bStart + (LENGTH - 215) * rate + 5;
    const { pcm: out, firstSeconds } = await laid(edit(dub, truth, duration, other), truth);
    expect(firstSeconds).toBe(0);
    // Exactly A's length
    expect(Math.abs(out.length / PCM_RATE - LENGTH)).toBeLessThan(0.01);
    const measured = measureAudio(onsetEnvelope(original), onsetEnvelope(out));
    expect(measured.rejected).toBeNull();
    expect(measured.pieces).toHaveLength(1);
    expect(measured.pieces[0]!.rate).toBe(1);
    expect(Math.abs(measured.pieces[0]!.bStart)).toBeLessThan(0.02);
    // Silence where B has nothing: before B starts, and across the scene B lacks
    const loudness = (from: number, to: number) => {
      let sum = 0;
      for (let i = Math.round(from * PCM_RATE); i < Math.round(to * PCM_RATE); i++)
        sum += out[i]! ** 2;
      return Math.sqrt(sum / ((to - from) * PCM_RATE));
    };
    expect(loudness(0.2, 2.8)).toBeLessThan(1e-3);
    expect(loudness(200.2, 214.8)).toBeLessThan(1e-3);
    expect(loudness(220, 230)).toBeGreaterThan(1e-2);
  }, 60_000);

  it('lays the same track from a later start, at that time, as a live conversion does', async () => {
    const truth: SyncPiece[] = [
      { aStart: 0, aEnd: 200, bStart: 7, rate: 1 },
      { aStart: 215, aEnd: LENGTH, bStart: 215, rate: 1 },
    ];
    const b = edit(dub, truth, LENGTH + 10, other);
    const { pcm: whole } = await laid(b, truth);
    for (const start of [250, 205]) {
      const { pcm: live, firstSeconds } = await laid(b, truth, start);
      expect(Math.abs(firstSeconds - start)).toBeLessThan(0.001);
      expect(Math.abs(live.length / PCM_RATE - (LENGTH - start))).toBeLessThan(0.01);
      // Sample for sample what the whole build has from `start` on (within a sample of shift)
      const offset = Math.round(start * PCM_RATE);
      let worst = 0;
      for (let i = PCM_RATE; i < live.length - PCM_RATE; i += 997) {
        const near = Math.min(...[-1, 0, 1].map(d => Math.abs(live[i]! - whole[offset + i + d]!)));
        worst = Math.max(worst, near);
      }
      expect(worst).toBeLessThan(0.02);
    }
  }, 60_000);
});
