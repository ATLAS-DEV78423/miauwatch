import {
  useGetSearchChartQuery,
  useGetSourceTransferChartQuery,
  useGetTransferChartQuery,
  useGetVpnChartQuery,
} from '@features/diagnostics/api/diagnostics.api';
import { SERIES_COLORS } from '@features/diagnostics/ui/chartPalette';
import { type ChartSeries, TimeSeriesChart } from '@features/diagnostics/ui/TimeSeriesChart';
import { speedAxisText, speedText } from '@features/player/lib/source-stats';
import { useGetStorageInventoryQuery } from '@features/storage/api/storage.api';
import { Message, ProgressSpinner, Select, Text } from '@shared/design-system';
import { useT } from '@shared/i18n';
import type { ReactNode } from 'react';
import { useState } from 'react';

import {
  ACTIVITY_NAV,
  type Count,
  providerSeries,
  SOURCE_CHART_HOURS,
  storageItemName,
} from './activityChartSeries';
import * as styles from './diagnostics.css';

const DAY = 24 * 60 * 60 * 1000;
const POLL = { pollingInterval: 60_000, skipPollingIfUnfocused: true } as const;

/**
 * Times on the axis and in the tooltip, in the reader's language: the axis gives days for a chart
 * over more than two days, else hours.
 */
function useTimeFormats(times: number[]) {
  const t = useT();
  const locale = t('meta.locale');
  const span = times.length ? times[times.length - 1]! - times[0]! : 0;
  const tick = new Intl.DateTimeFormat(
    locale,
    span > 2 * DAY ? { day: 'numeric', month: 'short' } : { hour: '2-digit', minute: '2-digit' }
  );
  const full = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
  return {
    formatTick: (at: number) => tick.format(at),
    formatTime: (at: number) => full.format(at),
  };
}

/** Speeds in the tooltip and the table, and on the axis (one unit per axis). */
function useSpeed() {
  const t = useT();
  const locale = t('meta.locale');
  return {
    formatValue: (value: number) => speedText(value, locale),
    formatAxis: (value: number, top: number) => speedAxisText(value, top, locale),
  };
}

const formatCount = (value: number) =>
  Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);

/** A chart's query state: loading, failed, or the chart. */
function ChartState({
  isLoading,
  failed,
  children,
}: {
  isLoading: boolean;
  failed: boolean;
  children: ReactNode;
}) {
  const t = useT();
  if (isLoading) return <ProgressSpinner label={t('diagnostics.chart.loading')} />;
  if (failed)
    return (
      <Message tone="danger" toneLabel={t('common.error')}>
        {t('diagnostics.chart.loadFailed')}
      </Message>
    );
  return <>{children}</>;
}

/** Every source's download and upload speed, each split by torrent peers and direct HTTP. */
export function TransferCharts({ days }: { days: number }) {
  const t = useT();
  const { data, error, isLoading } = useGetTransferChartQuery(days, POLL);
  const speed = useSpeed();
  const points = data?.points ?? [];
  const at = points.map(point => point.at);
  const times = useTimeFormats(at);
  const split = (torrent: number[], http: number[]): ChartSeries[] => [
    {
      id: 'torrent',
      label: t('diagnostics.chart.torrent'),
      color: SERIES_COLORS[0],
      values: torrent,
    },
    { id: 'http', label: t('diagnostics.chart.http'), color: SERIES_COLORS[1], values: http },
  ];
  return (
    <ChartState isLoading={isLoading} failed={Boolean(error && !data)}>
      <div className={styles.charts}>
        <TimeSeriesChart
          title={t('diagnostics.chart.download')}
          description={t('diagnostics.chart.downloadDescription')}
          times={at}
          series={split(
            points.map(point => point.torrentDownload),
            points.map(point => point.httpDownload)
          )}
          stacked
          {...speed}
          scale="binary"
          emptyText={t('diagnostics.chart.empty')}
          {...times}
        />
        <TimeSeriesChart
          title={t('diagnostics.chart.upload')}
          description={t('diagnostics.chart.uploadDescription')}
          times={at}
          series={split(
            points.map(point => point.torrentUpload),
            points.map(point => point.httpUpload)
          )}
          stacked
          {...speed}
          scale="binary"
          emptyText={t('diagnostics.chart.empty')}
          {...times}
        />
      </div>
    </ChartState>
  );
}

