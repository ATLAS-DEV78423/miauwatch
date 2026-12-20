import { useSaveServiceConfigMutation } from '@features/config/api/config.api';
import {
  useGetJourneysQuery,
  useGetJourneyStatsQuery,
} from '@features/diagnostics/api/diagnostics.api';
import type {
  Percentiles,
  ProviderContributionDto,
  SourceJourneyKind,
  SourceJourneyStatsDto,
  SourceJourneyStatus,
} from '@miauwatch/backend';
import {
  ActionGroup,
  Button,
  List,
  ListItem,
  Message,
  ProgressSpinner,
  Section,
  Select,
  Switch,
  Text,
} from '@shared/design-system';
import { useT } from '@shared/i18n';
import { useState } from 'react';

import {
  SearchCharts,
  TorrentPeers,
  TransferCharts,
  VpnUptime,
} from './diagnostics/ActivityCharts';
import * as styles from './diagnostics/diagnostics.css';
import {
  eventLabel,
  formatCode,
  formatDuration,
  KINDS,
  STATUSES,
} from './diagnostics/diagnosticsFormat';
import { JourneyBadges } from './diagnostics/JourneyBadges';
import { JourneyDetail } from './diagnostics/JourneyDetail';
import { JourneyFacts } from './diagnostics/JourneyFacts';
import { SettingsLayout } from './SettingsLayout';

const DIAGNOSTICS_NAV = {
  collect: 'diagnostics-collect',
  period: 'diagnostics-period',
  kind: 'diagnostics-kind',
  status: 'diagnostics-status',
  retry: 'diagnostics-retry',
  more: 'diagnostics-more',
  journey: (id: string) => `diagnostics-journey:${id}`,
} as const;

const PERIODS = [1, 7, 30] as const;
/** The server setting that turns recording on, in the playback (Download) settings group. */
const COLLECT_SETTING = { service: 'DOWNLOAD', key: 'COLLECT_DIAGNOSTICS' } as const;
type Period = (typeof PERIODS)[number];
type StatusFilter = SourceJourneyStatus | 'all';
type KindFilter = SourceJourneyKind | 'all';

interface DiagnosticsPageProps {
  onDismiss: () => void;
}

/**
 * Source journeys for administrators: how often a Watch played on its first source and how long
 * it took, then each journey's timeline, to see why one was slow or went through several sources.
 * Preparations (preloads, next episodes, watchlist downloads) are journeys too, each Watch linked
 * to the one that should have got its source ready.
 */
