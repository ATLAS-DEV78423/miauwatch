import type { ConfigEntryView } from '@miauwatch/backend';
import { type MessageKey, t } from '@shared/i18n';

/** The configuration group that holds media-load's storage settings. */
export const STORAGE_SETTINGS_GROUP = 'MEDIA_LOAD';
/** The backend's source settings, which decide how many torrent files the database keeps. */
export const SOURCE_SETTINGS_GROUP = 'SOURCE';

/** How many torrent files a title keeps, by how likely it is to be watched. */
const SOURCE_FILES_KEYS = [
  'SOURCE_FILES_ENGAGED',
  'SOURCE_FILES_NOT_STARTED',
  'SOURCE_FILES_UNLIKELY',
] as const;
type SourceFilesKey = (typeof SOURCE_FILES_KEYS)[number];
const isSourceFilesKey = (key: string): key is SourceFilesKey =>
  (SOURCE_FILES_KEYS as readonly string[]).includes(key);

/** Shown first: what decides how much Miauwatch keeps and for how long. */
export const MAIN_STORAGE_KEYS = [
  'STORAGE_THRESHOLD',
  'STORAGE_PLAYBACK_RESERVE',
  'CONTENT_SEED_DURATION_SECONDS',
  'DUPLICATE_DOWNLOAD_GRACE',
  'DOWNLOAD_ABANDONED_AFTER',
  'WATCH_ONCE_ABANDONED_HOURS',
  ...SOURCE_FILES_KEYS,
] as const;
/** Behind Advanced: where the files go and how they're written. */
export const ADVANCED_STORAGE_KEYS = [
  'DOWNLOAD_PATH',
  'DOWNLOAD_PATH_EXCLUSIVE',
  'STORAGE_PAD_FILE_SIZES',
] as const;
/** Each setting's configuration group: the page saves every group it changed. */
const STORAGE_KEY_GROUPS: Record<string, string> = {
  STORAGE_THRESHOLD: STORAGE_SETTINGS_GROUP,
  STORAGE_PLAYBACK_RESERVE: STORAGE_SETTINGS_GROUP,
  CONTENT_SEED_DURATION_SECONDS: STORAGE_SETTINGS_GROUP,
  DUPLICATE_DOWNLOAD_GRACE: SOURCE_SETTINGS_GROUP,
  DOWNLOAD_ABANDONED_AFTER: SOURCE_SETTINGS_GROUP,
  WATCH_ONCE_ABANDONED_HOURS: SOURCE_SETTINGS_GROUP,
  SOURCE_FILES_ENGAGED: SOURCE_SETTINGS_GROUP,
  SOURCE_FILES_NOT_STARTED: SOURCE_SETTINGS_GROUP,
  SOURCE_FILES_UNLIKELY: SOURCE_SETTINGS_GROUP,
  DOWNLOAD_PATH: STORAGE_SETTINGS_GROUP,
  DOWNLOAD_PATH_EXCLUSIVE: STORAGE_SETTINGS_GROUP,
  STORAGE_PAD_FILE_SIZES: STORAGE_SETTINGS_GROUP,
};
/** The groups the page saves, in the order it saves them. */
export const STORAGE_SETTINGS_GROUPS = [STORAGE_SETTINGS_GROUP, SOURCE_SETTINGS_GROUP] as const;

const SIZE_UNITS = ['MB', 'GB', 'TB'];
const TIME_UNITS = ['s', 'm', 'h', 'd'];
const SECONDS_PER: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 };

/** Labels for people; the Configuration page keeps the keys' own names. */
const LABELS: Record<string, MessageKey> = {
  STORAGE_THRESHOLD: 'storage.field.STORAGE_THRESHOLD',
  STORAGE_PLAYBACK_RESERVE: 'storage.field.STORAGE_PLAYBACK_RESERVE',
  CONTENT_SEED_DURATION_SECONDS: 'storage.field.CONTENT_SEED_DURATION_SECONDS',
  DOWNLOAD_PATH: 'storage.field.DOWNLOAD_PATH',
  DOWNLOAD_PATH_EXCLUSIVE: 'storage.field.DOWNLOAD_PATH_EXCLUSIVE',
  STORAGE_PAD_FILE_SIZES: 'storage.field.STORAGE_PAD_FILE_SIZES',
  DUPLICATE_DOWNLOAD_GRACE: 'storage.field.DUPLICATE_DOWNLOAD_GRACE',
  DOWNLOAD_ABANDONED_AFTER: 'storage.field.DOWNLOAD_ABANDONED_AFTER',
  WATCH_ONCE_ABANDONED_HOURS: 'storage.field.WATCH_ONCE_ABANDONED_HOURS',
  SOURCE_FILES_ENGAGED: 'storage.field.SOURCE_FILES_ENGAGED',
  SOURCE_FILES_NOT_STARTED: 'storage.field.SOURCE_FILES_NOT_STARTED',
  SOURCE_FILES_UNLIKELY: 'storage.field.SOURCE_FILES_UNLIKELY',
};