/** The VPN's uptime over the period: its figure, then by hour. Nothing when no VPN is in use. */
export function VpnUptime({ days }: { days: number }) {
  const t = useT();
  const { data } = useGetVpnChartQuery(days, POLL);
  const times = useTimeFormats(data?.points.map(point => point.at) ?? []);
  if (!data?.inUse) return null;
  return (
    <div className={styles.charts}>
      <div className={styles.stats}>
        <div className={styles.stat}>
          <Text variant="caption" tone="secondary">
            {t('diagnostics.stat.vpnUptime')}
          </Text>
          <Text variant="heading">
            {data.uptimePercent === null
              ? t('diagnostics.stat.none')
              : t('diagnostics.chart.percent', { percent: data.uptimePercent })}
          </Text>
        </div>
      </div>
      <TimeSeriesChart
        title={t('diagnostics.chart.vpn')}
        description={t('diagnostics.chart.vpnDescription')}
        times={data.points.map(point => point.at)}
        series={[
          {
            id: 'uptime',
            label: t('diagnostics.chart.uptime'),
            color: SERIES_COLORS[0],
            values: data.points.map(point => point.uptimePercent),
          },
        ]}
        maxValue={100}
        formatValue={value => t('diagnostics.chart.percent', { percent: value })}
        {...times}
      />
    </div>
  );
}

/** Searches, successful searches and errored searches, stacked by provider. */
export function SearchCharts({ days }: { days: number }) {
  const t = useT();
  const { data, error, isLoading } = useGetSearchChartQuery({ days }, POLL);
  const chart = data ?? { providers: [], points: [], from: 0, bucketMs: 0 };
  const at = chart.points.map(point => point.at);
  const times = useTimeFormats(at);
  const other = t('diagnostics.chart.other');
  return (
    <ChartState isLoading={isLoading} failed={Boolean(error && !data)}>
      <div className={styles.charts}>
        {(
          [
            ['searches', 'diagnostics.chart.searches', 'diagnostics.chart.searchesDescription'],
            ['succeeded', 'diagnostics.chart.succeeded', 'diagnostics.chart.succeededDescription'],
            ['failed', 'diagnostics.chart.failed', 'diagnostics.chart.failedDescription'],
          ] as const
        ).map(([count, title, description]) => (
          <TimeSeriesChart
            key={count}
            title={t(title)}
            description={t(description)}
            times={at}
            series={providerSeries(chart, count, other)}
            stacked
            formatValue={formatCount}
            scale="integer"
            emptyText={t('diagnostics.chart.empty')}
            {...times}
          />
        ))}
      </div>
    </ChartState>
  );
}

/** One provider's searches, and how many it answered and how many failed, as three lines. */
export function ProviderSearchChart({
  providerId,
  name,
  days = 7,
}: {
  providerId: string;
  name: string;
  days?: number;
}) {
  const t = useT();
  const { data, error, isLoading } = useGetSearchChartQuery({ days, providerId }, POLL);
  const points = data?.points ?? [];
  const times = useTimeFormats(points.map(point => point.at));
  const values = (count: Count) => points.map(point => point.providers[providerId]?.[count] ?? 0);
  return (
    <ChartState isLoading={isLoading} failed={Boolean(error && !data)}>
      <TimeSeriesChart
        title={t('diagnostics.chart.providerTitle', { days })}
        description={t('diagnostics.chart.providerDescription', { name })}
        times={points.map(point => point.at)}
        series={[
          {
            id: 'searches',
            label: t('diagnostics.chart.searchCount'),
            color: SERIES_COLORS[0],
            values: values('searches'),
          },
          {
            id: 'succeeded',
            label: t('diagnostics.chart.successCount'),
            color: SERIES_COLORS[1],
            values: values('succeeded'),
          },
          {
            id: 'failed',
            label: t('diagnostics.chart.errorCount'),
            color: SERIES_COLORS[2],
            values: values('failed'),
          },
        ]}
        formatValue={formatCount}
        scale="integer"
        emptyText={t('diagnostics.chart.empty')}
        {...times}
      />
    </ChartState>
  );
}

