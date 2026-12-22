import { describe, expect, it } from 'bun:test';

import { mapTime, MEASURE_VERSION, type SyncPiece, type SyncResult } from '../../src/av-sync/types';
import { parseFrames, videoArgs, videoEnvelope, type VideoSource } from '../../src/av-sync/video';
import { checkWithVideo } from '../../src/av-sync/video-check';
import { shots, syntheticVideo } from './synthetic';

const LENGTH = 600;
const FILM = shots(LENGTH, 1);
const FILLER = shots(LENGTH + 120, 2);
const A_FPS = 24000 / 1001;
const A = syntheticVideo(FILM, [{ aStart: 0, aEnd: LENGTH, bStart: 0, rate: 1 }], A_FPS, LENGTH);

/** A measured map, as `measureAudio` returns it. */
const audioMap = (pieces: SyncPiece[]): SyncResult => ({
  pieces,
  confidence: 0.9,
  rejected: null,
  method: 'audio-onsets',
  version: MEASURE_VERSION,
  windows: 16,
  anchors: [],
  inliers: 16,
});

/** The film's shot change nearest `t`: releases are edited at shot changes. */
const shotNear = (t: number) => FILM.reduce((x, y) => (Math.abs(y - t) < Math.abs(x - t) ? y : x));

describe('video frames', () => {
  it('reads FFmpeg scdet output', () => {
    const text = [
      'frame:0    pts:0       pts_time:12.5',
      'lavfi.scd.mafd=0.000',
      'lavfi.scd.score=0.000',
      'frame:1    pts:42      pts_time:12.542',
      'lavfi.scd.mafd=21.3',
      'lavfi.scd.score=15.25',
      '',
    ].join('\n');
    expect(parseFrames(text)).toEqual([
      { t: 12.5, score: 0 },
      { t: 12.542, score: 15.25 },
    ]);
  });

  it('asks FFmpeg for a window on the file timeline', () => {
    const args = videoArgs('/media/film.mkv', 61.5, 20).join(' ');
    expect(args).toContain('-copyts -start_at_zero -ss 61.500 -t 20.000 -i /media/film.mkv');
    expect(args).toContain('scdet=threshold=100,metadata=mode=print:file=-');
  });

  it('spreads each frame over neighbouring samples', () => {
    const envelope = videoEnvelope([{ t: 1.02, score: 8 }], 1, 0.1);
    expect(Array.from(envelope)).toEqual([2, 4, 8, 4, 2, 0, 0, 0, 0, 0]);
  });
});