export default function DiagnosticsPage({ onDismiss }: DiagnosticsPageProps) {
  const t = useT();
  const [period, setPeriod] = useState<Period>(7);
  const [status, setStatus] = useState<StatusFilter>('all');
  const [kind, setKind] = useState<KindFilter>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  /** The cursor of each page shown: the first page has none. */
  const [pages, setPages] = useState<Array<string | undefined>>([undefined]);

  const changeStatus = (value: StatusFilter) => {
    setStatus(value);
    setPages([undefined]);
  };
  const changeKind = (value: KindFilter) => {
    setKind(value);
    setPages([undefined]);
  };

  return (
    <SettingsLayout
      title={t('diagnostics.title')}
      description={t('diagnostics.description')}
      onBack={openId ? () => setOpenId(null) : onDismiss}
      backLabel={openId ? t('diagnostics.allJourneys') : t('diagnostics.back')}
      width="full"
    >
      {openId ? (
        <JourneyDetail key={openId} id={openId} onOpen={setOpenId} />
      ) : (
        <>
          <div className={styles.section}>
            <CollectSwitch days={period} />
          </div>
          <div className={styles.section}>
            <Section
              title={t('diagnostics.overview')}
              actions={
                <div className={styles.picker}>
                  <span aria-hidden="true">
                    <Text tone="secondary">{t('diagnostics.period')}</Text>
                  </span>
                  <Select
                    navId={DIAGNOSTICS_NAV.period}
                    label={t('diagnostics.period')}
                    labelHidden
                    items={PERIODS.map(days => ({
                      value: String(days),
                      label: t(`diagnostics.period.${days}`),
                    }))}
                    value={String(period)}
                    onChange={value => setPeriod(Number(value) as Period)}
                  />
                </div>
              }
            >
              <Overview days={period} />
            </Section>
          </div>
          <div className={styles.section}>
            <Section
              title={t('diagnostics.activity')}
              description={t('diagnostics.activityDescription')}
            >
              <div className={styles.charts}>
                <VpnUptime days={period} />
                <TransferCharts days={period} />
                <TorrentPeers />
              </div>
            </Section>
          </div>
          <div className={styles.section}>
            <Section title={t('diagnostics.searchActivity')}>
              <SearchCharts days={period} />
            </Section>
          </div>

          <Section
            title={t('diagnostics.journeys')}
            actions={
              <div className={styles.filters}>
                <div className={styles.picker}>
                  <span aria-hidden="true">
                    <Text tone="secondary">{t('diagnostics.filterKind')}</Text>
                  </span>
                  <Select
                    navId={DIAGNOSTICS_NAV.kind}
                    label={t('diagnostics.filterKind')}
                    labelHidden
                    items={[
                      { value: 'all', label: t('diagnostics.kind.all') },
                      ...KINDS.map(value => ({ value, label: t(`diagnostics.kind.${value}`) })),
                    ]}
                    value={kind}
                    onChange={value => changeKind(value as KindFilter)}
                  />
                </div>
                <div className={styles.picker}>
                  <span aria-hidden="true">
                    <Text tone="secondary">{t('diagnostics.filterStatus')}</Text>
                  </span>
                  <Select
                    navId={DIAGNOSTICS_NAV.status}
                    label={t('diagnostics.filterStatus')}
                    labelHidden
                    items={[
                      { value: 'all', label: t('diagnostics.status.all') },
                      ...STATUSES.map(value => ({
                        value,
                        label: t(`diagnostics.status.${value}`),
                      })),
                    ]}
                    value={status}
                    onChange={value => changeStatus(value as StatusFilter)}
                  />
                </div>
              </div>
            }
          >
            {pages.map((before, index) => (
              <JourneyPage
                key={before ?? 'first'}
                kind={kind}
                status={status}
                before={before}
                last={index === pages.length - 1}
                onOpen={setOpenId}
                onMore={next => setPages(current => [...current, next])}
              />
            ))}
          </Section>
        </>
      )}
    </SettingsLayout>
  );
}

/**
 * The COLLECT_DIAGNOSTICS server setting, saved as soon as it is switched: journeys are recorded
 * only while it is on. Its state comes with the summary.
 */
function CollectSwitch({ days }: { days: number }) {
  const t = useT();
  const { data, refetch } = useGetJourneyStatsQuery(days, {
    pollingInterval: 30_000,
    skipPollingIfUnfocused: true,
  });
  const [save, saving] = useSaveServiceConfigMutation();
  /** The value just chosen, shown until the summary reports it. */
  const [pending, setPending] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const checked = pending ?? data?.collecting ?? false;

  const change = async (next: boolean) => {
    setFailed(false);
    setPending(next);
    const response = await save({
      service: COLLECT_SETTING.service,
      entries: [{ key: COLLECT_SETTING.key, value: String(next) }],
    });
    const result = 'data' in response ? response.data : undefined;
    if (!result?.success) {
      setFailed(true);
      setPending(null);
      return;
    }
    await refetch();
    setPending(null);
  };

  return (
    <>
      <Switch
        navId={DIAGNOSTICS_NAV.collect}
        label={t('diagnostics.collect')}
        description={t(checked ? 'diagnostics.collectOn' : 'diagnostics.collectOff')}
        checked={checked}
        disabled={!data || saving.isLoading}
        onCheckedChange={next => void change(next)}
      />
      {failed && (
        <Message tone="danger" toneLabel={t('common.error')} live="assertive">
          {t('diagnostics.collectFailed')}
        </Message>
      )}
    </>
  );
}

