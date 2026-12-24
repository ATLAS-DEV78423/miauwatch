import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { z } from 'zod';

import type { Database } from '@database/database';
import type { User } from '@entities/user.entity';
import type { AvatarLook } from '@mytypes/avatar.types';
import type { ConfigService } from '@mytypes/configuration';
import {
  type LanguagePreferencesUpdate,
  withDefaultLanguagePreferences,
} from '@mytypes/language-preferences.types';
import type { UserRepository } from '@repositories/user.repository';
import { applyLimits, type SourceLimits } from '@services/playback/source-filters';
import { traced } from '@utils/tracing.util';

/** PNG files start with these eight bytes. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Upper bound for a pre-rendered avatar image. */
export const MAX_AVATAR_IMAGE_BYTES = 1024 * 1024;

export class InvalidAvatarImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAvatarImageError';
  }
}

export class InvalidUserIdError extends Error {
  constructor(userId: string) {
    super(`Not a user id: ${JSON.stringify(userId.slice(0, 64))}`);
    this.name = 'InvalidUserIdError';
  }
}

export function isPng(image: Uint8Array): boolean {
  return (
    image.byteLength > PNG_SIGNATURE.byteLength &&
    PNG_SIGNATURE.equals(Buffer.from(image.subarray(0, PNG_SIGNATURE.byteLength)))
  );
}

/** A user's playback limits, as source choice takes them. */
function limitsOf(user: Pick<User, 'maxBitrateKbps' | 'maxVideoQuality'>): SourceLimits {
  return {
    ...(user.maxVideoQuality ? { maxVideoQuality: user.maxVideoQuality } : {}),
    ...(user.maxBitrateKbps ? { maxBitrateKbps: user.maxBitrateKbps } : {}),
  };
}

/**
 * Owns a profile's name, Plushie look and pre-rendered avatar image.
 *
 * The image is rendered by the client that saved the look (from the same live Plushie the editor
 * shows) so devices that cannot render Plushies live, such as TVs, can show a picture instead.
 */
export class ProfileService {
  private readonly userRepository: UserRepository;
  /** Each viewer's playback limits, so every playback request applies them without a read. */
  private readonly limits = new Map<string, SourceLimits>();

  constructor(
    db: Database,
    private readonly config: ConfigService
  ) {
    this.userRepository = db.getUserRepository();
  }

  private get avatarDirectory(): string {
    return resolve(this.config.getOrThrow('DATA_DIR'), 'avatars');
  }

  /** Only a uuid names a file, so no id can reach outside the avatar directory. */
  private avatarPath(userId: string): string {
    if (!z.uuid().safeParse(userId).success) throw new InvalidUserIdError(userId);
    return resolve(this.avatarDirectory, `${userId}.png`);
  }

  @traced('ProfileService')
  async updateProfile(
    userId: string,
    profile: { avatar?: AvatarLook; displayName?: string }
  ): Promise<User | null> {
    const changes: Partial<User> = {};
    if (profile.displayName !== undefined) changes.displayName = profile.displayName;
    if (profile.avatar !== undefined) {
      changes.avatar = profile.avatar;
      // The saved picture shows the previous look; it counts as missing until one is uploaded.
      changes.avatarRenderedAt = null;
    }
    if (!Object.keys(changes).length) return this.userRepository.findById(userId);
    return this.userRepository.update(userId, changes);
  }

  /**
   * Replace the profile's interface, audio and subtitle languages. An update without
   * `autoSubtitles` (a client from before it) keeps the stored choice.
   */
  @traced('ProfileService')
  async updateLanguagePreferences(
    userId: string,
    update: LanguagePreferencesUpdate
  ): Promise<User | null> {
    const autoSubtitles =
      update.autoSubtitles ??
      withDefaultLanguagePreferences(
        (await this.userRepository.findById(userId))?.languagePreferences
      ).autoSubtitles;
    return this.userRepository.update(userId, {
      languagePreferences: { ...update, autoSubtitles },
    });
  }

  @traced('ProfileService')
  async updateWatchOnce(userId: string, watchOnce: boolean): Promise<User | null> {
    return this.userRepository.update(userId, { watchOnce });
  }

  @traced('ProfileService')
  async updateShowSourceStats(userId: string, showSourceStats: boolean): Promise<User | null> {
    return this.userRepository.update(userId, { showSourceStats });
  }

  @traced('ProfileService')
  async updatePlaybackLimits(
    userId: string,
    limits: { maxVideoQuality?: User['maxVideoQuality']; maxBitrateKbps?: number | null }
  ): Promise<User | null> {
    const updated = await this.userRepository.update(userId, limits);
    if (updated) this.limits.set(userId, limitsOf(updated));
    return updated;
  }

  /** The viewer's playback limits: read once, then kept as they are saved here. */
  async playbackLimits(userId: string): Promise<SourceLimits> {
    const known = this.limits.get(userId);
    if (known) return known;
    const user = await this.userRepository.findById(userId);
    // Saved while this read was under way: what was read may be older
    const saved = this.limits.get(userId);
    if (saved) return saved;
    const limits = user ? limitsOf(user) : {};
    this.limits.set(userId, limits);
    return limits;
  }

  /** The limits `playbackLimits` already read for this viewer, if any. */
  knownPlaybackLimits(userId: string): SourceLimits | undefined {
    return this.limits.get(userId);
  }

  /** `preferences` held to the viewer's playback limits (see `applyLimits`). */
  async withPlaybackLimits<P extends SourceLimits>(userId: string, preferences: P): Promise<P> {
    return applyLimits(preferences, await this.playbackLimits(userId));
  }

  @traced('ProfileService')
  async updateDualSourceOffer(userId: string, dualSourceOffer: boolean): Promise<User | null> {
    return this.userRepository.update(userId, { dualSourceOffer });
  }

  @traced('ProfileService')
  async saveAvatarImage(userId: string, image: Uint8Array): Promise<User | null> {
    if (image.byteLength > MAX_AVATAR_IMAGE_BYTES) {
      throw new InvalidAvatarImageError('Avatar image is too large');
    }
    if (!isPng(image)) {
      throw new InvalidAvatarImageError('Avatar image must be a PNG');
    }
    await mkdir(this.avatarDirectory, { recursive: true });
    const target = this.avatarPath(userId);
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temporary, image);
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
    return this.userRepository.update(userId, { avatarRenderedAt: new Date() });
  }

  /** The pre-rendered avatar image, or null when the profile has none. */
  @traced('ProfileService')
  async getAvatarImage(userId: string): Promise<Buffer | null> {
    try {
      return await readFile(this.avatarPath(userId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
}
