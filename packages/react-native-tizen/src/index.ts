// @miauwatch/react-native-tizen: React Native's API for Samsung TVs. The frontend imports
// 'react-native'; the TV build resolves it here (react-native-web in browsers). README.md lists
// what is supported and what differs.
import { Animated as AnimatedApi } from './apis/Animated';
import { Image, Text, View } from './components';

export { AppRegistry } from './apis/AppRegistry';
export { Dimensions, PixelRatio, useWindowDimensions } from './apis/Dimensions';
export { Easing } from './apis/Easing';
export { Platform } from './apis/Platform';
export { StyleSheet } from './apis/StyleSheet';
export { BackHandler, type HWEvent, useTVEventHandler } from './apis/TVEvents';
export * from './components';
export type { GradientLayer } from './renderer/gradients';
export type { HostInstance } from './renderer/hostConfig';
export { flushSync } from './renderer/hostConfig';
export * from './types';

/** React Native's Animated, native-driven (see apis/Animated.ts for what animates). */
export const Animated = {
  ...AnimatedApi,
  View,
  Text,
  Image,
  // Host components already take animated values in their style.
  createAnimatedComponent: <T>(component: T): T => component,
};

export function findNodeHandle(
  instance: { _nativeTag?: number } | null | undefined
): number | null {
  return instance?._nativeTag ?? null;
}
