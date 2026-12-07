import { useComposite } from '@shared/navigation';
import { type ReactNode, useId } from 'react';

import { visuallyHidden } from '../a11y.css';
import { ProgressSpinner } from '../progress/Progress';
import * as styles from './splitRow.css';

import ChevronRightIcon from '~icons/mdi/chevron-right';

export type SplitRowPart = 'main' | 'open';

export interface SplitRowProps {
  /**
   * Registers the row with the navigation layer as one stop (Up/Down move between rows on the main
   * part); Right moves to the open part and Left comes back.
   */
  navId?: string;
  /** The main part's accessible name and text. Comes from the feature (i18n). */
  label: string;
  /** Short text after the label, e.g. "(3)"; hidden from assistive technology (say it in `description`). */
  suffix?: string;
  /** Said after the label (not shown): the count in words, or what a press does. */
  description?: string;
  /** Shown (and said) under the label. */
  detail?: string;
  /**
   * `radio`: the main part is one choice of a `role="radiogroup"` around the rows, with its
   * indicator. `action`: a press does something, with `icon` at its end.
   */
  kind: 'radio' | 'action';
  checked?: boolean;
  /** Decorative mark at the end of an action's main part (a search glass). */
  icon?: ReactNode;
  /** The action is running: a spinner in place of `icon`; presses are ignored, focus stays. */
  busy?: boolean;
  onActivate: () => void;
  /** Opens what is behind the row (a drill-in), as a second part after a rule. */
  onOpen?: () => void;
  /** The open part's accessible name. */
  openLabel?: string;
  /** The part holding virtual focus, when the caller owns it (no navId). */
  focusedPart?: SplitRowPart;
}

/**
 * A panel row in two parts, like a field and its trailing toggle: the main part (a radio or an
 * action) and, after a rule, a chevron opening what is behind it. Each part shows its own outline
 * when it holds virtual focus; Confirm activates the focused part. Rows go in a column (`SplitRows`).
 */
export function SplitRow({
  navId,
  label,
  suffix,
  description,
  detail,
  kind,
  checked = false,
  icon,
  busy = false,
  onActivate,
  onOpen,
  openLabel,
  focusedPart: focusedPartProp,
}: SplitRowProps) {
  const parts: SplitRowPart[] = onOpen ? ['main', 'open'] : ['main'];
  const nav = useComposite<HTMLDivElement>(navId, parts, { selected: checked });
  const focusedPart = focusedPartProp ?? (nav.focusedPart as SplitRowPart | undefined);
  const descriptionId = useId();
  const detailId = useId();
  const partProps = (part: SplitRowPart) => ({
    type: 'button' as const,
    'data-nav-part': part,
    'data-focused': focusedPart === part || undefined,
    onMouseMove: () => nav.onPointerFocus(part),
  });
  const describedBy =
    [description && descriptionId, detail && detailId].filter(Boolean).join(' ') || undefined;
  const end = kind === 'action' && (busy ? <ProgressSpinner size="inherit" decorative /> : icon);
  return (
    <div
      ref={nav.ref}
      className={styles.row}
      data-checked={(kind === 'radio' && checked) || undefined}
    >
      <button
        {...partProps('main')}
        className={styles.main}
        aria-label={label}
        aria-describedby={describedBy}
        {...(kind === 'radio'
          ? { role: 'radio', 'aria-checked': checked }
          : { 'aria-busy': busy || undefined })}
        onClick={() => {
          if (!busy) onActivate();
        }}
      >
        {kind === 'radio' && (
          <span className={styles.radio} aria-hidden="true">
            <span className={styles.radioDot} />
          </span>
        )}
        <span className={styles.text} aria-hidden="true">
          <span>
            {label}
            {suffix && ` ${suffix}`}
          </span>
          {detail && <span className={styles.detail}>{detail}</span>}
        </span>
        {description && (
          <span id={descriptionId} className={visuallyHidden}>
            {description}
          </span>
        )}
        {detail && (
          <span id={detailId} className={visuallyHidden}>
            {detail}
          </span>
        )}
        {end && (
          <span className={styles.end} aria-hidden="true">
            {end}
          </span>
        )}
      </button>
      {onOpen && (
        <>
          <span className={styles.rule} aria-hidden="true" />
          <button
            {...partProps('open')}
            className={styles.open}
            aria-label={openLabel}
            onClick={onOpen}
          >
            <ChevronRightIcon className={styles.chevron} aria-hidden="true" />
          </button>
        </>
      )}
    </div>
  );
}

/** SplitRows in a column, with room between them for the outlines. */
export function SplitRows({
  label,
  radio = false,
  children,
}: {
  /** The rows' accessible name. */
  label: string;
  /** The rows are radios of one choice (`radiogroup`); else a plain group. */
  radio?: boolean;
  children: ReactNode;
}) {
  return (
    <div role={radio ? 'radiogroup' : 'group'} aria-label={label} className={styles.rows}>
      {children}
    </div>
  );
}