describe('checkWithVideo', () => {
  it('agrees with a right map, across a PAL speed-up', async () => {
    const rate = 24000 / 1001 / 25;
    const pieces = [{ aStart: 0, aEnd: LENGTH, bStart: 6.5, rate }];
    const B = syntheticVideo(FILM, pieces, 25, LENGTH * rate + 10, FILLER);
    const result = await checkWithVideo(audioMap(pieces), A, B);
    expect(result.video!.verdict).toBe('agrees');
    expect(result.video!.matched).toBeGreaterThanOrEqual(5);
    expect(Math.abs(result.video!.skew)).toBeLessThan(0.03);
    expect(result.pieces).toEqual(pieces);
    // Only the windows were decoded.
    expect(A.decoded).toBeLessThan(LENGTH / 2);
  });

  it("measures B's own audio-to-video delay without moving the map", async () => {
    const pieces = [{ aStart: 0, aEnd: LENGTH, bStart: 2, rate: 1 }];
    const pictures = [{ ...pieces[0], bStart: 2.12 }];
    const B = syntheticVideo(FILM, pictures, 25, LENGTH + 5, FILLER);
    const result = await checkWithVideo(audioMap(pieces), A, B);
    expect(result.video!.verdict).toBe('agrees');
    expect(Math.abs(result.video!.skew - 0.12)).toBeLessThan(0.03);
    expect(result.pieces).toEqual(pieces);
  });

  it('rejects a map the pictures contradict', async () => {
    const truth = [{ aStart: 0, aEnd: LENGTH, bStart: 6.5, rate: 1 }];
    const B = syntheticVideo(FILM, truth, 25, LENGTH + 10, FILLER);
    const wrong = [{ ...truth[0], bStart: 10.5 }];
    const result = await checkWithVideo(audioMap(wrong), A, B);
    expect(result.video!.verdict).toBe('disagrees');
    expect(result.rejected).toBe('video-disagrees');
    expect(result.pieces).toEqual([]);
  });

  it('says nothing about long takes', async () => {
    const takes = shots(LENGTH, 3, 60).filter((_, i) => i % 3 === 0);
    const still = syntheticVideo(
      takes,
      [{ aStart: 0, aEnd: LENGTH, bStart: 0, rate: 1 }],
      24,
      LENGTH
    );
    const pieces = [{ aStart: 0, aEnd: LENGTH, bStart: 1, rate: 1 }];
    const B = syntheticVideo(takes, pieces, 25, LENGTH + 2);
    const result = await checkWithVideo(audioMap(pieces), still, B);
    expect(result.video!.verdict).toBe('unconfirmed');
    expect(result.pieces).toEqual(pieces);
  });

  it('moves a cut onto the shot changes when B lacks a scene', async () => {
    const [from, to] = [shotNear(300), shotNear(340)];
    const truth = [
      { aStart: 0, aEnd: from, bStart: 5, rate: 1 },
      { aStart: to, aEnd: LENGTH, bStart: 5 + from, rate: 1 },
    ];
    const B = syntheticVideo(FILM, truth, 25, LENGTH, FILLER);
    // Through a dub, audio put the cut 6.3 s late.
    const off = 6.3;
    const measured = [
      { ...truth[0], aEnd: from + off },
      { ...truth[1], aStart: to + off, bStart: truth[1].bStart + off },
    ];
    const result = await checkWithVideo(audioMap(measured), A, B);
    expect(result.video!.cutsSnapped).toBe(1);
    expect(Math.abs(result.pieces[0].aEnd - from)).toBeLessThan(0.05);
    expect(Math.abs(result.pieces[1].aStart - to)).toBeLessThan(0.05);
    expect(Math.abs(mapTime(result.pieces, to + 1)! - mapTime(truth, to + 1)!)).toBeLessThan(1e-9);
  });

  it('moves a cut onto the shot changes when B adds a scene', async () => {
    const at = shotNear(360);
    const truth = [
      { aStart: 0, aEnd: at, bStart: 2, rate: 1 },
      { aStart: at, aEnd: LENGTH, bStart: 32 + at, rate: 1 },
    ];
    const B = syntheticVideo(FILM, truth, 25, LENGTH + 40, FILLER);
    const measured = [
      { ...truth[0], aEnd: at - 8.1 },
      { ...truth[1], aStart: at - 8.1, bStart: truth[1].bStart - 8.1 },
    ];
    const result = await checkWithVideo(audioMap(measured), A, B);
    expect(result.video!.cutsSnapped).toBe(1);
    expect(Math.abs(result.pieces[0].aEnd - at)).toBeLessThan(0.05);
    expect(result.pieces[1].aStart).toBe(result.pieces[0].aEnd);
  });

  it('keeps a cut inside a piece shorter than the reach', async () => {
    // One shot change, 4 s before a 3 s piece starts, lines up on both pieces.
    const cut = 296;
    const still = (at: number): VideoSource => ({
      frames: async (start, length) =>
        start <= at && at < start + length ? [{ t: at, score: 40 }] : [],
    });
    const pieces = [
      { aStart: 300, aEnd: 303, bStart: 300, rate: 1 },
      { aStart: 303, aEnd: LENGTH, bStart: 303, rate: 1 },
    ];
    const result = await checkWithVideo(audioMap(pieces), still(cut), still(cut));
    expect(result.pieces).toEqual(pieces);
  });
});