function JourneyPage({
  kind,
  status,
  before,
  last,
  onOpen,
  onMore,
}: {
  kind: KindFilter;
  status: StatusFilter;
  before: string | undefined;
  last: boolean;
  onOpen: (id: string) => void;
  onMore: (before: string) => void;
}) {
  const t = useT();
  const first = before === undefined;
  const { data, error, isLoading, refetch } = useGetJourneysQuery(
    {
      ...(kind !== 'all' ? { kind } : {}),
      ...(status !== 'all' ? { status } : {}),
      ...(before ? { before } : {}),
    },
    // The newest page follows journeys as they happen; older pages stay as they are
    first ? { pollingInterval: 10_000, skipPollingIfUnfocused: true } : {}
  );
  if (isLoading) return <ProgressSpinner label={t('diagnostics.loading')} />;
  if (error && !data)
    return (
      <Message
        tone="danger"
        toneLabel={t('common.error')}
        live="assertive"
        actions={
          <ActionGroup>
            <Button navId={DIAGNOSTICS_NAV.retry} onClick={() => void refetch()}>
              {t('common.tryAgain')}
            </Button>
          </ActionGroup>
        }
      >
        {t('diagnostics.loadFailed')}
      </Message>
    );
  if (!data) return null;
  if (first && !data.journeys.length) return <Text tone="secondary">{t('diagnostics.empty')}</Text>;
  return (
    <>
      <List label={t('diagnostics.journeys')} divided>
        {data.journeys.map(journey => (
          <ListItem
            key={journey.id}
            navId={DIAGNOSTICS_NAV.journey(journey.id)}
            title={journey.label ?? t('diagnostics.unknownTitle')}
            metadata={<JourneyBadges journey={journey} />}
            description={<JourneyFacts journey={journey} />}
            onClick={() => onOpen(journey.id)}
          />
        ))}
      </List>
      {last && data.nextBefore && (
        <div className={styles.actions}>
          <ActionGroup>
            <Button navId={DIAGNOSTICS_NAV.more} onClick={() => onMore(data.nextBefore!)}>
              {t('diagnostics.loadMore')}
            </Button>
          </ActionGroup>
        </div>
      )}
    </>
  );
}

function Overview({ days }: { days: number }) {
  const t = useT();
  const { data, error, isLoading } = useGetJourneyStatsQuery(days, {
    pollingInterval: 30_000,
    skipPollingIfUnfocused: true,
  });
  if (isLoading) return <ProgressSpinner label={t('diagnostics.loading')} />;
  if (error && !data)
    return (
      <Message tone="danger" toneLabel={t('common.error')}>
        {t('diagnostics.loadFailed')}
      </Message>
    );
  if (!data) return null;
  return <Stats stats={data} />;
}

