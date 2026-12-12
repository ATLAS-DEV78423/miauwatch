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
/** Subtitle renditions kept, and the backend sidecar cap on one rendition's length. */
const MAX_RENDITIONS = 10;
/** Renditions examined per layout, in playlist order (see the `ponytail:` note in learning). */
const MAX_EXAMINED_RENDITIONS = 32;
const MAX_RENDITION_LENGTH = 2 * 1024 * 1024;
/** Layouts kept per playlist URL and video stem, so re-attaching does not ask every segment. */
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

/** One learned subtitle rendition: a WebVTT sidecar file of concatenated `segments`. */
export interface HlsSubtitleFile {
  /** `<videoStem>.<lang>[.sdh][.forced].vtt` — the backend's sidecar naming contract. */
  name: string;
  language?: string;
  segments: HlsSegment[];
  length: number;
}

export interface HlsLayout {
  segments: HlsSegment[];
  length: number;
  /** Subtitle renditions learned from the master playlist; empty for a direct media playlist. */
  subtitles: HlsSubtitleFile[];
}

interface PlaylistEntry {
  url: URL;
  range?: { offset: number; length: number };
}

export interface HlsSubtitleRendition {
  groupId: string;
  language?: string;
  name?: string;
  /** Resolved absolute against the master playlist's final URL. */
  uri: string;
  default: boolean;
  forced: boolean;
}

/** What a media playlist lists, or the variant a master playlist points to. */
export type ParsedPlaylist =
  | { kind: 'master'; variant: URL; subtitles: HlsSubtitleRendition[] }
  | { kind: 'media'; segments: PlaylistEntry[] };

/**
 * A refusal baked into a playlist's own content or its segments' reported sizes (live,
 * encrypted, fMP4, oversize, no reported length): permanent for this link. A subclass of
 * `ErrorWithStatus` (`add_error`, same messages) so existing callers see no change; rendition
 * learning classifies policy vs transient by `instanceof`, never by message text — a resolver
 * error wrapped as `ErrorWithStatus` can contain any words (a host named `live-…`).
 */
export class RenditionRefusedError extends ErrorWithStatus {
  constructor(message: string) {
    super(message, 'add_error');
  }
}

const attribute = (line: string, name: string): string | undefined =>
  new RegExp(`(?:^|[:,])${name}=("[^"]*"|[^,]*)`).exec(line)?.[1]?.replace(/^"|"$/g, '');

/**
 * Reads a playlist. A master playlist names its highest-bandwidth variant. A media playlist must
 * be complete (`#EXT-X-ENDLIST`), unencrypted and of MPEG-TS segments; anything else (a live
 * stream, encryption, fMP4, audio in its own rendition) cannot be one TS file and is refused.
 * @throws RenditionRefusedError (`ErrorWithStatus` `add_error`) naming what the playlist
 * needs that is not supported.
 */
