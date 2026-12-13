import type { SourceTransport } from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';

/**
 * Whether a source's file list is known: a torrent's once its `.torrent` is stored, an http
 * source's when it has its file name and link reference (it is its one file; a row without them
 * can't be played). Sources are offered for playback only once it is.
 */
export const knowsFiles = (
  source: Pick<ContentSource, 'file' | 'filename' | 'transport' | 'url'>
): boolean =>
  source.transport === 'http' ? Boolean(source.filename && source.url) : Boolean(source.file);

/** Whether a source is fetched over HTTP: no swarm, no `.torrent`, a link that expires. */
export const isHttpSource = (source: Pick<ContentSource, 'transport'>): boolean =>
  source.transport === 'http';

/**
 * The one transport the server allows (`SOURCE_ALLOWED_TRANSPORTS`): `http-only` admits http,
 * `torrent-only` admits torrent, and unset/`all`/unknown admits both (`undefined`).
 */
export const effectiveTransportOf = (
  setting: string | null | undefined
): SourceTransport | undefined =>
  setting === 'http-only' ? 'http' : setting === 'torrent-only' ? 'torrent' : undefined;

/**
 * Whether a source may be offered/searched/verified under the server's transport setting.
 * A missing transport is a torrent (sources stored before transports were recorded).
 */
export const sourceAllowed = (
  source: Pick<ContentSource, 'transport'>,
  transport: SourceTransport | undefined
): boolean => !transport || (source.transport ?? 'torrent') === transport;
