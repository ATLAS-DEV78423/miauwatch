/**
 * MPEG-TS work for HLS streams whose audio comes as separate renditions: the video's and each
 * audio rendition's packets are interleaved into one TS file. Every rewrite keeps a packet's 188
 * bytes, so the file's layout is known from the segments' sizes alone:
 *
 * - the video's PMT is replaced by one that also lists each rendition's audio, with its language;
 * - a rendition's audio moves to a PID of its own; its PAT, PMT and other streams become null
 *   packets (PID 0x1FFF), which every demuxer drops;
 * - audio the video variant carries itself, when the playlist does not say what it is, leaves the
 *   PMT: its packets become null packets, or PCR-only packets when they carry the clock.
 */

export const TS_PACKET = 188;
const NULL_PID = 0x1fff;
/** At most this many renditions are added: their PMT entries must fit in one packet. */
export const MAX_AUDIO_RENDITIONS = 8;

export interface PmtStream {
  type: number;
  pid: number;
  descriptors: Uint8Array;
}

/** A program map table, as read from a segment's first packets. */
export interface Pmt {
  pid: number;
  program: number;
  version: number;
  pcrPid: number;
  programInfo: Uint8Array;
  streams: PmtStream[];
}

/** How one stream's packets are rewritten as they are interleaved. */
export interface PacketRule {
  /** The video's PMT: its packets are replaced by `packet` (a combined PMT). */
  pmt?: { pid: number; packet: Uint8Array };
  /** PIDs moved to another PID. */
  remap: Map<number, number>;
  /** PIDs whose packets keep only their PCR (the clock of a stream that left the PMT). */
  pcrOnly: Set<number>;
  /** PIDs whose packets become null packets. */
  drop: Set<number>;
  /** Every PID not remapped becomes a null packet (an audio rendition's). */
  onlyRemapped: boolean;
}

const pidOf = (packet: Uint8Array) => ((packet[1]! & 0x1f) << 8) | packet[2]!;
const startsUnit = (packet: Uint8Array) => (packet[1]! & 0x40) !== 0;

function setPid(packet: Uint8Array, pid: number): void {
  packet[1] = (packet[1]! & 0xe0) | (pid >> 8);
  packet[2] = pid & 0xff;
}

/** Where the payload of a packet starts; -1 when it has none. */
function payloadStart(packet: Uint8Array): number {
  const control = (packet[3]! >> 4) & 0x3;
  if (!(control & 0x1)) return -1;
  const start = control & 0x2 ? 5 + packet[4]! : 4;
  return start < TS_PACKET ? start : -1;
}

/** The PSI section a packet opens (after its pointer field), or null. */
function sectionIn(packet: Uint8Array): Uint8Array | null {
  if (!startsUnit(packet)) return null;
  const start = payloadStart(packet);
  if (start < 0) return null;
  const section = start + 1 + packet[start]!;
  if (section + 3 > TS_PACKET) return null;
  const length = 3 + (((packet[section + 1]! & 0x0f) << 8) | packet[section + 2]!);
  // A table spanning packets is not read: the ones this works with fit in one.
  if (section + length > TS_PACKET) return null;
  return packet.subarray(section, section + length);
}

/**
 * The program a segment's head describes: its PAT's first program and that program's PMT.
 * Null when the head has no complete PAT and PMT (or the PMT spans packets).
 */
export function readProgram(ts: Uint8Array): Pmt | null {
  let pmtPid = -1;
  for (let offset = 0; offset + TS_PACKET <= ts.length; offset += TS_PACKET) {
    const packet = ts.subarray(offset, offset + TS_PACKET);
    if (packet[0] !== 0x47) return null;
    const pid = pidOf(packet);
    if (pid === 0 && pmtPid < 0) {
      const section = sectionIn(packet);
      if (!section || section[0] !== 0x00) continue;
      for (let entry = 8; entry + 4 <= section.length - 4; entry += 4) {
        const program = (section[entry]! << 8) | section[entry + 1]!;
        if (program === 0) continue;
        pmtPid = ((section[entry + 2]! & 0x1f) << 8) | section[entry + 3]!;
        break;
      }
    } else if (pid === pmtPid) {
      const section = sectionIn(packet);
      if (!section || section[0] !== 0x02) continue;
      const infoLength = ((section[10]! & 0x0f) << 8) | section[11]!;
      const streams: PmtStream[] = [];
      let entry = 12 + infoLength;
      const end = section.length - 4;
      while (entry + 5 <= end) {
        const descriptorsLength = ((section[entry + 3]! & 0x0f) << 8) | section[entry + 4]!;
        streams.push({
          type: section[entry]!,
          pid: ((section[entry + 1]! & 0x1f) << 8) | section[entry + 2]!,
          descriptors: section.slice(entry + 5, entry + 5 + descriptorsLength),
        });
        entry += 5 + descriptorsLength;
      }
      return {
        pid,
        program: (section[3]! << 8) | section[4]!,
        version: (section[5]! >> 1) & 0x1f,
        pcrPid: ((section[8]! & 0x1f) << 8) | section[9]!,
        programInfo: section.slice(12, 12 + infoLength),
        streams,
      };
    }
  }
  return null;
}

