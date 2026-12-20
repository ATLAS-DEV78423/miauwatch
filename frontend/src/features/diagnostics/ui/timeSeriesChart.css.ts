import { color, radius, shadowOverlay, space, typeScale } from '@shared/design-system/tokens';
import { globalStyle, style } from '@vanilla-extract/css';

/** One chart: its title, legend and plot. Margins, not flex `gap` (Chromium 69 on the TV). */
export const figure = style({ margin: 0 });
globalStyle(`${figure} > * + *`, { marginTop: space.xs });

export const header = style({});
globalStyle(`${header} > *`, { display: 'block' });
globalStyle(`${header} > * + *`, { marginTop: space['2xs'] });

/** The series names, each after its key, wrapping. */
export const legend = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  margin: 0,
  padding: 0,
  listStyle: 'none',
});
globalStyle(`${legend} > li`, {
  display: 'flex',
  alignItems: 'center',
  marginRight: space.md,
  marginBottom: space['2xs'],
});

/** A filled square for areas, a short stroke for lines: the key mirrors the mark. */
export const swatch = style({
  flex: 'none',
  width: '0.75rem',
  height: '0.75rem',
  marginRight: space.xs,
  borderRadius: '0.125rem',
});
export const lineKey = style({
  flex: 'none',
  width: '1rem',
  height: '0.125rem',
  marginRight: space.xs,
  borderRadius: radius.full,
});

/** Holds the plot and the tooltip, which is placed over it. */
export const plot = style({ position: 'relative', width: '100%' });
globalStyle(`${plot} > svg`, { display: 'block', overflow: 'visible' });

export const tickLabel = style({
  fill: color.textSecondary,
  fontSize: typeScale.caption.fontSize,
  fontVariantNumeric: 'tabular-nums',
});

export const tooltip = style({
  position: 'absolute',
  top: 0,
  left: 0,
  minWidth: '9rem',
  padding: `${space.xs} ${space.sm}`,
  borderRadius: radius.md,
  border: `1px solid ${color.borderSubtle}`,
  background: color.surfaceRaised,
  boxShadow: shadowOverlay,
  pointerEvents: 'none',
  whiteSpace: 'nowrap',
});
globalStyle(`${tooltip} > * + *`, { marginTop: space['2xs'] });

/** A tooltip row: the series key, its value (leading), then its name. */
export const tooltipRow = style({ display: 'flex', alignItems: 'center' });
globalStyle(`${tooltipRow} > strong`, {
  marginRight: space.xs,
  color: color.text,
  fontVariantNumeric: 'tabular-nums',
});
globalStyle(`${tooltipRow} > span:last-child`, { color: color.textSecondary });

export const empty = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: radius.md,
  background: color.surfaceRaised,
});
