jest.mock('@logger', () => ({ logger: { warn: jest.fn() } }));

import type { Database } from '@database/database';
import type { PlaybackGrant } from '@entities/playback-grant.entity';
import type { Progress } from '@entities/progress.entity';
import type { ProgressUpdateRequest } from '@mytypes/progress.types';
import type { ListClientService } from '@services/list/list-client.service';
import type { EpisodeNumberingService } from '@services/media/episode-numbering.service';
import type { WatchOnceReleaseResult } from '@services/playback/watch-once.service';
import { hashToken } from '@utils/token-hash.util';

import { ProgressService } from './progress.service';

const update: ProgressUpdateRequest = {
  playable: { kind: 'movie', mediaId: 123 },
  positionSeconds: 30,
  durationSeconds: 100,
  state: 'paused',
};

const setupTest = (withClient = true) => {
  const repository = {
    upsert: jest.fn().mockResolvedValue({}),
    findByUser: jest.fn().mockResolvedValue([]),
  };
  const database = { getProgressRepository: () => repository } as unknown as Database;
  const listClient = {
    isReady: jest.fn().mockReturnValue(true),
    syncPlayback: jest.fn().mockResolvedValue(undefined),
    getPlayback: jest.fn().mockResolvedValue([]),
  };
  const service = new ProgressService(
    database,
    withClient ? (listClient as unknown as ListClientService) : undefined
  );
  return { service, repository, listClient };
};

