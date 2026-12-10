import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type SearchCategory = 'anime' | 'movie' | 'tv';

/**
 * A provider the sources service asked for an episode or a movie. With `source_provider`, it
 * tells how many releases in each language a provider brings per episode, counting the episodes
 * it answered with nothing.
 */
@Entity()
@Index(['title'])
@Index(['category', 'searchedAt'])
export class ProviderSearch {
  /** What was searched: `e:<episode id>` or `m:<movie id>`. */
  @PrimaryColumn({ type: 'varchar', length: 32 })
  unit: string;

  @PrimaryColumn({ type: 'varchar', length: 100 })
  providerId: string;

  /** The title it belongs to: `s:<show TMDB id>` or `m:<movie id>`. */
  @Column({ type: 'varchar', length: 32 })
  title: string;

  /** Order within the title (`season * 10000 + episode`); 0 for a movie. */
  @Column({ type: 'integer', default: 0 })
  position: number;

  /** What the sources service searched the title as; null until a search says. */
  @Column({ type: 'varchar', length: 16, nullable: true })
  category: SearchCategory | null;

  @Column({ type: 'datetime' })
  searchedAt: Date;

  /**
   * Asked by a live search, which records what the provider returned for this unit in
   * `unit_source_provider`. Rows filled by the backfill infer it from `source_provider`.
   */
  @Column({ type: 'boolean', default: false })
  attributed: boolean;
}
