import type { StorageRemovalResult } from '@miauwatch/service-contracts';

import type { PlaybackGrant } from '@entities/playback-grant.entity';
import type { Progress } from '@entities/progress.entity';

import { WatchOnceCleanupService } from './watch-once-cleanup.service';

const now = new Date('2026-11-29T00:00:00.000Z');

const grant = (id: number, overrides: Partial<PlaybackGrant> = {}): PlaybackGrant => ({
  id,
  keyHash: `hash-${id}`,
  userId: 'user-1',
  sourceId: 42,
  playableKind: 'movie',
  playableKey: 'm:123',
  expiresAt: new Date(now.getTime() + 60_000),
  watchOnce: true,
  matchKind: 'single',
  createdAt: now,
  ...overrides,
});

const progress = (state: Progress['state'], updatedAt: Date): Progress =>
  ({ state, updatedAt }) as Progress;

const setup = ({
  grants,
  progressByKey = {},
  abandonedHours = 48,
}: {
  grants: PlaybackGrant[];
  progressByKey?: Record<string, Progress | null>;
  abandonedHours?: number;
}) => {
  const grantRepository = {
    findWatchOnceGrants: jest.fn(async () => grants.filter(item => item.watchOnce)),
    findAllForSource: jest.fn(async (sourceId: number) =>
      grants.filter(item => item.sourceId === sourceId)
    ),
    deleteByIds: jest.fn(async (_ids: number[]) => undefined),
  };
  const progressRepository = {
    findByKey: jest.fn(
      async (userId: string, key: string) =>
        progressByKey[`${userId}:${key}`] ?? progressByKey[key] ?? null
    ),
  };
  const watchOnce = {
    release: jest.fn(async (): Promise<StorageRemovalResult> => ({ status: 'removed', bytes: 5 })),
    hasSiblingVideoFiles: jest.fn(async (): Promise<boolean> => false),
    hasInFlight: jest.fn(() => false),
  };
  const service = new WatchOnceCleanupService({
    grants: grantRepository,
    progress: progressRepository,
    watchOnce,
    abandonedHours,
    now: () => now,
  });
  return { service, grantRepository, progressRepository, watchOnce };
};

describe('WatchOnceCleanupService', () => {
  it('releases and clears a pending source once its marker is the only grant', async () => {
    const mine = grant(1);
    const { service, grantRepository, watchOnce } = setup({
      grants: [mine],
      progressByKey: { 'm:123': progress('completed', now) },
    });

    await service.cleanup();

    expect(watchOnce.release).toHaveBeenCalledWith(42);
    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1]);
  });

  it('waits while a viewer without watch-once holds the same source', async () => {
    const mine = grant(1);
    const other = grant(2, { userId: 'user-2', watchOnce: false });
    const { service, grantRepository, watchOnce } = setup({
      grants: [mine, other],
      progressByKey: {
        'm:123': progress('completed', now),
        'user-2:m:123': progress('playing', now),
      },
    });

    await service.cleanup();

    expect(watchOnce.release).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('waits for a live viewer whose old progress still says completed', async () => {
    const marker = grant(1);
    const rewatch = grant(2, { userId: 'user-2', watchOnce: false, createdAt: now });
    const oldProgress = new Date(now.getTime() - 60 * 60_000);
    const { service, grantRepository, watchOnce } = setup({
      grants: [marker, rewatch],
      progressByKey: {
        'm:123': progress('completed', now),
        'user-2:m:123': progress('completed', oldProgress),
      },
    });

    await service.cleanup();

    expect(watchOnce.release).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('waits for a live watch-once grant created after the last completed progress', async () => {
    const marker = grant(1);
    const rewatch = grant(2, { userId: 'user-2', createdAt: now });
    const oldProgress = new Date(now.getTime() - 60 * 60_000);
    const { service, watchOnce } = setup({
      grants: [marker, rewatch],
      progressByKey: {
        'm:123': progress('completed', now),
        'user-2:m:123': progress('completed', oldProgress),
      },
    });

    await service.cleanup();

    expect(watchOnce.release).not.toHaveBeenCalled();
  });

  it('skips a source whose file is still being claimed and verified', async () => {
    const { service, grantRepository, watchOnce } = setup({
      grants: [grant(1)],
      progressByKey: { 'm:123': progress('completed', now) },
    });
    watchOnce.hasInFlight.mockReturnValueOnce(true);

    await service.cleanup();

    expect(watchOnce.release).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('keeps the grants when a new holder appears while release is running', async () => {
    const mine = grant(1);
    const { service, grantRepository, watchOnce } = setup({
      grants: [mine],
      progressByKey: { 'm:123': progress('completed', now) },
    });
    const newcomer = grant(2, { userId: 'user-2', watchOnce: false });
    grantRepository.findAllForSource
      .mockResolvedValueOnce([mine])
      .mockResolvedValueOnce([mine, newcomer]);

    await service.cleanup();

    expect(watchOnce.release).toHaveBeenCalledWith(42);
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('releases a source abandoned past the configured hours', async () => {
    const old = new Date(now.getTime() - 49 * 3_600_000);
    const { service, grantRepository, watchOnce } = setup({
      grants: [grant(1, { createdAt: old, expiresAt: new Date(now.getTime() - 48 * 3_600_000) })],
      progressByKey: { 'm:123': progress('paused', old) },
    });

    await service.cleanup();

    expect(watchOnce.release).toHaveBeenCalledWith(42);
    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1]);
  });

  it('keeps a source with recent progress even when its grant is old', async () => {
    const old = new Date(now.getTime() - 49 * 3_600_000);
    const { service, grantRepository, watchOnce } = setup({
      grants: [grant(1, { createdAt: old, expiresAt: new Date(now.getTime() - 48 * 3_600_000) })],
      progressByKey: { 'm:123': progress('paused', now) },
    });

    await service.cleanup();

    expect(watchOnce.release).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('never deletes a combined season-pack source', async () => {
    const old = new Date(now.getTime() - 49 * 3_600_000);
    const { service, grantRepository, watchOnce } = setup({
      grants: [grant(1, { createdAt: old, matchKind: 'combined' })],
      progressByKey: { 'm:123': progress('paused', old) },
    });

    await service.cleanup();

    expect(watchOnce.release).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('keeps a source that still has sibling video files', async () => {
    const { service, grantRepository, watchOnce } = setup({
      grants: [grant(1)],
      progressByKey: { 'm:123': progress('completed', now) },
    });
    watchOnce.hasSiblingVideoFiles.mockResolvedValueOnce(true);

    await service.cleanup();

    expect(watchOnce.release).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('clears the grants when storage is already gone', async () => {
    const { service, grantRepository, watchOnce } = setup({
      grants: [grant(1)],
      progressByKey: { 'm:123': progress('completed', now) },
    });
    watchOnce.release.mockResolvedValueOnce({ status: 'not_found' });

    await service.cleanup();

    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1]);
  });

  it('keeps the grants so a later sweep retries when release is blocked', async () => {
    const { service, grantRepository, watchOnce } = setup({
      grants: [grant(1)],
      progressByKey: { 'm:123': progress('completed', now) },
    });
    watchOnce.release.mockResolvedValueOnce({ status: 'active_playback' });

    await service.cleanup();

    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });
});
