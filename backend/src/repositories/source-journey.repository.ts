import type { Repository } from 'typeorm';
import { Between, LessThan, MoreThanOrEqual } from 'typeorm';

import type { Database } from '@database/database';
import {
  SourceJourney,
  SourceJourneyEvent,
  type SourceJourneyKind,
  type SourceJourneyStatus,
} from '@entities/source-journey.entity';

/** The fields of a preparation that decide whether a play used it. */
export type PreparationCandidate = Pick<
  SourceJourney,
  'finalSourceId' | 'id' | 'kind' | 'startedAt' | 'status'
>;

export interface SourceJourneyFilter {
  kind?: SourceJourneyKind;
  status?: SourceJourneyStatus;
  userId?: string;
  playable?: string;
  /** Only journeys started before this (the previous page's last `startedAt`). */
  before?: Date;
}

/** The columns aggregates read: none of them encrypted, so no row is decrypted. */
export type SourceJourneyStats = Pick<
  SourceJourney,
  | 'finalSourceId'
  | 'firstByteAt'
  | 'id'
  | 'kind'
  | 'outcomeReason'
  | 'preparation'
  | 'provenAt'
  | 'providerFacts'
  | 'sessionAt'
  | 'sessions'
  | 'sourcesActivated'
  | 'startedAt'
  | 'status'
  | 'streamOpenedAt'
>;

export class SourceJourneyRepository {
  private readonly journeys: Repository<SourceJourney>;
  private readonly events: Repository<SourceJourneyEvent>;

  constructor(private readonly database: Database) {
    this.journeys = database.getRepository(SourceJourney);
    this.events = database.getRepository(SourceJourneyEvent);
  }

  /**
   * Write journeys and their events as they are now, in one transaction. It goes through the
   * database's write lane: TypeORM's SQLite driver shares one connection, so a transaction started
   * beside another nests in it as a savepoint, and either one ending can leave the other's BEGIN
   * open, with every later write on the connection inside it, never committed.
   */
  async save(journeys: SourceJourney[], events: SourceJourneyEvent[]): Promise<void> {
    if (!journeys.length && !events.length) return;
    await this.database.transaction(async manager => {
      // One row per statement: TypeORM's multi-row upsert on SQLite can pair one row's key with
      // another row's values. A flush writes a few rows, in one transaction.
      for (const journey of journeys) await manager.upsert(SourceJourney, journey, ['id']);
      for (const event of events)
        await manager.upsert(SourceJourneyEvent, event, ['journeyId', 'seq']);
    });
  }

  async list(filter: SourceJourneyFilter, limit: number): Promise<SourceJourney[]> {
    return this.journeys.find({
      where: {
        ...(filter.kind ? { kind: filter.kind } : {}),
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.userId ? { userId: filter.userId } : {}),
        ...(filter.playable ? { playable: filter.playable } : {}),
        ...(filter.before ? { startedAt: LessThan(filter.before) } : {}),
      },
      order: { startedAt: 'DESC' },
      take: limit,
    });
  }

  async find(id: string): Promise<{ journey: SourceJourney; events: SourceJourneyEvent[] } | null> {
    const journey = await this.journeys.findOne({ where: { id } });
    if (!journey) return null;
    const events = await this.events.find({ where: { journeyId: id }, order: { seq: 'ASC' } });
    return { journey, events };
  }

  /** Other journeys of the same title, newest first: what came before and after this one. */
  async forPlayable(playable: string, limit: number): Promise<SourceJourney[]> {
    return this.list({ playable }, limit);
  }

  async statsSince(since: Date): Promise<SourceJourneyStats[]> {
    return this.journeys.find({
      select: {
        id: true,
        kind: true,
        status: true,
        outcomeReason: true,
        startedAt: true,
        sessionAt: true,
        streamOpenedAt: true,
        firstByteAt: true,
        provenAt: true,
        providerFacts: true,
        sessions: true,
        sourcesActivated: true,
        finalSourceId: true,
        preparation: true,
      },
      where: { startedAt: MoreThanOrEqual(since) },
    });
  }

  /**
   * The latest preparation of each kind for a title started within its window before `before`:
   * the viewer's own preload and next-episode prefetch, and anyone's watchlist download.
   */
  async latestPreparations(
    playable: string,
    userId: string,
    before: Date,
    windows: Record<Exclude<SourceJourneyKind, 'play'>, number>
  ): Promise<PreparationCandidate[]> {
    const found = await Promise.all(
      (Object.keys(windows) as Array<keyof typeof windows>).map(kind =>
        this.journeys.findOne({
          select: { id: true, kind: true, status: true, startedAt: true, finalSourceId: true },
          where: {
            kind,
            playable,
            ...(kind === 'watchlist' ? {} : { userId }),
            startedAt: Between(new Date(before.getTime() - windows[kind]), before),
          },
          order: { startedAt: 'DESC' },
        })
      )
    );
    return found.filter(row => row !== null);
  }

  /** How often each step type ended for each reason, for journeys started since. */
  async reasonCounts(since: Date): Promise<Array<{ type: string; reason: string; count: number }>> {
    const rows: Array<{ type: string; reason: string; count: number | string }> = await this.events
      .createQueryBuilder('event')
      .innerJoin(SourceJourney, 'journey', 'journey.id = event.journeyId')
      .select('event.type', 'type')
      .addSelect('event.reason', 'reason')
      .addSelect('COUNT(*)', 'count')
      .where('journey.startedAt >= :since', { since })
      .andWhere('event.reason IS NOT NULL')
      .groupBy('event.type')
      .addGroupBy('event.reason')
      .getRawMany();
    return rows.map(row => ({ type: row.type, reason: row.reason, count: Number(row.count) }));
  }

  /** Delete journeys started before `cutoff`, with their events. Returns the journeys deleted. */
  async deleteStartedBefore(cutoff: Date): Promise<number> {
    // Query-builder writes skip the repository's write lane: both run in one lane transaction
    return this.database.transaction(async manager => {
      const stale = manager
        .createQueryBuilder(SourceJourney, 'journey')
        .select('journey.id')
        .where('journey.startedAt < :cutoff', { cutoff });
      await manager
        .createQueryBuilder()
        .delete()
        .from(SourceJourneyEvent)
        .where(`journeyId IN (${stale.getQuery()})`)
        .setParameters(stale.getParameters())
        .execute();
      const result = await manager
        .createQueryBuilder()
        .delete()
        .from(SourceJourney)
        .where('startedAt < :cutoff', { cutoff })
        .execute();
      return result.affected ?? 0;
    });
  }
}