/**
 * Whether a segment, by its head, opens on a picture that decodes on its own: the packet says so
 * (its random access indicator), or its first slice is one of an H.264 or HEVC keyframe.
 */
export function startsOnKeyframe(ts: Uint8Array): boolean {
  const video = readProgram(ts)?.streams.find(({ type }) => type === 0x1b || type === 0x24);
  let pid = -1;
  const picture: number[] = [];
  for (let offset = 0; offset + TS_PACKET <= ts.length; offset += TS_PACKET) {
    const packet = ts.subarray(offset, offset + TS_PACKET);
    if (packet[0] !== 0x47) return false;
    const start = payloadStart(packet);
    if (start < 0) continue;
    if (pid < 0) {
      if (!startsUnit(packet) || (video && pidOf(packet) !== video.pid)) continue;
      const [zero, none, one, stream] = packet.subarray(start);
      if (zero !== 0 || none !== 0 || one !== 1 || (stream! & 0xf0) !== 0xe0) continue;
      pid = pidOf(packet);
      if (packet[3]! & 0x20 && packet[4]! > 0 && packet[5]! & 0x40) return true;
      picture.push(...packet.subarray(start + 9 + (packet[start + 8] ?? 0)));
    } else if (pidOf(packet) === pid) {
      if (startsUnit(packet)) break;
      picture.push(...packet.subarray(start));
    }
  }
  if (!video) return false;
  for (let at = 0; at + 3 < picture.length; at++) {
    if (picture[at] !== 0 || picture[at + 1] !== 0 || picture[at + 2] !== 1) continue;
    const header = picture[at + 3]!;
    const type = video.type === 0x1b ? header & 0x1f : (header >> 1) & 0x3f;
    if (video.type === 0x1b ? type >= 1 && type <= 5 : type < 32)
      return video.type === 0x1b ? type === 5 : type >= 16 && type <= 21;
  }
  return false;
}

/** Descriptor tags that mark private data (stream type 0x06) as audio: AC-3, E-AC-3, DTS. */
const AUDIO_DESCRIPTORS = new Set([0x6a, 0x7a, 0x7b, 0x81]);
/** MPEG-1/2 audio, AAC (ADTS, LATM), AC-3, DTS, E-AC-3 (ATSC and HDMV types). */
const AUDIO_TYPES = new Set([0x03, 0x04, 0x0f, 0x11, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87]);

function descriptorTags(descriptors: Uint8Array): number[] {
  const tags: number[] = [];
  for (let offset = 0; offset + 2 <= descriptors.length; offset += 2 + descriptors[offset + 1]!)
    tags.push(descriptors[offset]!);
  return tags;
}

export function isAudio(stream: PmtStream): boolean {
  return (
    AUDIO_TYPES.has(stream.type) ||
    (stream.type === 0x06 &&
      descriptorTags(stream.descriptors).some(tag => AUDIO_DESCRIPTORS.has(tag)))
  );
}

/** `descriptors` with its language descriptor (0x0A) replaced by one naming `language`. */
export function withLanguage(descriptors: Uint8Array, language: string): Uint8Array {
  const kept: number[] = [];
  for (let offset = 0; offset + 2 <= descriptors.length; ) {
    const length = 2 + descriptors[offset + 1]!;
    if (descriptors[offset] !== 0x0a) kept.push(...descriptors.subarray(offset, offset + length));
    offset += length;
  }
  const code = [...language.padEnd(3, ' ').slice(0, 3)].map(char => char.charCodeAt(0) & 0x7f);
  return Uint8Array.from([0x0a, 4, ...code, 0, ...kept]);
}

/** Whether `descriptors` already names a language. */
export function hasLanguage(descriptors: Uint8Array): boolean {
  return descriptorTags(descriptors).includes(0x0a);
}

/** ISO 639-1 codes as the three-letter (ISO 639-2/T) codes TS language descriptors carry. */
const ISO_639_2: Record<string, string> = {
  ar: 'ara',
  bg: 'bul',
  ca: 'cat',
  cs: 'ces',
  da: 'dan',
  de: 'deu',
  el: 'ell',
  en: 'eng',
  es: 'spa',
  et: 'est',
  eu: 'eus',
  fa: 'fas',
  fi: 'fin',
  fr: 'fra',
  gl: 'glg',
  he: 'heb',
  hi: 'hin',
  hr: 'hrv',
  hu: 'hun',
  id: 'ind',
  is: 'isl',
  it: 'ita',
  ja: 'jpn',
  ko: 'kor',
  lt: 'lit',
  lv: 'lav',
  ms: 'msa',
  nb: 'nob',
  nl: 'nld',
  no: 'nor',
  pl: 'pol',
  pt: 'por',
  ro: 'ron',
  ru: 'rus',
  sk: 'slk',
  sl: 'slv',
  sr: 'srp',
  sv: 'swe',
  ta: 'tam',
  te: 'tel',
  th: 'tha',
  tr: 'tur',
  uk: 'ukr',
  vi: 'vie',
  zh: 'zho',
};

