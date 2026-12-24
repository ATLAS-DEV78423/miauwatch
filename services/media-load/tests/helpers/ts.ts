import { type Pmt, pmtPacket, TS_PACKET } from '../../src/engine/download/hls-audio';

export function patPacket(pmtPid: number): Uint8Array {
  // A PAT for program 1 at `pmtPid`; its CRC isn't checked by the reader.
  const packet = new Uint8Array(TS_PACKET).fill(0xff);
  packet.set([0x47, 0x40, 0x00, 0x10, 0x00]);
  packet.set([0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe0 | (pmtPid >> 8), pmtPid & 0xff], 5);
  packet.set([0, 0, 0, 0], 17);
  return packet;
}

export const program = (streams: Pmt['streams'], pcrPid: number): Pmt => ({
  pid: 0x1000,
  program: 1,
  version: 0,
  pcrPid,
  programInfo: new Uint8Array(0),
  streams,
});
export const stream = (type: number, pid: number, descriptors: number[] = []) => ({
  type,
  pid,
  descriptors: Uint8Array.from(descriptors),
});

const VIDEO = 0x100;

/**
 * A segment opening on one picture made of `units` (the first byte of each NAL unit), `type` H.264
 * or HEVC; `flagged` sets the packet's random access indicator. `split` puts the picture's data in
 * a second packet.
 */
export function pictureSegment(
  units: number[],
  { type = 0x1b, flagged = false, split = false } = {}
): Buffer {
  const packet = (payload: number[], first: boolean) => {
    const data = Buffer.alloc(TS_PACKET, 0xff);
    const adaptation = first && flagged ? [1, 0x40] : [];
    data.set([
      0x47,
      (first ? 0x40 : 0) | (VIDEO >> 8),
      VIDEO & 0xff,
      adaptation.length ? 0x30 : 0x10,
    ]);
    data.set([...adaptation, ...payload], 4);
    return data;
  };
  const pes = [0, 0, 1, 0xe0, 0, 0, 0x80, 0, 0];
  const picture = units.flatMap(unit => [0, 0, 1, unit, 0x55, 0x55]);
  return Buffer.concat([
    patPacket(0x1000),
    pmtPacket(program([stream(type, VIDEO), stream(0x0f, 0x101)], VIDEO))!,
    ...(split ? [packet(pes, true), packet(picture, false)] : [packet([...pes, ...picture], true)]),
    // The next picture, a keyframe that must not count for the first
    packet([...pes, 0, 0, 1, type === 0x1b ? 0x65 : 0x26], true).fill(0xff, 40),
  ]);
}
