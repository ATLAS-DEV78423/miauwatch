import type { PlaybackMode, UserRole } from '@entities/user.entity';

import type { AvatarLook } from './avatar.types';
import type { LanguagePreferences, LanguagePreferencesUpdate } from './language-preferences.types';

export type { AvatarLook, LanguagePreferences, LanguagePreferencesUpdate, PlaybackMode, UserRole };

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
  /** Optional: clients from before the setting have no mode and play torrents. */
  playbackMode?: PlaybackMode;
}
