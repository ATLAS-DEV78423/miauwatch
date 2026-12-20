import { color } from '@shared/design-system/tokens';
import { style } from '@vanilla-extract/css';

/** Seeders and leechers, or download and upload speeds: two numbers side by side. */
export const pair = style({
  display: 'inline-flex',
  alignItems: 'baseline',
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
});

/** The second number of a pair, a space after the first (no flex `gap` on Chromium 69). */
export const second = style({
  marginLeft: '0.5em',
  selectors: { '[dir="rtl"] &': { marginLeft: 0, marginRight: '0.5em' } },
});

/** Seeders, and the download speed: the torrent clients' green. */
export const success = style({ color: color.success });

/** Leechers, and the upload speed: the torrent clients' red. */
export const danger = style({ color: color.danger });
