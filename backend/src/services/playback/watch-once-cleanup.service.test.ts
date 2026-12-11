import type { StorageRemovalResult } from '@miauwatch/service-contracts';

import type { PlaybackGrant } from '@entities/playback-grant.entity';
import type { Progress } from '@entities/progress.entity';

import { WatchOnceCleanupService } from './watch-once-cleanup.service';

const now = new Date('2026-11-29T00:00:00.000Z');
const finished = new Date(now.getTime() - 60_000);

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
  completedAt: null,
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
  /** Media-load's answer to a removal the decision allowed. */
  const remove = jest.fn(
    async (): Promise<StorageRemovalResult> => ({ status: 'removed', bytes: 5 })
  );
  const watchOnce = {
    // The real release decides before each removal attempt; one attempt is enough here.
    release: jest.fn(async (_sourceId: number, decide?: () => Promise<boolean>) =>
      decide && !(await decide()) ? { status: 'held' as const } : remove()
    ),
    hasSiblingVideoFiles: jest.fn(async (): Promise<boolean> => false),
    isStored: jest.fn(async (): Promise<boolean> => true),
    retryReleases: jest.fn(async () => undefined),
  };
  const service = new WatchOnceCleanupService({
    grants: grantRepository,
    progress: progressRepository,
    watchOnce,
    abandonedHours,
    now: () => now,
  });
  return { service, grantRepository, progressRepository, watchOnce, remove };
};

