// React Native's Modal: its content goes to the root, over the whole screen, and Back asks it to
// close. Focus stays with the navigation layer (Phase 3), which is told nothing yet.
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { Animated, AnimatedValue } from '../apis/Animated';
import { Dimensions } from '../apis/Dimensions';
import { Easing } from '../apis/Easing';
import { StyleSheet } from '../apis/StyleSheet';
import { BackHandler } from '../apis/TVEvents';
import { createRootPortal } from '../renderer/hostConfig';
import { View } from './index';

export interface ModalProps {
  visible?: boolean;
  /** Without it the modal's background is opaque white, as on react-native-web. */
  transparent?: boolean;
  animationType?: 'none' | 'fade' | 'slide';
  /** Back while the modal shows. Without it, Back does nothing while it's open. */
  onRequestClose?: () => void;
  onShow?: () => void;
  onDismiss?: () => void;
  children?: ReactNode;
  testID?: string;
}

const DURATION = 300;

export function Modal({
  visible = true,
  transparent = false,
  animationType = 'none',
  onRequestClose,
  onShow,
  onDismiss,
  children,
  testID,
}: ModalProps) {
  // Mounted while visible and while it animates out.
  const [mounted, setMounted] = useState(visible);
  const progress = useRef<AnimatedValue | null>(null);
  progress.current ??= new AnimatedValue(visible && animationType === 'none' ? 1 : 0);
  const value = progress.current;
  const callbacks = useRef({ onRequestClose, onShow, onDismiss });
  callbacks.current = { onRequestClose, onShow, onDismiss };

  if (visible && !mounted) setMounted(true);

  useEffect(() => {
    if (!mounted) return;
    const animated = animationType !== 'none';
    if (visible) {
      if (!animated) {
        value.setValue(1);
        callbacks.current.onShow?.();
        return;
      }
      const animation = Animated.timing(value, {
        toValue: 1,
        duration: DURATION,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      });
      animation.start(({ finished }) => finished && callbacks.current.onShow?.());
      return () => animation.stop();
    }
    const hide = () => {
      setMounted(false);
      callbacks.current.onDismiss?.();
    };
    if (!animated) {
      hide();
      return;
    }
    const animation = Animated.timing(value, {
      toValue: 0,
      duration: DURATION,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true,
    });
    animation.start(({ finished }) => finished && hide());
    return () => animation.stop();
  }, [visible, mounted, animationType, value]);

  // Back is the modal's while it's on screen, closing animation included; only an open modal
  // asks to close.
  const open = useRef(visible);
  open.current = visible;
  const onScreen = mounted && (visible || animationType !== 'none');
  useEffect(() => {
    if (!onScreen) return;
    // Added last, so it runs before the screen's own Back handlers.
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (open.current) callbacks.current.onRequestClose?.();
      return true;
    });
    return () => subscription.remove();
  }, [onScreen]);

  // Without an animation it goes in the same commit as visible turns false.
  if (!mounted || (!visible && animationType === 'none')) return null;
  const motion =
    animationType === 'fade'
      ? { opacity: value }
      : animationType === 'slide'
        ? {
            transform: [
              {
                translateY: value.interpolate({
                  inputRange: [0, 1],
                  outputRange: [Dimensions.get('window').height, 0],
                }),
              },
            ],
          }
        : null;
  return createRootPortal(
    <View
      testID={testID}
      style={[StyleSheet.absoluteFill, transparent ? null : styles.opaque, motion]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  opaque: { backgroundColor: 'white' },
});
