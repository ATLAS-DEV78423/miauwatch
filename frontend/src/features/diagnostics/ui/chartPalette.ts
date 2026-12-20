/**
 * The chart series colors: the data-viz categorical palette's dark steps, in its fixed order (the
 * order is what keeps neighbours apart for color-blind readers). Validated against the app's
 * surface (#111719): lightness band, chroma, adjacent CVD ΔE ≥ 10.1, contrast ≥ 3:1.
 *
 * Series take slots in order and never cycle: a ninth series folds into the last slot as "Other".
 * Status colors (success, danger…) stay for states, never for series.
 */
export const SERIES_COLORS = [
  '#338CED', // blue
  '#E76624', // orange
  '#00A888', // aqua
  '#D28E05', // yellow
  '#E24D8B', // magenta
  '#0AAC23', // green
  '#9887EF', // violet
  '#EB6263', // red
] as const;

/** The most series a chart shows apart; the rest fold into "Other", in the last slot. */
export const MAX_SERIES = SERIES_COLORS.length;
