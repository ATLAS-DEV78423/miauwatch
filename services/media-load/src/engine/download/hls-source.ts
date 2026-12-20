import type { HttpLink } from '@miauwatch/service-contracts';

import { ErrorWithStatus } from '../../lib/errors';
import {
  bodyChunks,
  contentLength,
  contentRangeStart,
  contentRangeTotal,
  guardedRequest,
  headersFor,
  type HttpAnswer,
  LinkRefusedError,
  type RequestOptions,
} from './http-request';

/**
 * An HLS stream as one file: its MPEG-TS segments, concatenated, are a valid TS file (a single
 * rendition's segments continue each other's timestamps). The file's layout is learned up front:
 * each segment's size from a small range request, so any byte of the file maps to a segment and
 * an offset in it, and pieces are fetched as a plain file's are.
 */

/** Playlists larger than this are refused (a 3-hour film at 2-second segments is ~0.5 MB). */
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const MAX_SEGMENTS = 20_000;
/** Bytes read from each segment's head while learning the layout. */
const HEAD_BYTES = 4096;
/** Segment size requests running at once while learning the layout. */
const LAYOUT_CONCURRENCY = 16;
const TS_PACKET = 188;
const TS_SYNC = 0x47;
/** Layouts kept per resolved link, so attaching the same link again does not ask every segment. */
const LAYOUT_CACHE = 32;

export interface HlsSegment {
  url: URL;
  /** `EXT-X-BYTERANGE`: where the segment is inside the resource at `url`. */
  range?: { offset: number; length: number };
  /** Bytes before the TS data (a fake image header), not stored. */
  skip: number;
  /** Bytes the segment adds to the file. */
  length: number;
  /** Where the segment starts in the file. */
  offset: number;
}

export interface HlsLayout {
  segments: HlsSegment[];
  length: number;
}

interface PlaylistEntry {
  url: URL;
  range?: { offset: number; length: number };
}

/** What a media playlist lists, or the variant a master playlist points to. */
export type ParsedPlaylist =
  | { kind: 'master'; variant: URL }
  | { kind: 'media'; segments: PlaylistEntry[] };

const attribute = (line: string, name: string): string | undefined =>
  new RegExp(`(?:^|[:,])${name}=("[^"]*"|[^,]*)`).exec(line)?.[1]?.replace(/^"|"$/g, '');

/**
 * Reads a playlist. A master playlist names its highest-bandwidth variant. A media playlist must
 * be complete (`#EXT-X-ENDLIST`), unencrypted and of MPEG-TS segments; anything else (a live
 * stream, encryption, fMP4, audio in its own rendition) cannot be one TS file and is refused.
 * @throws ErrorWithStatus `add_error` naming what the playlist needs that is not supported.
 */
export function parseHlsPlaylist(text: string, base: URL): ParsedPlaylist {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  if (lines[0]?.replace(/^﻿/, '') !== '#EXTM3U')
    throw new ErrorWithStatus('The http source is not an HLS playlist', 'add_error');
  const unsupported = (what: string) =>
    new ErrorWithStatus(`The HLS stream ${what}, which is not supported`, 'add_error');
  if (lines.some(line => line.startsWith('#EXT-X-STREAM-INF'))) {
    const audioWithUri = new Set(
      lines
        .filter(line => line.startsWith('#EXT-X-MEDIA:') && attribute(line, 'TYPE') === 'AUDIO')
        .filter(line => attribute(line, 'URI'))
        .map(line => attribute(line, 'GROUP-ID'))
    );
    let best: { bandwidth: number; url: URL; audio?: string } | null = null;
    for (const [index, line] of lines.entries()) {
      if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
      const uri = lines.slice(index + 1).find(next => next && !next.startsWith('#'));
      if (!uri) continue;
      const bandwidth = Number(attribute(line, 'BANDWIDTH')) || 0;
      if (!best || bandwidth > best.bandwidth)
        best = { bandwidth, url: new URL(uri, base), audio: attribute(line, 'AUDIO') };
    }
    if (!best) throw new ErrorWithStatus('The HLS master playlist lists no stream', 'add_error');
    if (best.audio && audioWithUri.has(best.audio)) throw unsupported('has its audio apart');
    return { kind: 'master', variant: best.url };
  }
  if (!lines.includes('#EXT-X-ENDLIST')) throw unsupported('is live');
  const segments: PlaylistEntry[] = [];
  let pending: { offset?: number; length: number } | undefined;
  const ends = new Map<string, number>();
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXT-X-KEY')) {
      if (attribute(line, 'METHOD') !== 'NONE') throw unsupported('is encrypted');
    } else if (line.startsWith('#EXT-X-MAP')) {
      throw unsupported('has fMP4 segments');
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const [length, offset] = line.slice('#EXT-X-BYTERANGE:'.length).split('@');
      pending = {
        length: Number(length),
        offset: offset === undefined ? undefined : Number(offset),
      };
    } else if (!line.startsWith('#')) {
      const url = new URL(line, base);
      let range: PlaylistEntry['range'];
      if (pending) {
        // Without an offset a range continues the previous range of the same resource.
        const offset = pending.offset ?? ends.get(url.href) ?? 0;
        if (!(pending.length > 0) || !(offset >= 0))
          throw new ErrorWithStatus('The HLS playlist has an invalid byte range', 'add_error');
        range = { offset, length: pending.length };
        ends.set(url.href, offset + pending.length);
        pending = undefined;
      }
      segments.push({ url, ...(range ? { range } : {}) });
      if (segments.length > MAX_SEGMENTS) throw unsupported('has too many segments');
    }
  }
  if (!segments.length) throw new ErrorWithStatus('The HLS playlist lists no segment', 'add_error');
  return { kind: 'media', segments };
}

