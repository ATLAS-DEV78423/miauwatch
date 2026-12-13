import { style } from '@vanilla-extract/css';

/** The provider form, expanded under its row: fields at a readable width. */
export const form = style({
  maxWidth: '35rem',
});

export const languages = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))',
  gap: '0.5rem',
  marginTop: '0.5rem',
});
