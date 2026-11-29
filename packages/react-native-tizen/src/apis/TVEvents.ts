// The remote. React Native TV's useTVEventHandler and BackHandler, fed by the TV's key events
// (keydown only). Keys without a React Native event type come with eventType 'unknown' and their
// Tizen name in `key`.
import { useEffect, useRef } from 'react';

import { getHost } from '../renderer/bridge';
import { addKeyListener } from '../renderer/events';

export interface HWEvent {
  eventType: string;
  /** 0: key down. The TV reports no key up. */
  eventKeyAction: number;
  /** Miauwatch: the Tizen key name (Left, Return, XF86AudioPlay, ColorF0Red, …). */
  key: string;
}

const EVENT_TYPES: Record<string, string> = {
  Left: 'left',
  Right: 'right',
  Up: 'up',
  Down: 'down',
  Return: 'select',
  KP_Enter: 'select',
  Select: 'select',
  XF86AudioPlay: 'play',
  XF86AudioPause: 'pause',
  XF86PlayBack: 'playPause',
  XF86AudioRewind: 'rewind',
  XF86AudioForward: 'fastForward',
  XF86AudioStop: 'stop',
};

const BACK_KEYS = new Set(['XF86Back', 'Escape']);

export function useTVEventHandler(handler: (event: HWEvent) => void) {
  const current = useRef(handler);
  current.current = handler;
  useEffect(
    () =>
      addKeyListener(key => {
        if (BACK_KEYS.has(key)) return;
        current.current({ eventType: EVENT_TYPES[key] ?? 'unknown', eventKeyAction: 0, key });
      }),
    []
  );
}

type BackHandlerListener = () => boolean | null | undefined;
const backListeners: BackHandlerListener[] = [];

export const BackHandler = {
  /** The last listener added runs first; one returning true stops the rest and the app's exit. */
  addEventListener(_event: 'hardwareBackPress', listener: BackHandlerListener) {
    backListeners.push(listener);
    return {
      remove() {
        const index = backListeners.indexOf(listener);
        if (index >= 0) backListeners.splice(index, 1);
      },
    };
  },
  exitApp() {
    getHost().exit?.();
  },
};

addKeyListener(key => {
  if (!BACK_KEYS.has(key)) return;
  for (let i = backListeners.length - 1; i >= 0; i--) {
    if (backListeners[i]!()) return;
  }
  BackHandler.exitApp();
});