/** Where the TS data starts: the first byte opening three sync bytes a packet apart. */
export function tsSyncOffset(head: Uint8Array): number {
  for (let index = 0; index + 2 * TS_PACKET < head.length; index++)
    if (
      head[index] === TS_SYNC &&
      head[index + TS_PACKET] === TS_SYNC &&
      head[index + 2 * TS_PACKET] === TS_SYNC
    )
      return index;
  return -1;
}

/** Whether `head` opens with TS packets: sync bytes at 0 and a packet apart, as far as it goes. */
export function startsWithTs(head: Uint8Array): boolean {
  if (!head.length) return false;
  for (let index = 0; index < head.length && index <= 2 * TS_PACKET; index += TS_PACKET)
    if (head[index] !== TS_SYNC) return false;
  return true;
}

/** Reads an HLS stream's layout and segments, with the link's headers and mirrors. */
export class HlsReader {
  // The same URL can name different segments with different credentials. A fresh putLink
  // supplies a new object, while reattaching the current link reuses its layout.
  private readonly layouts = new Map<HttpLink, HlsLayout>();

  constructor(private readonly options: RequestOptions) {}

  /**
   * Forget a link's layout: its host refused the link, and the segment URLs learned with it may
   * carry the same expired credentials. The fresh link's playlist is read again.
   */
  forget(link: HttpLink): void {
    this.layouts.delete(link);
  }

