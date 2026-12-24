import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import EncryptedChunkStore from '../../../src/chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
import { TimeCoverageReader } from '../../../src/engine/download/time-coverage';
import type { TorrentAttacher } from '../../../src/engine/download/torrent-attacher';
import type { SegmentTimeline } from '../../../src/engine/download/types';
import type { StorageService } from '../../../src/storage/storage.service';
import { createMockStorage, testConfig } from '../../helpers/engine';
import { pictureSegment } from '../../helpers/ts';

// ---- A Matroska file: a cluster every 10 s, sized as given, cues at the end ----

const bytes = (value: number, length: number) => {
  const buffer = Buffer.alloc(length);
  buffer.writeUIntBE(value, 0, length);
  return buffer;
};
const element = (id: string, content: Buffer) => {
  const size = bytes(content.length, 4);
  size[0]! |= 0x10;
  return Buffer.concat([Buffer.from(id, 'hex'), size, content]);
};
const uint = (id: string, value: number, length = 4) => element(id, bytes(value, length));

/** `shared` puts a second cue, half a step later, in each cluster. */
const matroska = (clusters: number[], step = 10, shared = false) => {
  const duration = Buffer.alloc(8);
  duration.writeDoubleBE(clusters.length * step * 1000);
  const info = element(
    '1549a966',
    Buffer.concat([uint('2ad7b1', 1_000_000), element('4489', duration)])
  );
  const track = (number: number, type: number) =>
    element('ae', Buffer.concat([uint('d7', number, 1), uint('83', type, 1)]));
  const tracks = element('1654ae6b', Buffer.concat([track(1, 1), track(2, 2), track(3, 17)]));
  const seekHead = (position: number) =>
    element(
      '114d9b74',
      element('4dbb', Buffer.concat([uint('53ab', 0x1c53bb6b), uint('53ac', position)]))
    );
  const head = (position: number) => Buffer.concat([seekHead(position), info, tracks]);
  let position = head(0).length;
  const offsets = clusters.map(size => {
    const at = position;
    position += size;
    return at;
  });
  const cue = (time: number, number: number, at: number) =>
    element(
      'bb',
      Buffer.concat([
        uint('b3', time),
        element('b7', Buffer.concat([uint('f7', number, 1), uint('f1', at)])),
      ])
    );
  const cues = element(
    '1c53bb6b',
    Buffer.concat(
      offsets.flatMap((at, index) => [
        cue(index * step * 1000, 1, at),
        ...(shared ? [cue((index + 0.5) * step * 1000, 1, at)] : []),
        // A subtitle's cue is no keyframe
        cue(index * step * 1000 + 500, 3, at),
      ])
    )
  );
  const media = clusters.map(size => element('1f43b675', Buffer.alloc(size - 8)));
  const segment = Buffer.concat([head(position), ...media, cues]);
  const ebml = element('1a45dfa3', Buffer.alloc(4));
  const base = ebml.length + 8;
  return {
    data: Buffer.concat([ebml, element('18538067', segment)]),
    offsets: offsets.map(at => at + base),
    cuesAt: base + position,
  };
};

// ---- An MP4 file: one video sample and one audio sample a second, a keyframe every 10 ----

const box = (type: string, ...content: Buffer[]) => {
  const data = Buffer.concat(content);
  return Buffer.concat([bytes(data.length + 8, 4), Buffer.from(type, 'latin1'), data]);
};
const words = (...values: number[]) => Buffer.concat(values.map(value => bytes(value, 4)));

interface Track {
  size: number;
  /** One chunk each, `count` samples together. */
  offsets: number[];
  /** Samples, a second each. */
  count: number;
  keyframes?: number[];
  /** Seconds each sample lasts, when not one. */
  lengths?: number[];
  /** Seconds from a sample's decoding to its presentation. */
  shifts?: number[];
  /** Entries of an edit list, in seconds: how long, and from where in the track (-1: nothing). */
  edits?: Array<[number, number]>;
}
/** The movie's own timescale, unlike the tracks' 1000. */
const MOVIE_SCALE = 600;

