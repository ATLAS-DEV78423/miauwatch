import type { SourceJourneySummaryDto } from '@miauwatch/backend';
import { Badge } from '@shared/design-system';
import { useT } from '@shared/i18n';

import * as styles from './diagnostics.css';
import { STATUS_TONE } from './diagnosticsFormat';

/** A journey's status, after what started it when that was not a Watch. */
export function JourneyBadges({
  journey,
  preparedThis = false,
}: {
  journey: Pick<SourceJourneySummaryDto, 'kind' | 'status'>;
  /** The journey is the preparation the one shown was linked to. */
  preparedThis?: boolean;
}) {
  const t = useT();
  return (
    <span className={styles.badges}>
      {preparedThis && <Badge tone="info">{t('diagnostics.preparedThis')}</Badge>}
      {journey.kind !== 'play' && <Badge>{t(`diagnostics.kind.${journey.kind}`)}</Badge>}
      <Badge tone={STATUS_TONE[journey.status]}>{t(`diagnostics.status.${journey.status}`)}</Badge>
    </span>
  );
}