describe('WatchOnceCleanupService', () => {
  it('releases and clears a source once its completed grant is the only one', async () => {
    const { service, grantRepository, remove } = setup({
      grants: [grant(1, { completedAt: finished })],
    });

    await service.cleanup();

    expect(remove).toHaveBeenCalled();
    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1]);
  });

  it('retries failed watched-claim releases before reclaiming', async () => {
    const { service, watchOnce } = setup({ grants: [grant(1, { completedAt: finished })] });

    await service.cleanup();

    expect(watchOnce.retryReleases).toHaveBeenCalled();
    expect(watchOnce.retryReleases.mock.invocationCallOrder[0]).toBeLessThan(
      watchOnce.release.mock.invocationCallOrder[0]
    );
  });

  it('releases once the other grants have expired, and clears them too', async () => {
    const { service, grantRepository, remove } = setup({
      grants: [
        grant(1, { completedAt: finished }),
        grant(2, { userId: 'user-2', expiresAt: new Date(now.getTime() - 1) }),
      ],
    });

    await service.cleanup();

    expect(remove).toHaveBeenCalled();
    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1, 2]);
  });

  it('waits while a viewer without watch-once holds the same source', async () => {
    const { service, grantRepository, remove } = setup({
      grants: [
        grant(1, { completedAt: finished }),
        grant(2, { userId: 'user-2', watchOnce: false }),
      ],
    });

    await service.cleanup();

    expect(remove).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it("waits for the same viewer's other session, whatever its progress says", async () => {
    // Progress is per title: the completion of one tab says nothing about the other.
    const { service, remove } = setup({
      grants: [grant(1, { completedAt: finished }), grant(2)],
      progressByKey: { 'm:123': progress('completed', now) },
    });

    await service.cleanup();

    expect(remove).not.toHaveBeenCalled();
  });

  it('is not marked pending by completed progress alone', async () => {
    // A live grant on a title whose progress says completed is a holder, not a marker; and an
    // expired one is no marker either until abandoned.
    const { service, remove } = setup({
      grants: [grant(1, { expiresAt: new Date(now.getTime() - 1) })],
      progressByKey: { 'm:123': progress('completed', now) },
    });

    await service.cleanup();

    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps every grant when the decision holds the source', async () => {
    const { service, grantRepository, watchOnce } = setup({
      grants: [grant(1, { completedAt: finished })],
    });
    watchOnce.release.mockResolvedValueOnce({ status: 'held' });

    await expect(service.reclaimSource(42)).resolves.toEqual({ status: 'held' });

    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('deletes only the grants it decided on, not one created after the decision', async () => {
    const decided = grant(1, { completedAt: finished });
    const { service, grantRepository, watchOnce } = setup({ grants: [decided] });
    watchOnce.release.mockImplementationOnce(async (_sourceId, decide) => {
      await decide!();
      // A session admitted after the decision: media-load removed the old storage first, and
      // the new admission created it again under the newcomer.
      grantRepository.findAllForSource.mockResolvedValue([decided, grant(2, { userId: 'u2' })]);
      return { status: 'removed', bytes: 5 };
    });

    await service.reclaimSource(42);

    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1]);
  });

  it('decides again on every attempt and uses the latest decision', async () => {
    const decided = grant(1, { completedAt: finished });
    const { service, grantRepository, watchOnce } = setup({ grants: [decided] });
    const newcomer = grant(2, { userId: 'user-2' });
    watchOnce.release.mockImplementationOnce(async (_sourceId, decide) => {
      expect(await decide!()).toBe(true);
      // The first attempt met active playback; meanwhile someone started watching.
      grantRepository.findAllForSource.mockResolvedValue([decided, newcomer]);
      expect(await decide!()).toBe(false);
      return { status: 'held' };
    });

    await service.reclaimSource(42);

    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('releases a source abandoned past the configured hours', async () => {
    const old = new Date(now.getTime() - 49 * 3_600_000);
    const { service, grantRepository, remove } = setup({
      grants: [grant(1, { createdAt: old, expiresAt: new Date(now.getTime() - 48 * 3_600_000) })],
      progressByKey: { 'm:123': progress('paused', old) },
    });

    await service.cleanup();

    expect(remove).toHaveBeenCalled();
    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1]);
  });

  it('keeps a source with recent progress even when its grant is old', async () => {
    const old = new Date(now.getTime() - 49 * 3_600_000);
    const { service, grantRepository, remove } = setup({
      grants: [grant(1, { createdAt: old, expiresAt: new Date(now.getTime() - 48 * 3_600_000) })],
      progressByKey: { 'm:123': progress('paused', now) },
    });

    await service.cleanup();

    expect(remove).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('never deletes a combined season-pack source', async () => {
    const old = new Date(now.getTime() - 49 * 3_600_000);
    const { service, grantRepository, remove } = setup({
      grants: [grant(1, { createdAt: old, matchKind: 'combined', completedAt: finished })],
      progressByKey: { 'm:123': progress('paused', old) },
    });

    await service.cleanup();

    expect(remove).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('keeps a source that still has sibling video files', async () => {
    const { service, grantRepository, watchOnce, remove } = setup({
      grants: [grant(1, { completedAt: finished })],
    });
    watchOnce.hasSiblingVideoFiles.mockResolvedValueOnce(true);

    await service.cleanup();

    expect(remove).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
  });

  it('clears the grants of a source no longer stored without asking for its files', async () => {
    const { service, grantRepository, watchOnce, remove } = setup({
      grants: [grant(1, { completedAt: finished })],
    });
    watchOnce.isStored.mockResolvedValueOnce(false);
    remove.mockResolvedValueOnce({ status: 'not_found' });

    await service.cleanup();

    // Asking for the files would store the source again to fetch its metadata.
    expect(watchOnce.hasSiblingVideoFiles).not.toHaveBeenCalled();
    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1]);
  });

  it('clears the grants when storage is already gone', async () => {
    const { service, grantRepository, remove } = setup({
      grants: [grant(1, { completedAt: finished })],
    });
    remove.mockResolvedValueOnce({ status: 'not_found' });

    await service.cleanup();

    expect(grantRepository.deleteByIds).toHaveBeenCalledWith([1]);
  });

  it.each(['active_playback', 'claimed'] as const)(
    'keeps the grants so a later sweep retries when removal answers %s',
    async status => {
      const { service, grantRepository, remove } = setup({
        grants: [grant(1, { completedAt: finished })],
      });
      remove.mockResolvedValueOnce({ status });

      await service.cleanup();

      expect(grantRepository.deleteByIds).not.toHaveBeenCalled();
    }
  );
});
