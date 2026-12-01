// React Native's Dimensions, PixelRatio and useWindowDimensions. A TV's window is its screen, it
// never changes size, and one point is one pixel of the app's 1920×1080 surface.
import { getHost } from '../renderer/bridge';

export interface ScaledSize {
  width: number;
  height: number;
  scale: number;
  fontScale: number;
}

let size: ScaledSize | undefined;

function screen(): ScaledSize {
  const host = getHost();
  size ??= { width: host.screenWidth(), height: host.screenHeight(), scale: 1, fontScale: 1 };
  return size;
}

export const Dimensions = {
  get(_dimension: 'window' | 'screen'): ScaledSize {
    return screen();
  },
  addEventListener(_type: 'change', _handler: () => void) {
    return { remove() {} };
  },
};

export function useWindowDimensions(): ScaledSize {
  return screen();
}

export const PixelRatio = {
  get: () => 1,
  getFontScale: () => 1,
  getPixelSizeForLayoutSize: (layoutSize: number) => Math.round(layoutSize),
  roundToNearestPixel: (layoutSize: number) => Math.round(layoutSize),
};