  /**
   * The stream's layout: its playlist (through a master playlist) and every segment's size.
   * @throws ErrorWithStatus `add_error` when the stream can't be one TS file.
   */
  async layout(link: HttpLink, signal?: AbortSignal): Promise<HlsLayout> {
    const cached = this.layouts.get(link);
    if (cached) return cached;
    const linkUrl = new URL(link.url);
    let playlist = await this.playlist(linkUrl, link, signal);
    if (playlist.parsed.kind === 'master')
      playlist = await this.playlist(playlist.parsed.variant, link, signal);
    if (playlist.parsed.kind !== 'media')
      throw new ErrorWithStatus('The HLS variant is a master playlist', 'add_error');
    const entries = playlist.parsed.segments;
    const sized: Array<{ skip: number; length: number }> = new Array(entries.length);
    // A failed probe must stop its siblings, even after the caller detaches this download.
    const probes = new AbortController();
    const probeSignal = signal ? AbortSignal.any([signal, probes.signal]) : probes.signal;
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const index = next++;
        sized[index] = await this.size(entries[index]!, link, probeSignal);
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.min(LAYOUT_CONCURRENCY, entries.length) }, worker)
      );
    } catch (error) {
      probes.abort(error);
      throw error;
    }
    let offset = 0;
    const segments = entries.map((entry, index) => {
      const segment = { ...entry, ...sized[index]!, offset };
      offset += segment.length;
      return segment;
    });
    const layout = { segments, length: offset };
    this.layouts.set(link, layout);
    if (this.layouts.size > LAYOUT_CACHE) this.layouts.delete(this.layouts.keys().next().value!);
    return layout;
  }

  /** The bytes `start`-`end` (inclusive) of the file, segment after segment. */
  async *read(
    layout: HlsLayout,
    link: HttpLink,
    start: number,
    end: number,
    signal?: AbortSignal
  ): AsyncGenerator<Uint8Array> {
    let index = segmentAt(layout, start);
    let position = start;
    while (position <= end && index < layout.segments.length) {
      const segment = layout.segments[index]!;
      const from = position - segment.offset;
      const to = Math.min(end, segment.offset + segment.length - 1) - segment.offset;
      // The resource's own bytes: after the skipped prefix, inside any byte range.
      const base = (segment.range?.offset ?? 0) + segment.skip;
      const { response } = await this.segmentRequest(
        segment.url,
        link,
        `bytes=${base + from}-${base + to}`,
        signal
      );
      // A host ignoring ranges sends the whole resource: skip to the bytes asked for.
      const skip =
        response.status === 206
          ? contentRangeStart(response) === base + from
            ? 0
            : throwRange()
          : base + from;
      let remaining = to - from + 1;
      for await (const chunk of bodyChunks(response, skip, signal)) {
        const piece = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        remaining -= piece.length;
        yield piece;
        if (!remaining) break;
      }
      if (remaining && !signal?.aborted) throw new Error('A segment ended early');
      position = segment.offset + to + 1;
      index++;
    }
  }

  private async playlist(url: URL, link: HttpLink, signal?: AbortSignal) {
    const { response, url: final } = await guardedRequest(
      url,
      headersFor(url, new URL(link.url), link.headers),
      this.options,
      signal
    );
    if (contentLength(response) > MAX_PLAYLIST_BYTES)
      throw new ErrorWithStatus('The HLS playlist is too large', 'add_error');
    let text = '';
    const decoder = new TextDecoder();
    let bytes = 0;
    for await (const chunk of bodyChunks(response, 0, signal)) {
      bytes += chunk.length;
      if (bytes > MAX_PLAYLIST_BYTES)
        throw new ErrorWithStatus('The HLS playlist is too large', 'add_error');
      text += decoder.decode(chunk, { stream: true });
    }
    return { parsed: parseHlsPlaylist(text + decoder.decode(), final), url: final };
  }

  /** A segment's size and prefix, from its head. */
  private async size(
    entry: PlaylistEntry,
    link: HttpLink,
    signal?: AbortSignal
  ): Promise<{ skip: number; length: number }> {
    // Every segment's head is read, a byte range's too: the stream is one TS file only if each
    // segment is TS (packed audio, for one, would pass on its size alone).
    const from = entry.range?.offset ?? 0;
    const headEnd = from + Math.min(HEAD_BYTES, entry.range?.length ?? HEAD_BYTES) - 1;
    const { response } = await this.segmentRequest(
      entry.url,
      link,
      `bytes=${from}-${headEnd}`,
      signal
    );
    const total = entry.range
      ? entry.range.length
      : response.status === 206
        ? contentRangeTotal(response)
        : contentLength(response);
    const head = await readHead(response, response.status === 206 ? 0 : from, signal);
    // Without a prefix to strip, the TS data starts at the segment's first byte.
    const skip = link.stripPrefixUntilTsSync ? tsSyncOffset(head) : startsWithTs(head) ? 0 : -1;
    if (skip < 0) throw new ErrorWithStatus('An HLS segment holds no MPEG-TS data', 'add_error');
    if (!total || total <= skip)
      throw new ErrorWithStatus('An HLS segment did not report its size', 'add_error');
    return { skip, length: total - skip };
  }

  /**
   * A request for part of a segment, on its own host and then on each mirror. A link the host
   * refuses everywhere is expired; other failures surface the segment host's own.
   */
  private async segmentRequest(
    url: URL,
    link: HttpLink,
    range: string,
    signal?: AbortSignal
  ): Promise<HttpAnswer> {
    const linkUrl = new URL(link.url);
    const hosts = [url, ...(link.mirrors ?? []).map(mirror => onMirror(url, mirror))].filter(
      (candidate): candidate is URL => !!candidate
    );
    let first: unknown;
    for (const host of hosts) {
      signal?.throwIfAborted();
      const headers = headersFor(host, linkUrl, link.headers);
      headers.set('range', range);
      try {
        return await guardedRequest(host, headers, this.options, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        // A file of another size is the stream changing, not a host failing.
        if (error instanceof ErrorWithStatus && error.status === 'source_changed') throw error;
        first ??= error;
      }
    }
    throw first instanceof LinkRefusedError || first instanceof Error
      ? first
      : new Error(String(first));
  }
}

/** The segment holding byte `offset`. */
export function segmentAt(layout: HlsLayout, offset: number): number {
  let low = 0;
  let high = layout.segments.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (layout.segments[middle]!.offset <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** `url`'s path on a mirror origin; none when the mirror is not an http(s) origin. */
function onMirror(url: URL, mirror: string): URL | null {
  try {
    const origin = new URL(mirror);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password)
      return null;
    const moved = new URL(url.pathname + url.search, origin.origin);
    return moved.origin === url.origin ? null : moved;
  } catch {
    return null;
  }
}

async function readHead(response: Response, skip: number, signal?: AbortSignal) {
  const head = new Uint8Array(HEAD_BYTES);
  let filled = 0;
  for await (const chunk of bodyChunks(response, skip, signal)) {
    const part = chunk.subarray(0, HEAD_BYTES - filled);
    head.set(part, filled);
    filled += part.length;
    if (filled >= HEAD_BYTES) break;
  }
  return head.subarray(0, filled);
}

function throwRange(): never {
  throw new Error('A segment range was answered from another byte');
}
