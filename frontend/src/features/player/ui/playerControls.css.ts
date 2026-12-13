import {
  color,
  controlSize,
  duration,
  easing,
  fontFamily,
  scrim,
  space,
  tvSafeArea,
  typeScale,
} from '@shared/design-system/tokens';
import { style } from '@vanilla-extract/css';

/**
 * The player's chrome over the video, on the design system: layout wrappers only (where the
 * header, the prompts and the toolbar sit); every control is a design system component.
 */

export const overlay = style({
  position: 'absolute',
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  cursor: 'none',
  selectors: {
    '&[data-shown]': { cursor: 'default' },
  },
});

/** The video itself as a focus target: Confirm plays or pauses, Left and Right seek. */
export const surface = style({
  position: 'absolute',
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  zIndex: 0,
  outline: 'none',
  selectors: {
    // Paused: the picture dims under the controls
    '&[data-paused]': { background: scrim.modal },
  },
});

/**
 * The header (its icon buttons, the title, the logo), fading with the controls. Aligned to the
 * top: the buttons' description slot sits under them, and the title and logo line up with the
 * buttons, not with the slot.
 */
export const header = style({
  position: 'absolute',
  top: tvSafeArea.y,
  left: tvSafeArea.x,
  right: tvSafeArea.x,
  zIndex: 1,
  display: 'flex',
  alignItems: 'flex-start',
  justifyContent: 'space-between',
  opacity: 1,
  visibility: 'visible',
  transition: `opacity ${duration.standard} ${easing.standard}, visibility 0s`,
  selectors: {
    '&[data-hidden]': {
      opacity: 0,
      visibility: 'hidden',
      transition: `opacity ${duration.standard} ${easing.exit}, visibility 0s ${duration.standard}`,
    },
  },
});

/** What plays, on one line beside the buttons, cut short when too long. */
export const headerTitle = style({
  flex: '1 1 auto',
  minWidth: 0,
  margin: `0 ${space.lg}`,
  color: color.text,
  fontFamily,
  fontSize: typeScale.heading.fontSize,
  fontWeight: typeScale.heading.fontWeight,
  // One line, as tall as the buttons, so it sits centred beside them
  lineHeight: controlSize.lg.height,
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  textShadow: '0 1px 4px rgba(0, 0, 0, 0.7)',
  // The app's global heading rule uppercases h1–h6; the title keeps its own case
  textTransform: 'none',
});

/** As tall as the buttons, so the logo sits centred beside them. */
export const logoSlot = style({
  display: 'flex',
  alignItems: 'center',
  flexShrink: 0,
  height: controlSize.lg.height,
});

export const logo = style({
  height: '4vh',
});

/** The bottom of the player: notices, then the toolbar. */
export const controls = style({
  position: 'absolute',
  right: 0,
  bottom: 0,
  left: 0,
  zIndex: 1,
});

export const notice = style({
  padding: `0 ${space.xl} ${space.sm}`,
});

/** "Skip intro": aligned with the toolbar’s primary control. */
export const skipIntro = style({
  position: 'absolute',
  left: space.xl,
  bottom: '16vh',
  zIndex: 1,
  selectors: {
    '[dir="rtl"] &': { left: 'auto', right: space.xl },
  },
});

/** Credits and next episode: two actions centred above the controls. */
export const promptGroup = style({
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: '16vh',
  zIndex: 1,
});

/** The volume slider's slot at the end of the controls row. */
export const volume = style({
  flex: 'none',
  width: '8rem',
});