function Stats({ stats }: { stats: SourceJourneyStatsDto }) {
  const t = useT();
  const share = (count: number) =>
    stats.journeys
      ? t('diagnostics.stat.share', {
          percent: Math.round((count / stats.journeys) * 100),
          count,
        })
      : t('diagnostics.stat.none');
  /** The median as the figure, the 90th percentile under it. */
  const timing = (label: string, value: Percentiles) =>
    value.count ? (
      <Stat
        label={label}
        value={formatDuration(value.p50)}
        detail={t('diagnostics.stat.percentile90', { time: formatDuration(value.p90) })}
      />
    ) : (
      <Stat label={label} value={t('diagnostics.stat.none')} />
    );
  const buckets = ['1', '2', '3+']
    .filter(bucket => stats.sourcesActivated[bucket])
    .map(bucket =>
      t('diagnostics.stat.sourcesBucket', { bucket, count: stats.sourcesActivated[bucket]! })
    )
    .join(' · ');
  const reasons = stats.reasons.slice(0, 12);
  const linked = stats.preparation.hit + stats.preparation.miss + stats.preparation.none;
  /** Each kind of preparation with how its journeys ended: "Preload: ready 12 · failed 3". */
  const preparations = KINDS.filter(kind => kind !== 'play').flatMap(kind => {
    const counts = stats.preparations.filter(entry => entry.kind === kind);
    return counts.length
      ? [
          {
            kind,
            text: t('diagnostics.preparationCounts', {
              kind: t(`diagnostics.kind.${kind}`),
              counts: counts
                .map(entry =>
                  t('diagnostics.statusCount', {
                    status: t(`diagnostics.status.${entry.status}`),
                    count: entry.count,
                  })
                )
                .join(' · '),
            }),
          },
        ]
      : [];
  });
  return (
    <>
      <div className={styles.stats}>
        <Stat label={t('diagnostics.stat.journeys')} value={String(stats.journeys)} />
        <Stat label={t('diagnostics.stat.optimal')} value={share(stats.optimal)} />
        <Stat label={t('diagnostics.stat.proven')} value={share(stats.proven)} />
        {timing(t('diagnostics.stat.toSession'), stats.toSessionMs)}
        {timing(t('diagnostics.stat.toFirstByte'), stats.toFirstByteMs)}
        <Stat
          label={t('diagnostics.stat.sourcesPerJourney')}
          value={buckets || t('diagnostics.stat.none')}
        />
        {linked ? (
          <Stat
            label={t('diagnostics.stat.prepared')}
            value={t('diagnostics.stat.share', {
              percent: Math.round((stats.preparation.hit / linked) * 100),
              count: stats.preparation.hit,
            })}
            detail={t('diagnostics.stat.preparedDetail', {
              miss: stats.preparation.miss,
              none: stats.preparation.none,
            })}
          />
        ) : (
          <Stat label={t('diagnostics.stat.prepared')} value={t('diagnostics.stat.none')} />
        )}
      </div>
      {stats.providers.length > 0 && <ProviderContribution providers={stats.providers} />}
      {preparations.length > 0 && (
        <div className={styles.actions}>
          <Text variant="label">{t('diagnostics.preparations')}</Text>
          <ul className={styles.reasons}>
            {preparations.map(entry => (
              <li key={entry.kind}>
                <Text>{entry.text}</Text>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className={styles.actions}>
        <Text variant="label">{t('diagnostics.reasons')}</Text>
        {reasons.length ? (
          <ul className={styles.reasons}>
            {reasons.map(reason => (
              <li key={`${reason.type}:${reason.reason}`}>
                <Text>
                  {t('diagnostics.reason', {
                    type: eventLabel(reason.type),
                    reason: formatCode(reason.reason),
                  })}
                  {` — ${reason.count}`}
                </Text>
              </li>
            ))}
          </ul>
        ) : (
          <Text tone="secondary">{t('diagnostics.reasonsEmpty')}</Text>
        )}
      </div>
    </>
  );
}

/**
 * Each provider's part in the period's searches, and what became of the releases picked from it:
 * which ones are worth asking first, and which only slow searches down.
 */
function ProviderContribution({ providers }: { providers: ProviderContributionDto[] }) {
  const t = useT();
  const median = (value: Percentiles) => (value.count ? formatDuration(value.p50) : '—');
  return (
    <div className={styles.actions}>
      <Text variant="label">{t('diagnostics.providerContribution')}</Text>
      <div className={styles.tableWrap}>
        <table className={styles.table} aria-label={t('diagnostics.providerContribution')}>
          <thead>
            <tr>
              <th scope="col">{t('diagnostics.column.provider')}</th>
              <th scope="col">{t('diagnostics.column.searches')}</th>
              <th scope="col">{t('diagnostics.column.failed')}</th>
              <th scope="col">{t('diagnostics.column.skipped')}</th>
              <th scope="col">{t('diagnostics.column.notNeeded')}</th>
              <th scope="col">{t('diagnostics.column.answered')}</th>
              <th scope="col">{t('diagnostics.column.releases')}</th>
              <th scope="col">{t('diagnostics.column.answerTime')}</th>
              <th scope="col">{t('diagnostics.column.firstAfter')}</th>
              <th scope="col">{t('diagnostics.column.picked')}</th>
              <th scope="col">{t('diagnostics.column.playedWell')}</th>
              <th scope="col">{t('diagnostics.column.failedOver')}</th>
            </tr>
          </thead>
          <tbody>
            {providers.map(entry => (
              <tr key={entry.provider}>
                <td>{entry.provider}</td>
                <td>{entry.searches}</td>
                <td>{entry.failed}</td>
                <td>{entry.skipped}</td>
                <td>{entry.notNeeded}</td>
                <td>{entry.answered}</td>
                <td>{entry.releases}</td>
                <td>{median(entry.durationMs)}</td>
                <td>{median(entry.firstReleaseMs)}</td>
                <td>{entry.picked}</td>
                <td>
                  {t('diagnostics.playedWell', { proven: entry.proven, played: entry.played })}
                </td>
                <td>{entry.failedOver}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Stat({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className={styles.stat}>
      <Text variant="caption" tone="secondary">
        {label}
      </Text>
      <Text variant="heading">{value}</Text>
      {detail && (
        <Text variant="caption" tone="secondary">
          {detail}
        </Text>
      )}
    </div>
  );
}
