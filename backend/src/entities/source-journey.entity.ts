import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import type {
  ProviderFacts,
  SourceJourneyKind,
  SourceJourneyPreparation,
  SourceJourneyStatus,
} from '@mytypes/diagnostics.types';
import { encryptedText } from '@utils/encrypted-column.util';

export type { SourceJourneyKind, SourceJourneyPreparation, SourceJourneyStatus };

/**
 * One attempt to make a movie or episode play, from Watch until a source proves itself or the
 * viewer gives up, or to get one ready ahead of Watch (`kind` other than `play`): the searches,
 * choices and downloads it took, as `SourceJourneyEvent`s. Kept for
 * investigating slow starts and sources that had to be replaced; deleted after a retention period.
 * What was watched (`playable`, `label`) is encrypted like the rest of the viewing history.
 */
@Entity()
@Index(['startedAt'])
@Index(['status', 'lastActivityAt'])
export class SourceJourney {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ type: 'varchar', length: 16 })
  kind: SourceJourneyKind;

  /** `m:<movie TMDB id>` or `e:<show TMDB id>:<season>:<episode>`. */
  @Column({ type: 'text', name: 'p', transformer: encryptedText({ deterministic: true }) })
  playable: string;

  /** The title as shown to people ("Show S01E02"), once known. */
  @Column({
    type: 'text',
    name: 'l',
    nullable: true,
    transformer: encryptedText({ deterministic: false }),
  })
  label: string | null;

  @Column({ type: 'varchar', length: 36, nullable: true })
  userId: string | null;

  @Column({ type: 'varchar', length: 16 })
  status: SourceJourneyStatus;

  /** Why it ended as it did (`exhausted`, `insufficient_storage`, `not_proven`…). */
  @Column({ type: 'varchar', length: 40, nullable: true })
  outcomeReason: string | null;

  @Column({ type: 'datetime' })
  startedAt: Date;

  @Column({ type: 'datetime' })
  lastActivityAt: Date;

  /** The first session's creation: the server-side wait before the player could ask for bytes. */
  @Column({ type: 'datetime', nullable: true })
  sessionAt: Date | null;

  /** The player first asked for the stream. */
  @Column({ type: 'datetime', nullable: true })
  streamOpenedAt: Date | null;

  /** The source first delivered bytes to the viewer. */
  @Column({ type: 'datetime', nullable: true })
  firstByteAt: Date | null;

  @Column({ type: 'datetime', nullable: true })
  provenAt: Date | null;

  @Column({ type: 'datetime', nullable: true })
  endedAt: Date | null;

  /** Sessions created: more than one means the player was moved to another source. */
  @Column({ type: 'integer', default: 0 })
  sessions: number;

  /** Distinct sources activated (warmed or played). An optimal journey activates one. */
  @Column({ type: 'integer', default: 0 })
  sourcesActivated: number;

  @Column({ type: 'integer', nullable: true })
  finalSourceId: number | null;

  /**
   * For a `play` journey: the preparation (preload, next episode, watchlist) that should have got
   * the title ready, and whether the session used what it prepared (`hit`), something else
   * (`miss`), or nothing had prepared it (`none`).
   */
  @Column({ type: 'varchar', length: 36, nullable: true })
  preparedById: string | null;

  @Column({ type: 'varchar', length: 8, nullable: true })
  preparation: SourceJourneyPreparation | null;

  /** Only provider IDs, counts and timings. No titles, release names or errors. */
  @Column({ type: 'simple-json', nullable: true, select: false })
  providerFacts?: ProviderFacts[] | null;

  /** The OpenTelemetry trace of the request that started it, when tracing is on. */
  @Column({ type: 'varchar', length: 32, nullable: true })
  traceId: string | null;
}

/**
 * One step of a journey: a point (`endedAt` null and no `status` change expected) or a span that
 * ends later. `reason` is a fixed code, so steps can be counted; `data` holds the details.
 */
@Entity()
@Index(['sourceId'])
export class SourceJourneyEvent {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  journeyId: string;

  @PrimaryColumn({ type: 'integer' })
  seq: number;

  @Column({ type: 'varchar', length: 24 })
  type: string;

  @Column({ type: 'varchar', length: 16, nullable: true })
  status: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  reason: string | null;

  @Column({ type: 'integer', nullable: true })
  sourceId: number | null;

  @Column({ type: 'datetime' })
  startedAt: Date;

  @Column({ type: 'datetime', nullable: true })
  endedAt: Date | null;

  @Column({
    type: 'text',
    name: 'd',
    nullable: true,
    transformer: encryptedText({ deterministic: false }),
  })
  data: string | null;
}
