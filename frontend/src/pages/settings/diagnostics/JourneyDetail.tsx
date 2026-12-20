import { useGetJourneyQuery } from '@features/diagnostics/api/diagnostics.api';
import type { SourceJourneyEventDto, SourceJourneySummaryDto } from '@miauwatch/backend';
import {
  ActionGroup,
  Button,
  Disclosure,
  List,
  ListItem,
  Message,
  ProgressSpinner,
  Section,
  Text,
} from '@shared/design-system';
import { useT } from '@shared/i18n';

import * as styles from './diagnostics.css';
import {
  eventLabel,
  eventTone,
  formatBytes,
  formatCode,
  formatDate,
  formatDuration,
} from './diagnosticsFormat';
import { JourneyBadges } from './JourneyBadges';
import { JourneyFacts } from './JourneyFacts';

const DETAIL_NAV = {
  retry: 'diagnostics-detail-retry',
  event: (seq: number) => `diagnostics-event:${seq}`,
  related: (id: string) => `diagnostics-related:${id}`,
} as const;

interface JourneyDetailProps {
  id: string;
  onOpen: (id: string) => void;
}

/** One journey: its milestones, then each step on the journey's timeline with its details. */
export function JourneyDetail({ id, onOpen }: JourneyDetailProps) {
  const t = useT();
  // A journey still under way keeps changing: follow it while it does
  const { data, error, isLoading, refetch } = useGetJourneyQuery(id, {
    pollingInterval: 5_000,
    skipPollingIfUnfocused: true,
  });
  const journey = data?.journey;
  const total = data ? timelineLength(data.events) : 1;

  return (
    <>
      {isLoading && <ProgressSpinner label={t('diagnostics.loading')} />}
      {!isLoading && error && !data && (
        <Message
          tone="danger"
          toneLabel={t('common.error')}
          live="assertive"
          actions={
            <ActionGroup>
              <Button navId={DETAIL_NAV.retry} onClick={() => void refetch()}>
                {t('common.tryAgain')}
              </Button>
            </ActionGroup>
          }
        >
          {t('diagnostics.loadFailed')}
        </Message>
      )}

      {journey && data && (
        <>
          <header className={styles.header}>
            <Text variant="title">{journey.label ?? t('diagnostics.unknownTitle')}</Text>
            <span>
              <JourneyBadges journey={journey} />
            </span>
            <JourneyFacts journey={journey} detailed />
          </header>

          <Section title={t('diagnostics.timeline')}>
            {data.events.map(event => (
              <JourneyEvent key={event.seq} event={event} total={total} />
            ))}
          </Section>

          {data.related.length > 0 && (
            <div className={styles.actions}>
              <Section title={t('diagnostics.related')}>
                <List label={t('diagnostics.related')} divided>
                  {data.related.map(related => (
                    <RelatedJourney
                      key={related.id}
                      journey={related}
                      preparedThis={related.id === journey.preparedById}
                      onOpen={onOpen}
                    />
                  ))}
                </List>
              </Section>
            </div>
          )}
        </>
      )}
    </>
  );
}

function RelatedJourney({
  journey,
  preparedThis,
  onOpen,
}: {
  journey: SourceJourneySummaryDto;
  preparedThis: boolean;
  onOpen: (id: string) => void;
}) {
  const t = useT();
  return (
    <ListItem
      navId={DETAIL_NAV.related(journey.id)}
      title={t('diagnostics.started', { date: formatDate(journey.startedAt) })}
      metadata={<JourneyBadges journey={journey} preparedThis={preparedThis} />}
      description={<JourneyFacts journey={journey} />}
      onClick={() => onOpen(journey.id)}
    />
  );
}

/** The time the timeline spans: up to the end of its last step. */
function timelineLength(events: SourceJourneyEventDto[]): number {
  return Math.max(1, ...events.map(event => event.atMs + (event.durationMs ?? 0)));
}

