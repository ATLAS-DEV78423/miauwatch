import type { HttpLink } from '@miauwatch/service-contracts';

import { ErrorWithStatus } from '../../lib/errors';
import { logger } from '../../lib/logger';
import {
  freePid,
  hasLanguage,
  interleaveOrder,
  isAudio,
  iso639,
  MAX_AUDIO_RENDITIONS,
  type PacketRule,
  type Pmt,
  pmtPacket,
  readProgram,
  rewritePacket,
  TS_PACKET,
  withLanguage,
} from './hls-audio';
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
 *
 * A stream whose audio comes as separate renditions (`#EXT-X-MEDIA:TYPE=AUDIO` with a `URI`) is
 * one file too: each video segment and the audio segments of the same time form a group, whose
 * packets are interleaved (see `hls-audio.ts`), so every language is a track of the one file.
 */

/** Playlists larger than this are refused (a 3-hour film at 2-second segments is ~0.5 MB). */
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const MAX_SEGMENTS = 20_000;
/** Bytes read from each segment's head while learning the layout. */
const HEAD_BYTES = 4096;
/** Segment size requests running at once while learning the layout. */
const LAYOUT_CONCURRENCY = 16;
/** Discontinuities a joined stream may have; each costs a request to check its program. */
const MAX_DISCONTINUITIES = 32;
/** The same, for a stream with audio renditions: several times the segments to size. */
const MUXED_LAYOUT_CONCURRENCY = 48;
const TS_SYNC = 0x47;
/** Layouts kept per resolved link, so attaching the same link again does not ask every segment. */
const LAYOUT_CACHE = 32;
/** Subtitle renditions kept, and the backend sidecar cap on one rendition's length. */
const MAX_RENDITIONS = 10;
const SUBTITLE_BUDGET_MS = 2000;
/** Renditions examined per layout, in playlist order (see the `ponytail:` note in learning). */
const MAX_EXAMINED_RENDITIONS = 32;
const MAX_RENDITION_LENGTH = 2 * 1024 * 1024;
/**
 * How long a layout may take once started. It runs on when the caller stops waiting (the backend
 * gives up on a call after 30 s; a stream with several audio renditions can take longer to size
 * while torrents share the line), so the next attach finds it done or joins it.
 */
const LAYOUT_DEADLINE_MS = 3 * 60_000;

export interface HlsSegment {
  url: URL;
  /** `EXT-X-BYTERANGE`: where the segment is inside the resource at `url`. */
  range?: { offset: number; length: number };
  /** `#EXTINF` seconds, when the playlist gives them. */
  duration?: number;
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
  /** The interleaved groups, when audio renditions are part of the file. */
  mux?: HlsMux;
  /** The playlist says every video segment starts on a keyframe. */
  independent?: true;
  /** Subtitle renditions learned from the master playlist; empty for a direct media playlist. */
  subtitles: HlsSubtitleFile[];
}

/**
 * A video segment and the audio of the same time. `parts[s]` are stream `s`'s segments (0 is
 * the video), their offsets counted from the start of that stream's data in the group.
 */
export interface HlsGroup {
  offset: number;
  length: number;
  /** TS packets each stream adds to the group. */
  counts: number[];
  parts: HlsSegment[][];
}

export interface HlsMux {
  groups: HlsGroup[];
  /** How each stream's packets are rewritten, by stream index. */
  rules: PacketRule[];
}

interface PlaylistEntry {
  url: URL;
  range?: { offset: number; length: number };
  /** `#EXTINF` seconds. */
  duration?: number;
  /** After `#EXT-X-DISCONTINUITY`: its stream may be numbered anew. */
  discontinuity?: true;
}