/**
 * One torrent's last day: its download speed (torrent peers and direct HTTP), its upload speed and
 * the seeders and leechers it was connected to. `only` keeps one of the charts.
 */
export function SourceTransferCharts({ sourceId, only }: { sourceId: number; only?: 'peers' }) {
  const t = useT();
  const { data, error, isLoading } = useGetSourceTransferChartQuery(
    { sourceId, hours: SOURCE_CHART_HOURS },
    { pollingInterval: 30_000, skipPollingIfUnfocused: true }
  );
  const speed = useSpeed();
  const points = data?.points ?? [];
  const at = points.map(point => point.at);
  const times = useTimeFormats(at);
  const peers = (
    <TimeSeriesChart
      title={t('diagnostics.chart.peers')}
      description={t('diagnostics.chart.peersDescription')}
      times={at}
      series={[
        {
          id: 'seeders',
          label: t('diagnostics.chart.seeders'),
          color: SERIES_COLORS[0],
          values: points.map(point => point.seeders),
        },
        {
          id: 'leechers',
          label: t('diagnostics.chart.leechers'),
          color: SERIES_COLORS[1],
          values: points.map(point => point.leechers),
        },
      ]}
      stacked
      formatValue={formatCount}
      scale="integer"
      emptyText={t('diagnostics.chart.empty')}
      {...times}
    />
  );
  return (
    <ChartState isLoading={isLoading} failed={Boolean(error && !data)}>
      {only === 'peers' ? (
        peers
      ) : (
        <div className={styles.charts}>
          <TimeSeriesChart
            title={t('diagnostics.chart.download')}
            description={t('diagnostics.chart.sourceDownloadDescription')}
            times={at}
            series={[
              {
                id: 'torrent',
                label: t('diagnostics.chart.torrent'),
                color: SERIES_COLORS[0],
                values: points.map(point => point.torrentDownload),
              },
              {
                id: 'http',
                label: t('diagnostics.chart.http'),
                color: SERIES_COLORS[1],
                values: points.map(point => point.httpDownload),
              },
            ]}
            stacked
            {...speed}
            scale="binary"
            emptyText={t('diagnostics.chart.empty')}
            {...times}
          />
          <TimeSeriesChart
            title={t('diagnostics.chart.upload')}
            description={t('diagnostics.chart.sourceUploadDescription')}
            times={at}
            series={[
              {
                id: 'upload',
                label: t('diagnostics.chart.upload'),
                color: SERIES_COLORS[0],
                values: points.map(point => point.upload),
              },
            ]}
            {...speed}
            scale="binary"
            emptyText={t('diagnostics.chart.empty')}
            {...times}
          />
          {peers}
        </div>
      )}
    </ChartState>
  );
}

/** Connected seeders and leechers of a torrent the reader picks from the stored downloads. */
export function TorrentPeers() {
  const t = useT();
  const { data } = useGetStorageInventoryQuery(undefined, POLL);
  const items = [...(data?.items ?? [])].sort(
    // Loaded torrents first: those have peers now
    (a, b) => Number(b.torrentLoaded) - Number(a.torrentLoaded) || a.title.localeCompare(b.title)
  );
  const [picked, setPicked] = useState<number | null>(null);
  const sourceId = picked ?? items[0]?.sourceId ?? null;
  if (!data) return null;
  if (!items.length) return <Text tone="secondary">{t('diagnostics.chart.noTorrents')}</Text>;
  return (
    <div className={styles.charts}>
      <div className={styles.picker}>
        <span aria-hidden="true">
          <Text tone="secondary">{t('diagnostics.chart.torrentPicker')}</Text>
        </span>
        <Select
          navId={ACTIVITY_NAV.torrent}
          label={t('diagnostics.chart.torrentPicker')}
          labelHidden
          items={items.map(item => ({
            value: String(item.sourceId),
            label: storageItemName(item),
          }))}
          value={String(sourceId)}
          onChange={value => setPicked(Number(value))}
        />
      </div>
      {sourceId !== null && (
        <SourceTransferCharts key={sourceId} sourceId={sourceId} only="peers" />
      )}
    </div>
  );
}
