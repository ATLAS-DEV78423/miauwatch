import type { ConfigService } from '@mytypes/configuration';
import type { BackgroundJobSchedule } from '@services/background-job/background-job.types';

export function watchOnceSchedules(config: ConfigService): BackgroundJobSchedule[] {
  return [
    {
      job: 'watchOnce.cleanup',
      id: 'watch-once-cleanup',
      intervalSeconds: Number(config.getOrThrow('WATCH_ONCE_CLEANUP_INTERVAL')),
      payload: {},
      priority: 1,
      runOnStart: false,
    },
  ];
}
