/** Source journeys as the administrators' diagnostics read them (see `SourceJourney`). */
/**
 * What started a journey: the viewer pressing Watch (`play`), or work getting a title ready
 * before it: a browse or details preload, the next episode while one plays, a watchlist download.
 */
export type SourceJourneyKind = 'next_episode' | 'play' | 'preload' | 'watchlist';
/**
 * `running` until a session is created, `playing` while one streams, `proven` once a source
 * played uninterrupted (the journey's success), `failed` when no session could be made, and
 * `abandoned` when the viewer left before either. A preparation ends `ready` when it got a source
 * ready, `skipped` when it decided not to try (its reason says why) and `failed` when it tried.
 */
export type SourceJourneyStatus =
  | 'abandoned'
  | 'failed'
  | 'playing'
  | 'proven'
  | 'ready'
  | 'running'
  | 'skipped';

/** Whether a play used the source its preparation got ready (see `SourceJourney.preparation`). */
export type SourceJourneyPreparation = 'hit' | 'miss' | 'none';

export interface ProviderFacts
  extends Omit<ProviderContributionDto, 'durationMs' | 'firstReleaseMs'> {
  durations: number[];
  firstReleases: number[];
}

export interface SourceJourneySummaryDto {
  id: string;
  kind: SourceJourneyKind;
  playable: string;
  label: string | null;
  userId: string | null;
  userName: string | null;
  status: SourceJourneyStatus;
  outcomeReason: string | null;
  startedAt: string;
  endedAt: string | null;
  /** Milliseconds from the start to each milestone, null until reached. */
  toSessionMs: number | null;
  toStreamMs: number | null;
  toFirstByteMs: number | null;
  toProvenMs: number | null;
  sessions: number;
  sourcesActivated: number;
  finalSourceId: number | null;
  preparedById: string | null;
  preparation: SourceJourneyPreparation | null;
  traceId: string | null;
}

export interface SourceJourneyEventDto {
  seq: number;
  type: string;
  status: string | null;
  reason: string | null;
  sourceId: number | null;
  /** Milliseconds from the journey's start. */
  atMs: number;
  durationMs: number | null;
  data: Record<string, unknown> | null;
}

export interface SourceJourneyDetailDto {
  journey: SourceJourneySummaryDto;
  events: SourceJourneyEventDto[];
  /** The viewer's other journeys of the title, newest first. */
  related: SourceJourneySummaryDto[];
}

export interface Percentiles {
  count: number;
  p50: number | null;
  p90: number | null;
}

/** What one provider brought to the journeys of a period. */
export interface ProviderContributionDto {
  provider: string;
  /** Searches it took part in (asked, skipped or failed); `notNeeded`: had enough before it. */
  searches: number;
  searched: number;
  failed: number;
  skipped: number;
  notNeeded: number;
  /** Searches it returned releases in, and how many in all. */
  answered: number;
  releases: number;
  /** How long it took to answer (reported by the sources service since contract 1.8). */
  durationMs: Percentiles;
  /** From the search's start to its first release. */
  firstReleaseMs: Percentiles;
  /** Selections that picked its release; plays that ended on one, proven ones, and failovers. */
  picked: number;
  played: number;
  proven: number;
  failedOver: number;
}

export interface SourceJourneyStatsDto {
  /** Whether new journeys are being recorded (the COLLECT_DIAGNOSTICS setting). */
  collecting: boolean;
  since: string;
  journeys: number;
  byStatus: Record<string, number>;
  /** Proven on the first source with a single session: what the algorithm aims for. */
  optimal: number;
  proven: number;
  sourcesActivated: Record<string, number>;
  toSessionMs: Percentiles;
  toStreamMs: Percentiles;
  toFirstByteMs: Percentiles;
  /** Plays by whether a preparation had got their source ready (unlinked plays are left out). */
  preparation: Record<SourceJourneyPreparation, number>;
  /** Preparations by kind and how they ended. */
  preparations: Array<{ kind: SourceJourneyKind; status: SourceJourneyStatus; count: number }>;
  /** Each provider's part, busiest picks first (from the newest steps when there are many). */
  providers: ProviderContributionDto[];
  reasons: Array<{ type: string; reason: string; count: number }>;
}

/** A chart's time axis: the points are `bucketMs` apart, from `from` (epoch ms) to now. */
export interface ChartRange {
  from: number;
  bucketMs: number;
}

/** Every source's transfer in one bucket, as average bytes per second. */
export interface TransferPointDto {
  at: number;
  torrentDownload: number;
  httpDownload: number;
  torrentUpload: number;
  /** HTTP web seeds only download: always 0 today, kept so both charts split the same way. */
  httpUpload: number;
}

export interface TransferChartDto extends ChartRange {
  points: TransferPointDto[];
}

/** The VPN connection's uptime; `inUse` false (and no figures) when the VPN check is off. */
export interface VpnChartDto extends ChartRange {
  inUse: boolean;
  /** Protected minutes of the recorded minutes in the period; null when none were recorded. */
  uptimePercent: number | null;
  /** Each bucket's uptime; null where nothing was recorded (the VPN check off, or the service down). */
  points: Array<{ at: number; uptimePercent: number | null }>;
}

export interface ProviderSearchCounts {
  searches: number;
  succeeded: number;
  failed: number;
}

/**
 * Searches by provider: those that reached it, and of them the ones that answered and failed.
 * `providers` lists every provider with a search in the period, busiest first.
 */
export interface ProviderSearchChartDto extends ChartRange {
  providers: Array<ProviderSearchCounts & { id: string; name: string }>;
  /** Each bucket's counts by provider id; a provider without searches in it is left out. */
  points: Array<{ at: number; providers: Record<string, ProviderSearchCounts> }>;
}

/** One source's transfer: bytes per second, and the peers it was connected to (averages). */
export interface SourceTransferPointDto {
  at: number;
  torrentDownload: number;
  httpDownload: number;
  upload: number;
  seeders: number;
  leechers: number;
}

export interface SourceTransferChartDto extends ChartRange {
  sourceId: number;
  points: SourceTransferPointDto[];
}
