import { Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, type Relation } from 'typeorm';

import { ContentSource } from './content-source.entity';

/**
 * A provider that returned a source. The same release is often listed by several (Nyaa and
 * Torrentio), and `content_source.source` names only one: each is credited here, so the
 * languages a provider brings can be counted.
 */
@Entity()
@Index(['providerId'])
export class SourceProvider {
  @PrimaryColumn()
  sourceId: number;

  @PrimaryColumn({ type: 'varchar', length: 100 })
  providerId: string;

  @ManyToOne(() => ContentSource, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'sourceId' })
  source: Relation<ContentSource>;
}
