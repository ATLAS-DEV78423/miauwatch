import { Language, Quality, Source, VideoCodec } from '@miauwatch/source-metadata-extractor';
import {
  Column,
  CreateDateColumn,
  Entity,
  OneToMany,
  OneToOne,
  PrimaryGeneratedColumn,
  type Relation,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

import type { EncryptionService } from '@services/encryption/encryption.service';
import { encryptedText } from '@utils/encrypted-column.util';
import { normalizeInfoHash } from '@utils/transformers.util';

import type { EpisodeSource } from './episode-source.entity';
import type { MovieSource } from './movie-source.entity';

export type SourceQuality = Quality | '3D';
export const QUALITIES: SourceQuality[] = [
  Quality.SD,
  Quality.HD,
  Quality.FHD,
  Quality['2K'],
  Quality['4K'],
  Quality['8K'],
  '3D',
];

const VIDEO_CODECS: VideoCodec[] = [
  VideoCodec.VC1,
  VideoCodec.MPEG2,
  VideoCodec.MPEG4,
  VideoCodec.XVID,
  VideoCodec.VP8,
  VideoCodec.VP9,
  VideoCodec.X264,
  VideoCodec.X265,
  VideoCodec.AV1,
  VideoCodec.X264_10BIT,
  VideoCodec.X265_10BIT,
  VideoCodec.AV1_10BIT,
];

const LANGUAGES: ReadonlySet<string> = new Set(Object.values(Language));

const SOURCE_TYPES: Source[] = [
  Source.WEB,
  Source.BLURAY,
  Source.HDTV,
  Source.DVD,
  Source.TS,
  Source.CAM,
  Source.DCP,
];

/** How a source's bytes are fetched. */
export type SourceTransport = 'http' | 'torrent';

/**
 * Where content can be fetched from, as reported by a content provider. A torrent is identified
 * by its (lowercase) info hash. An http source is one file at a link the sources service
 * resolves from `url` (a sealed reference, never the link itself, which expires); its `hash` is
 * a key the sources service derives from the provider, file name and size.
 * Movies and episodes reference it through MovieSource and EpisodeSource.
 */
@Entity('content_source')
@Unique(['hash'])
export class ContentSource {
  static encryptionService: EncryptionService;

  @PrimaryGeneratedColumn()
  id: number;

  @OneToMany('MovieSource', 'source')
  movies?: Relation<MovieSource>[];

  @OneToMany('EpisodeSource', 'source')
  episodes?: Relation<EpisodeSource>[];

  @Column({
    length: 92,
    name: 'ih',
    transformer: {
      // Normalize before the deterministic encryption so every write and lookup by hash
      // agrees on one ciphertext, whatever casing the provider used.
      to: (value: string) =>
        ContentSource.encryptionService.encryptString(normalizeInfoHash(value), true),
      from: (value: string) => ContentSource.encryptionService.decryptString(value),
    },
  })
  hash: string;

  @Column({
    name: 'ml',
    transformer: {
      to: (value: string) => ContentSource.encryptionService.encryptString(value),
      from: (value: string) => ContentSource.encryptionService.decryptString(value),
    },
  })
  magnetLink: string;

  @Column({
    nullable: true,
    name: 'u',
    type: 'text',
    transformer: {
      to: (value?: string | null) =>
        value ? ContentSource.encryptionService.encryptString(value) : null,
      from: (value?: string) =>
        value ? ContentSource.encryptionService.decryptString(value) : undefined,
    },
  })
  url?: string | null; // Opaque sources-service reference: a torrent's file, an http source's link

  @Column({ type: 'varchar', default: 'torrent' })
  transport: SourceTransport;

  /** Http sources: the name of the file the source is (a torrent's come from its file list). */
  @Column({
    nullable: true,
    name: 'fn',
    type: 'text',
    transformer: {
      to: (value?: string | null) =>
        value ? ContentSource.encryptionService.encryptString(value) : null,
      from: (value?: string) =>
        value ? ContentSource.encryptionService.decryptString(value) : undefined,
    },
  })
  filename?: string | null;

  // URI link to the source, if available
  @Column({
    type: 'int',
    nullable: true,
    transformer: {
      to: (value: SourceQuality | null) => (value ? QUALITIES.indexOf(value) : undefined),
      from: (value?: number | null) =>
        value !== undefined && value !== null ? QUALITIES[value] : null,
    },
  })
  quality: SourceQuality | null;

  @Column()
  size: number; // Size in bytes

  @Column({
    nullable: true,
    type: 'int',
    transformer: {
      to: (value: VideoCodec | null) => (value ? VIDEO_CODECS.indexOf(value) : undefined),
      from: (value?: number | null) =>
        value !== undefined && value !== null ? VIDEO_CODECS[value] : null,
    },
  })
  videoCodec: VideoCodec | null; // e.g. "x264", "x265", "HVEC"

  /**
   * Languages the release name gives ("FRENCH", "MULTI"), in the order found; null when not
   * known yet. Stored comma-separated.
   */
  @Column({
    type: 'varchar',
    length: 160,
    nullable: true,
    transformer: {
      to: (value?: Language[] | null) =>
        value === undefined ? undefined : value === null ? null : value.join(','),
      from: (value?: string | null) =>
        value === undefined || value === null
          ? null
          : (value.split(',').filter(item => LANGUAGES.has(item)) as Language[]),
    },
  })
  languages: Language[] | null;

  /*
   * Audio and subtitle languages, as JSON arrays of ISO 639-1 codes (`["ja","en"]`; `und` for a
   * track that names none), searchable with json_each. Null while unknown. The estimates come
   * from what is known about the release (its name, title, group), the probed ones from its
   * files' streams: every probed file's languages, merged.
   */

  /** The audio languages the release likely has. */
  @Column({ type: 'simple-json', nullable: true, name: 'audio_lang_estimate' })
  audioLangEstimate?: string[] | null;

  /** The audio languages its probed files have. */
  @Column({ type: 'simple-json', nullable: true, name: 'audio_lang_probed' })
  audioLangProbed?: string[] | null;

  /** The subtitle languages the release likely has. */
  @Column({ type: 'simple-json', nullable: true, name: 'sub_lang_estimate' })
  subLangEstimate?: string[] | null;

  /** The embedded subtitle languages its probed files have (subtitle files beside it aren't). */
  @Column({ type: 'simple-json', nullable: true, name: 'sub_lang_probed' })
  subLangProbed?: string[] | null;

  @Column({ nullable: true })
  broadcasters?: number;

  @Column({ nullable: true })
  watchers?: number;

  @Column()
  source: string; // id of the provider that found it

  @Column({
    type: 'int',
    nullable: true,
    transformer: {
      to: (value: Source | null) => (value ? SOURCE_TYPES.indexOf(value) : undefined),
      from: (value?: number | null) =>
        value !== undefined && value !== null ? SOURCE_TYPES[value] : null,
    },
  })
  sourceType: Source | null; // e.g. "web", "cam", "bluray", "dvd", ...

  @Column({
    type: 'blob',
    nullable: true,
    transformer: {
      to: (value?: Buffer) =>
        value ? ContentSource.encryptionService.encryptBuffer(value) : undefined,
      from: (value?: Buffer) =>
        value ? ContentSource.encryptionService.decryptBuffer(value) : undefined,
    },
  })
  file?: Buffer;

  /**
   * Whether the source's file list holds a playable video: null until the list is known,
   * false for fakes (an `.exe`, an archive, or a small sample beside other payload). Selection
   * never picks a source known to be false.
   */
  @Column({ type: 'boolean', nullable: true })
  hasVideo: boolean | null;

  /**
   * The UTC day (`YYYY-MM-DD`) the backend last saw this source stream for minutes without
   * starving: real content and a live swarm, a ranking boost that fades with time. It says
   * nothing about which clients can decode the file, and is separate from `hasVideo`. Only the
   * day is kept, encrypted, so the database doesn't reveal when a title was watched.
   */
  @Column({
    type: 'text',
    nullable: true,
    name: 'pd',
    transformer: encryptedText({ deterministic: false }),
  })
  lastPlayedOn?: string | null;

  @Column({ type: 'datetime', nullable: true })
  sourceUploadedAt?: Date;

  @Column({
    type: 'int',
    default: 0,
  })
  streamingScore: number;

  @Column({ type: 'datetime', nullable: true })
  lastStatsCheck?: Date;

  @Column({ type: 'datetime', default: () => 'CURRENT_TIMESTAMP' })
  nextStatsCheckAt: Date;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  @OneToOne('Storage', 'contentSource')
  storage?: object;
}
