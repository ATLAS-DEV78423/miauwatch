import type { UserRole } from '@entities/user.entity';
import type { MaxVideoQuality } from '@services/playback/source-filters';

import type { AvatarLook } from './avatar.types';
import type { LanguagePreferences, LanguagePreferencesUpdate } from './language-preferences.types';

export type {
  AvatarLook,
  LanguagePreferences,
  LanguagePreferencesUpdate,
  MaxVideoQuality,
  UserRole,
};

/** A user as the API and the services see it; never carries credentials. */
export interface UserDto {
  id: string;
  email: string;
  displayName: string | null;
  role: UserRole;
  avatar: AvatarLook | null;
  /** Changes whenever a new avatar image is saved; null when the profile has no image. */
  avatarVersion: number | null;
  languagePreferences: LanguagePreferences;
  watchOnce: boolean;
  /** Show the playing source's live peers and speeds in the player; off unless turned on. */
  showSourceStats: boolean;
  /** Offer a better picture from another release with this one's audio, synced; on by default. */
  dualSourceOffer: boolean;
  /** The highest picture class sources are chosen within; null for any. */
  maxVideoQuality: MaxVideoQuality | null;
  /** The highest average bitrate sources are chosen within; null keeps the device's own. */
  maxBitrateKbps: number | null;
}
