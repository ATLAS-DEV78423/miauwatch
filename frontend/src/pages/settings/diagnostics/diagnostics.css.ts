import { color, radius, space } from '@shared/design-system/tokens';
import { globalStyle, style, styleVariants } from '@vanilla-extract/css';

/** Sections spaced with margins: Chromium 69 (the TV) has no flex `gap`. */
export const section = style({ marginBottom: space.xl });

/** A label beside its picker, which names it for assistive technology. */
export const picker = style({ display: 'flex', alignItems: 'center' });
globalStyle(`${picker} > span`, { flex: 'none', marginRight: space.sm });
globalStyle(`${picker} > :last-child`, { minWidth: '12rem' });

/** Badges side by side (no flex gap on the TV's browser). */
export const badges = style({ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center' });
globalStyle(`${badges} > * + *`, { marginLeft: space.xs });

/** Pickers side by side, wrapping under each other when narrow. */
export const filters = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center' });
globalStyle(`${filters} > * + *`, { marginLeft: space.md });

/** The overview's figures, wrapping into as many columns as fit. */
export const stats = style({
  display: 'flex',
  flexWrap: 'wrap',
  margin: `0 -${space.xs}`,
});

export const stat = style({
  flex: '1 1 14rem',
  margin: space.xs,
  padding: space.md,
  borderRadius: radius.md,
  background: color.surfaceRaised,
});
globalStyle(`${stat} > *`, { display: 'block' });
globalStyle(`${stat} > * + *`, { marginTop: space['2xs'] });

export const reasons = style({ marginTop: space.md, paddingLeft: space.lg });
globalStyle(`${reasons} > li + li`, { marginTop: space['2xs'] });

export const facts = style({});
globalStyle(`${facts} > span`, { display: 'block' });

export const actions = style({ marginTop: space.md });

export const header = style({ marginBottom: space.lg });
globalStyle(`${header} > * + *`, { marginTop: space.xs });

/** One step: where it sits on the journey's time, then what it was. */
export const event = style({ marginBottom: space.sm });

/** The journey's whole time, the step's place on it marked. */
export const track = style({
  position: 'relative',
  height: '0.375rem',
  marginBottom: space['2xs'],
  borderRadius: radius.full,
  background: color.surfaceRaised,
  overflow: 'hidden',
});

const barBase = style({
  position: 'absolute',
  top: 0,
  bottom: 0,
  minWidth: '0.375rem',
  borderRadius: radius.full,
});

export const bar = styleVariants({
  neutral: [barBase, { background: color.textSecondary }],
  info: [barBase, { background: color.info }],
  success: [barBase, { background: color.success }],
  warning: [barBase, { background: color.warning }],
  danger: [barBase, { background: color.danger }],
});

/** Candidates and providers: compact rows, scrolled sideways on narrow screens. */
export const tableWrap = style({ overflowX: 'auto', margin: `${space.sm} 0` });

export const table = style({
  width: '100%',
  borderCollapse: 'collapse',
  fontSize: '0.875rem',
});
globalStyle(`${table} th, ${table} td`, {
  padding: `${space['2xs']} ${space.xs}`,
  textAlign: 'left',
  whiteSpace: 'nowrap',
  borderBottom: `1px solid ${color.borderSubtle}`,
});
globalStyle(`${table} th`, { color: color.textSecondary, fontWeight: 500 });

/** The candidate that was picked. */
export const picked = style({ background: color.surfaceHover });

export const definitions = style({ margin: `${space.sm} 0`, fontSize: '0.875rem' });
globalStyle(`${definitions} dt`, { color: color.textSecondary, marginTop: space.xs });
globalStyle(`${definitions} dd`, { margin: 0, wordBreak: 'break-word' });

/** Charts one under the other. */
export const charts = style({});
globalStyle(`${charts} > * + *`, { marginTop: space.lg });
