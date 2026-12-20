import { noRateLimit } from '@__test-utils__/routes';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'fs/promises';
import { Hono } from 'hono';
import os from 'os';
import path from 'path';

import { UserRole } from '@entities/user.entity';
import { handleError } from '@middleware/error-handler.middleware';
import type { ContentSourceRepository } from '@repositories/content-source.repository';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import { StorageInventoryService } from '@services/storage/storage-inventory.service';

import { createStorageRoutes } from './storage.routes';

const setupTest = (
  role: UserRole | null = UserRole.ADMIN,
  dataDir?: string,
  describeSpace?: jest.Mock,
  bootIdPath?: string
) => {
  const storage = {
    sourceId: 2,
    allocatedBytes: 80,
    reservedBytes: 100,
    downloaded: 10_000,
    activeStreams: 0,
    requestedFiles: ['Movie (2020)/movie.mkv', 'Movie (2020)/movie.en.srt'],
    activity: 'available_offline',
    videoComplete: true,
    torrentLoaded: true,
    seedEndsAt: null,
    remuxBytes: 20,
    transfer: {
      downloadSpeed: 2000,
      uploadSpeed: 100,
      peers: 3,
      totalDownloaded: 10,
      totalUploaded: 5,
      httpDownloadSpeed: 500,
      seeders: 1,
      leechers: 2,
    },
  };
  const mediaLoadClient = {
    getInventory: jest.fn().mockResolvedValue({
      items: [storage],
      physicalBytes: 80,
      storageBudgetBytes: 1000,
      reservedBytes: 100,
      chargedBytes: 100,
      filesystem: null,
    }),
    removeStorageWithResult: jest.fn().mockResolvedValue({ status: 'removed', bytes: 80 }),
  };
  const contentSourceRepository = {
    findWithMedia: jest.fn().mockResolvedValue([
      {
        id: 2,
        quality: '1080p',
        hash: 'must-not-be-returned',
        movies: [
          {
            movie: {
              title: 'Example Movie',
              releaseDate: '2020-05-01',
              backdrop: '/movie-backdrop.jpg',
              poster: '/movie-poster.jpg',
            },
          },
        ],
      },
    ]),
  };
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (role) {
      c.set('sessionInfo', {
        sessionId: 'session-1',
        user: { id: 'user-1', email: 'admin@example.com', role },
      });
    }
    await next();
  });
  app.onError(handleError);
  app.route(
    '/storage',
    createStorageRoutes({
      rateLimitGuard: noRateLimit,
      storageInventoryService: new StorageInventoryService({
        mediaLoadClient: mediaLoadClient as unknown as MediaLoadClientService,
        contentSources: contentSourceRepository as unknown as ContentSourceRepository,
        dataDir,
        database: describeSpace ? { describeSpace } : undefined,
        bootIdPath,
      }),
    })
  );
  return { app, mediaLoadClient, contentSourceRepository };
};

