import type { HttpLink } from '@miauwatch/service-contracts';
import { afterEach, describe, expect, it } from 'bun:test';

import {
  interleaveOrder,
  iso639,
  type Pmt,
  pmtPacket,
  readProgram,
  rewritePacket,
  startsOnKeyframe,
  TS_PACKET,
  withLanguage,
} from '../../src/engine/download/hls-audio';
import { groupsOf, HlsReader } from '../../src/engine/download/hls-source';
import { patPacket, pictureSegment, program, stream } from '../helpers/ts';

const pidOf = (packet: Uint8Array) => ((packet[1]! & 0x1f) << 8) | packet[2]!;
const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const packets = (data: Uint8Array) =>
  Array.from({ length: data.length / TS_PACKET }, (_, index) =>
    data.subarray(index * TS_PACKET, (index + 1) * TS_PACKET)
  );

/** A payload packet of `pid`; `pcr` puts a PCR in an adaptation field. */
function dataPacket(pid: number, seed: number, counter: number, pcr = false): Uint8Array {
  const packet = new Uint8Array(TS_PACKET);
  for (let index = 4; index < TS_PACKET; index++) packet[index] = (index * 7 + seed) % 251;
  packet.set([0x47, pid >> 8, pid & 0xff, (pcr ? 0x30 : 0x10) | (counter & 0x0f)]);
  if (pcr) packet.set([7, 0x10, 1, 2, 3, 4, 5, 6], 4);
  return packet;
}

/** A TS segment: PAT, PMT, then `count` packets of each payload PID in turn. */
function segment(
  pmt: Pmt,
  payloadPids: number[],
  count: number,
  seed: number
): Uint8Array<ArrayBuffer> {
  const out = [patPacket(pmt.pid), pmtPacket(pmt)!];
  for (let index = 0; index < count; index++)
    for (const pid of payloadPids) out.push(dataPacket(pid, seed + pid, index, pid === pmt.pcrPid));
  return concat(...out);
}