const trak = (handler: string, track: Track) => {
  const { size, offsets, count, keyframes, lengths, shifts, edits } = track;
  const signed = (value: number) => value >>> 0;
  return box(
    'trak',
    ...(edits
      ? [
          box(
            'edts',
            box(
              'elst',
              words(
                0,
                edits.length,
                ...edits.flatMap(([length, from]) => [
                  length * MOVIE_SCALE,
                  signed(from < 0 ? -1 : from * 1000),
                  0x10000,
                ])
              )
            )
          ),
        ]
      : []),
    box(
      'mdia',
      box('mdhd', words(0, 0, 0, 1000, count * 1000, 0)),
      box('hdlr', words(0, 0), Buffer.from(handler, 'latin1'), Buffer.alloc(12)),
      box(
        'minf',
        box(
          'stbl',
          box(
            'stts',
            lengths
              ? words(0, lengths.length, ...lengths.flatMap(length => [1, length * 1000]))
              : words(0, 1, count, 1000)
          ),
          ...(shifts
            ? [
                box(
                  'ctts',
                  words(0, shifts.length, ...shifts.flatMap(shift => [1, signed(shift * 1000)]))
                ),
              ]
            : []),
          box('stsz', words(0, size, count)),
          box('stsc', words(0, 1, 1, count / offsets.length, 1)),
          box('stco', words(0, offsets.length, ...offsets)),
          ...(keyframes ? [box('stss', words(0, keyframes.length, ...keyframes))] : [])
        )
      )
    )
  );
};
const moovOf = (...tracks: Buffer[]) =>
  box('moov', box('mvhd', words(0, 0, 0, MOVIE_SCALE, 0)), ...tracks);

const mp4 = (
  seconds: number,
  videoSize: number,
  audioSize: number,
  video: Partial<Track> = {},
  audio: Partial<Track> = {}
) => {
  const ftyp = box('ftyp', Buffer.alloc(8));
  const mediaStart = ftyp.length + 8;
  const stride = videoSize + audioSize;
  const at = Array.from({ length: seconds }, (_, index) => mediaStart + index * stride);
  const keyframes = Array.from({ length: Math.ceil(seconds / 10) }, (_, index) => index * 10 + 1);
  return {
    data: Buffer.concat([
      ftyp,
      box('mdat', Buffer.alloc(seconds * stride)),
      moovOf(
        trak('vide', { size: videoSize, offsets: at, count: seconds, keyframes, ...video }),
        trak('soun', {
          size: audioSize,
          offsets: at.map(offset => offset + videoSize),
          count: seconds,
          ...audio,
        })
      ),
    ]),
    at,
    moov: mediaStart + seconds * stride,
  };
};

const PIECE = 1024;
const OFFSET = 300;
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true });
});

