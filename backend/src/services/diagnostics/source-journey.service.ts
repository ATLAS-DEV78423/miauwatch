import type { SourceJourney, SourceJourneyEvent } from '@entities/source-journey.entity';
import type {
  Percentiles,
  SourceJourneyDetailDto,
  SourceJourneyEventDto,
  SourceJourneyStatsDto,
  SourceJourneySummaryDto,
} from '@mytypes/diagnostics.types';
import type {
  SourceJourneyFilter,
  SourceJourneyRepository,
  SourceJourneyStats,
} from '@repositories/source-journey.repository';
import type { UserRepository } from '@repositories/user.repository';

import { providerContribution } from './provider-contribution';

const elapsed = (from: Date, to: Date | null) => (to ? to.getTime() - from.getTime() : null);

function percentiles(values: number[]): Percentiles {
  if (!values.length) return { count: 0, p50: null, p90: null };
  const sorted = [...values].sort((left, right) => left - right);
  const at = (fraction: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
  return { count: sorted.length, p50: at(0.5), p90: at(0.9) };
}

function parseData(data: string | null): Record<string, unknown> | null {
  if (!data) return null;
  try {
    return JSON.parse(data) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Reads recorded source journeys for the administrators' diagnostics. */
export class SourceJourneyService {
  constructor(
    private readonly journeys: Pick<
      SourceJourneyRepository,
      'find' | 'forPlayable' | 'list' | 'reasonCounts' | 'statsSince'
    >,
    private readonly users: Pick<UserRepository, 'findById'>,
    /** The COLLECT_DIAGNOSTICS setting, reported with the summary. */
    private readonly collecting: () => boolean = () => true
  ) {}

  async list(
    filter: SourceJourneyFilter,
    limit: number
  ): Promise<{ journeys: SourceJourneySummaryDto[]; nextBefore: string | null }> {
    const rows = await this.journeys.list(filter, limit);
    const names = await this.userNames(rows);
    return {
      journeys: rows.map(row => this.summary(row, names)),
      nextBefore: rows.length === limit ? rows[rows.length - 1]!.startedAt.toISOString() : null,
    };
  }

  async get(id: string): Promise<SourceJourneyDetailDto | null> {
    const found = await this.journeys.find(id);
    if (!found) return null;
    const { journey, events } = found;
    // The viewer's other journeys of the title, and the watchlist downloads anyone's play shares.
    const related = (await this.journeys.forPlayable(journey.playable, 21)).filter(
      row =>
        row.id !== journey.id &&
        (row.userId === journey.userId || row.kind === 'watchlist' || journey.kind === 'watchlist')
    );
    const names = await this.userNames([journey, ...related]);
    return {
      journey: this.summary(journey, names),
      events: events.map(event => this.event(journey, event)),
      related: related.slice(0, 20).map(row => this.summary(row, names)),
    };
  }

  async stats(since: Date): Promise<SourceJourneyStatsDto> {
    const [rows, reasons] = await Promise.all([
      this.journeys.statsSince(since),
      this.journeys.reasonCounts(since),
    ]);
    const plays = rows.filter(row => row.kind === 'play');
    const byStatus: Record<string, number> = {};
    const activated: Record<string, number> = {};
    const preparation: SourceJourneyStatsDto['preparation'] = { hit: 0, miss: 0, none: 0 };
    const preparations = new Map<string, SourceJourneyStatsDto['preparations'][number]>();
    for (const row of rows) {
      if (row.kind === 'play') continue;
      const key = `${row.kind}|${row.status}`;
      const entry = preparations.get(key) ?? { kind: row.kind, status: row.status, count: 0 };
      entry.count += 1;
      preparations.set(key, entry);
    }
    for (const row of plays) {
      if (row.preparation) preparation[row.preparation] += 1;
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
      const bucket = row.sourcesActivated >= 3 ? '3+' : String(row.sourcesActivated);
      activated[bucket] = (activated[bucket] ?? 0) + 1;
    }
    const times = (pick: (row: SourceJourneyStats) => Date | null) =>
      percentiles(
        plays.flatMap(row => {
          const value = elapsed(row.startedAt, pick(row));
          return value === null ? [] : [value];
        })
      );
    return {
      collecting: this.collecting(),
      since: since.toISOString(),
      journeys: plays.length,
      byStatus,
      proven: plays.filter(row => row.provenAt).length,
      optimal: plays.filter(row => row.provenAt && row.sourcesActivated === 1 && row.sessions === 1)
        .length,
      sourcesActivated: activated,
      toSessionMs: times(row => row.sessionAt),
      toStreamMs: times(row => row.streamOpenedAt),
      toFirstByteMs: times(row => row.firstByteAt),
      preparation,
      preparations: [...preparations.values()].sort(
        (left, right) => left.kind.localeCompare(right.kind) || right.count - left.count
      ),
      providers: providerContribution(rows, percentiles),
      reasons: reasons.sort((left, right) => right.count - left.count),
    };
  }

  private summary(row: SourceJourney, names: Map<string, string | null>): SourceJourneySummaryDto {
    return {
      id: row.id,
      kind: row.kind,
      playable: row.playable,
      label: row.label,
      userId: row.userId,
      userName: row.userId ? (names.get(row.userId) ?? null) : null,
      status: row.status,
      outcomeReason: row.outcomeReason,
      startedAt: row.startedAt.toISOString(),
      endedAt: row.endedAt?.toISOString() ?? null,
      toSessionMs: elapsed(row.startedAt, row.sessionAt),
      toStreamMs: elapsed(row.startedAt, row.streamOpenedAt),
      toFirstByteMs: elapsed(row.startedAt, row.firstByteAt),
      toProvenMs: elapsed(row.startedAt, row.provenAt),
      sessions: row.sessions,
      sourcesActivated: row.sourcesActivated,
      finalSourceId: row.finalSourceId,
      preparedById: row.preparedById,
      preparation: row.preparation,
      traceId: row.traceId,
    };
  }

  private event(journey: SourceJourney, event: SourceJourneyEvent): SourceJourneyEventDto {
    return {
      seq: event.seq,
      type: event.type,
      status: event.status,
      reason: event.reason,
      sourceId: event.sourceId,
      atMs: event.startedAt.getTime() - journey.startedAt.getTime(),
      durationMs: event.endedAt ? event.endedAt.getTime() - event.startedAt.getTime() : null,
      data: parseData(event.data),
    };
  }

  private async userNames(rows: SourceJourney[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(rows.flatMap(row => (row.userId ? [row.userId] : [])))];
    const users = await Promise.all(ids.map(id => this.users.findById(id).catch(() => null)));
    return new Map(ids.map((id, index) => [id, users[index]?.displayName ?? null]));
  }
}
