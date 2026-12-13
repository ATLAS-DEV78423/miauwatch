import type { PlayableRef } from '@miauwatch/backend';

import type { AVPlay, AVPlayListeners } from '@/types/tizen';

export interface TvBuffer {
  key: string;
  streamUrl: string;
  lifetime: number;
  startSeconds: number;
}

interface Slot {
  player: AVPlay;
  buffer: TvBuffer;
  owner: string;
  origin?: string;
  expiresAt: number;
  leaveUntil?: number;
  departure?: ReturnType<typeof setTimeout>;
  onReady?: () => void;
  /** Told when the TV could not prepare it, or took too long to: the owner tries again soon. */
  onFailed?: () => void;
  prepared: boolean;
  buffered: boolean;
  timer: ReturnType<typeof setTimeout>;
  listeners: AVPlayListeners;
}

let slot: Slot | undefined;

export function bufferOwner(session: string, playable: PlayableRef, audioLanguage?: string) {
  const title =
    playable.kind === 'episode'
      ? [playable.showMediaId, playable.seasonNumber, playable.episodeNumber]
      : [playable.mediaId];
  return JSON.stringify([session, title, audioLanguage]);
}

function release(current: Slot) {
  if (slot !== current) return;
  slot = undefined;
  clearTimeout(current.timer);
  clearTimeout(current.departure);
  try {
    current.player.close();
  } catch {
    /* Already released by the TV. */
  }
}

/** Release a buffer the TV failed to prepare, and tell its owner, while it still holds the slot. */
function fail(current: Slot) {
  if (slot !== current) return;
  release(current);
  current.onFailed?.();
}

/**
 * Prepare `buffer` on a second player. `onFailed` hears when the TV could not prepare it (or not
 * within 30 s), not when it is released otherwise.
 */
export function startPrebuffer(
  owner: string,
  buffer: TvBuffer,
  origin?: string,
  onFailed?: () => void
) {
  const store = window.webapis?.avplaystore;
  if (!store || buffer.lifetime <= 0) return;
  if (slot) release(slot);
  const player = store.getPlayer();
  if (player === window.webapis?.avplay) return;
  const current: Slot = {
    player,
    buffer,
    owner,
    origin,
    onFailed,
    expiresAt: Date.now() + buffer.lifetime,
    prepared: false,
    buffered: false,
    listeners: {},
    timer: setTimeout(() => fail(current), Math.min(30000, buffer.lifetime)),
  };
  slot = current;

  const ready = () => {
    if (!current.prepared || !current.buffered) return;
    if (current.onReady) {
      performance.mark?.('playback-prebuffer-ready');
      const play = current.onReady;
      current.onReady = undefined;
      play();
      return;
    }
    if (slot !== current) return;
    clearTimeout(current.timer);
    current.timer = setTimeout(() => release(current), Math.max(0, current.expiresAt - Date.now()));
    performance.mark?.('playback-prebuffer-ready');
  };
  // Tizen 5.5 can report prepare success while still IDLE. Wait for both signals.
  // Keep the installed listener: replacing it during the handoff can lose the first tick.
  const listener: AVPlayListeners = {
    onbufferingstart: () => {
      current.buffered = false;
      current.listeners.onbufferingstart?.();
    },
    onbufferingcomplete: () => {
      current.buffered = true;
      if (!current.onReady) current.listeners.onbufferingcomplete?.();
      ready();
    },
    oncurrentplaytime: ms => {
      if (!current.onReady) current.listeners.oncurrentplaytime?.(ms);
    },
    onstreamcompleted: () => current.listeners.onstreamcompleted?.(),
    onerrormsg: (type, msg) => current.listeners.onerrormsg?.(type, msg),
    onerror: type => {
      // Still a prebuffer: its owner hears of it. Taken over, the player that took it does.
      fail(current);
      current.listeners.onerror?.(type);
    },
  };
  try {
    player.open(buffer.streamUrl);
    player.setListener(listener);
    player.setStreamingProperty('PREBUFFER_MODE', String(Math.floor(buffer.startSeconds * 1000)));
    player.setDisplayRect(0, 0, 1920, 1080);
    player.setDisplayMethod('PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO');
    // As the player's own open does: the adopted player keeps the mode it was prepared in.
    try {
      if (window.webapis?.productinfo?.isUdPanelSupported())
        player.setStreamingProperty('SET_MODE_4K', 'TRUE');
    } catch {
      // Not a UHD panel, or no productinfo privilege: AVPlay stays in its default mode
    }
    player.prepareAsync(
      () => {
        current.prepared = true;
        ready();
      },
      error => listener.onerror?.(String(error))
    );
  } catch {
    fail(current);
  }
  return () => release(current);
}

/** Leave time for the player route to request a grant when the originating view unmounts. */
export function leavePrebuffer(owner: string) {
  const current = slot;
  if (current?.owner !== owner) return;
  if (current.departure) return;
  current.leaveUntil = Date.now() + 5000;
  current.departure = setTimeout(() => release(current), 5000);
}

// Back briefly focuses the episode we left before the viewer moves to its successor.
export function prebufferDelay(owner: string) {
  return slot?.origin === owner ? Math.max(0, (slot.leaveUntil ?? 0) - Date.now()) : 0;
}

/**
 * Keep the owner's buffer through a remount. `onFailed` replaces the one the buffer was started
 * with: that owner is gone, and this one is told if the TV fails to prepare it.
 */
export function retainPrebuffer(owner: string, onFailed?: () => void) {
  const current = slot;
  if (current?.owner !== owner || current.expiresAt <= Date.now()) return;
  current.onFailed = onFailed;
  clearTimeout(current.departure);
  current.departure = undefined;
  current.leaveUntil = undefined;
  return { release: () => release(current), lifetime: current.expiresAt - Date.now() };
}

export function prebufferKey(session: string, playable: PlayableRef, audioLanguage?: string) {
  if (slot?.owner === bufferOwner(session, playable, audioLanguage) && slot.expiresAt > Date.now())
    return slot.buffer.key;
  return undefined;
}

/** Only an admitted session whose URL the backend kept can take ownership. */
export function takePrebuffer(url: string, listeners: AVPlayListeners) {
  const current = slot;
  if (!current || current.buffer.streamUrl !== url || current.expiresAt <= Date.now()) return;
  slot = undefined;
  clearTimeout(current.timer);
  clearTimeout(current.departure);
  current.listeners = listeners;
  return {
    player: current.player,
    start: current.buffer.startSeconds,
    whenReady(play: () => void) {
      if (current.prepared && current.buffered) play();
      else current.onReady = play;
    },
  };
}