/** The file stored encrypted in a pack, `OFFSET` bytes in, with only `ranges` of it verified. */
const stored = async (
  data: Buffer,
  name: string,
  ranges: Array<[number, number]>,
  timeline?: SegmentTimeline
) => {
  const location = await mkdtemp(path.join(os.tmpdir(), 'miauwatch-coverage-'));
  directories.push(location);
  const files = [
    { path: 'before.txt', length: OFFSET, offset: 0 },
    { path: name, length: data.length, offset: OFFSET },
  ];
  const layout = { storeName: 'store', filenameSalt: 'salt', pieceLength: PIECE, files };
  const config = testConfig();
  const store = new EncryptedChunkStore(PIECE, {
    path: location,
    name: 'store',
    files,
    encryptionKey: config.getOrThrow('SOURCE_SECURITY_KEY'),
    encryptionVersion: 1,
    filenameSalt: 'salt',
  });
  const all = Buffer.concat([Buffer.alloc(OFFSET), data]);
  const pieces = new Uint8Array(Math.ceil(all.length / PIECE / 8));
  const storage = createMockStorage({
    location,
    encryptedLayout: layout,
    downloadedPieces: pieces,
  });
  const verify = async ([start, end]: [number, number]) => {
    const last = Math.floor((OFFSET + end - 1) / PIECE);
    for (let piece = Math.floor((OFFSET + start) / PIECE); piece <= last; piece++) {
      if (pieces[piece >> 3]! & (0x80 >> piece % 8)) continue;
      await new Promise<void>((resolve, reject) =>
        store.put(piece, all.subarray(piece * PIECE, (piece + 1) * PIECE), error =>
          error ? reject(error) : resolve()
        )
      );
      pieces[piece >> 3]! |= 0x80 >> piece % 8;
    }
  };
  for (const range of ranges) await verify(range);
  let unlocked: Promise<unknown> = Promise.resolve();
  const withAdmissionLock = <T>(_sourceId: number, operation: () => Promise<T>) => {
    const done = unlocked.then(operation);
    unlocked = done;
    return done;
  };
  const reader = new TimeCoverageReader(
    {
      withAdmissionLock,
      getStorageBySource: async () => storage,
      getFiles: async () => [],
    } as unknown as StorageService,
    config,
    { torrentAt: () => (timeline ? { timeline } : undefined) } as unknown as TorrentAttacher
  );
  return {
    verify,
    pieces,
    withAdmissionLock,
    read: (seconds: number, length = 120) => reader.read(1, name, { seconds }, length),
    readFraction: (fraction: number, length = 120) => reader.read(1, name, { fraction }, length),
  };
};

