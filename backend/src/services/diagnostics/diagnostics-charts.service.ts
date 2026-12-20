import type { ProviderView } from '@miauwatch/service-contracts';

import type {
  ProviderSearchChartDto,
  ProviderSearchCounts,
  SourceTransferChartDto,
  TransferChartDto,
  VpnChartDto,
} from '@mytypes/diagnostics.types';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import type { SourcesClientService } from '@services/sources-client/sources-client.service';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** media-load sums every source's transfer in 5-minute buckets, and samples a source each 5 s. */
const TRANSFER_BUCKET_MS = 5 * MINUTE;
const SAMPLE_MS = 5_000;
/** About how many points a source's chart gets. */
const SOURCE_POINTS = 240;

/** The bucket for a period of `days`: points enough to read, never finer than the data. */
export const bucketFor = (days: number, finest: number): number =>
  Math.max(finest, days <= 1 ? TRANSFER_BUCKET_MS : days <= 7 ? HOUR : 6 * HOUR);

/** The bucket starts from the one holding `from` to the one holding `now`. */
const bucketStarts = (from: number, now: number, bucketMs: number): number[] => {
  const starts: number[] = [];
  for (let at = Math.floor(from / bucketMs) * bucketMs; at <= now; at += bucketMs) starts.push(at);
  return starts;
};

/** How long a bucket has lasted so far: the current one is still filling. */
const elapsed = (at: number, bucketMs: number, now: number) =>
  Math.max(1, Math.min(bucketMs, now - at));

type Clients = {
  mediaLoadClient: Pick<
    MediaLoadClientService,
    'getTransferBuckets' | 'getTransferHistory' | 'getVpnHistory'
  >;
  sourcesClient: Pick<SourcesClientService, 'providers' | 'searchHistory'>;
  now?: () => number;
};

/**
 * The diagnostics charts, from the history the services record: every source's transfer and the
 * VPN's uptime (media-load), each provider's searches (sources), and one source's transfer.
 * Points come zero-filled (or null, where nothing says what happened) on a regular axis.
 */
export class DiagnosticsChartsService {
  private readonly now: () => number;

  constructor(private readonly clients: Clients) {
    this.now = clients.now ?? Date.now;
  }

  async transfers(days: number): Promise<TransferChartDto> {
    const now = this.now();
    const from = now - days * 24 * HOUR;
    const bucketMs = bucketFor(days, TRANSFER_BUCKET_MS);
    const sums = new Map<number, { torrent: number; http: number; upload: number }>();
    for (const bucket of await this.clients.mediaLoadClient.getTransferBuckets(from)) {
      const at = Math.floor(bucket.at / bucketMs) * bucketMs;
      const sum = sums.get(at) ?? { torrent: 0, http: 0, upload: 0 };
      // Back to bytes: each bucket's speed is its bytes over its whole 5 minutes
      const seconds = TRANSFER_BUCKET_MS / 1000;
      sum.torrent += bucket.torrentDownloadSpeed * seconds;
      sum.http += bucket.httpDownloadSpeed * seconds;
      sum.upload += bucket.uploadSpeed * seconds;
      sums.set(at, sum);
    }
    return {
      from,
      bucketMs,
      points: bucketStarts(from, now, bucketMs).map(at => {
        const sum = sums.get(at);
        const seconds = elapsed(at, bucketMs, now) / 1000;
        return {
          at,
          torrentDownload: sum ? Math.round(sum.torrent / seconds) : 0,
          httpDownload: sum ? Math.round(sum.http / seconds) : 0,
          torrentUpload: sum ? Math.round(sum.upload / seconds) : 0,
          httpUpload: 0,
        };
      }),
    };
  }

  async vpn(days: number): Promise<VpnChartDto> {
    const now = this.now();
    const from = now - days * 24 * HOUR;
    const bucketMs = bucketFor(days, HOUR);
    const hours = await this.clients.mediaLoadClient.getVpnHistory(from);
    const sums = new Map<number, { up: number; down: number }>();
    let up = 0;
    let down = 0;
    for (const hour of hours) {
      const at = Math.floor(hour.at / bucketMs) * bucketMs;
      const sum = sums.get(at) ?? { up: 0, down: 0 };
      sum.up += hour.protectedMinutes;
      sum.down += hour.unprotectedMinutes;
      sums.set(at, sum);
      up += hour.protectedMinutes;
      down += hour.unprotectedMinutes;
    }
    const percent = (protectedMinutes: number, unprotectedMinutes: number) =>
      Math.round((protectedMinutes / (protectedMinutes + unprotectedMinutes)) * 1000) / 10;
    return {
      from,
      bucketMs,
      inUse: hours.length > 0,
      uptimePercent: up + down ? percent(up, down) : null,
      points: bucketStarts(from, now, bucketMs).map(at => {
        const sum = sums.get(at);
        return { at, uptimePercent: sum && sum.up + sum.down ? percent(sum.up, sum.down) : null };
      }),
    };
  }

