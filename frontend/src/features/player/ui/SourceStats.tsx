import { speedText } from '@features/player/lib/source-stats';
import { visuallyHidden } from '@shared/design-system/a11y.css';
import { useT } from '@shared/i18n';

import * as styles from './sourceStats.css';

/**
 * A source's seeders (green) and leechers (red), as two numbers; read out in words. Nothing when
 * neither is known.
 */
export function PeerCounts({
  seeders,
  leechers,
}: {
  seeders: number | null | undefined;
  leechers: number | null | undefined;
}) {
  const t = useT();
  if (seeders == null && leechers == null) return null;
  const count = (value: number | null | undefined) => (value == null ? '–' : String(value));
  return (
    <span className={styles.pair}>
      <span className={visuallyHidden}>
        {t('player.peers', { seeders: count(seeders), leechers: count(leechers) })}
      </span>
      <span className={styles.success} aria-hidden="true">
        {count(seeders)}
      </span>
      <span className={`${styles.danger} ${styles.second}`} aria-hidden="true">
        {count(leechers)}
      </span>
    </span>
  );
}

/** How fast the playing source downloads (green) and uploads (red). */
export function TransferRates({ download, upload }: { download: number; upload: number }) {
  const t = useT();
  const locale = t('meta.locale');
  const down = speedText(download, locale);
  const up = speedText(upload, locale);
  return (
    <span className={styles.pair}>
      <span className={visuallyHidden}>{t('player.transfer', { download: down, upload: up })}</span>
      <span className={styles.success} aria-hidden="true">
        ↓ {down}
      </span>
      <span className={`${styles.danger} ${styles.second}`} aria-hidden="true">
        ↑ {up}
      </span>
    </span>
  );
}