/** An audio rendition a master playlist lists for its chosen variant. */
export interface HlsAudioRendition {
  url: URL;
  /** `LANGUAGE`, as written (BCP 47). */
  language?: string;
  name?: string;
  isDefault: boolean;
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
  | {
      kind: 'master';
      variant: URL;
      /** The variant's subtitle renditions (`#EXT-X-MEDIA:TYPE=SUBTITLES` with a `URI`). */
      subtitles: HlsSubtitleRendition[];
      /** The variant's audio renditions served apart; absent when it has none. */
      audio?: HlsAudioRendition[];
      /**
       * The audio inside the variant, when the playlist lists it (a rendition without a URI),
       * with its language when it names one and whether it is the default.
       */
      muxed?: { language?: string; isDefault?: boolean };
      /** `#EXT-X-INDEPENDENT-SEGMENTS`: every segment of every variant decodes on its own. */
      independent?: true;
    }
  | { kind: 'media'; segments: PlaylistEntry[]; independent?: true };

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
 * Reads a playlist. A master playlist names its highest-bandwidth variant and that variant's
 * audio renditions. A media playlist must be complete (`#EXT-X-ENDLIST`), unencrypted and of
 * MPEG-TS segments; anything else (a live stream, encryption, fMP4) cannot be one TS file and is
 * refused. Its URIs resolve against `base`; with none (a playlist given inline, which has no
 * location) each must be absolute.
 * @throws ErrorWithStatus `add_error` naming what the playlist needs that is not supported.
 */
export function parseHlsPlaylist(text: string, base: URL | null): ParsedPlaylist {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  if (lines[0]?.replace(/^﻿/, '') !== '#EXTM3U')
    throw new RenditionRefusedError('The http source is not an HLS playlist');
  const unsupported = (what: string) =>
    new RenditionRefusedError(`The HLS stream ${what}, which is not supported`);
  const parseUri = (uri: string): URL | null => (base ? URL.parse(uri, base) : URL.parse(uri));
  const resolve = (uri: string): URL => {
    const url = parseUri(uri);
    if (!url)
      throw new RenditionRefusedError(
        base ? 'The HLS playlist has an invalid URI' : 'The inline HLS playlist has a relative URI'
      );
    return url;
  };
  const independent = lines.includes('#EXT-X-INDEPENDENT-SEGMENTS')
    ? { independent: true as const }
    : {};
  if (lines.some(line => line.startsWith('#EXT-X-STREAM-INF'))) {
    let best: { bandwidth: number; url: URL; audio?: string; subtitles?: string } | null = null;
    for (const [index, line] of lines.entries()) {
      if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
      const uri = lines.slice(index + 1).find(next => next && !next.startsWith('#'));
      if (!uri) continue;
      const bandwidth = Number(attribute(line, 'BANDWIDTH')) || 0;
      if (!best || bandwidth > best.bandwidth)
        best = {
          bandwidth,
          url: resolve(uri),
          audio: attribute(line, 'AUDIO'),
          subtitles: attribute(line, 'SUBTITLES'),
        };
    }
    if (!best) throw new RenditionRefusedError('The HLS master playlist lists no stream');
    const group = lines.filter(
      line =>
        line.startsWith('#EXT-X-MEDIA:') &&
        attribute(line, 'TYPE') === 'AUDIO' &&
        best.audio !== undefined &&
        attribute(line, 'GROUP-ID') === best.audio
    );
    const audio: HlsAudioRendition[] = [];
    let muxed: { language?: string; isDefault?: boolean } | undefined;
    for (const line of group) {
      const uri = attribute(line, 'URI');
      const language = attribute(line, 'LANGUAGE') || undefined;
      if (!uri) {
        // A rendition without a URI is the audio the variant carries itself.
        const isDefault = attribute(line, 'DEFAULT') === 'YES';
        muxed = {
          ...(muxed?.language || language ? { language: muxed?.language ?? language } : {}),
          ...(muxed?.isDefault || isDefault ? { isDefault: true } : {}),
        };
        continue;
      }
      const url = resolve(uri);
      if (audio.some(known => known.url.href === url.href)) continue;
      audio.push({
        url,
        language,
        name: attribute(line, 'NAME') || undefined,
        isDefault: attribute(line, 'DEFAULT') === 'YES',
      });
    }
    // The default first: with no language preference, players take the first audio track.
    audio.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    const subtitles: HlsSubtitleRendition[] = [];
    if (best.subtitles) {
      for (const line of lines) {
        if (!line.startsWith('#EXT-X-MEDIA:') || attribute(line, 'TYPE') !== 'SUBTITLES') continue;
        const groupId = attribute(line, 'GROUP-ID');
        const uri = attribute(line, 'URI');
        if (groupId !== best.subtitles || !uri) continue;
        const url = parseUri(uri);
        if (!url) continue;
        const language = attribute(line, 'LANGUAGE');
        const name = attribute(line, 'NAME');
        subtitles.push({
          groupId,
          ...(language ? { language } : {}),
          ...(name ? { name } : {}),
          uri: url.href,
          default: attribute(line, 'DEFAULT') === 'YES',
          forced: attribute(line, 'FORCED') === 'YES',
        });
      }
    }
    return {
      kind: 'master',
      variant: best.url,
      subtitles,
      ...(audio.length ? { audio } : {}),
      ...(muxed ? { muxed } : {}),
      ...independent,
    };
  }
  if (!lines.includes('#EXT-X-ENDLIST')) throw unsupported('is live');
  const segments: PlaylistEntry[] = [];
  let pending: { offset?: number; length: number } | undefined;
  let duration: number | undefined;
  let discontinuity = false;
  const ends = new Map<string, number>();
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const seconds = Number.parseFloat(line.slice('#EXTINF:'.length));
      duration = Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
    } else if (line.startsWith('#EXT-X-KEY')) {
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
      const url = resolve(line);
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
      segments.push({
        url,
        ...(range ? { range } : {}),
        ...(duration !== undefined ? { duration } : {}),
        ...(discontinuity ? { discontinuity: true as const } : {}),
      });
      duration = undefined;
      discontinuity = false;
      if (segments.length > MAX_SEGMENTS) throw unsupported('has too many segments');
    }
  }
  if (!segments.length) throw new RenditionRefusedError('The HLS playlist lists no segment');
  return { kind: 'media', segments, ...independent };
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
  // Keyed by what the requests send (URL, headers, mirrors): the same URL can name different
  // segments with different credentials, while a fresh putLink of the same link (an attach the
  // backend retries) finds the layout learned, or still being learned, for it.
  private readonly layouts = new Map<string, Promise<HlsLayout>>();
  /**
   * Stops the layouts being learned when the connection stops being protected. A caller's own
   * cancellation doesn't stop shared work, but the network fence must.
   */
  private fence = new AbortController();

  constructor(private readonly options: RequestOptions) {}

  /** Stop every layout being learned, as the connection is no longer protected. */
  stop(reason: Error = new Error('The connection is not protected')): void {
    const fence = this.fence;
    this.fence = new AbortController();
    fence.abort(reason);
  }

  /**
   * Forget a link's layout: its host refused the link, and the segment URLs learned with it may
   * carry the same expired credentials. The fresh link's playlist is read again.
   */
  forget(link: HttpLink): void {
    const prefix = layoutKey(link);
    for (const key of this.layouts.keys()) if (key.startsWith(prefix)) this.layouts.delete(key);
  }

  /**
   * The stream's layout: its playlist (through a master playlist) and every segment's size, with
   * its audio renditions' segments too when the audio is served apart. `videoStem` names any
   * subtitle sidecars learned from the master playlist. `signal` stops the wait, not the work: a
   * layout started goes on (up to `LAYOUT_DEADLINE_MS`) for the next caller, until `stop` (the
   * network fence) ends it. A subtitle rendition that fails transiently is dropped, and the
   * layout is not kept, so the next attach retries it; a policy refusal (live, encrypted, MAP,
   * over the size cap, no reported length) only drops that rendition.
   * @throws ErrorWithStatus `add_error` when the stream can't be one TS file.
   * @throws LinkRefusedError when the host refuses the link, subtitle playlists included.
   */
  async layout(link: HttpLink, videoStem: string, signal?: AbortSignal): Promise<HlsLayout> {
    signal?.throwIfAborted();
    const key = `${layoutKey(link)}\0${videoStem}`;
    let pending = this.layouts.get(key);
    if (!pending) {
      const started = Date.now();
      const host = new URL(link.url).host;
      logger.info('HLS', `Reading the layout of a stream on ${host}`);
      let retry = false;
      pending = this.learn(
        link,
        videoStem,
        AbortSignal.any([AbortSignal.timeout(LAYOUT_DEADLINE_MS), this.fence.signal]),
        () => {
          retry = true;
        }
      ).then(
        layout => {
          logger.info('HLS', `Layout of a stream on ${host} read`, {
            seconds: Math.round((Date.now() - started) / 100) / 10,
            groups: layout.mux?.groups.length ?? layout.segments.length,
            streams: layout.mux ? layout.mux.rules.length : 1,
          });
          return layout;
        },
        (error: unknown) => {
          logger.warn('HLS', `Layout of a stream on ${host} failed`, {
            seconds: Math.round((Date.now() - started) / 100) / 10,
            reason: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      );
      this.layouts.set(key, pending);
      if (this.layouts.size > LAYOUT_CACHE) this.layouts.delete(this.layouts.keys().next().value!);
      // A failed layout is not kept: the next attach reads the playlist again. Nor is one that
      // lost a subtitle rendition to a transient failure.
      const learned = pending;
      const drop = () => {
        if (this.layouts.get(key) === learned) this.layouts.delete(key);
      };
      learned.then(() => {
        if (retry) drop();
      }, drop);
    }
    if (!signal) return pending;
    return new Promise<HlsLayout>((resolve, reject) => {
      const stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
  }

  private async learn(
    link: HttpLink,
    videoStem: string,
    signal: AbortSignal,
    onTransient: () => void
  ): Promise<HlsLayout> {
    const linkUrl = new URL(link.url);
    // An inline master is read as given; the playlists it names are fetched as any other.
    let playlist =
      link.playlist === undefined
        ? await this.playlist(linkUrl, link, signal)
        : { parsed: this.inline(link.playlist), url: linkUrl };
    let audio: HlsAudioRendition[] = [];
    let muxed: { language?: string; isDefault?: boolean } | undefined;
    let renditions: HlsSubtitleRendition[] = [];
    let { independent } = playlist.parsed;
    if (playlist.parsed.kind === 'master') {
      audio = playlist.parsed.audio ?? [];
      muxed = playlist.parsed.muxed;
      renditions = playlist.parsed.subtitles;
      playlist = await this.playlist(playlist.parsed.variant, link, signal);
    }
    if (playlist.parsed.kind !== 'media')
      throw new ErrorWithStatus('The HLS variant is a master playlist', 'add_error');
    independent ??= playlist.parsed.independent;
    const entries = playlist.parsed.segments;
    const video = await (audio.length
      ? this.muxedLayout(entries, audio, muxed, link, signal)
      : this.plainLayout(entries, link, signal));
    const learned = await this.learnRenditions(renditions, link, videoStem, signal);
    if (learned.transientFailure) onTransient();
    return { ...video, ...(independent ? { independent } : {}), subtitles: learned.files };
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
    const parent = signal;
    const deadline = AbortSignal.timeout(SUBTITLE_BUDGET_MS);
    signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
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
          const [sized] = await this.sizeAll(
            [parsed.segments],
            link,
            LAYOUT_CONCURRENCY,
            signal,
            true
          );
          let offset = 0;
          const segments = parsed.segments.map((entry, index) => {
            const { skip, length } = sized![index]!;
            const segment = { ...entry, skip, length, offset };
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
        if (error instanceof LinkRefusedError || parent?.aborted) throw error;
        if (deadline.aborted) {
          transientFailure = true;
          break;
        }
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

  /** The bytes `start`-`end` (inclusive) of the video file, segment after segment. */
  async *read(
    layout: HlsLayout,
    link: HttpLink,
    start: number,
    end: number,
    signal?: AbortSignal
  ): AsyncGenerator<Uint8Array> {
    if (layout.mux) yield* this.readMuxed(layout.mux, link, start, end, signal);
    else yield* this.readSegments(layout.segments, link, start, end, signal);
  }

  /** The video's segments, concatenated. */
  private async plainLayout(
    entries: PlaylistEntry[],
    link: HttpLink,
    signal?: AbortSignal
  ): Promise<VideoLayout> {
    const [sized] = await this.sizeAll([entries], link, LAYOUT_CONCURRENCY, signal);
    let offset = 0;
    const segments = entries.map((entry, index) => {
      const { skip, length } = sized![index]!;
      const segment = { ...entry, skip, length, offset };
      offset += segment.length;
      return segment;
    });
    return { segments, length: offset };
  }

  /**
   * The video and its audio renditions, interleaved group by group. A rendition that can't join
   * (not TS, no audio, segments that don't line up with the video's) is left out; when none
   * can, the video plays with the audio it carries, and one carrying none is refused.
   */
  private async muxedLayout(
    entries: PlaylistEntry[],
    audio: HlsAudioRendition[],
    muxed: { language?: string; isDefault?: boolean } | undefined,
    link: HttpLink,
    signal?: AbortSignal
  ): Promise<VideoLayout> {
    const leftOut = (rendition: HlsAudioRendition, why: unknown) => {
      if (!(why instanceof ErrorWithStatus && why.status === 'add_error') && why instanceof Error)
        throw why;
      logger.warn('HLS', `Audio rendition ${rendition.name ?? rendition.language ?? ''} left out`, {
        reason: why instanceof Error ? why.message : String(why),
      });
      return null;
    };
    const listed = await Promise.all(
      audio.slice(0, MAX_AUDIO_RENDITIONS).map(async rendition => {
        try {
          const { parsed } = await this.playlist(rendition.url, link, signal);
          if (parsed.kind !== 'media')
            throw new ErrorWithStatus('The audio rendition is a master playlist', 'add_error');
          const groups = groupsOf(entries, parsed.segments);
          if (!groups)
            throw new ErrorWithStatus(
              'The audio rendition does not line up with the video',
              'add_error'
            );
          return { rendition, entries: parsed.segments, groups };
        } catch (error) {
          return leftOut(rendition, error);
        }
      })
    );
    // Each stream's program, from its first segment's head. The rewrite goes by its PIDs, so a
    // stream numbered anew after a discontinuity can't join (its audio would go silent there).
    const steady = async (list: PlaylistEntry[], same: (pmt: Pmt) => boolean) => {
      const restarts = list.filter(entry => entry.discontinuity);
      if (restarts.length > MAX_DISCONTINUITIES) return false;
      for (const entry of restarts) {
        const pmt = readProgram((await this.size(entry, link, signal, true)).head!);
        if (!pmt || !same(pmt)) return false;
      }
      return true;
    };
    const video = await this.size(entries[0]!, link, signal, true);
    const firstVideoPmt = readProgram(video.head!);
    const videoPmt =
      firstVideoPmt && (await steady(entries, pmt => sameProgram(pmt, firstVideoPmt)))
        ? firstVideoPmt
        : null;
    const joined = (
      await Promise.all(
        listed.map(async candidate => {
          if (!candidate || !videoPmt) return null;
          try {
            const { head } = await this.size(candidate.entries[0]!, link, signal, true);
            const pmt = readProgram(head!);
            const stream = pmt?.streams.find(isAudio);
            if (!stream)
              throw new ErrorWithStatus('The audio rendition has no audio stream', 'add_error');
            const keepsStream = (later: Pmt) =>
              later.streams.some(each => each.pid === stream.pid && each.type === stream.type);
            if (!(await steady(candidate.entries, keepsStream)))
              throw new ErrorWithStatus(
                'The audio rendition changes its streams at a discontinuity',
                'add_error'
              );
            return { ...candidate, stream };
          } catch (error) {
            return leftOut(candidate.rendition, error);
          }
        })
      )
    ).filter(candidate => candidate !== null);
    // A program that can't be read says nothing; then the playlist does: the
    // variant carries audio only where it lists a rendition without a URI.
    const carriesAudio = firstVideoPmt?.streams.some(isAudio) ?? muxed !== undefined;
    const plan = videoPmt && joined.length ? combinedProgram(videoPmt, joined, muxed) : null;
    if (!plan) {
      if (!carriesAudio)
        throw new ErrorWithStatus(
          'The HLS stream has its audio apart, in a form that is not supported',
          'add_error'
        );
      return this.plainLayout(entries, link, signal);
    }
    const renditions = joined.slice(0, plan.renditions);
    const sized = await this.sizeAll(
      [entries, ...renditions.map(rendition => rendition.entries)],
      link,
      MUXED_LAYOUT_CONCURRENCY,
      signal
    );
    // Whole packets only: a stray partial packet at a segment's end would shift the rest.
    const whole = (entry: PlaylistEntry, size: SizedSegment) => ({
      ...entry,
      skip: size.skip,
      length: size.length - (size.length % TS_PACKET),
    });
    const streams = 1 + renditions.length;
    const groups: HlsGroup[] = entries.map(() => ({
      offset: 0,
      length: 0,
      counts: new Array<number>(streams).fill(0),
      parts: Array.from({ length: streams }, () => []),
    }));
    const add = (group: HlsGroup, stream: number, segment: Omit<HlsSegment, 'offset'>) => {
      if (!segment.length) return;
      const part = group.parts[stream]!;
      part.push({ ...segment, offset: group.counts[stream]! * TS_PACKET });
      group.counts[stream]! += segment.length / TS_PACKET;
    };
    entries.forEach((entry, index) => add(groups[index]!, 0, whole(entry, sized[0]![index]!)));
    renditions.forEach((rendition, number) =>
      rendition.entries.forEach((entry, index) =>
        add(groups[rendition.groups[index]!]!, number + 1, whole(entry, sized[number + 1]![index]!))
      )
    );
    let offset = 0;
    for (const group of groups) {
      group.offset = offset;
      group.length = group.counts.reduce((sum, count) => sum + count, 0) * TS_PACKET;
      offset += group.length;
    }
    logger.info('HLS', `Audio renditions joined: ${renditions.length}`, {
      languages: renditions.map(rendition => rendition.rendition.language ?? 'und').join(','),
    });
    return {
      // The video's segments, each at its group: what the file holds, in time order.
      segments: groups.map((group, index) => ({
        ...group.parts[0]![0]!,
        offset: group.offset,
        length: group.length,
        ...(entries[index]!.duration !== undefined ? { duration: entries[index]!.duration } : {}),
      })),
      length: offset,
      mux: { groups, rules: plan.rules },
    };
  }

  /**
   * Sizes every segment of every stream, `concurrency` requests at a time (`vtt`: subtitles). A
   * subtitle rendition stops being sized once its cumulative length exceeds the cap — in-flight
   * probes finish, no further segments are probed — and is refused as too large.
   */
  private async sizeAll(
    streams: PlaylistEntry[][],
    link: HttpLink,
    concurrency: number,
    signal?: AbortSignal,
    vtt = false
  ): Promise<SizedSegment[][]> {
    const sized = streams.map(entries => new Array<SizedSegment>(entries.length));
    const jobs = streams.flatMap((entries, stream) => entries.map((_, index) => [stream, index]));
    // A failed probe must stop its siblings, even after the caller detaches this download.
    const probes = new AbortController();
    const probeSignal = signal ? AbortSignal.any([signal, probes.signal]) : probes.signal;
    let next = 0;
    let sizedLength = 0;
    let oversize = false;
    const worker = async () => {
      while (!oversize && next < jobs.length) {
        const [stream, index] = jobs[next++]!;
        const size = await this.size(streams[stream!]![index!]!, link, probeSignal, false, vtt);
        sized[stream!]![index!] = size;
        if (vtt && (sizedLength += size.length) > MAX_RENDITION_LENGTH) oversize = true;
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
    } catch (error) {
      probes.abort(error);
      throw error;
    }
    if (oversize) throw new RenditionRefusedError('The subtitle rendition is too large');
    return sized;
  }

  /**
   * The bytes `start`-`end` (inclusive) of `segments`' concatenation: the video's, or one
   * subtitle rendition's (its segments carry their own 0-based offsets). Mirrors and headers
   * are the link's, per segment.
   */
  async *readSegments(
    segments: HlsSegment[],
    link: HttpLink,
    start: number,
    end: number,
    signal?: AbortSignal
  ): AsyncGenerator<Uint8Array> {
    let index = indexAt(segments, start);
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

  /**
   * The bytes `start`-`end` of an interleaved file: for each group, the packets the range
   * covers, read from each stream's own segments, rewritten and put in the group's order.
   */
  private async *readMuxed(
    mux: HlsMux,
    link: HttpLink,
    start: number,
    end: number,
    signal?: AbortSignal
  ): AsyncGenerator<Uint8Array> {
    let index = indexAt(mux.groups, start);
    let position = start;
    while (position <= end && index < mux.groups.length) {
      const group = mux.groups[index]!;
      const from = position - group.offset;
      const to = Math.min(end, group.offset + group.length - 1) - group.offset;
      const first = Math.floor(from / TS_PACKET);
      const last = Math.floor(to / TS_PACKET);
      const order = interleaveOrder(group.counts);
      const before = group.counts.map(() => 0);
      const within = group.counts.map(() => 0);
      for (let packet = 0; packet < first; packet++) before[order[packet]!]!++;
      for (let packet = first; packet <= last; packet++) within[order[packet]!]!++;
      // One stream failing stops the others' requests.
      const reads = new AbortController();
      const readSignal = signal ? AbortSignal.any([signal, reads.signal]) : reads.signal;
      let data: Uint8Array[];
      try {
        data = await Promise.all(
          group.parts.map((parts, stream) =>
            collect(
              this.readSegments(
                parts,
                link,
                before[stream]! * TS_PACKET,
                (before[stream]! + within[stream]!) * TS_PACKET - 1,
                readSignal
              ),
              within[stream]! * TS_PACKET
            )
          )
        );
      } catch (error) {
        reads.abort(error);
        throw error;
      }
      signal?.throwIfAborted();
      const out = new Uint8Array((last - first + 1) * TS_PACKET);
      const taken = group.counts.map(() => 0);
      for (let packet = first; packet <= last; packet++) {
        const stream = order[packet]!;
        const at = (packet - first) * TS_PACKET;
        const source = taken[stream]!++ * TS_PACKET;
        out.set(data[stream]!.subarray(source, source + TS_PACKET), at);
        rewritePacket(out.subarray(at, at + TS_PACKET), mux.rules[stream]!);
      }
      yield out.subarray(from - first * TS_PACKET, to - first * TS_PACKET + 1);
      position = group.offset + to + 1;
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

  /** A playlist given inline: bounded like a fetched one, with only absolute URIs. */
  private inline(text: string): ParsedPlaylist {
    if (Buffer.byteLength(text) > MAX_PLAYLIST_BYTES)
      throw new RenditionRefusedError('The HLS playlist is too large');
    return parseHlsPlaylist(text, null);
  }

  /**
   * A segment's size and prefix, from its head; with its TS head too when `keepHead`. A WebVTT
   * segment (`vtt`) is stored whole: no TS check and no prefix, so `skip` stays 0.
   */
  private async size(
    entry: PlaylistEntry,
    link: HttpLink,
    signal?: AbortSignal,
    keepHead = false,
    vtt = false
  ): Promise<SizedSegment> {
    if (vtt && entry.range) return { skip: 0, length: entry.range.length };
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
    if (vtt) {
      void response.body?.cancel().catch(() => undefined);
      if (!total) throw new RenditionRefusedError('An HLS segment did not report its size');
      return { skip: 0, length: total };
    }
    const head = await readHead(response, response.status === 206 ? 0 : from, signal);
    // Without a prefix to strip, the TS data starts at the segment's first byte.
    const skip = link.stripPrefixUntilTsSync ? tsSyncOffset(head) : startsWithTs(head) ? 0 : -1;
    if (skip < 0) throw new ErrorWithStatus('An HLS segment holds no MPEG-TS data', 'add_error');
    if (!total || total <= skip)
      throw new RenditionRefusedError('An HLS segment did not report its size');
    return { skip, length: total - skip, ...(keepHead ? { head: head.subarray(skip) } : {}) };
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

/** What a layout depends on: everything a request for the link's playlist and segments sends. */
function layoutKey(link: HttpLink): string {
  return JSON.stringify([
    link.url,
    link.playlist ?? null,
    Object.entries(link.headers).sort(([a], [b]) => a.localeCompare(b)),
    link.mirrors ?? [],
    link.stripPrefixUntilTsSync ?? false,
  ]);
}

/** The segment holding byte `offset`. */
export function segmentAt(layout: Pick<HlsLayout, 'segments'>, offset: number): number {
  return indexAt(layout.segments, offset);
}

/** The last of `items` (in offset order) starting at or before `offset`. */
function indexAt(items: ReadonlyArray<{ offset: number }>, offset: number): number {
  let low = 0;
  let high = items.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (items[middle]!.offset <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** A layout before its subtitle renditions are learned. */
type VideoLayout = Omit<HlsLayout, 'subtitles' | 'independent'>;

interface SizedSegment {
  skip: number;
  length: number;
  /** The segment's first TS bytes, when asked for. */
  head?: Uint8Array;
}

/**
 * The video group each audio segment joins. Renditions listing as many segments as the video
 * are cut at the same points: segment `i` joins group `i` (their `#EXTINF` sums can drift apart
 * by most of a second, audio being counted in whole frames). Otherwise each joins the group whose
 * video starts nearest to it, by the playlists' durations. Null when they can't be lined up.
 */
export function groupsOf(video: PlaylistEntry[], audio: PlaylistEntry[]): number[] | null {
  if (video.length === audio.length) return audio.map((_, index) => index);
  if (![...video, ...audio].every(entry => entry.duration !== undefined)) return null;
  const starts: number[] = [];
  let time = 0;
  for (const entry of video) {
    starts.push(time);
    time += entry.duration!;
  }
  let group = 0;
  let at = 0;
  return audio.map(entry => {
    while (
      group + 1 < starts.length &&
      Math.abs(starts[group + 1]! - at) <= Math.abs(starts[group]! - at)
    )
      group++;
    at += entry.duration!;
    return group;
  });
}

/**
 * The video's program with each rendition's audio added (as many as fit in one PMT packet),
 * and how each stream's packets are rewritten. Audio the video carries itself stays when the
 * playlist lists it (named, when the playlist names its language); otherwise the renditions
 * replace it, as players do.
 */
function combinedProgram(
  video: Pmt,
  renditions: Array<{ rendition: HlsAudioRendition; stream: Pmt['streams'][number] }>,
  muxed: { language?: string; isDefault?: boolean } | undefined
): { renditions: number; rules: PacketRule[] } | null {
  const keepMuxed = muxed !== undefined;
  const hidden = keepMuxed ? [] : video.streams.filter(isAudio).map(stream => stream.pid);
  const own = video.streams.flatMap(stream =>
    !isAudio(stream)
      ? [stream]
      : !keepMuxed
        ? []
        : [
            hasLanguage(stream.descriptors) || !muxed?.language
              ? stream
              : {
                  ...stream,
                  descriptors: withLanguage(stream.descriptors, iso639(muxed.language)),
                },
          ]
  );
  for (let count = renditions.length; count > 0; count--) {
    const used = new Set([0, 0x1fff, video.pid, video.pcrPid, ...video.streams.map(s => s.pid)]);
    const added = renditions.slice(0, count).map(({ rendition, stream }) => ({
      from: stream.pid,
      stream: {
        type: stream.type,
        pid: freePid(used),
        descriptors: withLanguage(stream.descriptors, iso639(rendition.language)),
      },
    }));
    // Players with no language preference take the first audio: the playlist's default.
    const muxedFirst = muxed?.isDefault || !renditions.some(({ rendition }) => rendition.isDefault);
    const streams = muxedFirst
      ? [...own, ...added.map(entry => entry.stream)]
      : [
          ...own.filter(stream => !isAudio(stream)),
          ...added.map(entry => entry.stream),
          ...own.filter(isAudio),
        ];
    const packet = pmtPacket({ ...video, streams });
    if (!packet) continue;
    const videoRule: PacketRule = {
      pmt: { pid: video.pid, packet },
      remap: new Map(),
      pcrOnly: new Set(hidden.filter(pid => pid === video.pcrPid)),
      drop: new Set(hidden.filter(pid => pid !== video.pcrPid)),
      onlyRemapped: false,
    };
    const audioRules = added.map(entry => ({
      remap: new Map([[entry.from, entry.stream.pid]]),
      pcrOnly: new Set<number>(),
      drop: new Set<number>(),
      onlyRemapped: true,
    }));
    return { renditions: count, rules: [videoRule, ...audioRules] };
  }
  return null;
}

/** An iterable's bytes, exactly `size` of them. */
async function collect(chunks: AsyncIterable<Uint8Array>, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let filled = 0;
  for await (const chunk of chunks) {
    out.set(chunk.subarray(0, size - filled), filled);
    filled += Math.min(chunk.length, size - filled);
  }
  if (filled < size) throw new Error('A segment ended early');
  return out;
}

const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

/** The LANGUAGE token usable in a sidecar name: lowercased BCP-47-ish, else none (undetermined). */
function renditionLanguage(rendition: HlsSubtitleRendition): string | undefined {
  const token = rendition.language?.trim().toLowerCase().replace(/_/g, '-');
  if (!token || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(token)) return undefined;
  try {
    const language = new Intl.Locale(token).language;
    return language && language !== 'und' && languageNames.of(language) !== language
      ? token
      : undefined;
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

/** Whether a later program numbers its streams as `first` does. */
function sameProgram(later: Pmt, first: Pmt): boolean {
  return (
    later.pid === first.pid &&
    later.pcrPid === first.pcrPid &&
    later.streams.length === first.streams.length &&
    later.streams.every(
      (stream, index) =>
        stream.pid === first.streams[index]!.pid && stream.type === first.streams[index]!.type
    )
  );
}