function JourneyEvent({ event, total }: { event: SourceJourneyEventDto; total: number }) {
  const t = useT();
  const tone = eventTone(event);
  const left = Math.min(100, (event.atMs / total) * 100);
  const width = Math.min(100 - left, ((event.durationMs ?? 0) / total) * 100);
  const title = [
    eventLabel(event.type),
    formatCode(event.status),
    event.reason !== event.status ? formatCode(event.reason) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const description = [
    t('diagnostics.at', { time: formatDuration(event.atMs) }),
    event.sourceId !== null ? t('diagnostics.source', { id: event.sourceId }) : '',
    event.durationMs === null
      ? t('diagnostics.stillRunning')
      : event.durationMs > 0
        ? t('diagnostics.took', { time: formatDuration(event.durationMs) })
        : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className={styles.event}>
      <div className={styles.track} aria-hidden="true">
        <span className={styles.bar[tone]} style={{ left: `${left}%`, width: `${width}%` }} />
      </div>
      <Disclosure navId={DETAIL_NAV.event(event.seq)} title={title} description={description}>
        <EventDetails event={event} />
      </Disclosure>
    </div>
  );
}

interface CandidateView {
  id: number;
  rank: number | null;
  excluded: string | null;
  provider?: string;
  quality?: string | null;
  codec?: string | null;
  size?: number;
  seeders?: number | null;
  score?: number;
  stored?: boolean;
}

interface ProviderView {
  candidates: number;
  firstMs: number;
}

/** A provider's part in a search, as the sources service reports it (contract 1.8). */
interface ProviderTimingView {
  outcome?: string;
  reason?: string;
  startMs?: number;
  durationMs?: number;
  queries?: number;
  cached?: number;
  releases?: number;
  error?: string;
}

function EventDetails({ event }: { event: SourceJourneyEventDto }) {
  const data = event.data;
  if (!data) return null;
  const { candidates, providers, providerTimings, ...rest } = data as {
    candidates?: CandidateView[];
    providers?: Record<string, ProviderView>;
    providerTimings?: Record<string, ProviderTimingView>;
  } & Record<string, unknown>;
  return (
    <>
      {Array.isArray(candidates) && <Candidates candidates={candidates} picked={event.sourceId} />}
      {((providers && typeof providers === 'object') ||
        (providerTimings && typeof providerTimings === 'object')) && (
        <Providers providers={providers ?? {}} timings={providerTimings ?? {}} />
      )}
      <Definitions data={rest} />
    </>
  );
}

function Candidates({
  candidates,
  picked,
}: {
  candidates: CandidateView[];
  picked: number | null;
}) {
  const t = useT();
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table} aria-label={t('diagnostics.candidates')}>
        <thead>
          <tr>
            <th scope="col">{t('diagnostics.column.rank')}</th>
            <th scope="col">{t('diagnostics.column.source')}</th>
            <th scope="col">{t('diagnostics.column.provider')}</th>
            <th scope="col">{t('diagnostics.column.quality')}</th>
            <th scope="col">{t('diagnostics.column.size')}</th>
            <th scope="col">{t('diagnostics.column.seeders')}</th>
            <th scope="col">{t('diagnostics.column.score')}</th>
            <th scope="col">{t('diagnostics.column.note')}</th>
          </tr>
        </thead>
        <tbody>
          {candidates.map(candidate => (
            <tr key={candidate.id} className={candidate.id === picked ? styles.picked : undefined}>
              <td>{candidate.rank ?? '—'}</td>
              <td>{candidate.id}</td>
              <td>{candidate.provider ?? '—'}</td>
              <td>{[candidate.quality, candidate.codec].filter(Boolean).join(' ') || '—'}</td>
              <td>{formatBytes(candidate.size)}</td>
              <td>{candidate.seeders ?? '—'}</td>
              <td>{candidate.score !== undefined ? Math.round(candidate.score) : '—'}</td>
              <td>
                {[
                  candidate.id === picked ? t('diagnostics.picked') : '',
                  candidate.stored ? t('diagnostics.stored') : '',
                  formatCode(candidate.excluded),
                ]
                  .filter(Boolean)
                  .join(', ')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Each provider of a search: its releases and when the first came (seen by the backend), and,
 * from a sources service of contract 1.8 or later, how it ended and how long it took.
 */
function Providers({
  providers,
  timings,
}: {
  providers: Record<string, ProviderView>;
  timings: Record<string, ProviderTimingView>;
}) {
  const t = useT();
  const order = (provider: string) =>
    timings[provider]?.startMs ?? providers[provider]?.firstMs ?? Number.POSITIVE_INFINITY;
  const rows = [...new Set([...Object.keys(providers), ...Object.keys(timings)])].sort(
    (left, right) => order(left) - order(right) || left.localeCompare(right)
  );
  if (!rows.length) return null;
  const timed = Object.keys(timings).length > 0;
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table} aria-label={t('diagnostics.providers')}>
        <thead>
          <tr>
            <th scope="col">{t('diagnostics.column.provider')}</th>
            {timed && <th scope="col">{t('diagnostics.column.outcome')}</th>}
            <th scope="col">{t('diagnostics.column.releases')}</th>
            <th scope="col">{t('diagnostics.column.firstAfter')}</th>
            {timed && <th scope="col">{t('diagnostics.column.startedAfter')}</th>}
            {timed && <th scope="col">{t('diagnostics.column.took')}</th>}
            {timed && <th scope="col">{t('diagnostics.column.queries')}</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map(provider => {
            const tally = providers[provider];
            const timing = timings[provider];
            return (
              <tr key={provider}>
                <td>{provider}</td>
                {timed && (
                  <td>
                    {[formatCode(timing?.outcome), formatCode(timing?.reason), timing?.error]
                      .filter(Boolean)
                      .join(' · ') || '—'}
                  </td>
                )}
                <td>{tally?.candidates ?? timing?.releases ?? 0}</td>
                <td>{formatDuration(tally?.firstMs)}</td>
                {timed && <td>{formatDuration(timing?.startMs)}</td>}
                {timed && <td>{formatDuration(timing?.durationMs)}</td>}
                {timed && (
                  <td>
                    {timing?.queries !== undefined
                      ? t('diagnostics.queriesCached', {
                          queries: timing.queries,
                          cached: timing.cached ?? 0,
                        })
                      : '—'}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The step's other details, as recorded. */
function Definitions({ data }: { data: Record<string, unknown> }) {
  const entries = Object.entries(data).filter(([, value]) => value !== undefined);
  if (!entries.length) return null;
  return (
    <dl className={styles.definitions}>
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd>{describeValue(key, value)}</dd>
        </div>
      ))}
    </dl>
  );
}

function describeValue(key: string, value: unknown): string {
  if (typeof value === 'number') {
    if (/Ms$/.test(key)) return formatDuration(value);
    if (/Bytes$/.test(key)) return formatBytes(value);
    if (/[Ss]peed$/.test(key)) return `${formatBytes(value)}/s`;
    return String(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every(item => typeof item !== 'object'))
    return value.join(', ') || '—';
  return JSON.stringify(value);
}
