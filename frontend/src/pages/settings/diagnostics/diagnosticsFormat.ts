import type { SourceJourneyKind, SourceJourneyStatus } from '@miauwatch/backend';
import type { MessageTone } from '@shared/design-system';
import { type MessageKey, t } from '@shared/i18n';

/** A wait as people say it: "850 ms", "4.2 s", "3 min 5 s". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const locale = t('meta.locale');
  if (ms < 1_000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000)
    return `${(ms / 1_000).toLocaleString(locale, { maximumFractionDigits: ms < 10_000 ? 1 : 0 })} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString(t('meta.locale'), { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[unit]}`;
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleString(t('meta.locale'), {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/** A recorded code ("startup_starved") as words. Codes stay untranslated: they name checks. */
export function formatCode(code: string | null | undefined): string {
  return code ? code.replace(/_/g, ' ') : '';
}

export const STATUS_TONE: Record<SourceJourneyStatus, MessageTone | 'neutral'> = {
  running: 'info',
  playing: 'info',
  proven: 'success',
  failed: 'danger',
  abandoned: 'warning',
  ready: 'success',
  skipped: 'neutral',
};

export const STATUSES: readonly SourceJourneyStatus[] = [
  'running',
  'playing',
  'proven',
  'ready',
  'failed',
  'skipped',
  'abandoned',
];

export const KINDS: readonly SourceJourneyKind[] = ['play', 'preload', 'next_episode', 'watchlist'];

const EVENT_TYPES = [
  'activation',
  'admission',
  'delivery',
  'failover',
  'hedge',
  'lookup',
  'playback',
  'prefetch',
  'preparation',
  'proven',
  'recreate',
  'search',
  'selection',
  'session',
  'skip',
  'stream',
] as const;

export function eventLabel(type: string): string {
  return (EVENT_TYPES as readonly string[]).includes(type)
    ? t(`diagnostics.event.${type}` as MessageKey)
    : formatCode(type);
}

/** Steps that went wrong for the viewer: shown in the danger tone. */
export function eventTone(event: { type: string; status: string | null }): MessageTone | 'neutral' {
  if (event.type === 'proven') return 'success';
  if (event.type === 'preparation')
    return event.status === 'hit' ? 'success' : event.status === 'miss' ? 'warning' : 'neutral';
  if (event.type === 'failover' || event.type === 'recreate') return 'danger';
  if (event.type === 'hedge') return 'warning';
  if (event.status === 'failed' || event.status === 'rejected') return 'danger';
  if (event.status === 'switched' || event.status === 'ruled_out') return 'warning';
  return 'neutral';
}
