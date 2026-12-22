import type { BetterVideoOffer } from '@miauwatch/backend';
import { useEffect, useRef, useState } from 'react';

/**
 * Switches to a better picture the backend found for this playback (realtime `better-video`):
 * another source with this audio synced onto it. Once per playback, and not while `blocked` (an
 * end-of-title countdown is running). True from the switch until the new playback is ready.
 */
export function useBetterVideoSwitch(
  playbackId: string | null,
  ready: boolean,
  offer: BetterVideoOffer | null,
  blocked: boolean,
  play: (sourceId: number, audioLanguage: string, audioTrackIndex: number) => void
): boolean {
  /** The playback switched away from, until its replacement is ready. */
  const [switchedFrom, setSwitchedFrom] = useState<string | null>(null);
  const handled = useRef<string | null>(null);
  const playRef = useRef(play);
  playRef.current = play;

  useEffect(() => {
    if (!offer || !playbackId || blocked || handled.current === playbackId) return;
    handled.current = playbackId;
    setSwitchedFrom(playbackId);
    playRef.current(offer.sourceId, offer.audio.language, offer.audioTrackIndex);
  }, [offer, playbackId, blocked]);

  const settled = switchedFrom !== null && !!playbackId && playbackId !== switchedFrom && ready;
  useEffect(() => {
    if (settled) setSwitchedFrom(null);
  }, [settled]);

  return switchedFrom !== null && !settled;
}
