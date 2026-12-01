// React Native's style types, for the subset the TV draws (see README.md for what is left out).
import type { AnimatedNode } from './apis/Animated';
import type { GradientLayer } from './renderer/gradients';

export type ColorValue = string;
export type DimensionValue = number | `${number}%` | 'auto';
type Animatable<T> = T | AnimatedNode;

export type FlexAlignType = 'flex-start' | 'flex-end' | 'center' | 'stretch' | 'baseline';

export type TransformItem =
  | { translateX: Animatable<number> }
  | { translateY: Animatable<number> }
  | { scale: Animatable<number> }
  | { scaleX: Animatable<number> }
  | { scaleY: Animatable<number> }
  | { rotate: Animatable<string> };

export interface FlexStyle {
  width?: DimensionValue;
  height?: DimensionValue;
  minWidth?: DimensionValue;
  minHeight?: DimensionValue;
  maxWidth?: DimensionValue;
  maxHeight?: DimensionValue;
  flex?: number;
  flexGrow?: number;
  flexShrink?: number;
  flexBasis?: DimensionValue;
  flexDirection?: 'row' | 'column' | 'row-reverse' | 'column-reverse';
  flexWrap?: 'wrap' | 'nowrap' | 'wrap-reverse';
  justifyContent?:
    | 'flex-start'
    | 'flex-end'
    | 'center'
    | 'space-between'
    | 'space-around'
    | 'space-evenly';
  alignItems?: FlexAlignType;
  alignSelf?: 'auto' | FlexAlignType;
  alignContent?:
    | 'flex-start'
    | 'flex-end'
    | 'center'
    | 'stretch'
    | 'space-between'
    | 'space-around';
  aspectRatio?: number;
  position?: 'absolute' | 'relative' | 'static';
  top?: DimensionValue;
  left?: DimensionValue;
  right?: DimensionValue;
  bottom?: DimensionValue;
  start?: DimensionValue;
  end?: DimensionValue;
  margin?: DimensionValue;
  marginHorizontal?: DimensionValue;
  marginVertical?: DimensionValue;
  marginTop?: DimensionValue;
  marginBottom?: DimensionValue;
  marginLeft?: DimensionValue;
  marginRight?: DimensionValue;
  marginStart?: DimensionValue;
  marginEnd?: DimensionValue;
  padding?: DimensionValue;
  paddingHorizontal?: DimensionValue;
  paddingVertical?: DimensionValue;
  paddingTop?: DimensionValue;
  paddingBottom?: DimensionValue;
  paddingLeft?: DimensionValue;
  paddingRight?: DimensionValue;
  paddingStart?: DimensionValue;
  paddingEnd?: DimensionValue;
  borderWidth?: number;
  borderTopWidth?: number;
  borderBottomWidth?: number;
  borderLeftWidth?: number;
  borderRightWidth?: number;
  gap?: number;
  rowGap?: number;
  columnGap?: number;
  display?: 'flex' | 'none';
  overflow?: 'visible' | 'hidden' | 'scroll';
  direction?: 'inherit' | 'ltr' | 'rtl';
}

export interface ViewStyle extends FlexStyle {
  backgroundColor?: ColorValue;
  borderColor?: ColorValue;
  borderRadius?: number;
  opacity?: Animatable<number>;
  transform?: readonly TransformItem[];
  zIndex?: number;
  /**
   * Miauwatch: gradient layers painted over the background, in order, like a canvas. Rasterized
   * once natively per size.
   */
  experimental_gradients?: readonly GradientLayer[];
  /** Miauwatch: CSS mask-image: the layers' alpha clips this view's content (implies clipping). */
  experimental_mask?: readonly GradientLayer[];
  /**
   * Miauwatch: paints this colour outside the border radius, over the children. Rounds content on a
   * solid background without the cost of a clip mask.
   */
  experimental_cornerColor?: ColorValue;
}

export interface TextStyle extends ViewStyle {
  color?: ColorValue;
  fontFamily?: string;
  fontSize?: number;
  fontStyle?: 'normal' | 'italic';
  fontWeight?:
    | 'normal'
    | 'bold'
    | '100'
    | '200'
    | '300'
    | '400'
    | '500'
    | '600'
    | '700'
    | '800'
    | '900'
    | number;
  letterSpacing?: number;
  lineHeight?: number;
  textAlign?: 'auto' | 'left' | 'right' | 'center' | 'justify';
}

export interface ImageStyle extends ViewStyle {
  resizeMode?: 'cover' | 'contain' | 'stretch' | 'center';
  tintColor?: ColorValue;
}

type Falsy = undefined | null | false | '';
export type RecursiveArray<T> = readonly (T | RecursiveArray<T>)[];
export type StyleProp<T> = T | RecursiveArray<T | Falsy> | Falsy;

export interface LayoutRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutChangeEvent {
  nativeEvent: { layout: LayoutRectangle };
}