export function parseHlsPlaylist(text: string, base: URL): ParsedPlaylist {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  if (lines[0]?.replace(/^﻿/, '') !== '#EXTM3U')
    throw new RenditionRefusedError('The http source is not an HLS playlist');
  const unsupported = (what: string) =>
    new RenditionRefusedError(`The HLS stream ${what}, which is not supported`);
  if (lines.some(line => line.startsWith('#EXT-X-STREAM-INF'))) {
    const audioWithUri = new Set(
      lines
        .filter(line => line.startsWith('#EXT-X-MEDIA:') && attribute(line, 'TYPE') === 'AUDIO')
        .filter(line => attribute(line, 'URI'))
        .map(line => attribute(line, 'GROUP-ID'))
    );
    let best: { bandwidth: number; url: URL; audio?: string; subtitles?: string } | null = null;
    for (const [index, line] of lines.entries()) {
      if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
      const uri = lines.slice(index + 1).find(next => next && !next.startsWith('#'));
      if (!uri) continue;
      const bandwidth = Number(attribute(line, 'BANDWIDTH')) || 0;
      if (!best || bandwidth > best.bandwidth)
        best = {
          bandwidth,
          url: new URL(uri, base),
          audio: attribute(line, 'AUDIO'),
          subtitles: attribute(line, 'SUBTITLES'),
        };
    }
    if (!best) throw new RenditionRefusedError('The HLS master playlist lists no stream');
    if (best.audio && audioWithUri.has(best.audio)) throw unsupported('has its audio apart');
    const subtitles: HlsSubtitleRendition[] = [];
    if (best.subtitles) {
      for (const line of lines) {
        if (!line.startsWith('#EXT-X-MEDIA:') || attribute(line, 'TYPE') !== 'SUBTITLES') continue;
        const groupId = attribute(line, 'GROUP-ID');
        const uri = attribute(line, 'URI');
        if (groupId !== best.subtitles || !uri) continue;
        const language = attribute(line, 'LANGUAGE');
        const name = attribute(line, 'NAME');
        subtitles.push({
          groupId,
          ...(language ? { language } : {}),
          ...(name ? { name } : {}),
          uri: new URL(uri, base).href,
          default: attribute(line, 'DEFAULT') === 'YES',
          forced: attribute(line, 'FORCED') === 'YES',
        });
      }
    }
    return { kind: 'master', variant: best.url, subtitles };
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
          throw new RenditionRefusedError('The HLS playlist has an invalid byte range');
        range = { offset, length: pending.length };
        ends.set(url.href, offset + pending.length);
        pending = undefined;
      }
      segments.push({ url, ...(range ? { range } : {}) });
      if (segments.length > MAX_SEGMENTS) throw unsupported('has too many segments');
    }
  }
  if (!segments.length) throw new RenditionRefusedError('The HLS playlist lists no segment');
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

/** Reads an HLS stream's layout and segments, with the link's headers and mirrors. */
export class HlsReader {
  private readonly layouts = new Map<string, HlsLayout>();

  constructor(private readonly options: RequestOptions) {}

  /**
   * The stream's layout: its playlist (through a master playlist) and every segment's size.
   * `videoStem` names any subtitle sidecars learned from the master playlist. A rendition that
   * fails transiently is dropped for this call but left uncached, so the next attach retries it;
   * a policy refusal (live, encrypted, MAP, over the size cap, no reported length) is cached.
   * @throws ErrorWithStatus `add_error` when the stream can't be one TS file.
   * @throws LinkRefusedError when the host refuses the link, subtitle playlists included.
   */
  async layout(link: HttpLink, videoStem: string, signal?: AbortSignal): Promise<HlsLayout> {
    const cacheKey = `${link.url}\0${videoStem}`;
    const cached = this.layouts.get(cacheKey);
    if (cached) return cached;
    const linkUrl = new URL(link.url);
    let playlist = await this.playlist(linkUrl, link, signal);
    let renditions: HlsSubtitleRendition[] = [];
    if (playlist.parsed.kind === 'master') {
      renditions = playlist.parsed.subtitles;
      playlist = await this.playlist(playlist.parsed.variant, link, signal);
    }
    if (playlist.parsed.kind !== 'media')
      throw new ErrorWithStatus('The HLS variant is a master playlist', 'add_error');
    const entries = playlist.parsed.segments;
    const sized = await this.sizeAll(entries, link, signal);
    let offset = 0;
    const segments = entries.map((entry, index) => {
      const segment = { ...entry, ...sized[index]!, offset };
      offset += segment.length;
      return segment;
    });
    const learned = await this.learnRenditions(renditions, link, videoStem, signal);
    const layout: HlsLayout = { segments, length: offset, subtitles: learned.files };
    if (!learned.transientFailure) {
      this.layouts.set(cacheKey, layout);
      if (this.layouts.size > LAYOUT_CACHE) this.layouts.delete(this.layouts.keys().next().value!);
    }
    return layout;
  }

