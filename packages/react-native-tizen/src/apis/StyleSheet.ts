// React Native's StyleSheet. Styles are plain objects (as in React Native since 0.70);
// create() only gives them their types.
import { flattenStyle } from '../renderer/props';
import type { ImageStyle, StyleProp, TextStyle, ViewStyle } from '../types';

type NamedStyles<T> = { [P in keyof T]: ViewStyle | TextStyle | ImageStyle };

const absoluteFill = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

export const StyleSheet = {
  create<T extends NamedStyles<T>>(styles: T & NamedStyles<unknown>): T {
    return styles;
  },
  flatten<T extends object>(style: StyleProp<T>): T {
    return flattenStyle(style) as T;
  },
  compose<T>(a: StyleProp<T>, b: StyleProp<T>): StyleProp<T> {
    return a && b ? ([a, b] as StyleProp<T>) : a || b;
  },
  hairlineWidth: 1,
  absoluteFill,
  absoluteFillObject: absoluteFill,
};