/** An HLS `LANGUAGE` (BCP 47: `it`, `fr-FR`, `es-419`) as a three-letter code; `und` if none. */
export function iso639(language: string | undefined): string {
  const primary = language?.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  if (/^[a-z]{3}$/.test(primary)) return primary;
  return ISO_639_2[primary] ?? 'und';
}

/** CRC-32/MPEG-2, the checksum closing every PSI section. */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

/** A packet carrying `pmt` as its one section; null when the section does not fit. */
export function pmtPacket(pmt: Pmt): Uint8Array | null {
  const entries = pmt.streams.flatMap(stream => [
    stream.type,
    0xe0 | (stream.pid >> 8),
    stream.pid & 0xff,
    0xf0 | (stream.descriptors.length >> 8),
    stream.descriptors.length & 0xff,
    ...stream.descriptors,
  ]);
  const sectionLength = 9 + pmt.programInfo.length + entries.length + 4;
  const body = Uint8Array.from([
    0x02,
    0xb0 | (sectionLength >> 8),
    sectionLength & 0xff,
    pmt.program >> 8,
    pmt.program & 0xff,
    0xc1 | (pmt.version << 1),
    0,
    0,
    0xe0 | (pmt.pcrPid >> 8),
    pmt.pcrPid & 0xff,
    0xf0 | (pmt.programInfo.length >> 8),
    pmt.programInfo.length & 0xff,
    ...pmt.programInfo,
    ...entries,
  ]);
  // Header (4) and pointer field (1), then the section and its CRC.
  if (5 + body.length + 4 > TS_PACKET) return null;
  const packet = new Uint8Array(TS_PACKET).fill(0xff);
  packet.set([0x47, 0x40 | (pmt.pid >> 8), pmt.pid & 0xff, 0x10, 0], 0);
  packet.set(body, 5);
  const crc = crc32(body);
  packet.set([crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff], 5 + body.length);
  return packet;
}

/** Turns a packet into one carrying only its PCR (a null packet when it has none). */
function keepPcr(packet: Uint8Array): void {
  const hasField = (packet[3]! & 0x20) !== 0 && packet[4]! >= 7;
  if (!hasField || !(packet[5]! & 0x10)) {
    setPid(packet, NULL_PID);
    return;
  }
  const pcr = packet.slice(6, 12);
  const discontinuity = packet[5]! & 0x80;
  // No payload: a stream reader has nothing to start a stream from.
  packet[1] = packet[1]! & ~0x40;
  // A packet without payload must not advance the continuity counter; every packet of this PID
  // now has none, so one fixed counter keeps them in sequence.
  packet[3] = 0x20;
  packet[4] = 183;
  packet[5] = discontinuity | 0x10;
  packet.set(pcr, 6);
  packet.fill(0xff, 12);
}

/** Rewrites one packet in place by `rule`. */
export function rewritePacket(packet: Uint8Array, rule: PacketRule): void {
  if (packet[0] !== 0x47) return;
  const pid = pidOf(packet);
  if (rule.pmt && pid === rule.pmt.pid) {
    if (!startsUnit(packet)) {
      setPid(packet, NULL_PID);
      return;
    }
    const counter = packet[3]! & 0x0f;
    packet.set(rule.pmt.packet);
    packet[3] = (packet[3]! & 0xf0) | counter;
    return;
  }
  const moved = rule.remap.get(pid);
  if (moved !== undefined) setPid(packet, moved);
  else if (rule.pcrOnly.has(pid)) keepPcr(packet);
  else if (rule.onlyRemapped || rule.drop.has(pid)) setPid(packet, NULL_PID);
}

/**
 * The order a group's packets are written in: `order[i]` is the stream the file's `i`-th packet
 * of the group comes from. Each stream's packets are spread evenly over the group, so its
 * timestamps advance with the file; the video (stream 0) leads, so its PAT and PMT come first.
 */
export function interleaveOrder(counts: readonly number[]): Uint8Array {
  const total = counts.reduce((sum, count) => sum + count, 0);
  const order = new Uint8Array(total);
  const taken = counts.map(() => 0);
  for (let index = 0; index < total; index++) {
    let best = -1;
    let bestPosition = 0;
    let bestCount = 1;
    for (let stream = 0; stream < counts.length; stream++) {
      const count = counts[stream]!;
      if (taken[stream]! >= count) continue;
      // Packet n of the video sits at n/count, of an audio stream at (n+1)/count.
      const position = taken[stream]! + (stream === 0 ? 0 : 1);
      if (best < 0 || position * bestCount < bestPosition * count) {
        best = stream;
        bestPosition = position;
        bestCount = count;
      }
    }
    order[index] = best;
    taken[best]!++;
  }
  return order;
}

/** A PID none of `used` has, from 0x1100 up. */
export function freePid(used: Set<number>): number {
  let pid = 0x1100;
  while (used.has(pid)) pid++;
  used.add(pid);
  return pid;
}