  /**
   * The master's subtitle renditions, fail-soft per rendition: one rendition's failure drops
   * only it. `LinkRefusedError` (expiry) and aborts propagate instead of dropping.
   */
  private async learnRenditions(
    renditions: HlsSubtitleRendition[],
    link: HttpLink,
    videoStem: string,
    signal?: AbortSignal
  ): Promise<{ files: HlsSubtitleFile[]; transientFailure: boolean }> {
    type Kept = { file: HlsSubtitleFile; isDefault: boolean };
    const kept: Kept[] = [];
    let transientFailure = false;
    // ponytail: renditions are learned sequentially and at most MAX_EXAMINED_RENDITIONS are
    // examined, bounding attach cost against a pathological master (the 4 MiB playlist cap
    // admits tens of thousands of EXT-X-MEDIA lines); each rendition's segment sizing still
    // runs 16-wide. Parallelize or raise the bound only with fixture evidence of larger
    // real-world groups — dedupe and the 10-kept cap apply to whatever is examined.
    for (const rendition of renditions.slice(0, MAX_EXAMINED_RENDITIONS)) {
      let outcome: Kept | 'policy' | 'transient';
      try {
        const { parsed } = await this.playlist(new URL(rendition.uri), link, signal);
        // ponytail: a rendition pointing at another master is dropped, like MAP renditions.
        if (parsed.kind !== 'media') outcome = 'policy';
        else {
          const sized = await this.sizeAll(parsed.segments, link, signal, true);
          let offset = 0;
          const segments = parsed.segments.map((entry, index) => {
            const segment = { ...entry, ...sized[index]!, offset };
            offset += segment.length;
            return segment;
          });
          if (!offset || offset > MAX_RENDITION_LENGTH) outcome = 'policy';
          else {
            const language = renditionLanguage(rendition);
            outcome = {
              isDefault: rendition.default,
              file: {
                name: renditionName(videoStem, language, rendition),
                ...(language ? { language } : {}),
                segments,
                length: offset,
              },
            };
          }
        }
      } catch (error) {
        if (error instanceof LinkRefusedError || signal?.aborted) throw error;
        outcome = error instanceof RenditionRefusedError ? 'policy' : 'transient';
      }
      if (outcome === 'transient') transientFailure = true;
      if (typeof outcome === 'string') continue;
      const duplicate = kept.findIndex(candidate => candidate.file.name === outcome.file.name);
      if (duplicate < 0) kept.push(outcome);
      else if (!kept[duplicate]!.isDefault && outcome.isDefault) kept[duplicate] = outcome;
    }
    return {
      files: kept.slice(0, MAX_RENDITIONS).map(candidate => candidate.file),
      transientFailure,
    };
  }