describe('TS helpers', () => {
  it('reads back the PMT it writes, with each stream language', () => {
    const pmt = program(
      [
        stream(0x1b, 0x100),
        stream(0x0f, 0x101, [...withLanguage(new Uint8Array(0), 'ita')]),
        stream(0x06, 0x102, [0x6a, 0]),
      ],
      0x100
    );
    const read = readProgram(concat(patPacket(0x1000), pmtPacket(pmt)!));
    expect(read).toEqual(pmt);
    expect(
      [...read!.streams[1]!.descriptors.subarray(2, 5)].map(c => String.fromCharCode(c)).join('')
    ).toBe('ita');
  });

  it('tells a segment that opens on a keyframe', () => {
    // H.264: parameter sets, then the slice; HEVC keeps the type in other bits
    expect(startsOnKeyframe(pictureSegment([0x09, 0x67, 0x68, 0x65]))).toBe(true);
    expect(startsOnKeyframe(pictureSegment([0x09, 0x67, 0x68, 0x65], { split: true }))).toBe(true);
    expect(startsOnKeyframe(pictureSegment([0x09, 0x41]))).toBe(false);
    expect(startsOnKeyframe(pictureSegment([0x40, 0x26], { type: 0x24 }))).toBe(true);
    expect(startsOnKeyframe(pictureSegment([0x40, 0x02], { type: 0x24 }))).toBe(false);
    // An open GOP's first picture is no IDR, but its packet says playback can start there
    expect(startsOnKeyframe(pictureSegment([0x41], { flagged: true }))).toBe(true);
    expect(startsOnKeyframe(new Uint8Array(TS_PACKET * 4))).toBe(false);
  });

  it('writes the MPEG-2 CRC of the section', () => {
    const packet = pmtPacket(program([stream(0x1b, 0x100)], 0x100))!;
    // A section followed by its CRC checks to zero.
    const length = 3 + (((packet[6]! & 0x0f) << 8) | packet[7]!);
    let crc = 0xffffffff;
    for (const byte of packet.subarray(5, 5 + length)) {
      crc ^= byte << 24;
      for (let bit = 0; bit < 8; bit++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    }
    expect(crc >>> 0).toBe(0);
  });

  it('refuses a PMT that would not fit one packet', () => {
    const many = Array.from({ length: 20 }, (_, index) =>
      stream(0x0f, 0x200 + index, [0x0a, 4, 0x69, 0x74, 0x61, 0, 0x52, 2, 0, 0])
    );
    expect(pmtPacket(program(many, 0x200))).toBeNull();
  });

  it('names languages with three-letter codes', () => {
    expect(['it', 'fr-FR', 'es-419', 'pt_BR', 'eng', 'xx', undefined].map(iso639)).toEqual([
      'ita',
      'fra',
      'spa',
      'por',
      'eng',
      'und',
      'und',
    ]);
  });

  it('spreads each stream over the group, the video first', () => {
    const order = interleaveOrder([10, 2, 3]);
    expect(order.length).toBe(15);
    expect([0, 1, 2].map(s => order.filter(o => o === s).length)).toEqual([10, 2, 3]);
    expect([...order.subarray(0, 2)]).toEqual([0, 0]);
    // No stream bunches up: each audio packet sits near its share of the group.
    const firstAudio = order.indexOf(1);
    expect(firstAudio).toBeGreaterThan(4);
    expect(firstAudio).toBeLessThan(10);
  });

  it('rewrites packets in place without changing their size', () => {
    const remapped = dataPacket(0x100, 1, 5);
    rewritePacket(remapped, {
      remap: new Map([[0x100, 0x1100]]),
      pcrOnly: new Set(),
      drop: new Set(),
      onlyRemapped: true,
    });
    expect(pidOf(remapped)).toBe(0x1100);
    expect(remapped[3]! & 0x0f).toBe(5);

    const other = dataPacket(0x102, 1, 0);
    rewritePacket(other, {
      remap: new Map(),
      pcrOnly: new Set(),
      drop: new Set(),
      onlyRemapped: true,
    });
    expect(pidOf(other)).toBe(0x1fff);

    const clock = dataPacket(0x101, 1, 3, true);
    rewritePacket(clock, {
      remap: new Map(),
      pcrOnly: new Set([0x101]),
      drop: new Set(),
      onlyRemapped: false,
    });
    expect(pidOf(clock)).toBe(0x101);
    expect(clock[1]! & 0x40).toBe(0);
    expect(clock[3]! >> 4).toBe(0x2);
    expect(clock[3]! & 0x0f).toBe(0);
    const nextClock = dataPacket(0x101, 1, 4, true);
    rewritePacket(nextClock, {
      remap: new Map(),
      pcrOnly: new Set([0x101]),
      drop: new Set(),
      onlyRemapped: false,
    });
    expect(nextClock[3]).toBe(clock[3]);
    expect([...clock.subarray(4, 12)]).toEqual([183, 0x10, 1, 2, 3, 4, 5, 6]);
    expect(clock.subarray(12).every(byte => byte === 0xff)).toBe(true);

    const replacement = pmtPacket(program([stream(0x1b, 0x100)], 0x100))!;
    const pmt = pmtPacket(program([stream(0x1b, 0x100), stream(0x0f, 0x101)], 0x100))!;
    pmt[3] = 0x17;
    rewritePacket(pmt, {
      pmt: { pid: 0x1000, packet: replacement },
      remap: new Map(),
      pcrOnly: new Set(),
      drop: new Set(),
      onlyRemapped: false,
    });
    expect([...pmt.subarray(4)]).toEqual([...replacement.subarray(4)]);
    expect(pmt[3]! & 0x0f).toBe(7);
  });
});

describe('groupsOf', () => {
  const entries = (durations: Array<number | undefined>) =>
    durations.map(duration => ({
      url: new URL('https://x/s.ts'),
      ...(duration === undefined ? {} : { duration }),
    }));

  it('pairs segments one to one when both list as many', () => {
    // EXTINF sums that drift apart (here by 0.7 s) do not move a segment to another group.
    expect(groupsOf(entries([6.006, 6.006, 6.006]), entries([5.8, 5.8, 6.4]))).toEqual([0, 1, 2]);
    expect(groupsOf(entries([undefined, 6]), entries([6, 6]))).toEqual([0, 1]);
  });

  it('puts each audio segment with the video segment starting nearest to it', () => {
    expect(groupsOf(entries([6, 6, 6]), entries([4, 4, 4, 4, 2]))).toEqual([0, 1, 1, 2, 2]);
    expect(groupsOf(entries([6, 6]), entries([2, 2, 2, 2, 2, 2]))).toEqual([0, 0, 1, 1, 1, 1]);
  });

  it('cannot line up renditions without durations that list other counts', () => {
    expect(groupsOf(entries([undefined, 6]), entries([6, 6, 6]))).toBeNull();
  });
});

describe('HlsReader with audio renditions', () => {
  let stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops) stop();
    stops = [];
  });

  let masterReads = 0;
  const VIDEO = 0x100;
  const MUXED = 0x101;
  // The variant: video and the audio it carries itself (with the clock); renditions: audio only.
  const variantPmt = program([stream(0x1b, VIDEO), stream(0x0f, MUXED)], MUXED);
  const audioPmt = program([stream(0x0f, 0x100), stream(0x15, 0x102)], 0x100);
  const videoSegments = [0, 1, 2].map(index =>
    segment(variantPmt, [VIDEO, VIDEO, VIDEO, MUXED], 40, index)
  );
  const audioSegments = (seed: number) =>
    [0, 1, 2].map(index => segment(audioPmt, [0x100, 0x100, 0x102], 6, seed + index));
  const italian = audioSegments(50);
  const english = audioSegments(90);

  function host(
    options: {
      master?: string;
      audioBody?: Uint8Array<ArrayBuffer>;
      badEnglish?: boolean;
      /** Playlists with a discontinuity before their last segment. */
      discontinuous?: string[];
      /** The Italian rendition's last segment carries its audio on another PID. */
      renumberedItalian?: boolean;
    } = {}
  ) {
    const bodies = new Map<string, Uint8Array<ArrayBuffer>>();
    videoSegments.forEach((body, index) => bodies.set(`/v${index}.ts`, body));
    italian.forEach((body, index) => bodies.set(`/it${index}.ts`, options.audioBody ?? body));
    english.forEach((body, index) =>
      bodies.set(`/en${index}.ts`, options.badEnglish ? (options.audioBody ?? body) : body)
    );
    if (options.renumberedItalian)
      bodies.set('/it2.ts', segment(program([stream(0x0f, 0x200)], 0x200), [0x200], 6, 52));
    bodies.set('/sub0.vtt', new TextEncoder().encode('WEBVTT\n\n00:00.000 --> 00:01.000\nCiao\n'));
    const media = (prefix: string) =>
      '#EXTM3U\n#EXT-X-TARGETDURATION:6\n' +
      [0, 1, 2]
        .map(
          index =>
            (index === 2 && options.discontinuous?.includes(prefix)
              ? '#EXT-X-DISCONTINUITY\n'
              : '') + `#EXTINF:6.0,\n/${prefix}${index}.ts`
        )
        .join('\n') +
      '\n#EXT-X-ENDLIST\n';
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/master.m3u8') masterReads++;
        if (path === '/master.m3u8')
          return new Response(
            options.master ??
              '#EXTM3U\n' +
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",URI="en.m3u8"\n' +
                '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Italiano",LANGUAGE="it",DEFAULT=YES,URI="it.m3u8"\n' +
                '#EXT-X-STREAM-INF:BANDWIDTH=5000,AUDIO="a"\nv.m3u8\n'
          );
        const playlist = /^\/(v|it|en)\.m3u8$/.exec(path);
        if (playlist) return new Response(media(playlist[1]!));
        if (path === '/subs.m3u8')
          return new Response('#EXTM3U\n#EXTINF:18,\n/sub0.vtt\n#EXT-X-ENDLIST\n');
        const body = bodies.get(path);
        if (!body) return new Response('missing', { status: 404 });
        const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
        if (!range) return new Response(body);
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), body.length - 1);
        return new Response(body.slice(start, end + 1), {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${body.length}` },
        });
      },
    });
    stops.push(() => server.stop(true));
    return `http://127.0.0.1:${server.port}`;
  }

  const reader = () =>
    new HlsReader({
      fetch: (url, init) => fetch(url, init as RequestInit),
      resolve: async () => [],
      allowInternal: true,
    });
  const link = (base: string): HttpLink => ({
    url: `${base}/master.m3u8`,
    headers: {},
    format: 'hls',
  });

  async function readAll(iterable: AsyncIterable<Uint8Array>) {
    const parts: Uint8Array[] = [];
    for await (const part of iterable) parts.push(part);
    return concat(...parts);
  }

  it('interleaves every rendition into one TS file whose PMT names each language', async () => {
    const hls = reader();
    const source = link(host());
    const layout = await hls.layout(source, 'video');
    const total = [...videoSegments, ...italian, ...english].reduce((sum, s) => sum + s.length, 0);
    expect(layout.length).toBe(total);
    expect(layout.mux?.groups.length).toBe(3);

    const file = await readAll(hls.read(layout, source, 0, layout.length - 1));
    expect(file.length).toBe(total);
    const all = packets(file);
    expect(all.every(packet => packet[0] === 0x47)).toBe(true);
    expect(pidOf(all[0]!)).toBe(0);

    const pmt = readProgram(file)!;
    // The default rendition first; the variant's own, unnamed audio is gone from the program.
    expect(pmt.streams.map(s => [s.type, s.pid])).toEqual([
      [0x1b, VIDEO],
      [0x0f, 0x1100],
      [0x0f, 0x1101],
    ]);
    const language = (index: number) =>
      String.fromCharCode(...pmt.streams[index]!.descriptors.subarray(2, 5));
    expect([language(1), language(2)]).toEqual(['ita', 'eng']);
    expect(pmt.pcrPid).toBe(MUXED);

    const count = (pid: number) => all.filter(packet => pidOf(packet) === pid).length;
    expect(count(VIDEO)).toBe(3 * 40 * 3);
    // Each rendition's audio, and none of its tables or other streams, under its new PID.
    expect(count(0x1100)).toBe(3 * 6 * 2);
    expect(count(0x1101)).toBe(3 * 6 * 2);
    // The variant's own audio only keeps its clock: packets with no payload.
    const clock = all.filter(packet => pidOf(packet) === MUXED);
    expect(clock.length).toBe(3 * 40);
    expect(clock.every(packet => (packet[3]! & 0x30) === 0x20)).toBe(true);

    // The rendition's audio bytes arrive intact and in order.
    const italianAudio = concat(
      ...italian.flatMap(body => packets(body).filter(packet => pidOf(packet) === 0x100))
    );
    const muxedItalian = concat(...all.filter(packet => pidOf(packet) === 0x1100));
    expect(muxedItalian.length).toBe(italianAudio.length);
    for (let index = 0; index < muxedItalian.length; index += TS_PACKET) {
      expect([...muxedItalian.subarray(index + 3, index + TS_PACKET)]).toEqual([
        ...italianAudio.subarray(index + 3, index + TS_PACKET),
      ]);
    }

    // Any range reads the same bytes as the whole file.
    for (const [start, end] of [
      [0, 0],
      [5, 400],
      [layout.mux!.groups[1]!.offset - 100, layout.mux!.groups[1]!.offset + 1000],
      [layout.length - 300, layout.length - 1],
    ] as const) {
      expect(await readAll(hls.read(layout, source, start, end))).toEqual(
        file.slice(start, end + 1)
      );
    }
  });

  it('starts from an inline master playlist, with the link headers on what it names', async () => {
    const seen: string[] = [];
    const hls = new HlsReader({
      fetch: (url, init) => {
        seen.push(`${url.pathname} ${new Headers(init.headers).get('referer')}`);
        return fetch(url, init as RequestInit);
      },
      resolve: async () => [],
      allowInternal: true,
    });
    const base = host();
    masterReads = 0;
    const source: HttpLink = {
      url: `${base}/v.m3u8`,
      headers: { referer: 'https://site.example/' },
      format: 'hls',
      playlist:
        '#EXTM3U\n' +
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Italiano",LANGUAGE="it",DEFAULT=YES,URI="${base}/it.m3u8"\n` +
        `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Italiano",LANGUAGE="it",URI="${base}/subs.m3u8"\n` +
        `#EXT-X-STREAM-INF:BANDWIDTH=5000,AUDIO="a",SUBTITLES="s"\n${base}/v.m3u8\n`,
    };
    const layout = await hls.layout(source, 'video');
    expect(masterReads).toBe(0);
    expect(layout.mux?.groups.length).toBe(3);
    const pmt = readProgram(await readAll(hls.read(layout, source, 0, layout.length - 1)))!;
    expect(pmt.streams.map(s => [s.type, s.pid])).toEqual([
      [0x1b, VIDEO],
      [0x0f, 0x1100],
    ]);
    expect(String.fromCharCode(...pmt.streams[1]!.descriptors.subarray(2, 5))).toBe('ita');
    expect(layout.subtitles.map(file => [file.language, file.segments.length])).toEqual([
      ['it', 1],
    ]);
    // Every playlist it names was read with the provider's headers, the subtitles' too.
    expect(seen.filter(line => line.endsWith('.m3u8 https://site.example/')).sort()).toEqual([
      '/it.m3u8 https://site.example/',
      '/subs.m3u8 https://site.example/',
      '/v.m3u8 https://site.example/',
    ]);
    // Another inline playlist at the same URL is another layout.
    const other = await hls.layout(
      {
        ...source,
        playlist: `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000\n${base}/v.m3u8\n`,
      },
      'video'
    );
    expect(other).not.toBe(layout);
    expect(other.mux).toBeUndefined();
  });

  it('refuses an inline master playlist with a relative URI', async () => {
    const base = host();
    const error = await reader()
      .layout(
        {
          url: `${base}/v.m3u8`,
          headers: {},
          format: 'hls',
          playlist:
            '#EXTM3U\n' +
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="it",URI="it.m3u8"\n' +
            `#EXT-X-STREAM-INF:BANDWIDTH=5000,AUDIO="a"\n${base}/v.m3u8\n`,
        },
        'video'
      )
      .catch(error => error);
    expect(error).toMatchObject({ status: 'add_error' });
    expect(error.message).toContain('relative URI');
  });

  it('goes on learning a layout its caller stopped waiting for, and shares it', async () => {
    const hls = reader();
    const base = host();
    masterReads = 0;
    const gaveUp = new AbortController();
    const first = hls.layout(link(base), 'video', gaveUp.signal);
    gaveUp.abort(new Error('the backend gave up'));
    await expect(first).rejects.toThrow('the backend gave up');
    // The same link sent again (a new object) joins the layout still being learned.
    const layout = await hls.layout(link(base), 'video');
    expect(layout.mux?.groups.length).toBe(3);
    expect(masterReads).toBe(1);
    // Other credentials are another layout.
    await hls.layout({ ...link(base), headers: { authorization: 'other' } }, 'video');
    expect(masterReads).toBe(2);
  });

  it('keeps the audio the variant carries when the playlist names it', async () => {
    const hls = reader();
    const source = link(
      host({
        master:
          '#EXTM3U\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de",DEFAULT=YES\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Italiano",LANGUAGE="it",URI="it.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=5000,AUDIO="a"\nv.m3u8\n',
      })
    );
    const layout = await hls.layout(source, 'video');
    const file = await readAll(hls.read(layout, source, 0, layout.length - 1));
    const pmt = readProgram(file)!;
    expect(pmt.streams.map(s => s.pid)).toEqual([VIDEO, MUXED, 0x1100]);
    expect(String.fromCharCode(...pmt.streams[1]!.descriptors.subarray(2, 5))).toBe('deu');
    expect(
      packets(file)
        .filter(packet => pidOf(packet) === MUXED)
        .every(p => (p[3]! & 0x10) !== 0)
    ).toBe(true);
  });

  it('keeps the audio the variant carries when the playlist lists it without a language', async () => {
    const hls = reader();
    const source = link(
      host({
        master:
          '#EXTM3U\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Main",DEFAULT=YES\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Italiano",LANGUAGE="it",URI="it.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=5000,AUDIO="a"\nv.m3u8\n',
      })
    );
    const layout = await hls.layout(source, 'video');
    const file = await readAll(hls.read(layout, source, 0, layout.length - 1));
    const pmt = readProgram(file)!;
    expect(pmt.streams.map(s => s.pid)).toEqual([VIDEO, MUXED, 0x1100]);
    expect(pmt.streams[1]!.descriptors.length).toBe(0);
  });

  it('lists the default rendition ahead of the audio the variant carries', async () => {
    const hls = reader();
    const source = link(
      host({
        master:
          '#EXTM3U\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de"\n' +
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Italiano",LANGUAGE="it",DEFAULT=YES,URI="it.m3u8"\n' +
          '#EXT-X-STREAM-INF:BANDWIDTH=5000,AUDIO="a"\nv.m3u8\n',
      })
    );
    const layout = await hls.layout(source, 'video');
    const file = await readAll(hls.read(layout, source, 0, layout.length - 1));
    expect(readProgram(file)!.streams.map(s => s.pid)).toEqual([VIDEO, 0x1100, MUXED]);
  });

  it('joins streams across discontinuities that keep their numbering', async () => {
    const hls = reader();
    const source = link(host({ discontinuous: ['v', 'it'] }));
    const layout = await hls.layout(source, 'video');
    const file = await readAll(hls.read(layout, source, 0, layout.length - 1));
    expect(readProgram(file)!.streams.map(s => s.pid)).toEqual([VIDEO, 0x1100, 0x1101]);
  });

  it('leaves out a rendition numbered anew after a discontinuity', async () => {
    const hls = reader();
    const source = link(host({ discontinuous: ['it'], renumberedItalian: true }));
    const layout = await hls.layout(source, 'video');
    const file = await readAll(hls.read(layout, source, 0, layout.length - 1));
    const pmt = readProgram(file)!;
    expect(pmt.streams.map(s => s.pid)).toEqual([VIDEO, 0x1100]);
    expect(String.fromCharCode(...pmt.streams[1]!.descriptors.subarray(2, 5))).toBe('eng');
  });

  it('leaves out a rendition that is not TS', async () => {
    const hls = reader();
    const source = link(host({ audioBody: new Uint8Array(4000).fill(0xff) }));
    const layout = await hls.layout(source, 'video');
    const file = await readAll(hls.read(layout, source, 0, layout.length - 1));
    const pmt = readProgram(file)!;
    expect(pmt.streams.map(s => s.pid)).toEqual([VIDEO, 0x1100]);
    expect(String.fromCharCode(...pmt.streams[1]!.descriptors.subarray(2, 5))).toBe('eng');
    expect(layout.length).toBe(
      [...videoSegments, ...english].reduce((sum, s) => sum + s.length, 0)
    );
  });

  it('plays the audio the variant carries when no rendition can join', async () => {
    const hls = reader();
    const source = link(host({ audioBody: new Uint8Array(4000).fill(0xff), badEnglish: true }));
    const layout = await hls.layout(source, 'video');
    expect(layout.mux).toBeUndefined();
    expect(await readAll(hls.read(layout, source, 0, layout.length - 1))).toEqual(
      concat(...videoSegments)
    );
  });

  it('refuses a video without audio when no rendition can join', async () => {
    const silent = program([stream(0x1b, VIDEO)], VIDEO);
    videoSegments.splice(0, 3, ...[0, 1, 2].map(index => segment(silent, [VIDEO], 40, index)));
    try {
      const source = link(host({ audioBody: new Uint8Array(4000).fill(0xff), badEnglish: true }));
      await expect(reader().layout(source, 'video')).rejects.toThrow('audio apart');
    } finally {
      videoSegments.splice(
        0,
        3,
        ...[0, 1, 2].map(index => segment(variantPmt, [VIDEO, VIDEO, VIDEO, MUXED], 40, index))
      );
    }
  });
});
