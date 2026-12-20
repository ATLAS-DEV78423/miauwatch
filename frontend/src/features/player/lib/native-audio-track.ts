import { mediaLanguage } from '@shared/i18n';

interface DeliveryTrack {
  index: number;
  language: string | null;
  /** False when the player can't decode it as it is. */
  canPlayDirect?: boolean;
}

interface NativeTracks {
  length: number;
  [position: number]: { language?: string };
}

/**
 * Where a delivery's track is in the player's own list (AVPlay's tracks, a browser's
 * AudioTrackList); -1 when it isn't there. Both follow the file's order, but a player may leave
 * out tracks it can't decode: AVPlay on a TU8072 lists no DTS track, so a file with Italian DTS,
 * Italian AAC and English AAC gives it two tracks, and the delivery's second (Italian AAC) is
 * AVPlay's first. With fewer tracks, the delivery's decodable ones are matched, else the one of
 * the same language in the same order.
 */
export function nativeTrackPosition(
  delivery: readonly DeliveryTrack[] | undefined,
  index: number,
  native: NativeTracks
): number {
  if (!delivery) return index < native.length ? index : -1;
  const wanted = delivery.find(track => track.index === index);
  if (!wanted) return -1;
  if (native.length === delivery.length) return delivery.indexOf(wanted);
  const decodable = delivery.filter(track => track.canPlayDirect !== false);
  if (native.length === decodable.length) return decodable.indexOf(wanted);
  const language = mediaLanguage(wanted.language);
  const nth = decodable.filter(track => mediaLanguage(track.language) === language).indexOf(wanted);
  if (nth < 0) return -1;
  let seen = -1;
  for (let position = 0; position < native.length; position++)
    if (mediaLanguage(native[position].language) === language && ++seen === nth) return position;
  return -1;
}