  /**
   * Segment sizes for a whole playlist, `LAYOUT_CONCURRENCY` requests at a time. A subtitle
   * rendition (`vtt`) stops being sized once its cumulative length exceeds the cap — the
   * in-flight workers finish their current segment, no further segments are probed, and the
   * caller drops the rendition as a policy refusal (bounding pathological attach cost).
   */
  private async sizeAll(
    entries: PlaylistEntry[],
    link: HttpLink,
    signal?: AbortSignal,
    vtt = false
  ): Promise<Array<{ skip: number; length: number }>> {
    const sized: Array<{ skip: number; length: number }> = new Array(entries.length);
    let next = 0;
    let sizedLength = 0;
    let oversize = false;
    const worker = async () => {
      while (!oversize && next < entries.length) {
        const index = next++;
        const size = await this.size(entries[index]!, link, signal, vtt);
        sized[index] = size;
        if (vtt && (sizedLength += size.length) > MAX_RENDITION_LENGTH) oversize = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(LAYOUT_CONCURRENCY, entries.length) }, worker));
    if (oversize) throw new RenditionRefusedError('The subtitle rendition is too large');
    return sized;
  }

  /** The bytes `start`-`end` (inclusive) of the video file, segment after segment. */
  async *read(
    layout: HlsLayout,
    link: HttpLink,
    start: number,
    end: number,
    signal?: AbortSignal
  ): AsyncGenerator<Uint8Array> {
    yield* this.readSegments(layout.segments, link, start, end, signal);
  }

  /**
   * The bytes `start`-`end` (inclusive) of one file in the layout, segment after segment.
   * `start`/`end` and the segments' offsets are within that file (subtitle renditions carry
   * their own 0-based offsets); mirrors and headers are the link's, per segment.
   */
  async *readSegments(
    segments: HlsSegment[],
    link: HttpLink,
    start: number,
    end: number,
    signal?: AbortSignal
  ): AsyncGenerator<Uint8Array> {
    let index = segmentIndexAt(segments, start);
    let position = start;
    while (position <= end && index < segments.length) {
      const segment = segments[index]!;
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
      throw new RenditionRefusedError('The HLS playlist is too large');
    let text = '';
    const decoder = new TextDecoder();
    let bytes = 0;
    for await (const chunk of bodyChunks(response, 0, signal)) {
      bytes += chunk.length;
      if (bytes > MAX_PLAYLIST_BYTES)
        throw new RenditionRefusedError('The HLS playlist is too large');
      text += decoder.decode(chunk, { stream: true });
    }
    return { parsed: parseHlsPlaylist(text + decoder.decode(), final), url: final };
  }

  /**
   * A segment's size and prefix, from its head. A VTT segment (`vtt`) is never prefix-stripped:
   * its bytes are stored whole, so `skip` stays 0 and byte-range/length handling is shared.
   */
  private async size(
    entry: PlaylistEntry,
    link: HttpLink,
    signal?: AbortSignal,
    vtt = false
  ): Promise<{ skip: number; length: number }> {
    const strip = !vtt && !!link.stripPrefixUntilTsSync;
    if (entry.range && !strip) return { skip: 0, length: entry.range.length };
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
    let skip = 0;
    if (strip) {
      const head = await readHead(response, response.status === 206 ? 0 : from, signal);
      skip = tsSyncOffset(head);
      if (skip < 0) throw new RenditionRefusedError('An HLS segment holds no MPEG-TS data');
    } else {
      void response.body?.cancel().catch(() => undefined);
    }
    if (!total || total <= skip)
      throw new RenditionRefusedError('An HLS segment did not report its size');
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
  return segmentIndexAt(layout.segments, offset);
}

/** The segment of `segments` holding byte `offset` (offsets within their file). */
function segmentIndexAt(segments: HlsSegment[], offset: number): number {
  let low = 0;
  let high = segments.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (segments[middle]!.offset <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

const languageDisplayNames = new Intl.DisplayNames(['en'], { type: 'language' });

/**
 * The LANGUAGE token usable in a sidecar name: lowercased BCP-47-ish, else none (undetermined).
 * The primary subtag is validated the way the backend matcher validates it (`Intl.Locale`
 * canonical language must be a recognized, determined language): `und`/`und-US` and
 * unrecognized codes like `xx` name no language the matcher accepts, so they are omitted here
 * instead of being silently dropped downstream after probe+download cost. A valid token is
 * kept verbatim (matcher canonicalization, e.g. `eng`→`en`, stays downstream).
 */
function renditionLanguage(rendition: HlsSubtitleRendition): string | undefined {
  const token = rendition.language?.trim().toLowerCase().replace(/_/g, '-');
  if (!token || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(token)) return undefined;
  try {
    const language = new Intl.Locale(token).language;
    return language !== 'und' && languageDisplayNames.of(language) !== language ? token : undefined;
  } catch {
    return undefined;
  }
}

/** `<stem>.<lang>[.sdh][.forced].vtt`; an SDH/CC token in NAME marks the SDH rendition. */
function renditionName(
  videoStem: string,
  language: string | undefined,
  rendition: HlsSubtitleRendition
): string {
  const sdh = (rendition.name ?? '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .some(token => token === 'sdh' || token === 'cc');
  const parts = [
    videoStem.trim(),
    language,
    sdh ? 'sdh' : undefined,
    rendition.forced ? 'forced' : undefined,
  ].filter(Boolean);
  return `${parts.join('.')}.vtt`;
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
