import { usePrebufferMutation } from '@features/player/api/playback.api';
import { backendUrl, playbackPreferences } from '@features/player/lib/playback-request';
import {
  bufferOwner,
  leavePrebuffer,
  prebufferDelay,
  retainPrebuffer,
  startPrebuffer,
} from '@features/player/lib/tv-prebuffer';
import type { PlayableRef } from '@miauwatch/backend';
import { useEffect, useRef } from 'react';

/** A failed check (not a 4xx) is tried again after this long. */
const PREBUFFER_RETRY_MS = 30000;
/** A buffer the TV could not prepare is asked for again after this long. */
const PREBUFFER_FAILED_RETRY_MS = 10000;

/** One speculative TV player. A download may become ready during the current episode. */
export function TvPrebuffer({
  session,
  playable,
  audioLanguage,
  from,
}: {
  session: string;
  playable: PlayableRef;
  audioLanguage?: string;
  from?: PlayableRef;
}) {
  const [request] = usePrebufferMutation();
  const target = useRef(playable);
  target.current = playable;
  const owner = bufferOwner(session, playable, audioLanguage);
  const origin = from && bufferOwner(session, from, audioLanguage);
  useEffect(() => {
    let cancelled = false;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout>;
    let release: (() => void) | undefined;
    /**
     * Told when the TV could not prepare the buffer: asked for again soon, not once its lifetime
     * is up. Only while `id` is still the latest check, with the app in view.
     */
    const failed = (id: number) => () => {
      if (cancelled || document.hidden || id !== generation) return;
      clearTimeout(timer);
      timer = setTimeout(check, PREBUFFER_FAILED_RETRY_MS);
    };
    const check = async () => {
      if (cancelled || document.hidden) return;
      const id = ++generation;
      /** Still the latest check, with the app in view: a superseded one schedules nothing. */
      const latest = () => !cancelled && !document.hidden && id === generation;
      try {
        const { buffer } = await request({
          playable: target.current,
          preferences: playbackPreferences(true, audioLanguage),
        }).unwrap();
        if (!latest()) return;
        if (buffer) {
          // Keep the next episode ready through long movies and extended pauses.
          timer = setTimeout(check, Math.max(20000, buffer.lifetime - 5000));
          release = startPrebuffer(
            owner,
            { ...buffer, streamUrl: backendUrl(buffer.streamUrl) },
            origin,
            failed(id)
          );
          return;
        }
        timer = setTimeout(check, origin ? 20000 : 10000);
      } catch (error) {
        // A 4xx means the server doesn't offer it (older servers): optional, so stop. Anything
        // else (the network, a server error) is transient and checked again later.
        const status = (error as { status?: unknown } | null)?.status;
        if (typeof status === 'number' && status >= 400 && status < 500) return;
        if (latest()) timer = setTimeout(check, PREBUFFER_RETRY_MS);
      }
    };
    const visibility = () => {
      generation++;
      clearTimeout(timer);
      if (document.hidden) release?.();
      else timer = setTimeout(check, 500);
    };
    document.addEventListener('visibilitychange', visibility);
    // Kept from before a remount: still no check of this effect's own (generation 0)
    const retained = !document.hidden && retainPrebuffer(owner, failed(generation));
    if (retained) {
      release = retained.release;
      timer = setTimeout(check, Math.max(0, retained.lifetime - 5000));
    } else timer = setTimeout(check, origin ? 1500 : prebufferDelay(owner));
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
      leavePrebuffer(owner);
    };
  }, [owner, request, audioLanguage, origin]);
  return null;
}
