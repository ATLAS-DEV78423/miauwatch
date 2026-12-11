import type { ConfigService } from '@mytypes/configuration';
import type { BackgroundJobSchedule } from '@services/background-job/background-job.types';

import { effectiveTransportOf } from './source-transport';

/** Schedules whose work is torrent traffic: not seeded at all in http-only mode. */
const TORRENT_TRAFFIC_JOBS = new Set(['source.metadata', 'source.stats']);

/** Every source schedule, for removal regardless of the current transport setting. */
export function allSourceSchedules(config: ConfigService): BackgroundJobSchedule[] {
  return [
    {
      job: 'source.discover',
      id: 'source-discovery-seed',
      intervalSeconds: Number(config.getOrThrow('MOVIE_SOURCE_SEARCH_INTERVAL')),
      payload: {},
      priority: 5,
      runOnStart: true,
    },
    {
      job: 'source.metadata',
      id: 'source-metadata-seed',
      intervalSeconds: Number(config.getOrThrow('SOURCE_METADATA_SEARCH_INTERVAL')),
      payload: {},
      priority: 5,
      runOnStart: true,
    },
    {
      // New sources move into a title's best ranked and others drop out; the startup migration
      // made the first pass.
      job: 'source.files.prune',
      id: 'source-files-prune',
      intervalSeconds: 6 * 60 * 60,
      payload: {},
      priority: 5,
      runOnStart: false,
    },
    {
      // Extra downloads of a title wait out DUPLICATE_DOWNLOAD_GRACE; an hour late is fine.
      job: 'storage.duplicates.prune',
      id: 'storage-duplicates-prune',
      intervalSeconds: 60 * 60,
      payload: {},
      priority: 5,
      runOnStart: false,
    },
    {
      // Sources stored before their languages were estimated, or while the catalog was down.
      job: 'source.languages',
      id: 'source-languages-seed',
      intervalSeconds: 60 * 60,
      payload: {},
      priority: 5,
      runOnStart: true,
    },
    {
      job: 'availability.check',
      id: 'availability-check-seed',
      intervalSeconds: 6 * 60 * 60,
      payload: {},
      priority: 5,
      runOnStart: false,
    },
    {
      job: 'source.stats',
      id: 'source-stats-seed',
      intervalSeconds: Number(config.getOrThrow('SOURCE_STATS_INTERVAL')),
      payload: {},
      priority: 5,
      runOnStart: true,
    },
  ];
}

/**
 * The source schedules to install: in http-only mode the torrent-traffic seeds (metadata
 * fetches, tracker scrapes) are not scheduled at all. Execution gates in SourceService cover
 * jobs already queued; the coordinator removes persisted schedules this omits.
 */
export function sourceSchedules(config: ConfigService): BackgroundJobSchedule[] {
  const all = allSourceSchedules(config);
  if (effectiveTransportOf(config.get?.('SOURCE_ALLOWED_TRANSPORTS')) !== 'http') return all;
  return all.filter(schedule => !TORRENT_TRAFFIC_JOBS.has(schedule.job));
}
