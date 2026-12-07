import { style } from '@vanilla-extract/css';

import {
  color,
  duration,
  easing,
  focusRing,
  fontFamily,
  radius,
  space,
  typeScale,
} from '../tokens';

/**
 * SplitRow: the main part (a radio, or an action) and, for a row with something behind it, the way
 * in at its end, split by a rule. Rows sit on a quiet fill, a checked radio's on a stronger one. Each part draws its own white outline
 * when it holds virtual focus, so Left and Right visibly move between them. Each selector is its
 * own rule: Chromium 69 drops a whole selector list over one it doesn't know.
 */

const rem = (value: string) => parseFloat(value);
const outlineDistance = rem(focusRing.width) + rem(focusRing.offset);
const outlineInset = `-${outlineDistance}rem`;

/** The rows of a list, with room between them for the outlines. */
export const rows = style({
  display: 'flex',
  flexDirection: 'column',
});

export const row = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'stretch',
  minHeight: '3rem',
  marginBottom: space.xs,
  borderRadius: radius.md,
  backgroundColor: color.surfaceHover,
  color: color.text,
  fontFamily,
  transition: `background-color ${duration.fast} ${easing.standard}`,
  selectors: {
    '&[data-checked]': { backgroundColor: color.borderSubtle },
  },
});

const partBase = {
  position: 'relative',
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  margin: 0,
  border: 0,
  borderRadius: radius.md,
  backgroundColor: 'transparent',
  color: 'inherit',
  fontFamily: 'inherit',
  fontSize: typeScale.body.fontSize,
  lineHeight: typeScale.body.lineHeight,
  textAlign: 'start',
  cursor: 'pointer',
  WebkitTapHighlightColor: 'transparent',
} as const;

const outline = {
  '&::after': {
    content: '""',
    position: 'absolute',
    top: outlineInset,
    right: outlineInset,
    bottom: outlineInset,
    left: outlineInset,
    border: `${focusRing.width} solid ${color.focusOutline}`,
    borderRadius: `${rem(radius.md) + outlineDistance}rem`,
    opacity: 0,
    pointerEvents: 'none',
  },
  '&[data-focused]::after': { opacity: 1 },
  '&[data-focused]': { zIndex: 1 },
} as const;

/** The main part: indicator, label and detail, then an action's icon. */
export const main = style({
  ...partBase,
  flex: '1 1 auto',
  minWidth: 0,
  padding: `${space.xs} ${space.md}`,
  selectors: outline,
});

/** The way in, after a rule. */
export const open = style({
  ...partBase,
  flex: 'none',
  justifyContent: 'center',
  width: '3rem',
  padding: 0,
  fontSize: '1.5rem',
  selectors: outline,
});

/** The rule between the two parts, short of the row's edges. */
export const rule = style({
  flex: 'none',
  alignSelf: 'center',
  width: '0.0625rem',
  height: '1.5rem',
  backgroundColor: color.borderControl,
});

/** The radio's ring, as tall as one line of text. */
export const radio = style({
  boxSizing: 'border-box',
  display: 'flex',
  flex: 'none',
  alignItems: 'center',
  justifyContent: 'center',
  width: '1.25rem',
  height: '1.25rem',
  marginRight: space.sm,
  border: `0.125rem solid ${color.borderControl}`,
  borderRadius: radius.full,
  selectors: {
    [`${row}[data-checked] &`]: { borderColor: color.text },
    '[dir="rtl"] &': { marginRight: 0, marginLeft: space.sm },
  },
});

export const radioDot = style({
  width: '0.625rem',
  height: '0.625rem',
  borderRadius: radius.full,
  backgroundColor: color.text,
  transform: 'scale(0)',
  transition: `transform ${duration.fast} ${easing.standard}`,
  selectors: {
    [`${row}[data-checked] &`]: { transform: 'scale(1)' },
  },
  '@media': {
    '(prefers-reduced-motion: reduce)': { transition: 'none' },
  },
});

export const text = style({
  display: 'flex',
  flex: '1 1 auto',
  flexDirection: 'column',
  minWidth: 0,
});

export const detail = style({
  color: color.textSecondary,
  fontSize: typeScale.caption.fontSize,
  lineHeight: typeScale.caption.lineHeight,
});

/** An action's icon (or the spinner while it runs) at the end of the main part. */
export const end = style({
  display: 'flex',
  flex: 'none',
  alignItems: 'center',
  marginLeft: space.sm,
  fontSize: '1.5rem',
  selectors: {
    '[dir="rtl"] &': { marginLeft: 0, marginRight: space.sm },
  },
});

/** Chevrons point the reading way. */
export const chevron = style({
  selectors: {
    '[dir="rtl"] &': { transform: 'scaleX(-1)' },
  },
});
