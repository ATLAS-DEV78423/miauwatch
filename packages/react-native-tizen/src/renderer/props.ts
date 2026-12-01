// A host component's React props → the flat props the native side reads (ShadowNode.cs,
// LayoutStyle.cs and the TV's views): the style flattened, colours normalized, transforms split
// into translateX/translateY/scaleX/scaleY, animated values bound, gradients encoded, plus each component's own
// props (a Text's string, an Image's uri).
import { isValidElement, type ReactNode } from 'react';

import { AnimatedNode } from '../apis/Animated';
import type { StyleProp } from '../types';
import type { NativeProps } from './bridge';
import { normalizeColor } from './colors';
import { encodeGradients, type GradientLayer } from './gradients';

export type HostType = 'View' | 'Text' | 'Image';

type AnyStyle = Record<string, unknown>;

const COLOR_KEYS = new Set(['backgroundColor', 'borderColor', 'color', 'tintColor']);

// Styles a React Native app may set that the TV doesn't draw; dropped without a warning.
const IGNORED_KEYS = new Set([
  'shadowColor',
  'shadowOffset',
  'shadowOpacity',
  'shadowRadius',
  'elevation',
  'textShadowColor',
  'textShadowOffset',
  'textShadowRadius',
  'textDecorationLine',
  'textTransform',
  'includeFontPadding',
  'textAlignVertical',
  'backfaceVisibility',
  'zIndex',
]);

const warned = new Set<string>();

function warnOnce(message: string) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`react-native-tizen: ${message}`);
}

export function flattenStyle<T extends object>(style: StyleProp<T>, into: AnyStyle = {}): AnyStyle {
  if (!style) return into;
  if (Array.isArray(style)) {
    for (const item of style) flattenStyle(item as StyleProp<T>, into);
    return into;
  }
  return Object.assign(into, style);
}

/** The text of a Text's children: strings and numbers, through nested Texts (their styles are not kept). */
export function textOf(children: ReactNode): string {
  if (children == null || typeof children === 'boolean') return '';
  if (typeof children === 'string') return children;
  if (typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(textOf).join('');
  if (isValidElement(children))
    return textOf((children.props as { children?: ReactNode }).children);
  return '';
}

/**
 * Converts `props` for the native side. Each animated value the props use is attached (created
 * natively if needed) and added to `animated`; the renderer detaches the node's previous set, so a
 * value lives natively while some node shows it.
 */
export function nativeProps(
  type: HostType,
  props: Record<string, unknown>,
  animated: Set<AnimatedNode>
): NativeProps {
  const style = flattenStyle(props.style as StyleProp<object>);
  const out: NativeProps = {};
  for (const key in style) {
    const value = style[key];
    if (value === undefined || value === null) continue;
    if (key === 'transform') {
      addTransform(out, value as readonly Record<string, unknown>[], animated);
    } else if (key === 'experimental_gradients') {
      out.gradients = encodeGradients(value as GradientLayer[]);
    } else if (key === 'experimental_mask') {
      out.mask = encodeGradients(value as GradientLayer[]);
    } else if (key === 'experimental_cornerColor') {
      const color = normalizeColor(String(value));
      if (color) out.cornerColor = color;
    } else if (COLOR_KEYS.has(key)) {
      const color = normalizeColor(String(value));
      if (color) out[key] = color;
      else warnOnce(`unsupported colour ${String(value)}`);
    } else if (value instanceof AnimatedNode) {
      if (key !== 'opacity')
        warnOnce(`${key} can't be animated natively; only opacity, translate and scale can`);
      out[key] = bind(value, animated);
    } else if (
      typeof value === 'number' ||
      typeof value === 'string' ||
      typeof value === 'boolean'
    ) {
      if (!IGNORED_KEYS.has(key)) out[key] = value;
    } else if (!IGNORED_KEYS.has(key)) {
      warnOnce(`unsupported style ${key}`);
    }
  }

  if (typeof props.onLayout === 'function') out.onLayout = true;

  if (type === 'Text') {
    out.text = textOf(props.children as ReactNode);
    if (typeof props.numberOfLines === 'number') out.numberOfLines = props.numberOfLines;
  } else if (type === 'Image') {
    const source = props.source as { uri?: string } | readonly { uri?: string }[] | undefined;
    out.uri =
      (Array.isArray(source) ? source[0]?.uri : (source as { uri?: string } | undefined)?.uri) ??
      '';
    if (typeof props.resizeMode === 'string') out.resizeMode = props.resizeMode;
    if (typeof props.fadeDuration === 'number') out.fadeDuration = props.fadeDuration;
    if (!out.resizeMode) out.resizeMode = 'cover';
  }
  return out;
}

// translateX/translateY move the node; scale, scaleX and scaleY scale it around its centre (with
// its children). `scale` sets both axes; a later scaleX or scaleY replaces one of them.
const TRANSFORM_KEYS: Record<string, readonly string[]> = {
  translateX: ['translateX'],
  translateY: ['translateY'],
  scale: ['scaleX', 'scaleY'],
  scaleX: ['scaleX'],
  scaleY: ['scaleY'],
};

function addTransform(
  out: NativeProps,
  transform: readonly Record<string, unknown>[],
  animated: Set<AnimatedNode>
) {
  for (const item of transform) {
    for (const key in item) {
      const value = item[key];
      const targets = TRANSFORM_KEYS[key];
      if (!targets) {
        warnOnce(`transform ${key} is not drawn on the TV yet; only translate and scale are`);
        continue;
      }
      for (const target of targets) {
        if (value instanceof AnimatedNode) out[target] = bind(value, animated);
        else if (typeof value === 'number') out[target] = value;
      }
    }
  }
}

function bind(value: AnimatedNode, animated: Set<AnimatedNode>) {
  if (!animated.has(value)) {
    animated.add(value);
    value.__attach();
  }
  return value.__binding();
}

export function sameProps(a: NativeProps, b: NativeProps) {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}