  async providerSearches(days: number, providerId?: string): Promise<ProviderSearchChartDto> {
    const now = this.now();
    const from = now - days * 24 * HOUR;
    const bucketMs = Math.max(HOUR, days <= 1 ? HOUR : days <= 7 ? 6 * HOUR : 24 * HOUR);
    const [hours, views] = await Promise.all([
      this.clients.sourcesClient.searchHistory(from, providerId),
      this.clients.sourcesClient.providers().catch((): ProviderView[] => []),
    ]);
    const names = new Map(views.map(view => [view.id, view.name]));
    const totals = new Map<string, ProviderSearchCounts>();
    const buckets = new Map<number, Record<string, ProviderSearchCounts>>();
    const add = (target: ProviderSearchCounts, counts: ProviderSearchCounts) => {
      target.searches += counts.searches;
      target.succeeded += counts.succeeded;
      target.failed += counts.failed;
    };
    for (const hour of hours) {
      const at = Math.floor(hour.hour / bucketMs) * bucketMs;
      const bucket = buckets.get(at) ?? {};
      bucket[hour.providerId] ??= { searches: 0, succeeded: 0, failed: 0 };
      add(bucket[hour.providerId]!, hour);
      buckets.set(at, bucket);
      const total = totals.get(hour.providerId) ?? { searches: 0, succeeded: 0, failed: 0 };
      add(total, hour);
      totals.set(hour.providerId, total);
    }
    return {
      from,
      bucketMs,
      providers: [...totals]
        .map(([id, counts]) => ({ id, name: names.get(id) ?? id, ...counts }))
        .sort((a, b) => b.searches - a.searches || a.name.localeCompare(b.name)),
      points: bucketStarts(from, now, bucketMs).map(at => ({
        at,
        providers: buckets.get(at) ?? {},
      })),
    };
  }

  /** One source's transfer over the last `hours` (media-load keeps a day of samples). */
  async sourceTransfer(sourceId: number, hours: number): Promise<SourceTransferChartDto> {
    const now = this.now();
    const from = now - hours * HOUR;
    const bucketMs = Math.max(
      SAMPLE_MS,
      Math.ceil((hours * HOUR) / SOURCE_POINTS / SAMPLE_MS) * SAMPLE_MS
    );
    const sums = new Map<
      number,
      { torrent: number; http: number; upload: number; seeders: number; leechers: number }
    >();
    for (const sample of await this.clients.mediaLoadClient.getTransferHistory(sourceId, from)) {
      const at = Math.floor(sample.at / bucketMs) * bucketMs;
      const sum = sums.get(at) ?? { torrent: 0, http: 0, upload: 0, seeders: 0, leechers: 0 };
      const http = Math.min(sample.httpDownloadSpeed ?? 0, sample.downloadSpeed);
      // Each sample stands for its 5 seconds; idle ones are not stored, so they count as 0
      sum.torrent += sample.downloadSpeed - http;
      sum.http += http;
      sum.upload += sample.uploadSpeed;
      sum.seeders += sample.seeders ?? 0;
      sum.leechers += sample.leechers ?? 0;
      sums.set(at, sum);
    }
    const round1 = (value: number) => Math.round(value * 10) / 10;
    return {
      sourceId,
      from,
      bucketMs,
      points: bucketStarts(from, now, bucketMs).map(at => {
        const sum = sums.get(at);
        const samples = Math.max(1, elapsed(at, bucketMs, now) / SAMPLE_MS);
        return {
          at,
          torrentDownload: sum ? Math.round(sum.torrent / samples) : 0,
          httpDownload: sum ? Math.round(sum.http / samples) : 0,
          upload: sum ? Math.round(sum.upload / samples) : 0,
          seeders: sum ? round1(sum.seeders / samples) : 0,
          leechers: sum ? round1(sum.leechers / samples) : 0,
        };
      }),
    };
  }
}
