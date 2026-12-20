import type { SourceJourneySummaryDto } from '@miauwatch/backend';
import { useT } from '@shared/i18n';

import * as styles from './diagnostics.css';
import { formatCode, formatDate, formatDuration } from './diagnosticsFormat';

/** When a journey started, how long its milestones took and how many sources it went through. */
export function JourneyFacts({
  journey,
  detailed = false,
}: {
  journey: SourceJourneySummaryDto;
  /** Every milestone, the outcome and the trace; the list shows the essentials. */
  detailed?: boolean;
}) {
  const t = useT();
  const started = [
    t('diagnostics.started', { date: formatDate(journey.startedAt) }),
    journey.userName ? t('diagnostics.byUser', { name: journey.userName }) : '',
  ]
    .filter(Boolean)
    .join(' ');
  const milestones = [
    journey.toSessionMs !== null
      ? t('diagnostics.toSession', { time: formatDuration(journey.toSessionMs) })
      : '',
    detailed && journey.toStreamMs !== null
      ? t('diagnostics.toStream', { time: formatDuration(journey.toStreamMs) })
      : '',
    journey.toFirstByteMs !== null
      ? t('diagnostics.toFirstByte', { time: formatDuration(journey.toFirstByteMs) })
      : '',
    detailed && journey.toProvenMs !== null
      ? t('diagnostics.toProven', { time: formatDuration(journey.toProvenMs) })
      : '',
  ].filter(Boolean);
  const play = journey.kind === 'play';
  const counts = [
    t('diagnostics.sources', { count: journey.sourcesActivated }),
    play ? t('diagnostics.sessions', { count: journey.sessions }) : '',
    journey.preparation ? t(`diagnostics.preparation.${journey.preparation}`) : '',
  ].filter(Boolean);
  return (
    <span className={styles.facts}>
      <span>{started}</span>
      {milestones.length > 0 && <span>{milestones.join(' · ')}</span>}
      <span>{counts.join(' · ')}</span>
      {/* A preparation's outcome is the reason it did or did not get the title ready */}
      {(detailed || !play) && journey.outcomeReason && (
        <span>{t('diagnostics.outcome', { reason: formatCode(journey.outcomeReason) })}</span>
      )}
      {detailed && journey.traceId && (
        <span>{t('diagnostics.trace', { id: journey.traceId })}</span>
      )}
    </span>
  );
}