/** The storage settings from the full configuration, in the order the page shows them. */
export function storageSettingEntries(entries: ConfigEntryView[]): ConfigEntryView[] {
  const order = [...MAIN_STORAGE_KEYS, ...ADVANCED_STORAGE_KEYS] as readonly string[];
  return entries
    .filter(entry => STORAGE_KEY_GROUPS[entry.key] === entry.serviceGroup)
    .sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
}

/**
 * The entry as the Storage page shows it. Media-load publishes its sizes as text and the seeding
 * time in seconds, so they get the size and duration controls here; `toFieldValue` and
 * `fromFieldValue` convert between what is stored and what those controls edit.
 */
export function storageFieldEntry(entry: ConfigEntryView): ConfigEntryView {
  const key = LABELS[entry.key];
  const label = key ? t(key) : entry.label;
  if (entry.key === 'STORAGE_THRESHOLD' || entry.key === 'STORAGE_PLAYBACK_RESERVE') {
    return { ...entry, label, inputType: 'size', sizeUnits: SIZE_UNITS };
  }
  if (entry.key === 'CONTENT_SEED_DURATION_SECONDS') {
    return {
      ...entry,
      label,
      // The stored description counts in seconds; this control picks its own unit
      description: t('storage.seedDescription'),
      inputType: 'time',
      timeUnits: TIME_UNITS,
    };
  }
  if (entry.key === 'DUPLICATE_DOWNLOAD_GRACE') {
    return { ...entry, label, description: t('storage.duplicateGraceDescription') };
  }
  if (entry.key === 'DOWNLOAD_ABANDONED_AFTER') {
    return { ...entry, label, description: t('storage.abandonedDescription') };
  }
  if (entry.key === 'WATCH_ONCE_ABANDONED_HOURS') {
    return { ...entry, label, description: t('storage.watchOnceAbandonedDescription') };
  }
  if (isSourceFilesKey(entry.key)) {
    return { ...entry, label, description: t(`storage.sourceFilesDescription.${entry.key}`) };
  }
  return { ...entry, label };
}

/** A stored value as its control edits it: seconds become `1h`, sizes are normalised. */
export function toFieldValue(key: string, stored: string): string {
  const value = stored.trim();
  if (key === 'CONTENT_SEED_DURATION_SECONDS') {
    if (!/^\d+$/.test(value)) return value;
    const seconds = Number(value);
    // The largest unit it's a whole number of; seconds always are
    const unit = [...TIME_UNITS].reverse().find(option => seconds % SECONDS_PER[option]! === 0)!;
    return `${seconds / SECONDS_PER[unit]!}${unit}`;
  }
  if (key === 'STORAGE_THRESHOLD' || key === 'STORAGE_PLAYBACK_RESERVE') {
    return value.replace(/\s+/g, '').toUpperCase();
  }
  return stored;
}

/** What a control edited, in the form media-load stores: `1h` becomes `3600`. */
export function fromFieldValue(key: string, edited: string): string {
  if (key === 'CONTENT_SEED_DURATION_SECONDS') {
    const match = /^(\d+)([smhd])$/.exec(edited.trim());
    return match ? String(Number(match[1]) * SECONDS_PER[match[2]!]!) : edited;
  }
  return edited;
}

const BYTES_PER: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

/** A size such as `50GB` in bytes, in binary units as media-load reads it; null if it isn't one. */
export function parseSize(value: string | undefined): number | null {
  const match = /^(\d+)\s*(B|KB|MB|GB|TB)$/i.exec(value?.trim() ?? '');
  return match ? Number(match[1]) * BYTES_PER[match[2]!.toUpperCase()]! : null;
}

/** "1 hour", "30 minutes", "2 days": the seeding time in words, from seconds. */
export function describeDuration(stored: string | undefined): string | null {
  if (!stored || !/^\d+$/.test(stored.trim())) return null;
  const seconds = Number(stored);
  if (seconds === 0) return null;
  const [unit, name] =
    seconds % 86_400 === 0
      ? ([86_400, 'day'] as const)
      : seconds % 3600 === 0
        ? ([3600, 'hour'] as const)
        : seconds % 60 === 0
          ? ([60, 'minute'] as const)
          : ([1, 'second'] as const);
  return t(`storage.duration.${name}`, { count: seconds / unit });
}
