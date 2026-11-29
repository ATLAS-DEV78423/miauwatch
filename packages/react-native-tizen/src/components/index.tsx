// React Native's core components, drawn natively on the TV. View, Text and Image are host
// components; the others are built from them, as React Native builds them from its host views.
import {
  type ComponentType,
  createElement,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
  type Ref,
  useImperativeHandle,
  useRef,
} from 'react';

import { Animated, AnimatedValue } from '../apis/Animated';
import { Easing } from '../apis/Easing';
import { StyleSheet } from '../apis/StyleSheet';
import type { HostInstance } from '../renderer/hostConfig';
import type { ImageStyle, LayoutChangeEvent, StyleProp, TextStyle, ViewStyle } from '../types';

export interface ViewProps {
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
  onLayout?: (event: LayoutChangeEvent) => void;
  ref?: Ref<HostInstance>;
  testID?: string;
  pointerEvents?: 'auto' | 'none' | 'box-none' | 'box-only';
}

export interface TextProps {
  style?: StyleProp<TextStyle>;
  children?: ReactNode;
  /** Wraps to at most this many lines and ends the last with an ellipsis; 0 means no limit. */
  numberOfLines?: number;
  onLayout?: (event: LayoutChangeEvent) => void;
  ref?: Ref<HostInstance>;
  testID?: string;
}

export type ImageSource = { uri: string } | readonly { uri: string }[];

export interface ImageProps {
  source: ImageSource;
  style?: StyleProp<ImageStyle>;
  resizeMode?: 'cover' | 'contain' | 'stretch' | 'center';
  /** Android's prop: ms to fade the image in once decoded (250 on the TV unless set; 0 for none). */
  fadeDuration?: number;
  onLayout?: (event: LayoutChangeEvent) => void;
  ref?: Ref<HostInstance>;
  testID?: string;
}

export function View(props: ViewProps): ReactElement {
  return createElement('View', props);
}

export function Text(props: TextProps): ReactElement {
  return createElement('Text', props);
}

export function Image(props: ImageProps): ReactElement {
  return createElement('Image', props);
}

export interface ImageBackgroundProps extends Omit<ImageProps, 'style'> {
  style?: StyleProp<ViewStyle>;
  imageStyle?: StyleProp<ImageStyle>;
  children?: ReactNode;
}

export function ImageBackground({
  style,
  imageStyle,
  children,
  source,
  resizeMode,
  fadeDuration,
  ...rest
}: ImageBackgroundProps) {
  return (
    <View style={style} {...rest}>
      <Image
        source={source}
        resizeMode={resizeMode}
        fadeDuration={fadeDuration}
        style={[StyleSheet.absoluteFill, imageStyle]}
      />
      {children}
    </View>
  );
}

export interface PressableState {
  pressed: boolean;
  focused: boolean;
}

export interface PressableProps extends Omit<ViewProps, 'style' | 'children'> {
  style?: StyleProp<ViewStyle> | ((state: PressableState) => StyleProp<ViewStyle>);
  children?: ReactNode | ((state: PressableState) => ReactNode);
  onPress?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  disabled?: boolean;
  hasTVPreferredFocus?: boolean;
}

/**
 * A View with React Native's Pressable props. Focus and OK presses come with the navigation layer
 * (the plan's Phase 3); until then it never reports focused or pressed.
 */
export function Pressable({
  style,
  children,
  onPress: _onPress,
  onFocus: _onFocus,
  onBlur: _onBlur,
  disabled: _disabled,
  hasTVPreferredFocus: _preferred,
  ...rest
}: PressableProps) {
  const state: PressableState = { pressed: false, focused: false };
  return (
    <View style={typeof style === 'function' ? style(state) : style} {...rest}>
      {typeof children === 'function' ? children(state) : children}
    </View>
  );
}

/** What a ref to a ScrollView gets: React Native's scrollTo, and the outer view's measuring. */
export interface ScrollViewHandle extends Pick<HostInstance, 'measure' | 'measureInWindow'> {
  scrollTo(options: { x?: number; y?: number; animated?: boolean }): void;
}

export interface ScrollViewProps extends Omit<ViewProps, 'ref'> {
  horizontal?: boolean;
  contentContainerStyle?: StyleProp<ViewStyle>;
  ref?: Ref<ScrollViewHandle>;
  /** Not drawn on the TV. */
  showsHorizontalScrollIndicator?: boolean;
  showsVerticalScrollIndicator?: boolean;
}

/**
 * Clips its content and moves it with scrollTo(), animated natively. A TV has no touch scrolling:
 * focus moves the content.
 */
export function ScrollView({
  horizontal = false,
  style,
  contentContainerStyle,
  children,
  ref,
  showsHorizontalScrollIndicator: _h,
  showsVerticalScrollIndicator: _v,
  ...rest
}: ScrollViewProps) {
  const offset = useRef<AnimatedValue | null>(null);
  offset.current ??= new AnimatedValue(0);
  const value = offset.current;
  const outer = useRef<HostInstance>(null);
  useImperativeHandle(
    ref,
    () => ({
      measure: callback => outer.current?.measure(callback),
      measureInWindow: callback => outer.current?.measureInWindow(callback),
      scrollTo({ x = 0, y = 0, animated = true }) {
        const to = -(horizontal ? x : y);
        if (!animated) value.setValue(to);
        else
          Animated.timing(value, {
            toValue: to,
            duration: 250,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }).start();
      },
    }),
    [horizontal, value]
  );
  return (
    <View ref={outer} style={[styles.scroll, style]} {...rest}>
      <View
        style={[
          horizontal ? styles.horizontal : null,
          contentContainerStyle,
          { transform: [horizontal ? { translateX: value } : { translateY: value }] },
        ]}
      >
        {children}
      </View>
    </View>
  );
}

export interface FlatListProps<T> extends Omit<ScrollViewProps, 'children'> {
  data: readonly T[];
  renderItem: (info: { item: T; index: number }) => ReactNode;
  keyExtractor?: (item: T, index: number) => string;
  ItemSeparatorComponent?: ComponentType;
  ListHeaderComponent?: ComponentType | ReactElement;
  ListFooterComponent?: ComponentType | ReactElement;
}

/** Renders every item (no windowing yet). */
export function FlatList<T>({
  data,
  renderItem,
  keyExtractor,
  ItemSeparatorComponent,
  ListHeaderComponent,
  ListFooterComponent,
  ...rest
}: FlatListProps<T>) {
  const element = (component: ComponentType | ReactElement | undefined) =>
    !component ? null : isValidElement(component) ? component : createElement(component);
  return (
    <ScrollView {...rest}>
      {element(ListHeaderComponent)}
      {data.map((item, index) => (
        <Fragment key={keyExtractor ? keyExtractor(item, index) : String(index)}>
          {index > 0 && ItemSeparatorComponent ? <ItemSeparatorComponent /> : null}
          {renderItem({ item, index })}
        </Fragment>
      ))}
      {element(ListFooterComponent)}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { overflow: 'hidden' },
  horizontal: { flexDirection: 'row', alignSelf: 'flex-start' },
});