describe('storage routes', () => {
  it('requires an administrator to list the storage inventory', async () => {
    const unauthenticated = setupTest(null);
    expect((await unauthenticated.app.request('/storage')).status).toBe(401);

    const user = setupTest(UserRole.USER);
    expect((await user.app.request('/storage')).status).toBe(403);
  });

  it('returns display-only inventory with activity and capacity details', async () => {
    const { app, mediaLoadClient, contentSourceRepository } = setupTest();
    const response = await app.request('/storage');

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toEqual({
      summary: {
        physicalBytes: 80,
        storageBudgetBytes: 1000,
        reservedBytes: 100,
        chargedBytes: 100,
        filesystem: null,
        databases: [],
      },
      items: [
        {
          sourceId: 2,
          kind: 'movie',
          title: 'Example Movie',
          subtitle: '2020',
          image: '/movie-backdrop.jpg',
          fileName: 'movie.mkv',
          quality: '1080p',
          physicalBytes: 80,
          remuxBytes: 20,
          reservedBytes: 100,
          progressPercent: 100,
          videoComplete: true,
          activity: 'available_offline',
          torrentLoaded: true,
          activeStreams: 0,
          seedEndsAt: null,
          transfer: {
            downloadSpeed: 2000,
            httpDownloadSpeed: 500,
            uploadSpeed: 100,
            seeders: 1,
            leechers: 2,
          },
        },
      ],
    });
    expect(mediaLoadClient.getInventory).toHaveBeenCalledTimes(1);
    expect(contentSourceRepository.findWithMedia).toHaveBeenCalledWith([2]);
    expect(JSON.stringify(payload)).not.toContain('must-not-be-returned');
  });

  it('reports the server database, its backups and media-load’s database', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'storage-databases-'));
    try {
      await writeFile(path.join(dataDir, 'database.sqlite'), Buffer.alloc(4096));
      await writeFile(path.join(dataDir, 'database.sqlite-wal'), Buffer.alloc(100));
      await mkdir(path.join(dataDir, 'backups'));
      await writeFile(
        path.join(dataDir, 'backups', 'database-2026-12-09-before-schema-migration.sqlite'),
        Buffer.alloc(3000)
      );
      await writeFile(path.join(dataDir, 'backups', 'notes.txt'), 'not a backup');
      const { app, mediaLoadClient } = setupTest(UserRole.ADMIN, dataDir);
      mediaLoadClient.getInventory.mockResolvedValueOnce({
        items: [],
        physicalBytes: 0,
        storageBudgetBytes: 1000,
        reservedBytes: 0,
        chargedBytes: 0,
        filesystem: null,
        databaseBytes: 512,
      });

      const payload = (await (await app.request('/storage')).json()) as {
        summary: { databases: unknown[] };
      };

      expect(payload.summary.databases).toEqual([
        { kind: 'server', bytes: 4196, files: 1, onDownloadsDisk: true },
        { kind: 'backups', bytes: 3000, files: 1, onDownloadsDisk: true },
        { kind: 'media-load', bytes: 512, files: 1, onDownloadsDisk: true },
      ]);

      // Media-load names the downloads' disk: the server's data folder is on it, its own
      // database on another.
      const { dev } = await stat(dataDir);
      mediaLoadClient.getInventory.mockResolvedValueOnce({
        items: [],
        physicalBytes: 0,
        storageBudgetBytes: 1000,
        reservedBytes: 0,
        chargedBytes: 0,
        filesystem: { totalBytes: 10_000, freeBytes: 5000, device: dev },
        databaseBytes: 512,
        databaseDevice: dev + 1,
      });
      const separate = (await (await app.request('/storage')).json()) as {
        summary: { databases: Array<{ kind: string; onDownloadsDisk: boolean }> };
      };
      expect(
        separate.summary.databases.map(({ kind, onDownloadsDisk }) => [kind, onDownloadsDisk])
      ).toEqual([
        ['server', true],
        ['backups', true],
        ['media-load', false],
      ]);

      // On another host the same device id is another disk.
      const bootId = path.join(dataDir, 'boot_id');
      await writeFile(bootId, 'host-a\n');
      const remote = setupTest(UserRole.ADMIN, dataDir, undefined, bootId);
      remote.mediaLoadClient.getInventory.mockResolvedValueOnce({
        items: [],
        physicalBytes: 0,
        storageBudgetBytes: 1000,
        reservedBytes: 0,
        chargedBytes: 0,
        filesystem: { totalBytes: 10_000, freeBytes: 5000, device: dev, host: 'host-b' },
        databaseBytes: 512,
        databaseDevice: dev,
      });
      const elsewhere = (await (await remote.app.request('/storage')).json()) as {
        summary: { databases: Array<{ kind: string; onDownloadsDisk: boolean }> };
      };
      expect(
        elsewhere.summary.databases.map(({ kind, onDownloadsDisk }) => [kind, onDownloadsDisk])
      ).toEqual([
        ['server', false],
        ['backups', false],
        ['media-load', true],
      ]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('breaks the database down by table for an administrator only', async () => {
    const space = {
      fileBytes: 8192,
      freeBytes: 0,
      tables: [
        { name: 'movie', rows: 1, bytes: 4096, unusedBytes: 100, indexBytes: 0, indexes: [] },
      ],
    };
    const describeSpace = jest.fn().mockResolvedValue(space);

    const user = setupTest(UserRole.USER, undefined, describeSpace);
    expect((await user.app.request('/storage/database')).status).toBe(403);
    expect(describeSpace).not.toHaveBeenCalled();

    const { app } = setupTest(UserRole.ADMIN, undefined, describeSpace);
    const response = await app.request('/storage/database');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(space);

    const withoutDatabase = setupTest();
    expect((await withoutDatabase.app.request('/storage/database')).status).toBe(404);
  });

  it('deletes the database backups for an administrator only', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'storage-backups-'));
    try {
      const backups = path.join(dataDir, 'backups');
      await mkdir(backups);
      const backup = path.join(backups, 'database-2026-12-10-before-schema-migration.sqlite');
      await writeFile(backup, Buffer.alloc(3000));
      await writeFile(path.join(backups, 'notes.txt'), 'not a backup');
      await writeFile(path.join(dataDir, 'database.sqlite'), Buffer.alloc(10));

      const user = setupTest(UserRole.USER, dataDir);
      expect((await user.app.request('/storage/backups', { method: 'DELETE' })).status).toBe(403);
      expect(existsSync(backup)).toBe(true);

      const { app, mediaLoadClient } = setupTest(UserRole.ADMIN, dataDir);
      const response = await app.request('/storage/backups', { method: 'DELETE' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, files: 1, bytes: 3000 });
      expect(existsSync(backup)).toBe(false);
      expect(existsSync(path.join(backups, 'notes.txt'))).toBe(true);
      expect(existsSync(path.join(dataDir, 'database.sqlite'))).toBe(true);
      expect(mediaLoadClient.removeStorageWithResult).not.toHaveBeenCalled();

      // Two deletions at once: the one that finds the backup gone still succeeds.
      await writeFile(backup, Buffer.alloc(3000));
      const both = await Promise.all(
        [1, 2].map(() => app.request('/storage/backups', { method: 'DELETE' }))
      );
      expect(both.map(response => response.status)).toEqual([200, 200]);
      expect(existsSync(backup)).toBe(false);

      // Nothing left: still a success
      expect(await (await app.request('/storage/backups', { method: 'DELETE' })).json()).toEqual({
        success: true,
        files: 0,
        bytes: 0,
      });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('tells episodes, anime and unmatched downloads apart', async () => {
    const { app, mediaLoadClient, contentSourceRepository } = setupTest();
    const item = (sourceId: number, allocatedBytes: number) => ({
      sourceId,
      allocatedBytes,
      reservedBytes: 0,
      downloaded: 5_000,
      activeStreams: 0,
      requestedFiles: [],
      activity: 'active',
      videoComplete: false,
      torrentLoaded: true,
      seedEndsAt: null,
    });
    mediaLoadClient.getInventory.mockResolvedValueOnce({
      items: [item(3, 30), item(4, 20), item(5, 10)],
      physicalBytes: 60,
      storageBudgetBytes: 1000,
      reservedBytes: 0,
      chargedBytes: 60,
      filesystem: null,
    });
    const show = (name: string, seasonLayoutVersion: string | null) => ({
      name,
      backdrop: `/${name}.jpg`,
      poster: null,
      seasonLayoutVersion,
    });
    const episode = (
      tvShow: ReturnType<typeof show>,
      seasonNumber: number,
      episodeNumber: number
    ) => ({
      episode: {
        name: `Episode ${episodeNumber}`,
        episodeNumber,
        stillPath: '/still.jpg',
        season: { seasonNumber, tvShow },
      },
    });
    const drama = show('Drama', null);
    const anime = show('Anime', 'anilist-1');
    contentSourceRepository.findWithMedia.mockResolvedValueOnce([
      { id: 3, quality: null, movies: [], episodes: [episode(drama, 1, 2)] },
      {
        id: 4,
        quality: null,
        movies: [],
        episodes: [episode(anime, 2, 2), episode(anime, 2, 1)],
      },
    ]);
    const payload = (await (await app.request('/storage')).json()) as {
      items: Record<string, unknown>[];
    };
    expect(
      payload.items.map(({ kind, title, subtitle, image }: Record<string, unknown>) => ({
        kind,
        title,
        subtitle,
        image,
      }))
    ).toEqual([
      { kind: 'episode', title: 'Drama', subtitle: 'S01E02 · Episode 2', image: '/Drama.jpg' },
      { kind: 'anime', title: 'Anime', subtitle: 'Season 2 · 2 episodes', image: '/Anime.jpg' },
      { kind: 'unknown', title: 'Download 5', subtitle: null, image: null },
    ]);
    expect(payload.items[0].remuxBytes).toBe(0);
  });

  it('validates source IDs and maps safe removal outcomes', async () => {
    const { app, mediaLoadClient } = setupTest();
    expect((await app.request('/storage/0', { method: 'DELETE' })).status).toBe(400);
    expect((await app.request('/storage/1.5', { method: 'DELETE' })).status).toBe(400);

    const response = await app.request('/storage/2', { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(mediaLoadClient.removeStorageWithResult).toHaveBeenCalledWith(2);

    mediaLoadClient.removeStorageWithResult.mockResolvedValueOnce({ status: 'active_playback' });
    expect((await app.request('/storage/2', { method: 'DELETE' })).status).toBe(409);
    mediaLoadClient.removeStorageWithResult.mockResolvedValueOnce({ status: 'cleanup_failed' });
    expect((await app.request('/storage/2', { method: 'DELETE' })).status).toBe(500);
    mediaLoadClient.removeStorageWithResult.mockResolvedValueOnce({ status: 'removed', bytes: 0 });
    expect((await app.request('/storage/2', { method: 'DELETE' })).status).toBe(200);
  });
});
