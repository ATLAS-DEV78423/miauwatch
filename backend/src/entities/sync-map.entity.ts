import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  ManyToOne,
  PrimaryGeneratedColumn,
  type Relation,
  UpdateDateColumn,
} from 'typeorm';

import { encryptedText } from '@utils/encrypted-column.util';

import { ContentSource } from './content-source.entity';

export type SyncMapState = 'complete' | 'failed' | 'pending';

/**
 * Where one file's audio is in another's: A is the video to play, B the release with the audio
 * language A lacks. media-load measures it; the result (pieces, confidence, or why the pair was
 * rejected) is kept here, rejections included, so a pair is measured once for every viewer.
 */
@Entity('sync_map')
@Index(['keyHash'], { unique: true })
@Index(['aSourceId'])
@Index(['bSourceId'])
export class SyncMap {
  @PrimaryGeneratedColumn()
  id: number;

  /** SHA-256 of the measurement's key (`syncKey`): the tracks of the two files. */
  @Column({ type: 'varchar', length: 64 })
  keyHash: string;

  @ManyToOne(() => ContentSource, { onDelete: 'CASCADE' })
  aSource: Relation<ContentSource>;

  @Column()
  aSourceId: number;

  @Column({ type: 'text', name: 'ka', transformer: encryptedText({ deterministic: true }) })
  aFilePath: string;

  /** A's track compared, by its position among the file's audio streams. */
  @Column({ type: 'integer' })
  aAudio: number;

  @ManyToOne(() => ContentSource, { onDelete: 'CASCADE' })
  bSource: Relation<ContentSource>;

  @Column()
  bSourceId: number;

  @Column({ type: 'text', name: 'kb', transformer: encryptedText({ deterministic: true }) })
  bFilePath: string;

  /** B's track compared with A's: its original-language track (the bridge), or the dub. */
  @Column({ type: 'integer' })
  bAudio: number;

  /** B's track in `language`, when it isn't the one compared. */
  @Column({ type: 'integer', nullable: true })
  bDub: number | null;

  /** The language B brings (ISO 639-1, as source languages are stored). */
  @Column({ type: 'varchar', length: 8 })
  language: string;

  @Column({ type: 'varchar', length: 16 })
  state: SyncMapState;

  /** Set once complete: 0–1. */
  @Column({ type: 'real', nullable: true })
  confidence: number | null;

  /** Set once complete when the pair was rejected (`SyncRejection`), or `reported` by viewers. */
  @Column({ type: 'varchar', length: 24, nullable: true })
  rejected: string | null;

  /** The measuring code's version, once complete: older maps may be measured again. */
  @Column({ type: 'integer', nullable: true })
  version: number | null;

  /** The measurement (`SyncMeasurement` JSON), once complete. */
  @Column({ type: 'text', nullable: true })
  result: string | null;

  /** Why the last attempt failed. */
  @Column({ type: 'text', nullable: true })
  error: string | null;

  /** Measurements requested, including the pending one. */
  @Column({ type: 'integer', default: 0 })
  attempts: number;

  /** Measured, or being measured, with denser windows: after a viewer reported it out of sync. */
  @Column({ type: 'boolean', default: false })
  dense: boolean;

  /** Times viewers reported the combined track out of sync. */
  @Column({ type: 'integer', default: 0 })
  reports: number;

  @Column({ type: 'datetime' })
  requestedAt: Date;

  @Column({ type: 'datetime', nullable: true })
  measuredAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