describe('ProgressService', () => {
  it('exports and imports anime episodes in TMDB numbering', async () => {
    const { repository, listClient } = setupTest();
    const shift = (by: number) => async (ref: ProgressUpdateRequest['playable']) =>
      ref.kind === 'episode' ? { ...ref, seasonNumber: ref.seasonNumber + by } : ref;
    const numbering = {
      toProvider: jest.fn(shift(-1)),
      fromProvider: jest.fn(async (ref: ProgressUpdateRequest['playable']) =>
        ref.kind === 'episode' && ref.episodeNumber === 99 ? null : shift(1)(ref)
      ),
    };
    const service = new ProgressService(
      { getProgressRepository: () => repository } as unknown as Database,
      listClient as unknown as ListClientService,
      numbering as unknown as EpisodeNumberingService
    );
    const playable = {
      kind: 'episode' as const,
      showMediaId: 5,
      seasonNumber: 2,
      episodeNumber: 1,
    };
    const entry = { ...update, playable, updatedAt: '2026-10-04T10:00:00.000Z' };

    await service.update('user-1', { ...update, playable });
    expect(repository.upsert).toHaveBeenCalledWith('user-1', { ...update, playable });
    expect(listClient.syncPlayback).toHaveBeenCalledWith('user-1', {
      ...update,
      playable: { ...playable, seasonNumber: 1 },
    });

    listClient.getPlayback.mockResolvedValue([
      { ...entry, playable: { ...playable, seasonNumber: 1 } },
      { ...entry, playable: { ...playable, episodeNumber: 99 } },
    ]);
    await expect(service.findByUser('user-1')).resolves.toEqual([entry]);
  });

  it('saves local progress before exporting for the same user', async () => {
    const { service, repository, listClient } = setupTest();
    listClient.syncPlayback.mockImplementation(async () => {
      expect(repository.upsert).toHaveBeenCalledWith('user-1', update);
    });
    await service.update('user-1', update);
    expect(listClient.syncPlayback).toHaveBeenCalledWith('user-1', update);
  });

  it('retains a successful local save when export fails', async () => {
    const { service, repository, listClient } = setupTest();
    listClient.syncPlayback.mockRejectedValue(new Error('offline'));
    await expect(service.update('user-1', update)).resolves.toBeUndefined();
    expect(repository.upsert).toHaveBeenCalledWith('user-1', update);
  });

  it('tells its listeners of each saved update, whatever one of them does', async () => {
    const { service } = setupTest(false);
    const failing = jest.fn(() => {
      throw new Error('listener bug');
    });
    const heard = jest.fn();
    service.onUpdate(failing);
    const stop = service.onUpdate(heard);

    await expect(service.update('user-1', update)).resolves.toBeUndefined();
    expect(heard).toHaveBeenCalledWith('user-1', update);

    stop();
    await service.update('user-1', update);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('propagates a failed local save without exporting', async () => {
    const { service, repository, listClient } = setupTest();
    const error = new Error('database unavailable');
    repository.upsert.mockRejectedValue(error);
    await expect(service.update('user-1', update)).rejects.toBe(error);
    expect(listClient.syncPlayback).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'supports local progress when client absent or unready (present: %s)',
    async withClient => {
      const { service, repository, listClient } = setupTest(withClient);
      listClient.isReady.mockReturnValue(false);
      await service.update('user-1', update);
      await expect(service.findByUser('user-1')).resolves.toEqual([]);
      expect(repository.findByUser).toHaveBeenCalledWith('user-1');
      expect(listClient.syncPlayback).not.toHaveBeenCalled();
      expect(listClient.getPlayback).not.toHaveBeenCalled();
    }
  );

  it('maps local movies and episodes and retains them on import failure', async () => {
    const { service, repository, listClient } = setupTest();
    const updatedAt = new Date('2026-10-04T10:00:00Z');
    const row = { positionSeconds: 30, durationSeconds: 100, state: 'paused', updatedAt };
    repository.findByUser.mockResolvedValue([
      { ...row, playableKind: 'movie', playableKey: 'm:123' },
      { ...row, playableKind: 'episode', playableKey: 'e:42:0:2' },
    ] as Progress[]);
    listClient.getPlayback.mockRejectedValue(new Error('offline'));
    await expect(service.findByUser('user-1')).resolves.toEqual([
      { ...update, updatedAt: updatedAt.toISOString() },
      {
        ...update,
        playable: { kind: 'episode', showMediaId: 42, seasonNumber: 0, episodeNumber: 2 },
        updatedAt: updatedAt.toISOString(),
      },
    ]);
    expect(listClient.getPlayback).toHaveBeenCalledWith('user-1');
    expect(repository.findByUser).toHaveBeenCalledWith('user-1');
  });

  it('merges newer remote progress without persisting or exporting imported entries', async () => {
    const { service, repository, listClient } = setupTest();
    repository.findByUser.mockResolvedValue([
      {
        ...update,
        playableKind: 'movie',
        playableKey: 'm:123',
        updatedAt: new Date('2026-10-04T10:00:00Z'),
      },
    ]);
    const remote = { ...update, positionSeconds: 60, updatedAt: '2026-10-04T11:00:00Z' };
    listClient.getPlayback.mockResolvedValue([remote]);
    await expect(service.findByUser('user-1')).resolves.toEqual([remote]);
    expect(repository.upsert).not.toHaveBeenCalled();
    expect(listClient.syncPlayback).not.toHaveBeenCalled();
  });

  it('lists the languages chosen with an entry, subtitles turned off as null', async () => {
    const { service, repository } = setupTest(false);
    const updatedAt = new Date('2026-10-04T10:00:00Z');
    const row = { positionSeconds: 30, durationSeconds: 100, state: 'paused', updatedAt };
    repository.findByUser.mockResolvedValue([
      {
        ...row,
        playableKind: 'movie',
        playableKey: 'm:123',
        audioLanguage: 'en',
        subtitleLanguage: 'off',
      },
      {
        ...row,
        playableKind: 'movie',
        playableKey: 'm:124',
        audioLanguage: null,
        subtitleLanguage: 'it',
      },
      {
        ...row,
        playableKind: 'movie',
        playableKey: 'm:125',
        audioLanguage: null,
        subtitleLanguage: null,
      },
    ] as Progress[]);
    const [chosen, subtitled, none] = await service.findByUser('user-1');
    expect(chosen).toMatchObject({ audioLanguage: 'en', subtitleLanguage: null });
    expect(subtitled).not.toHaveProperty('audioLanguage');
    expect(subtitled).toMatchObject({ subtitleLanguage: 'it' });
    expect(none).not.toHaveProperty('audioLanguage');
    expect(none).not.toHaveProperty('subtitleLanguage');
  });

  it('keeps the chosen languages away from the list service', async () => {
    const { service, repository, listClient } = setupTest();
    const chosen = { ...update, audioLanguage: 'en', subtitleLanguage: 'it' };
    await service.update('user-1', chosen);
    expect(repository.upsert).toHaveBeenCalledWith('user-1', chosen);
    expect(listClient.syncPlayback).toHaveBeenCalledWith('user-1', update);
  });

  it('propagates repository read failures', async () => {
    const { service, repository } = setupTest();
    const error = new Error('database unavailable');
    repository.findByUser.mockRejectedValue(error);
    await expect(service.findByUser('user-1')).rejects.toBe(error);
  });
});

const streamingKey = 'session-key';
const completed: ProgressUpdateRequest = { ...update, state: 'completed', streamingKey };

const watchOnceGrant = (overrides: Partial<PlaybackGrant> = {}): PlaybackGrant => ({
  id: 7,
  keyHash: hashToken(streamingKey),
  userId: 'user-1',
  sourceId: 42,
  playableKind: 'movie',
  playableKey: 'm:123',
  expiresAt: new Date('2099-12-01T00:00:00Z'),
  watchOnce: true,
  matchKind: 'single',
  completedAt: null,
  createdAt: new Date('2026-11-28T00:00:00Z'),
  ...overrides,
});

const setupCompletionTest = (grants: PlaybackGrant[]) => {
  const repository = {
    upsert: jest.fn().mockResolvedValue({}),
    findByUser: jest.fn().mockResolvedValue([]),
  };
  const database = { getProgressRepository: () => repository } as unknown as Database;
  const grantRepository = {
    findByHash: jest.fn(
      async (keyHash: string) => grants.find(item => item.keyHash === keyHash) ?? null
    ),
    markCompleted: jest.fn(async (_id: number, _at: Date) => undefined),
  };
  const reclaim = {
    reclaimSource: jest.fn(
      async (): Promise<WatchOnceReleaseResult> => ({ status: 'removed', bytes: 100 })
    ),
  };
  const listClient = {
    isReady: jest.fn().mockReturnValue(true),
    syncPlayback: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ProgressService(
    database,
    listClient as unknown as ListClientService,
    undefined,
    grantRepository,
    reclaim
  );
  return { service, repository, grants: grantRepository, reclaim, listClient };
};

describe('watch-once completion', () => {
  it("marks the session's own grant completed and reclaims its source", async () => {
    const { service, repository, grants, reclaim } = setupCompletionTest([watchOnceGrant()]);

    await expect(service.update('user-1', completed)).resolves.toBeUndefined();

    expect(repository.upsert).toHaveBeenCalledWith('user-1', completed);
    expect(grants.findByHash).toHaveBeenCalledWith(hashToken(streamingKey));
    expect(grants.markCompleted).toHaveBeenCalledWith(7, expect.any(Date));
    expect(reclaim.reclaimSource).toHaveBeenCalledWith(42);
  });

  it("marks only the reporting session's grant, not the same title's other session", async () => {
    // Two tabs (or a leave-and-return) on one title: progress is shared, grants are not.
    const other = watchOnceGrant({ id: 8, keyHash: hashToken('other-tab') });
    const mine = watchOnceGrant({ createdAt: new Date('2026-11-27T00:00:00Z') });
    const { service, grants } = setupCompletionTest([other, mine]);

    await service.update('user-1', completed);

    expect(grants.markCompleted).toHaveBeenCalledTimes(1);
    expect(grants.markCompleted).toHaveBeenCalledWith(7, expect.any(Date));
  });

  it('accepts a grant that expired before the title was finished', async () => {
    const { service, grants, reclaim } = setupCompletionTest([
      watchOnceGrant({ expiresAt: new Date('2026-11-28T01:00:00Z') }),
    ]);

    await service.update('user-1', completed);

    expect(grants.markCompleted).toHaveBeenCalledWith(7, expect.any(Date));
    expect(reclaim.reclaimSource).toHaveBeenCalledWith(42);
  });

  it.each([
    ['another user', { userId: 'user-2' }],
    ['another title', { playableKey: 'm:999' }],
    ['a grant without watch-once', { watchOnce: false }],
  ])('ignores a streaming key naming %s', async (_name, overrides) => {
    const { service, repository, grants, reclaim } = setupCompletionTest([
      watchOnceGrant(overrides),
    ]);

    await service.update('user-1', completed);

    expect(repository.upsert).toHaveBeenCalled();
    expect(grants.markCompleted).not.toHaveBeenCalled();
    expect(reclaim.reclaimSource).not.toHaveBeenCalled();
  });

  it('leaves the file to the sweep when the completion names no session', async () => {
    const { service, grants, reclaim } = setupCompletionTest([watchOnceGrant()]);

    await service.update('user-1', { ...completed, streamingKey: undefined });

    expect(grants.findByHash).not.toHaveBeenCalled();
    expect(reclaim.reclaimSource).not.toHaveBeenCalled();
  });

  it('marks a season-pack grant without reclaiming the shared storage', async () => {
    const { service, grants, reclaim } = setupCompletionTest([
      watchOnceGrant({ matchKind: 'combined' }),
    ]);

    await service.update('user-1', completed);

    expect(grants.markCompleted).toHaveBeenCalledWith(7, expect.any(Date));
    expect(reclaim.reclaimSource).not.toHaveBeenCalled();
  });

  it('does not look up a grant for paused progress', async () => {
    const { service, grants } = setupCompletionTest([watchOnceGrant()]);

    await service.update('user-1', { ...completed, state: 'paused' });

    expect(grants.findByHash).not.toHaveBeenCalled();
  });

  it('keeps progress saved when the reclaim fails', async () => {
    const { service, repository, reclaim } = setupCompletionTest([watchOnceGrant()]);
    reclaim.reclaimSource.mockRejectedValueOnce(new Error('media-load down'));

    await expect(service.update('user-1', completed)).resolves.toBeUndefined();

    expect(repository.upsert).toHaveBeenCalled();
  });

  it('never sends the streaming key to the list service', async () => {
    const { service, listClient } = setupCompletionTest([watchOnceGrant()]);

    await service.update('user-1', completed);

    expect(listClient.syncPlayback).toHaveBeenCalledWith(
      'user-1',
      expect.not.objectContaining({ streamingKey: expect.anything() })
    );
    expect(listClient.syncPlayback).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ state: 'completed', positionSeconds: 30 })
    );
  });
});