describe('TimeCoverageReader', () => {
  // A quiet first half and a second half ten times the bitrate: an average rate says nothing here
  const sizes = Array.from({ length: 60 }, (_, index) => (index < 30 ? 2_000 : 20_000));

  it('measures a variable-bitrate Matroska file by its cues', async () => {
    const file = matroska(sizes);
    const index: Array<[number, number]> = [
      [0, 300],
      [file.cuesAt, file.data.length],
    ];
    // From the cluster at 300 s to just before the one at 430 s
    const { read, verify } = await stored(file.data, 'film.mkv', [
      ...index,
      [file.offsets[30]!, file.offsets[42]!],
    ]);
    // 305 s starts on the keyframe at 300 s and needs what plays until 425 s
    const short = await read(305);
    expect(short).toMatchObject({ covered: false, durationSeconds: 600 });
    expect(short.verifiedThroughSeconds).toBeGreaterThan(415);
    expect(short.verifiedThroughSeconds).toBeLessThan(425);
    expect(short.ranges.some(range => range.end >= file.offsets[43]!)).toBe(true);

    await verify([file.offsets[42]!, file.offsets[43]!]);
    expect((await read(305)).covered).toBe(true);
    expect((await read(316)).covered).toBe(false);
  });

  it('stops at a hole in the middle, however much follows it', async () => {
    const file = matroska(sizes);
    const { read } = await stored(file.data, 'film.mkv', [
      [0, file.offsets[33]!],
      [file.offsets[35]!, file.data.length],
    ]);
    const coverage = await read(300);
    expect(coverage.covered).toBe(false);
    expect(coverage.verifiedThroughSeconds).toBeLessThanOrEqual(330);
  });

  it('asks for the index first, and claims to know nothing without it', async () => {
    const file = matroska(sizes);
    const { read, verify } = await stored(file.data, 'film.mkv', [[0, file.cuesAt - PIECE * 2]]);
    const coverage = await read(0);
    expect(coverage).toMatchObject({ covered: false, verifiedThroughSeconds: null });
    expect(coverage.ranges).toHaveLength(1);
    expect(coverage.ranges[0]!.start).toBeGreaterThanOrEqual(file.cuesAt - 12);
    await verify([file.cuesAt - PIECE * 2, file.data.length]);
    expect((await read(0)).covered).toBe(true);
  });

  it('ends at the end of the file, and starts from a fraction of it', async () => {
    const file = matroska(sizes);
    const { read, readFraction } = await stored(file.data, 'film.mkv', [
      [0, 300],
      [file.offsets[50]!, file.data.length],
    ]);
    expect(await read(550)).toMatchObject({ covered: true, verifiedThroughSeconds: 600 });
    expect((await readFraction(0.9)).covered).toBe(true);
    expect((await readFraction(0.5)).covered).toBe(false);
    expect((await read(700)).covered).toBe(false);
  });

  it('needs an MP4 file’s audio as well as its picture', async () => {
    const file = mp4(300, 3 * PIECE, 3 * PIECE);
    const moov = file.at.at(-1)! + 6 * PIECE;
    const { read, verify } = await stored(file.data, 'film.mp4', [
      [0, 64],
      [moov, file.data.length],
      // 100 s to 230 s, but for the middle of one second's audio
      [file.at[100]!, file.at[150]! + 3 * PIECE],
      [file.at[151]!, file.at[230]!],
    ]);
    const coverage = await read(105);
    expect(coverage).toMatchObject({ covered: false, durationSeconds: 300 });
    expect(coverage.verifiedThroughSeconds).toBe(150);
    await verify([file.at[150]!, file.at[151]!]);
    expect(await read(105)).toMatchObject({ covered: true, verifiedThroughSeconds: 230 });
    // The keyframe before 99 s is at 90 s, which isn't here
    expect((await read(99)).covered).toBe(false);
  });

  it('counts a cluster that several cues share for each of them', async () => {
    const file = matroska(sizes, 10, true);
    const { read, verify } = await stored(file.data, 'film.mkv', [
      [0, file.offsets[30]! - PIECE],
      [file.offsets[31]! + PIECE, file.data.length],
    ]);
    // Cues at 300 s and 305 s, both in the cluster that is missing
    for (const second of [301, 306]) {
      const coverage = await read(second, 60);
      expect(coverage).toMatchObject({ covered: false, verifiedThroughSeconds: null });
      expect(
        coverage.ranges.some(
          ({ start, end }) => start <= file.offsets[30]! && end >= file.offsets[31]!
        )
      ).toBe(true);
    }
    await verify([file.offsets[30]! - PIECE, file.offsets[31]! + PIECE]);
    expect((await read(306, 60)).covered).toBe(true);
  });

  it('goes by when pictures are shown, not by the order they are decoded in', async () => {
    // A P-frame is decoded two pictures before it is shown, and the two B-frames before it after
    const shifts = Array.from({ length: 300 }, (_, index) =>
      index % 10 === 0 ? 0 : (index % 10) % 3 === 1 ? 2 : -1
    );
    const file = mp4(300, 3 * PIECE, 3 * PIECE, { shifts });
    // All but the P-frame decoded at 151 s, which is shown at 153 s
    const { read } = await stored(file.data, 'film.mp4', [
      [0, file.at[151]!],
      [file.at[151]! + 3 * PIECE, file.data.length],
    ]);
    expect(await read(145)).toMatchObject({ covered: false, verifiedThroughSeconds: 151 });
  });

  it('measures an MP4 on the timeline its edit lists give', async () => {
    // As ffmpeg writes one with B-frames: shown 2 s after decoding, and the edit takes that back.
    // The audio begins 5 s into the film
    const shifted = mp4(
      300,
      3 * PIECE,
      3 * PIECE,
      { shifts: Array(300).fill(2), edits: [[300, 2]] },
      {
        edits: [
          [5, -1],
          [295, 0],
        ],
      }
    );
    const late = await stored(shifted.data, 'film.mp4', [
      [0, shifted.at[150]!],
      [shifted.moov, shifted.data.length],
    ]);
    expect(await late.read(60)).toMatchObject({
      durationSeconds: 300,
      covered: false,
      verifiedThroughSeconds: 150,
    });

    // Only the second minute of the two is the film
    const edits: Array<[number, number]> = [[60, 60]];
    const cut = mp4(120, 3 * PIECE, 3 * PIECE, { edits }, { edits });
    const trimmed = await stored(cut.data, 'film.mp4', [
      [0, 64],
      [cut.moov, cut.data.length],
      [cut.at[60]!, cut.at[95]!],
    ]);
    expect(await trimmed.read(5, 20)).toMatchObject({
      durationSeconds: 60,
      covered: true,
      verifiedThroughSeconds: 35,
    });
    expect((await trimmed.read(40, 20)).covered).toBe(false);

    // And here only its first half
    const half: Array<[number, number]> = [[30, 60]];
    const short = mp4(120, 3 * PIECE, 3 * PIECE, { edits: half }, { edits: half });
    const { read } = await stored(short.data, 'film.mp4', [[0, short.data.length]]);
    expect((await read(0)).durationSeconds).toBe(30);
  });

  it('ends an MP4 with the last picture shown, not the last one decoded', async () => {
    // The last but one is shown last, at 304 s for 5 s; the last one at 303 s for one
    const lengths = Array.from({ length: 300 }, (_, index) => (index === 298 ? 5 : 1));
    const shifts = Array.from({ length: 300 }, (_, index) => (index === 298 ? 6 : 0));
    const file = mp4(300, 3 * PIECE, 3 * PIECE, { lengths, shifts });
    const { read } = await stored(file.data, 'film.mp4', [[0, file.data.length]]);
    expect((await read(0)).durationSeconds).toBe(309);
  });

  it('needs no audio past where its edit list ends it', async () => {
    const file = mp4(120, 3 * PIECE, 3 * PIECE, {}, { edits: [[60, 0]] });
    // All of the picture, but only the first minute of audio
    const { read } = await stored(file.data, 'film.mp4', [
      [0, file.at[60]!],
      ...file.at.slice(60).map((at): [number, number] => [at, at + 3 * PIECE]),
      [file.moov, file.data.length],
    ]);
    for (const [from, seconds] of [
      [50, 5],
      [50, 40],
      [80, 20],
    ])
      expect(await read(from!, seconds)).toMatchObject({
        covered: true,
        verifiedThroughSeconds: 120,
      });

    // From 80 s on, not even the last of it
    const late = await stored(file.data, 'film.mp4', [
      [0, 64],
      ...file.at.slice(80).map((at): [number, number] => [at, at + 3 * PIECE]),
      [file.moov, file.data.length],
    ]);
    expect((await late.read(85, 20)).covered).toBe(true);
  });

  it('knows nothing of an MP4 whose edit list rearranges it', async () => {
    const edits: Array<[number, number]> = [
      [30, 60],
      [30, 0],
    ];
    const file = mp4(120, 3 * PIECE, 3 * PIECE, { edits });
    const { read } = await stored(file.data, 'film.mp4', [[0, file.data.length]]);
    expect(await read(0)).toMatchObject({ covered: false, durationSeconds: null, ranges: [] });
  });

  it('limits the samples of all tracks together', async () => {
    const track: Track = { size: 1, offsets: [24], count: 2_000_000 };
    const file = (tracks: number) =>
      Buffer.concat([
        box('ftyp', Buffer.alloc(8)),
        box('mdat', Buffer.alloc(PIECE)),
        moovOf(trak('vide', track), ...Array(tracks - 1).fill(trak('soun', track))),
      ]);
    const durationOf = async (data: Buffer) => {
      const { read } = await stored(data, 'film.mp4', [[0, data.length]]);
      return (await read(0)).durationSeconds;
    };
    expect(await durationOf(file(2))).toBe(2_000_000);
    expect(await durationOf(file(3))).toBeNull();
  }, 20_000);

  it('waits for a reclaim to finish before it looks', async () => {
    const file = matroska(sizes);
    const { read, pieces, withAdmissionLock } = await stored(file.data, 'film.mkv', [
      [0, file.data.length],
    ]);
    expect((await read(300)).covered).toBe(true);
    let reclaim!: () => void;
    const reclaimed = withAdmissionLock(1, async () => {
      await new Promise<void>(resolve => (reclaim = resolve));
      pieces.fill(0);
    });
    const coverage = read(300);
    await new Promise(resolve => setImmediate(resolve));
    reclaim();
    await reclaimed;
    expect((await coverage).covered).toBe(false);
  });

  describe('an HLS stream', () => {
    const KEYFRAME = pictureSegment([0x67, 0x68, 0x65]);
    const OTHER = pictureSegment([0x41]);
    const LENGTH = 40 * 188;
    /** Thirty segments of 10 s; `keyframes` are the ones that open on one. */
    const hls = (keyframes: number[], ranges: Array<[number, number]>, independent = false) => {
      const data = Buffer.concat(
        Array.from({ length: 30 }, (_, index) => {
          const segment = Buffer.alloc(LENGTH);
          for (let at = 0; at < LENGTH; at += 188) segment.set([0x47, 0x1f, 0xff, 0x10], at);
          segment.set(keyframes.includes(index) ? KEYFRAME : OTHER);
          return segment;
        })
      );
      const points = Array.from({ length: 30 }, (_, index) => ({
        time: index * 10,
        offset: index * LENGTH,
      }));
      return stored(
        data,
        'film.ts',
        ranges.map(([from, to]) => [from * LENGTH, to * LENGTH]),
        { points, duration: 300, independent }
      );
    };

    it('starts at the segment itself when the playlist says each stands alone', async () => {
      const { read } = await hls([], [[10, 30]], true);
      expect((await read(105)).covered).toBe(true);
    });

    it('starts at the last segment seen to open on a keyframe', async () => {
      const { read, verify } = await hls([8, 11], [[9, 30]]);
      // The one at 80 s is still to come: it is what this needs next
      const coverage = await read(105);
      expect(coverage).toMatchObject({ covered: false, verifiedThroughSeconds: null });
      expect(coverage.ranges[0]!.start).toBe(8 * LENGTH);
      expect((await read(115)).covered).toBe(true);
      await verify([8 * LENGTH, 9 * LENGTH]);
      expect((await read(105)).covered).toBe(true);
    });

    it('starts at the first segment whatever it opens on, and gives up on one far back', async () => {
      const { read } = await hls([], [[0, 30]]);
      expect((await read(25)).covered).toBe(true);
      expect(await read(105)).toEqual({
        verifiedThroughSeconds: null,
        covered: false,
        durationSeconds: 300,
        ranges: [],
      });
    });
  });

  it('knows nothing of a file whose index is said to be past its end', async () => {
    const file = matroska(sizes);
    // The seek head's position of the cues: the last 4 bytes before the info element
    const at = file.data.indexOf(Buffer.from('1549a966', 'hex')) - 4;
    file.data.writeUInt32BE(file.data.length * 2, at);
    const { read } = await stored(file.data, 'film.mkv', [[0, 300]]);
    expect(await read(0)).toMatchObject({ covered: false, durationSeconds: null, ranges: [] });
  });

  it('knows nothing of a file with no usable index', async () => {
    const data = Buffer.alloc(20 * PIECE);
    const { read } = await stored(data, 'film.avi', [[0, data.length - PIECE]]);
    expect(await read(0)).toEqual({
      verifiedThroughSeconds: null,
      covered: false,
      durationSeconds: null,
      ranges: [],
    });
    const damaged = await stored(Buffer.alloc(20 * PIECE), 'film.mkv', [[0, 19 * PIECE]]);
    expect((await damaged.read(0)).covered).toBe(false);
  });
});
