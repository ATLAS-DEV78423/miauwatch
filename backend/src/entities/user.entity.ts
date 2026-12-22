import {
  Column,
  CreateDateColumn,
  Entity,
  OneToMany,
  PrimaryGeneratedColumn,
  type Relation,
  UpdateDateColumn,
} from 'typeorm';

import type { AvatarLook } from '@mytypes/avatar.types';
import type { LanguagePreferences } from '@mytypes/language-preferences.types';
import type { MaxVideoQuality } from '@services/playback/source-filters';

import { RefreshToken } from './refresh-token.entity';

export enum UserRole {
  USER = 'user',
  ADMIN = 'admin',
}

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ unique: true })
  email: string;

  @Column()
  passwordHash: string;

  @Column({
    type: 'varchar',
    enum: UserRole,
    default: UserRole.USER,
  })
  role: UserRole;

  @Column({ default: false })
  isEmailVerified: boolean;

  /** Play a download once, then release its storage when playback completes. */
  @Column({ default: false })
  watchOnce?: boolean;

  /** Show the playing source's live peers and speeds in the player. */
  @Column({ default: false })
  showSourceStats?: boolean;

  /**
   * Offer to play a better picture from another release with this one's audio, synced (dual-source
   * playback); on unless turned off.
   */
  @Column({ default: true })
  dualSourceOffer?: boolean;

  /** The highest picture class sources are chosen within; any when null. */
  @Column({ type: 'varchar', length: 8, nullable: true })
  maxVideoQuality?: MaxVideoQuality | null;

  /** The highest average bitrate sources are chosen within, replacing the device's; null keeps it. */
  @Column({ type: 'integer', nullable: true })
  maxBitrateKbps?: number | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  displayName: string | null;

  /** The profile's Plushie look (see `AvatarLook`); null until the profile is customized. */
  @Column({ type: 'simple-json', nullable: true })
  avatar: AvatarLook | null;

  /** When the pre-rendered avatar image was last saved; null when there is none. */
  @Column({ type: 'datetime', nullable: true })
  avatarRenderedAt: Date | null;

  /** Interface, audio and subtitle languages; null until the profile sets them. */
  @Column({ type: 'simple-json', nullable: true })
  languagePreferences: LanguagePreferences | null;

  @OneToMany(() => RefreshToken, refreshToken => refreshToken.user)
  refreshTokens: Relation<RefreshToken>[];

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
