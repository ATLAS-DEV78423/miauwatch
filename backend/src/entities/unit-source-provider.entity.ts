import { Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, type Relation } from 'typeorm';

import { ContentSource } from './content-source.entity';

/**
 * A provider that returned a source when asked for one episode or movie. `source_provider` says
 * a provider listed the source at some point; this says for which search, so a season pack
 * found for E2 does not credit its provider for E1, where it may have answered with nothing.
 * Recorded by live searches, which mark their `provider_search` rows `attributed`.
 */
@Entity()
@Index(['sourceId'])
export class UnitSourceProvider {
  /** What was searched: `e:<episode id>` or `m:<movie id>`. */
  @PrimaryColumn({ type: 'varchar', length: 32 })
  unit: string;

  @PrimaryColumn()
  sourceId: number;

  @PrimaryColumn({ type: 'varchar', length: 100 })
  providerId: string;

  @ManyToOne(() => ContentSource, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'sourceId' })
  source: Relation<ContentSource>;
}
