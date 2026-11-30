// React Native's ActivityIndicator. The TV can't rotate yet, so it's eight dots on a circle whose
// brightness goes round, all from one native-driven value: no JavaScript per frame.
import { useEffect, useRef } from 'react';

import { Animated, AnimatedValue } from '../apis/Animated';
import { Easing } from '../apis/Easing';
import type { ColorValue, StyleProp, ViewStyle } from '../types';
import { View } from './index';

export interface ActivityIndicatorProps {
  animating?: boolean;
  color?: ColorValue;
  /** 'small' is 20 points, 'large' 36, as in React Native. */
  size?: 'small' | 'large' | number;
  hidesWhenStopped?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

const DOTS = 8;
const PERIOD = 800;
// How bright a dot is, by how many steps it trails the brightest one.
const TRAIL = [1, 0.75, 0.55, 0.4, 0.3, 0.25, 0.25, 0.25];

export function ActivityIndicator({
  animating = true,
  color = '#999999',
  size = 'small',
  hidesWhenStopped = true,
  style,
  testID,
}: ActivityIndicatorProps) {
  const diameter = typeof size === 'number' ? size : size === 'large' ? 36 : 20;
  const dot = Math.max(2, Math.round(diameter / 5));
  const radius = (diameter - dot) / 2;
  const progress = useRef<AnimatedValue | null>(null);
  progress.current ??= new AnimatedValue(0);
  const value = progress.current;

  useEffect(() => {
    if (!animating) return;
    // The timing resets to the value it was made from: after a stop part way, that's not 0.
    value.setValue(0);
    const loop = Animated.loop(
      Animated.timing(value, {
        toValue: 1,
        duration: PERIOD,
        easing: Easing.linear,
        useNativeDriver: true,
      })
    );
    loop.start();
    return () => loop.stop();
  }, [animating, value]);

  const inputRange = Array.from({ length: DOTS + 1 }, (_, k) => k / DOTS);
  return (
    <View
      testID={testID}
      style={[
        { width: diameter, height: diameter },
        !animating && hidesWhenStopped ? { opacity: 0 } : null,
        style,
      ]}
    >
      {Array.from({ length: DOTS }, (_, i) => {
        const angle = (i / DOTS) * 2 * Math.PI - Math.PI / 2;
        return (
          <View
            key={i}
            style={{
              position: 'absolute',
              left: Math.round(radius + radius * Math.cos(angle)),
              top: Math.round(radius + radius * Math.sin(angle)),
              width: dot,
              height: dot,
              borderRadius: dot / 2,
              backgroundColor: color,
              opacity: value.interpolate({
                inputRange,
                outputRange: inputRange.map((_, k) => TRAIL[(k - i + DOTS * 2) % DOTS]!),
              }),
            }}
          />
        );
      })}
    </View>
  );
}
