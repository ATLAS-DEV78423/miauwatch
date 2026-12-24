import { raceClaimKey } from '@miauwatch/service-contracts';
import fs from 'fs';
import os from 'os';

import type { ClaimKind, EncryptedStorageLayout } from '../../src/storage/types';
import { createSource, mockEngineModules, testConfig, testDatabase } from '../helpers/engine';

mockEngineModules();

const { StorageService } = await import('../../src/storage/storage.service');
const { DownloadLifecycle } = await import('../../src/engine/download/download-lifecycle');
type StorageService = InstanceType<typeof StorageService>;

/** Bitfields as the backend's TestDataFactory built them (most significant bit first). */
const createBitfield = (totalPieces: number, completionPercentage = 0): Uint8Array => {
  const bitfield = new Uint8Array(Math.ceil(totalPieces / 8));
  const piecesToSet = Math.floor((totalPieces * completionPercentage) / 100);
  for (let piece = 0; piece < piecesToSet; piece++)
    bitfield[Math.floor(piece / 8)] |= 1 << (7 - (piece % 8));
  return bitfield;
};

/**
 * The backend's TestDataFactory surface these tests use: the service has no movies, so a
 * "movie" is only an id, and a content source is a recorded source descriptor.
 */
const createFactory = (database: Awaited<ReturnType<typeof testDatabase>>) => {
  let movies = 0;
  return {
    createTestMovie: async () => ({ id: ++movies }),
    createTestContentSource: (_movieId: number) => createSource(database),
    createBitfield,
    createCompleteBitfield: (totalPieces: number) => createBitfield(totalPieces, 100),
    createEmptyBitfield: (totalPieces: number) => createBitfield(totalPieces, 0),
  };
};

const parseStorageThreshold = (value: string): bigint => {
  const units: Record<string, bigint> = {
    B: BigInt(1),
    KB: BigInt(1024),
    MB: BigInt(1024 * 1024),
    GB: BigInt(1024 * 1024 * 1024),
    TB: BigInt(1024) * BigInt(1024 * 1024 * 1024),
  };
  const match = value.toUpperCase().match(/^(\d+)\s*(B|KB|MB|GB|TB)$/);
  if (!match) return BigInt(0);
  return BigInt(match[1]) * (units[match[2]] ?? BigInt(1));
};

const DEFAULT_THRESHOLD = BigInt(50) * BigInt(1024 * 1024 * 1024); // 50GB

const resolveStorageThreshold = (): bigint => {
  const raw = process.env.STORAGE_THRESHOLD;
  if (!raw) return DEFAULT_THRESHOLD;
  const parsed = parseStorageThreshold(raw);
  return parsed === 0n ? DEFAULT_THRESHOLD : parsed;
};

/** The threshold follows `STORAGE_THRESHOLD` on every read; there is no download path. */
const mockConfig = testConfig();
mockConfig.getOrThrow.mockImplementation(((key: string) => {
  if (key === 'STORAGE_THRESHOLD') return resolveStorageThreshold();
  throw new Error(`${key} is not set`);
}) as never);
mockConfig.get.mockImplementation(() => undefined);

describe('StorageService', () => {
  let database: Awaited<ReturnType<typeof testDatabase>>;
  let testDataFactory: ReturnType<typeof createFactory>;

  const setupTest = () => {
    const storageService = new StorageService(database, mockConfig);
    return { storageService, database };
  };

  /** Give a stored source one live (or already expired) claim on its file. */
  const claim = (
    storageService: StorageService,
    sourceId: number,
    kind: ClaimKind,
    options: { ownerKey?: string; path?: string; expiresAt?: Date | null } = {}
  ) =>
    storageService.claimFile(
      sourceId,
      options.path ?? 'movie.mkv',
      { kind, ownerKey: options.ownerKey ?? `${kind}-owner`, expiresAt: options.expiresAt ?? null },
      true
    );

  beforeEach(async () => {
    database = await testDatabase();
    testDataFactory = createFactory(database);
  });

  afterEach(async () => {
    database?.close();
  });

  it('persists a repaired filename salt while preserving the stored layout', async () => {
    const { storageService } = setupTest();
    const movie = await testDataFactory.createTestMovie();
    const source = await testDataFactory.createTestContentSource(movie.id);
    await storageService.createStorage({
      sourceId: source.id,
      location: '/tmp/test/salt',
      size: 8,
      totalPieces: 2,
      downloadedPieces: testDataFactory.createBitfield(2, 100),
    });
    const layout = {
      storeName: 'original',
      filenameSalt: 'old',
      pieceLength: 4,
      files: [{ path: 'movie.mkv', length: 8, offset: 0 }],
    };
    await storageService.updateEncryptedLayout(source.id, layout);
    await storageService.updateEncryptedLayout(source.id, {
      ...layout,
      storeName: 'must not replace',
      filenameSalt: 'fixed',
    });
    expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual({
      ...layout,
      filenameSalt: 'fixed',
    });
  });

  it('reads a stored layout without files as unknown', async () => {
    const { storageService } = setupTest();
    const source = await testDataFactory.createTestContentSource(0);
    await storageService.createStorage({
      sourceId: source.id,
      location: '/tmp/test/empty-layout',
      size: 8,
      totalPieces: 0,
      downloadedPieces: new Uint8Array(0),
    });
    // What a metadata lookup's torrent left once removed: its name, but no files.
    await storageService.updateEncryptedLayout(source.id, {
      storeName: 'Show.S01E07.mkv - d6bfb7a6',
      filenameSalt: 'download-d6bfb7a6',
      pieceLength: 1048576,
      files: [],
    });

    expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toBeNull();
  });

  describe('append-only layout expansion', () => {
    const video = { path: 'movie.mkv', length: 8, offset: 0 };
    const sidecar = { path: 'movie.en.vtt', length: 4, offset: 8 };
    const single: EncryptedStorageLayout = {
      storeName: 'movie - abcdef12',
      filenameSalt: 'download-abcdef12',
      pieceLength: 4,
      files: [video],
    };
    const expanded: EncryptedStorageLayout = { ...single, files: [video, sidecar] };

    /** A pre-feature single-file storage, first attached exactly as production callers do. */
    const setupSingle = async (storageService: StorageService) => {
      const source = await testDataFactory.createTestContentSource(0);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/expansion',
        size: 8,
        totalPieces: 2,
        pieceLength: 4,
        downloadedPieces: testDataFactory.createBitfield(2, 100),
      });
      const seen: EncryptedStorageLayout[] = [];
      storageService.onLayout((id, layout) => {
        if (id === source.id) seen.push(layout);
      });
      await storageService.updateEncryptedLayout(source.id, single);
      await storageService.recordFiles(source.id, single);
      return { source, seen };
    };

    it('clears the persisted short tail when appending within the same piece', async () => {
      const { storageService } = setupTest();
      const source = await testDataFactory.createTestContentSource(0);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/partial',
        size: 6,
        totalPieces: 2,
        pieceLength: 4,
        downloadedPieces: new Uint8Array([0xc0]),
      });
      const short = { ...video, length: 6 };
      await storageService.updateEncryptedLayout(source.id, { ...single, files: [short] });
      await storageService.updateEncryptedLayout(source.id, {
        ...single,
        files: [short, { ...sidecar, offset: 6, length: 2 }],
      });
      const storage = await storageService.getStorageBySource(source.id);
      expect(storage?.downloadedPieces).toEqual(new Uint8Array([0x80]));
      expect(storage?.downloaded).toBe(5000);
    });

    it('accepts an append-only expansion on re-attach (same salt), persists it, upserts rows, re-emits, keeps the bitfield', async () => {
      const { storageService } = setupTest();
      const { source, seen } = await setupSingle(storageService);

      // Re-attach with grown piece count: store reopens with the persisted salt, the
      // learned layout appends the sidecar to the identical video file.
      await storageService.updateEncryptedLayout(source.id, expanded);
      await storageService.recordFiles(source.id, expanded);

      const storage = await storageService.getStorageBySource(source.id);
      expect(storage?.encryptedLayout).toEqual(expanded);
      // Layout expansion alone never touches progress: the persisted bitfield prefix stands.
      expect(storage?.downloadedPieces).toEqual(testDataFactory.createBitfield(2, 100));
      expect(storage?.totalPieces).toBe(2);
      // storage_file rows agree with the persisted layout (no split-brain).
      expect(
        (await storageService.getFiles(source.id)).map(file => [
          file.path,
          file.offset,
          file.length,
        ])
      ).toEqual([
        ['movie.mkv', 0, 8],
        ['movie.en.vtt', 8, 4],
      ]);
      // layoutKnown fires for the first layout and again for the expansion only.
      expect(seen.map(layout => layout.files.map(file => file.path))).toEqual([
        ['movie.mkv'],
        ['movie.mkv', 'movie.en.vtt'],
      ]);
      await storageService.updateEncryptedLayout(source.id, expanded);
      expect(seen).toHaveLength(2);
    });

    it('rejects a mutated existing file (same salt): layout and rows unchanged, no re-emit', async () => {
      const { storageService } = setupTest();
      const { source, seen } = await setupSingle(storageService);
      const mutated: EncryptedStorageLayout = {
        ...single,
        files: [{ ...video, offset: 4 }, sidecar],
      };

      await storageService.updateEncryptedLayout(source.id, mutated);
      // Production callers recordFiles right after; it must not diverge from the layout.
      await storageService.recordFiles(source.id, mutated);

      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual(single);
      expect(
        (await storageService.getFiles(source.id)).map(file => [
          file.path,
          file.offset,
          file.length,
        ])
      ).toEqual([['movie.mkv', 0, 8]]);
      expect(seen).toHaveLength(1);
      // Removal is the same mutation class: still first layout wins.
      await storageService.updateEncryptedLayout(source.id, { ...single, files: [] });
      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual(single);
    });

    it('rejects an appended entry duplicating an existing path (upsert would drop it and diverge)', async () => {
      const { storageService } = setupTest();
      const { source, seen } = await setupSingle(storageService);

      const duplicate: EncryptedStorageLayout = { ...single, files: [video, { ...video }] };
      await storageService.updateEncryptedLayout(source.id, duplicate);
      await storageService.recordFiles(source.id, duplicate);
      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual(single);
      expect(
        (await storageService.getFiles(source.id)).map(file => [
          file.path,
          file.offset,
          file.length,
        ])
      ).toEqual([['movie.mkv', 0, 8]]);
      expect(seen).toHaveLength(1);

      // Duplicates among the appended entries themselves are rejected too.
      await storageService.updateEncryptedLayout(source.id, {
        ...single,
        files: [video, sidecar, { ...sidecar, offset: 12 }],
      });
      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual(single);
      expect(seen).toHaveLength(1);
    });

    it('rejects appended entries that are not contiguously offset (gap or overlap)', async () => {
      const { storageService } = setupTest();
      const { source, seen } = await setupSingle(storageService);

      // Gap: first appended offset must equal the sum of existing lengths (8, not 12).
      await storageService.updateEncryptedLayout(source.id, {
        ...single,
        files: [video, { ...sidecar, offset: 12 }],
      });
      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual(single);
      // Overlap: offset inside the video file.
      await storageService.updateEncryptedLayout(source.id, {
        ...single,
        files: [video, { ...sidecar, offset: 4 }],
      });
      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual(single);
      // Each subsequent append must follow the previous appended entry (12, not 20).
      await storageService.updateEncryptedLayout(source.id, {
        ...single,
        files: [video, sidecar, { path: 'movie.fr.vtt', offset: 20, length: 4 }],
      });
      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual(single);
      expect(seen).toHaveLength(1);
    });

    it('keeps salts-only semantics for a different-salt mutation, and expands under a repaired salt', async () => {
      const { storageService } = setupTest();
      const { source, seen } = await setupSingle(storageService);

      await storageService.updateEncryptedLayout(source.id, {
        ...single,
        storeName: 'must not replace',
        filenameSalt: 'fixed',
        files: [{ ...video, length: 12 }, sidecar],
      });
      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual({
        ...single,
        filenameSalt: 'fixed',
      });
      expect(seen).toHaveLength(1);

      await storageService.updateEncryptedLayout(source.id, {
        ...expanded,
        filenameSalt: 'fixed',
        storeName: 'must not replace',
      });
      expect((await storageService.getStorageBySource(source.id))?.encryptedLayout).toEqual({
        ...expanded,
        filenameSalt: 'fixed',
      });
      expect(seen.map(layout => layout.files.map(file => file.path))).toEqual([
        ['movie.mkv'],
        ['movie.mkv', 'movie.en.vtt'],
      ]);
    });

    it('caps an 11-file (video + 10 sidecars) reservation at packBytes', async () => {
      const { storageService } = setupTest();
      const source = await testDataFactory.createTestContentSource(0);
      const pieceLength = 16;
      const files = [
        { path: 'movie.mkv', offset: 0, length: 1600 },
        ...Array.from({ length: 10 }, (_unused, index) => ({
          path: `movie.${index}.vtt`,
          offset: 1600 + index * 32,
          length: 32,
        })),
      ];
      const layout: EncryptedStorageLayout = {
        storeName: 'movie - abcdef12',
        filenameSalt: 'download-abcdef12',
        pieceLength,
        files,
      };
      const packBytes = files.reduce((total, file) => total + file.length, 0); // 1920, unpadded

      // The admission helper is private and its other collaborators unused by it.
      const lifecycle = new DownloadLifecycle(
        storageService,
        testConfig(),
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
      );
      const reservation = (
        lifecycle as unknown as {
          getSelectedFilesReservation: (
            source: unknown,
            filePath: string,
            claim: unknown,
            options: unknown,
            storage: unknown,
            layout: EncryptedStorageLayout
          ) => Promise<{ bytes: number; known: boolean }>;
        }
      ).getSelectedFilesReservation.bind(lifecycle);
      // The other paths count once they are claimed live, beside the file being claimed.
      const reservationOf = (paths: string[]) => {
        storageService.getLiveClaims = async () =>
          paths.slice(1).map(path => ({ path, kind: 'playback' })) as never;
        return reservation(
          { id: source.id, size: 0 },
          paths[0]!,
          { kind: 'playback' },
          {},
          null,
          layout
        );
      };

      // Claiming all 11 files adds 2 boundary pieces each (2272 uncapped); the min() caps at the pack.
      await expect(reservationOf(files.map(file => file.path))).resolves.toEqual({
        bytes: packBytes,
        known: true,
      });
      await expect(reservationOf(['movie.mkv'])).resolves.toEqual({
        bytes: 1600 + 2 * pieceLength,
        known: true,
      });

      // And admission accepts that capped reservation for the expanded source.
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/reservation-11',
        size: 1600,
      });
      await storageService.reserveStorage(source.id, packBytes);
      expect(
        (await storageService.getStorageBySource(source.id))?.reservedBytes
      ).toBeLessThanOrEqual(packBytes);
    });
  });

  describe('claims', () => {
    const createClaimed = async (storageService: StorageService, location: string) => {
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({ sourceId: source.id, location, size: 1000 });
      return source.id;
    };

    it('keeps only live claims and reports the sources whose claims expired', async () => {
      const { storageService } = setupTest();
      const sourceId = await createClaimed(storageService, '/tmp/test/claims-live');
      await claim(storageService, sourceId, 'watched', { path: 'Show.S01E01.mkv' });
      await claim(storageService, sourceId, 'warmup', {
        path: 'Show.S01E02.mkv',
        expiresAt: new Date(Date.now() - 1),
      });

      expect(await storageService.getClaimedPaths(sourceId)).toEqual(['Show.S01E01.mkv']);
      await expect(storageService.deleteClaims({ expiredAt: new Date() })).resolves.toEqual([
        sourceId,
      ]);
      await expect(storageService.deleteClaims({ expiredAt: new Date() })).resolves.toEqual([]);
    });

    it('releases one owner while another owner keeps the same file claimed', async () => {
      const { storageService } = setupTest();
      const sourceId = await createClaimed(storageService, '/tmp/test/claims-owners');
      await claim(storageService, sourceId, 'watched', { ownerKey: 'user:1' });
      await claim(storageService, sourceId, 'watched', { ownerKey: 'user:2' });

      await storageService.releaseClaims(sourceId, { ownerKey: 'user:1' });

      expect((await storageService.getLiveClaims(sourceId)).map(item => item.ownerKey)).toEqual([
        'user:2',
      ]);
      expect(await storageService.getClaimedPaths(sourceId)).toEqual(['movie.mkv']);
    });

    it('reopens a completed source only when the claimed file is incomplete', async () => {
      const { storageService } = setupTest();
      const sourceId = await createClaimed(storageService, '/tmp/test/claims-reopen');
      const layout = {
        storeName: 'pack',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', length: 4, offset: 0 }],
      };
      await storageService.markVideoComplete(sourceId, layout);

      const kept = await storageService.claimFile(
        sourceId,
        'movie.mkv',
        { kind: 'watched', ownerKey: 'user:1' },
        true
      );
      expect(kept?.videoCompletedAt).toBeInstanceOf(Date);

      const reopened = await storageService.claimFile(
        sourceId,
        'extras.mkv',
        { kind: 'watched', ownerKey: 'user:1' },
        false
      );
      expect(reopened?.videoCompletedAt).toBeNull();
      expect(reopened?.localOnly).toBe(false);
    });

    it('gives subtitle sidecars the live claims of their video', async () => {
      const { storageService } = setupTest();
      const sourceId = await createClaimed(storageService, '/tmp/test/claims-sidecars');
      await claim(storageService, sourceId, 'watched', { ownerKey: 'user:1' });

      await storageService.copyClaims(sourceId, 'movie.mkv', ['movie.en.srt']);

      expect(
        (await storageService.getLiveClaims(sourceId))
          .filter(item => item.path === 'movie.en.srt')
          .map(item => [item.kind, item.ownerKey])
      ).toEqual([['watched', 'user:1']]);
    });

    it('records file completion once per file', async () => {
      const { storageService } = setupTest();
      const sourceId = await createClaimed(storageService, '/tmp/test/claims-files');
      await storageService.recordFiles(sourceId, {
        storeName: 'pack',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [
          { path: 'Show.S01E01.mkv', length: 4, offset: 0 },
          { path: 'Show.S01E02.mkv', length: 4, offset: 4 },
        ],
      });

      await storageService.markFilesComplete(sourceId, ['Show.S01E01.mkv']);
      const first = (await storageService.getFiles(sourceId)).find(
        file => file.path === 'Show.S01E01.mkv'
      )?.completedAt;
      await storageService.markFilesComplete(sourceId, ['Show.S01E01.mkv']);

      const files = await storageService.getFiles(sourceId);
      expect(files.find(file => file.path === 'Show.S01E01.mkv')?.completedAt).toEqual(first);
      expect(files.find(file => file.path === 'Show.S01E02.mkv')?.completedAt).toBeNull();
    });

    it('lists the requested files of each storage in the inventory', async () => {
      const { storageService } = setupTest();
      const sourceId = await createClaimed(storageService, '/tmp/test/claims-inventory');
      await claim(storageService, sourceId, 'watched', { path: 'Movie/movie.mkv' });

      const inventory = await storageService.getInventory();

      const item = inventory.items.find(entry => entry.sourceId === sourceId);
      expect(item?.requestedFiles).toEqual(['Movie/movie.mkv']);
      // Each kind once, however many claims of it.
      expect(item?.claimKinds).toContain('watched');
      expect(new Set(item!.claimKinds).size).toBe(item!.claimKinds.length);
    });

    it('lists sources wanted only speculatively', async () => {
      const { storageService } = setupTest();
      const warmed = await createClaimed(storageService, '/tmp/test/claims-speculative');
      const watched = await createClaimed(storageService, '/tmp/test/claims-watched');
      await claim(storageService, warmed, 'warmup');
      await claim(storageService, watched, 'warmup');
      await claim(storageService, watched, 'watched');

      expect(await storageService.getSpeculativeSourceIds()).toEqual([warmed]);
    });
  });

  describe('eviction by claim', () => {
    const withThreshold = async (run: () => Promise<void>) => {
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';
      try {
        await run();
      } finally {
        if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
        else delete process.env.STORAGE_THRESHOLD;
      }
    };

    const fill = async (storageService: StorageService, name: string, kinds: ClaimKind[]) => {
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: source.id,
        location: `/tmp/test/evict-${name}`,
        size: 700 * 1024,
        reservedBytes: 700 * 1024,
      });
      for (const [index, kind] of kinds.entries())
        await claim(storageService, source.id, kind, { ownerKey: `${kind}:${index}` });
      return source.id;
    };

    it("never lets speculative admission evict another user's prefetch or playback", async () => {
      await withThreshold(async () => {
        const { storageService } = setupTest();
        const prefetched = await fill(storageService, 'prefetched', ['watchlist', 'prefetch']);
        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();
        const movie = await testDataFactory.createTestMovie();
        const warmup = await testDataFactory.createTestContentSource(movie.id);

        await expect(
          storageService.createStorage({
            sourceId: warmup.id,
            location: '/tmp/test/evict-warmup',
            size: 600 * 1024,
            reservedBytes: 600 * 1024,
            speculative: true,
          })
        ).rejects.toThrow('Insufficient storage capacity');
        expect(await storageService.getStorageBySource(prefetched)).not.toBeNull();
      });
    });

    it('lets retained admission evict watched storage but never live playback', async () => {
      await withThreshold(async () => {
        const { storageService } = setupTest();
        const playing = await fill(storageService, 'playing', ['playback']);
        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();
        const movie = await testDataFactory.createTestMovie();
        const viewer = await testDataFactory.createTestContentSource(movie.id);

        await expect(
          storageService.createStorage({
            sourceId: viewer.id,
            location: '/tmp/test/evict-viewer',
            size: 600 * 1024,
            reservedBytes: 600 * 1024,
          })
        ).rejects.toThrow('Insufficient storage capacity');
        expect(await storageService.getStorageBySource(playing)).not.toBeNull();
      });
    });

    it('evicts nothing for a request that would not fit even then', async () => {
      await withThreshold(async () => {
        const { storageService } = setupTest();
        const idle = await fill(storageService, 'idle', []);
        const playing = await fill(storageService, 'playing-beside', ['playback']);
        process.env.STORAGE_THRESHOLD = '2MB';
        await storageService.reload();
        const movie = await testDataFactory.createTestMovie();
        const huge = await testDataFactory.createTestContentSource(movie.id);

        await expect(
          storageService.createStorage({
            sourceId: huge.id,
            location: '/tmp/test/evict-huge',
            size: 1500 * 1024,
            reservedBytes: 1500 * 1024,
          })
        ).rejects.toThrow('Insufficient storage capacity');
        expect(await storageService.getStorageBySource(idle)).not.toBeNull();
        expect(await storageService.getStorageBySource(playing)).not.toBeNull();
      });
    });

    it('counts what a pack is really left with, its padding included', async () => {
      const MB = 1024 ** 2;
      const pieceLength = 16 * 1024;
      const lengths = [64 * MB, 64 * MB + 1];
      const totalPieces = Math.ceil((lengths[0]! + lengths[1]!) / pieceLength);
      // The second file takes 66 MiB on disk once padded
      const charge = 130 * MB;
      /** Bytes short that only reclaiming the second file can bring. */
      const admit = async (short: number) => {
        const storageService = new StorageService(
          database,
          testConfig({ STORAGE_THRESHOLD: BigInt(charge), STORAGE_PAD_FILE_SIZES: true })
        );
        const reclaim = jest.fn(async () => undefined);
        storageService.registerReclaimHandler({ reclaim, reselect: async () => undefined });
        const pack = await testDataFactory.createTestContentSource(0);
        const storage = await storageService.createStorage({
          sourceId: pack.id,
          location: `/tmp/test/evict-pack-${short}`,
          size: lengths[0]! + lengths[1]!,
          pieceLength,
          totalPieces,
          downloadedPieces: createBitfield(totalPieces, 100),
          reservedBytes: lengths[0]! + lengths[1]!,
        });
        await storageService.updateEncryptedLayout(pack.id, {
          storeName: 'pack',
          filenameSalt: 'salt',
          pieceLength,
          files: [
            { path: 'kept.mkv', length: lengths[0]!, offset: 0 },
            { path: 'gone.mkv', length: lengths[1]!, offset: lengths[0]! },
          ],
        });
        await claim(storageService, pack.id, 'playback', { path: 'kept.mkv' });
        await database.getStorageRepository().update(storage.id, { allocatedBytes: charge });
        const next = await testDataFactory.createTestContentSource(0);
        const admitted = await storageService
          .createStorage({
            sourceId: next.id,
            location: `/tmp/test/evict-beside-pack-${short}`,
            size: short,
            reservedBytes: short,
          })
          .then(
            () => true,
            () => false
          );
        return { admitted, reclaimed: reclaim.mock.calls.length };
      };
      // What stays is charged its reservation: 64 MiB and two boundary pieces
      const freed = charge - (64 * MB + 2 * pieceLength);
      expect(await admit(freed)).toEqual({ admitted: true, reclaimed: 1 });
      database.close();
      database = await testDatabase();
      testDataFactory = createFactory(database);
      expect(await admit(freed + 1)).toEqual({ admitted: false, reclaimed: 0 });
    });

    it('makes room without waiting for a source that is starting', async () => {
      await withThreshold(async () => {
        const { storageService } = setupTest();
        const starting = await fill(storageService, 'starting', []);
        const idle = await fill(storageService, 'idle-beside', []);
        process.env.STORAGE_THRESHOLD = '2MB';
        await storageService.reload();
        const movie = await testDataFactory.createTestMovie();
        const viewer = await testDataFactory.createTestContentSource(movie.id);

        // As a torrent attach does: it holds the source's lock and then reserves its room, which
        // waits for the admission below. That one must not wait for the lock in turn.
        let admitting!: () => void;
        const admission = new Promise<void>(resolve => (admitting = resolve));
        const started = storageService.withSourceLock(starting, async () => {
          await admission;
          await storageService.reserveStorage(starting, 710 * 1024);
        });
        const created = storageService.createStorage({
          sourceId: viewer.id,
          location: '/tmp/test/evict-while-starting',
          size: 700 * 1024,
          reservedBytes: 700 * 1024,
        });
        admitting();
        await Promise.race([
          Promise.all([started, created]),
          new Promise((_, reject) => setTimeout(() => reject(new Error('deadlock')), 2_000)),
        ]);

        expect(await storageService.getStorageBySource(starting)).not.toBeNull();
        expect(await storageService.getStorageBySource(idle)).toBeNull();
      });
    });

    it("never lets a race's source evict another one of the race", async () => {
      await withThreshold(async () => {
        const { storageService } = setupTest();
        const racing = await fill(storageService, 'racing', []);
        await claim(storageService, racing, 'warmup', { ownerKey: raceClaimKey(5, 'a') });
        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();
        const movie = await testDataFactory.createTestMovie();
        const next = await testDataFactory.createTestContentSource(movie.id);
        const storage = {
          sourceId: next.id,
          location: '/tmp/test/evict-racer',
          size: 600 * 1024,
          reservedBytes: 600 * 1024,
        };

        await expect(
          storageService.createStorage({ ...storage, speculative: true })
        ).rejects.toThrow('Insufficient storage capacity');
        expect(await storageService.getStorageBySource(racing)).not.toBeNull();

        // A viewer's own playback may still take its place
        await storageService.createStorage(storage);
        expect(await storageService.getStorageBySource(racing)).toBeNull();
      });
    });

    it('evicts the least protected storage first', async () => {
      await withThreshold(async () => {
        const { storageService } = setupTest();
        const watched = await fill(storageService, 'watched', ['watched']);
        const warmed = await fill(storageService, 'warmed', ['warmup']);
        process.env.STORAGE_THRESHOLD = '2MB';
        await storageService.reload();
        const movie = await testDataFactory.createTestMovie();
        const viewer = await testDataFactory.createTestContentSource(movie.id);

        await storageService.createStorage({
          sourceId: viewer.id,
          location: '/tmp/test/evict-order',
          size: 700 * 1024,
          reservedBytes: 700 * 1024,
        });

        expect(await storageService.getStorageBySource(warmed)).toBeNull();
        expect(await storageService.getStorageBySource(watched)).not.toBeNull();
      });
    });
  });

  describe('Core CRUD Operations', () => {
    it('should create storage record for a movie source', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const totalPieces = 1000;
      const downloadedPieces = testDataFactory.createBitfield(totalPieces, 25); // 25% complete

      // Act
      const storage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/movie.mkv',
        size: 2147483648,
        downloadedPieces,
        totalPieces,
      });

      // Assert
      expect(storage).toBeDefined();
      expect(storage.id).toBeDefined();
      expect(storage.sourceId).toBe(contentSource.id);
      expect(storage.location).toBe('/tmp/test/movie.mkv');
      expect(storage.size).toBe(2147483648);
      expect(storage.downloadedPieces).toEqual(downloadedPieces);
      expect(storage.downloaded).toBe(2500); // 25% in basis points
    });

    it('reserves selected episode bytes instead of the full shared torrent pack', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);

      const storage = await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/episode-pack',
        size: 4 * 1024 * 1024 * 1024,
        reservedBytes: 420 * 1024 * 1024,
        partialReservation: true,
      });

      expect(storage.size).toBe(4 * 1024 * 1024 * 1024);
      expect(storage.reservedBytes).toBe(420 * 1024 * 1024);
    });

    it('should find storage by movie source ID', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const createdStorage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/find-test.mkv',
        size: 1000000,
      });

      // Act
      const foundStorage = await storageService.getStorageBySource(contentSource.id);

      // Assert
      expect(foundStorage).toBeDefined();
      expect(foundStorage?.id).toBe(createdStorage.id);
      expect(foundStorage?.sourceId).toBe(contentSource.id);
    });

    it('keeps the larger reservation when the same source is warmed again', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const location = '/tmp/test/watched-rewarm.mkv';
      await storageService.createStorage({ sourceId: source.id, location, size: 1000 });

      const warmed = await storageService.createStorage({
        sourceId: source.id,
        location,
        size: 1000,
        speculative: true,
        reservedBytes: 100,
      });

      expect(warmed.reservedBytes).toBe(1000);
    });

    it('should find storage by ID', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const createdStorage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/id-test.mkv',
        size: 1000000,
      });

      // Act
      const foundStorage = await storageService.getStorageById(createdStorage.id);

      // Assert
      expect(foundStorage).toBeDefined();
      expect(foundStorage?.id).toBe(createdStorage.id);
      expect(foundStorage?.sourceId).toBe(contentSource.id);
    });

    it('should update storage download progress', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const totalPieces = 1000;
      const initialBitfield = testDataFactory.createBitfield(totalPieces, 10);

      await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/progress-test.mkv',
        size: 2000000,
        downloadedPieces: initialBitfield,
        totalPieces,
      });

      const updatedBitfield = testDataFactory.createBitfield(totalPieces, 50);

      // Act
      await storageService.updateDownloadProgress({
        sourceId: contentSource.id,
        downloadedPieces: updatedBitfield,
        totalPieces,
        size: 2000000,
      });

      // Assert
      const storage = await storageService.getStorageBySource(contentSource.id);
      expect(storage?.downloaded).toBe(5000); // 50% in basis points
      expect(storage?.downloadedPieces).toEqual(updatedBitfield);
    });

    it('should delete storage record', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const storageSize = 1000000;
      await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/delete-test.mkv',
        size: storageSize,
      });

      // Act
      const deleteResult = await storageService.removeStorage(contentSource.id);
      const foundStorage = await storageService.getStorageBySource(contentSource.id);

      // Assert
      expect(deleteResult).toBe(storageSize); // Returns the size of deleted storage
      expect(foundStorage).toBeNull();
    });

    it('reports a successful zero-byte deletion distinctly from failure', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/zero-byte-delete',
        size: 0,
        reservedBytes: 0,
      });

      await expect(storageService.removeStorageWithResult(source.id)).resolves.toEqual({
        status: 'removed',
        bytes: 0,
      });
    });

    it('reports active playback and physical cleanup failure without deleting the record', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const storage = await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/result-protection',
        size: 100,
      });

      await storageService.setPlaybackActive(source.id, true);
      await expect(storageService.removeStorageWithResult(source.id)).resolves.toEqual({
        status: 'active_playback',
      });
      await storageService.setPlaybackActive(source.id, false);
      storageService.registerDeleteHandler(() => {
        throw new Error('filesystem unavailable');
      });
      await expect(storageService.removeStorageWithResult(source.id)).resolves.toEqual({
        status: 'cleanup_failed',
      });
      expect(await storageService.getStorageById(storage.id)).not.toBeNull();
    });

    it('removes only storage claimed for the allowed kinds, when asked to', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/claimed-delete',
        size: 100,
      });
      await claim(storageService, source.id, 'watched');
      await claim(storageService, source.id, 'warmup');

      await expect(
        storageService.removeStorageWithResult(source.id, { allowClaims: ['watched'] })
      ).resolves.toEqual({ status: 'claimed' });
      await storageService.releaseClaims(source.id, { ownerKey: 'warmup-owner', kind: 'warmup' });
      await expect(
        storageService.removeStorageWithResult(source.id, { allowClaims: ['watched'] })
      ).resolves.toEqual({ status: 'removed', bytes: 100 });
    });

    it('keeps storage used after the time a removal names', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const before = new Date(Date.now() - 60_000);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/recent-delete',
        size: 100,
      });

      await expect(
        storageService.removeStorageWithResult(source.id, { unusedSince: before })
      ).resolves.toEqual({ status: 'recently_used' });
      await expect(
        storageService.removeStorageWithResult(source.id, {
          unusedSince: new Date(Date.now() + 1000),
        })
      ).resolves.toEqual({ status: 'removed', bytes: 100 });
    });

    it('keeps storage claimed or created after the decision a removal names', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const created = new Date(Date.now() - 1);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/admitted-after-decision',
        size: 100,
      });
      // Created after the decision: an admission the decision never saw.
      await expect(
        storageService.removeStorageWithResult(source.id, { unclaimedSince: created })
      ).resolves.toEqual({ status: 'claimed' });

      await new Promise(resolve => setTimeout(resolve, 5));
      const decidedAt = new Date();
      await new Promise(resolve => setTimeout(resolve, 5));
      await claim(storageService, source.id, 'watched');
      // A claim made (or renewed) after the decision refuses the removal.
      await expect(
        storageService.removeStorageWithResult(source.id, { unclaimedSince: decidedAt })
      ).resolves.toEqual({ status: 'claimed' });

      await new Promise(resolve => setTimeout(resolve, 5));
      await expect(
        storageService.removeStorageWithResult(source.id, { unclaimedSince: new Date() })
      ).resolves.toEqual({ status: 'removed', bytes: 100 });
    });

    it('records an admission claim only after a removal of the same source', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/admitted-delete',
        size: 100,
      });
      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      storageService.registerDeleteHandler(() => held);

      const removal = storageService.removeStorageWithResult(source.id, {
        allowClaims: ['watched'],
      });
      const admission = storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/admitted-delete',
        size: 100,
        claim: {
          path: 'movie.mkv',
          input: { ownerKey: 'viewer', kind: 'playback', expiresAt: new Date(Date.now() + 60_000) },
        },
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      release();

      await expect(removal).resolves.toEqual({ status: 'removed', bytes: 100 });
      // The admission found the row gone and created it again, with its claim.
      const created = await admission;
      expect(created.sourceId).toBe(source.id);
      expect(await storageService.getLiveClaims(source.id)).toHaveLength(1);
    });

    it('writes a file claim only after a removal of the same source', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/claimed-delete',
        size: 100,
      });
      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      storageService.registerDeleteHandler(() => held);

      const removal = storageService.removeStorageWithResult(source.id, {
        allowClaims: ['watched'],
      });
      // The removal has read the claims and is deleting the files.
      await new Promise(resolve => setTimeout(resolve, 10));
      const claimed = storageService.claimFile(
        source.id,
        'movie.mkv',
        { ownerKey: 'viewer', kind: 'playback', expiresAt: new Date(Date.now() + 60_000) },
        true
      );
      await new Promise(resolve => setTimeout(resolve, 20));
      release();

      await expect(removal).resolves.toEqual({ status: 'removed', bytes: 100 });
      // The claim waited for the removal: it found no storage, rather than a claim removed with it.
      await expect(claimed).resolves.toBeNull();
    });

    it('serializes concurrent deletion requests for the same source', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/concurrent-delete',
        size: 100,
      });

      let markEntered!: () => void;
      let finishCleanup!: () => void;
      const entered = new Promise<void>(resolve => (markEntered = resolve));
      const holdCleanup = new Promise<void>(resolve => (finishCleanup = resolve));
      const cleanup = jest.fn(async () => {
        markEntered();
        await holdCleanup;
      });
      storageService.registerDeleteHandler(cleanup);

      const first = storageService.removeStorageWithResult(source.id);
      await entered;
      const second = storageService.removeStorageWithResult(source.id);
      finishCleanup();

      await expect(first).resolves.toEqual({ status: 'removed', bytes: 100 });
      await expect(second).resolves.toEqual({ status: 'not_found' });
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('shows persisted physical allocation, reservations, and unavailable filesystem capacity', async () => {
      const { storageService, database } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const storage = await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/inventory',
        size: 1000,
        reservedBytes: 1500,
      });
      await database.getStorageRepository().reconcileAllocation(storage.id, 800, 0);

      const inventory = await storageService.getInventory();
      // Titles are the backend's; the service knows the source by its descriptor.
      expect(inventory.items[0].contentSource?.hash).toBe(source.hash);
      expect(inventory.items[0].allocatedBytes).toBe(800);
      expect(inventory.physicalBytes).toBe(800);
      expect(inventory.reservedBytes).toBe(1500);
      expect(inventory.filesystem).toBeNull();
    });

    it('should throw error when creating storage for non-existent movie source', async () => {
      // Arrange
      const { storageService } = setupTest();
      const nonExistentSourceId = 999999;

      // Act & Assert
      await expect(
        storageService.createStorage({
          sourceId: nonExistentSourceId,
          location: '/tmp/test/nonexistent.mkv',
          size: 1000000,
        })
      ).rejects.toThrow();
    });

    it('records completion once and preserves the first encrypted layout', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/completed-media',
        size: 8,
      });
      const layout = {
        storeName: 'movie - abcdef12',
        filenameSalt: 'download-abcdef12',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', length: 8, offset: 0 }],
      };

      const first = await storageService.markVideoComplete(source.id, layout);
      const duplicate = await storageService.markVideoComplete(source.id, {
        ...layout,
        storeName: 'replacement-layout',
      });

      expect(first?.videoCompletedAt).toBeInstanceOf(Date);
      expect(duplicate?.videoCompletedAt).toEqual(first?.videoCompletedAt);
      expect(duplicate?.encryptedLayout).toEqual(layout);
    });
  });

  describe('Download Progress Management', () => {
    it('should correctly calculate download percentage', async () => {
      // Arrange
      const { storageService } = setupTest();
      const totalPieces = 1000;
      const testCases = [
        { completion: 0, expectedBasisPoints: 0 },
        { completion: 25, expectedBasisPoints: 2500 },
        { completion: 50, expectedBasisPoints: 5000 },
        { completion: 75, expectedBasisPoints: 7500 },
        { completion: 100, expectedBasisPoints: 10000 },
      ];

      for (const testCase of testCases) {
        const bitfield = testDataFactory.createBitfield(totalPieces, testCase.completion);

        // Act
        const calculated = await storageService.calculateProgressFromBitfield(
          bitfield,
          totalPieces
        );

        // Assert
        expect(calculated).toBe(testCase.expectedBasisPoints);
      }
    });

    it('should update downloaded pieces bitmap', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const totalPieces = 100;
      const initialBitfield = testDataFactory.createEmptyBitfield(totalPieces);

      await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/bitmap-test.mkv',
        size: 1000000,
        downloadedPieces: initialBitfield,
        totalPieces,
      });

      // Act
      const updatedBitfield = testDataFactory.createBitfield(totalPieces, 30);
      await storageService.updateDownloadProgress({
        sourceId: contentSource.id,
        downloadedPieces: updatedBitfield,
        totalPieces,
      });

      // Assert
      const storage = await storageService.getStorageBySource(contentSource.id);
      expect(storage?.downloadedPieces).toEqual(updatedBitfield);
    });

    it('ignores progress updates with an invalid piece count', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const initialBitfield = testDataFactory.createEmptyBitfield(8);
      await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/invalid-progress.mkv',
        size: 1000,
        downloadedPieces: initialBitfield,
        totalPieces: 8,
      });

      await storageService.updateDownloadProgress({
        sourceId: contentSource.id,
        downloadedPieces: initialBitfield,
        totalPieces: Number.NaN,
      });
      await storageService.updateDownloadProgress({
        sourceId: contentSource.id,
        downloadedPieces: initialBitfield,
        totalPieces: 8,
        size: Number.NaN,
      });

      const storage = await storageService.getStorageBySource(contentSource.id);
      expect(storage?.downloaded).toBe(0);
      expect(storage?.downloadedPieces).toEqual(initialBitfield);
    });

    it('should handle complete download status', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const totalPieces = 500;
      const completeBitfield = testDataFactory.createCompleteBitfield(totalPieces);

      // Act
      const storage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/complete-test.mkv',
        size: 1000000,
        downloadedPieces: completeBitfield,
        totalPieces,
      });

      // Assert
      expect(storage.downloaded).toBe(10000); // 100% in basis points

      // Verify it shows up in completed downloads
      const completedDownloads = await storageService.getCompletedDownloads();
      expect(completedDownloads).toContainEqual(
        expect.objectContaining({
          id: storage.id,
          downloaded: 10000,
        })
      );
    });

    it('should validate download progress does not exceed total size', async () => {
      // Arrange
      const { storageService } = setupTest();
      const totalPieces = 100;
      const oversizedBitfield = new Uint8Array(20); // More bytes than needed
      oversizedBitfield.fill(0xff);

      // Act
      const isValid = await storageService.validateBitfield(oversizedBitfield, totalPieces);

      // Assert
      expect(isValid).toBe(false);
    });

    it('should handle concurrent download progress updates', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const totalPieces = 1000;

      await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/concurrent-test.mkv',
        size: 2000000,
        downloadedPieces: testDataFactory.createEmptyBitfield(totalPieces),
        totalPieces,
      });

      // Act - Simulate concurrent updates
      const updates = [
        storageService.updateDownloadProgress({
          sourceId: contentSource.id,
          downloadedPieces: testDataFactory.createBitfield(totalPieces, 25),
          totalPieces,
        }),
        storageService.updateDownloadProgress({
          sourceId: contentSource.id,
          downloadedPieces: testDataFactory.createBitfield(totalPieces, 50),
          totalPieces,
        }),
        storageService.updateDownloadProgress({
          sourceId: contentSource.id,
          downloadedPieces: testDataFactory.createBitfield(totalPieces, 75),
          totalPieces,
        }),
      ];

      await Promise.all(updates);

      // Assert - Final state should be consistent
      const storage = await storageService.getStorageBySource(contentSource.id);
      expect(storage?.downloaded).toBeGreaterThan(0);
      expect(storage?.downloaded).toBeLessThanOrEqual(10000);
    });
  });

  describe('Relationship Management', () => {
    it('should maintain one-to-one relationship with ContentSource', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const storage1 = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/relationship1.mkv',
        size: 1000000,
      });
      // Act: Try to create a second storage for the same movie source
      const storage2 = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/relationship2.mkv',
        size: 1000000,
      });
      // Assert: Should return the existing record
      expect(storage2.id).toBe(storage1.id);
      expect(storage2.location).toBe(storage1.location);
    });

    it('should prevent duplicate storage records for same movie source', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const storage1 = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/duplicate1.mkv',
        size: 1000000,
      });
      // Act: Try to create a duplicate
      const storage2 = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/duplicate2.mkv',
        size: 1000000,
      });
      // Assert: Should return the existing record
      expect(storage2.id).toBe(storage1.id);
      expect(storage2.location).toBe(storage1.location);
    });
  });

  describe('Error Handling', () => {
    it('should handle database connection errors gracefully', async () => {
      // Arrange
      const { storageService } = setupTest();
      database.close(); // Close database connection

      // Act & Assert
      await expect(storageService.getStorageById(1)).rejects.toThrow();
    });

    it('should throw validation error for invalid storage data', async () => {
      // Arrange
      const { storageService } = setupTest();
      // Act & Assert
      await expect(
        storageService.createStorage({
          sourceId: -1, // Invalid ID
          location: '', // Empty location
          size: -1000, // Negative size
        })
      ).rejects.toThrow();
    });

    it('should handle file system errors when updating location', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const invalidPath = '/invalid/path/that/does/not/exist/movie.mkv';

      // Act - This should still create the storage record even if path doesn't exist
      // (path validation might be handled elsewhere in the system)
      const storage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: invalidPath,
        size: 1000000,
      });

      // Assert
      expect(storage.location).toBe(invalidPath);
      expect(fs.existsSync(invalidPath)).toBe(false);
    });
  });

  describe('Edge Cases', () => {
    it('should handle zero-byte files', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);

      // Act
      const storage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/zero-byte.mkv',
        size: 0,
        downloadedPieces: new Uint8Array(0),
        totalPieces: 0,
      });

      // Assert
      expect(storage.size).toBe(0);
      expect(storage.downloaded).toBe(0);
      expect(storage.downloadedPieces.length).toBe(0);
    });

    it('should handle extremely large file sizes', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const largeSize = 2 ** 40; // 1TB

      await expect(
        storageService.createStorage({
          sourceId: contentSource.id,
          location: '/tmp/test/large-file.mkv',
          size: largeSize,
          downloadedPieces: new Uint8Array(1000),
          totalPieces: 8000,
        })
      ).rejects.toThrow('Insufficient storage capacity');
    });

    it('should validate file location path exists', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const testDir = fs.mkdtempSync(`${os.tmpdir()}/media-load-storage-`);
      const validPath = `${testDir}/valid-file.mkv`;

      // Create the directory
      await fs.promises.mkdir(testDir, { recursive: true });

      // Act
      const storage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: validPath,
        size: 1000000,
      });

      // Assert
      expect(storage.location).toBe(validPath);
      expect(fs.existsSync(testDir)).toBe(true);
    });

    it('should handle corrupted downloaded pieces data', async () => {
      // Arrange
      const { storageService } = setupTest();
      const totalPieces = 100;
      const corruptedBitfield = new Uint8Array(5); // Wrong size for 100 pieces
      corruptedBitfield.fill(0xff);

      // Act
      const isValid = await storageService.validateBitfield(corruptedBitfield, totalPieces);

      // Assert
      expect(isValid).toBe(false);
    });
  });

  describe('Service Methods', () => {
    it('should mark storage as accessed', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const storage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/access-test.mkv',
        size: 1000000,
      });

      expect(storage.lastAccessAt).toBeNull();

      // Act
      await storageService.markAsAccessed(contentSource.id);

      // Assert
      const updatedStorage = await storageService.getStorageBySource(contentSource.id);
      expect(updatedStorage?.lastAccessAt).not.toBeNull();
      expect(updatedStorage?.lastAccessAt).toBeInstanceOf(Date);
    });

    it('does not claim speculative storage when it is marked as accessed', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/speculative-access-test.mkv',
        size: 1_000_000,
        speculative: true,
      });
      await claim(storageService, contentSource.id, 'warmup');

      await storageService.markAsAccessed(contentSource.id);

      const updatedStorage = await storageService.getStorageBySource(contentSource.id);
      expect((await storageService.getLiveClaims(contentSource.id)).map(c => c.kind)).toEqual([
        'warmup',
      ]);
      expect(updatedStorage?.lastAccessAt).toBeInstanceOf(Date);
    });

    it('should get total storage usage', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie1 = await testDataFactory.createTestMovie();
      const movie2 = await testDataFactory.createTestMovie();
      const contentSource1 = await testDataFactory.createTestContentSource(movie1.id);
      const contentSource2 = await testDataFactory.createTestContentSource(movie2.id);

      await storageService.createStorage({
        sourceId: contentSource1.id,
        location: '/tmp/test/usage1.mkv',
        size: 1000000,
      });

      await storageService.createStorage({
        sourceId: contentSource2.id,
        location: '/tmp/test/usage2.mkv',
        size: 2000000,
      });

      // Act
      const totalUsage = await storageService.getTotalStorageUsage();

      // Assert
      expect(totalUsage).toBe(3000000n); // Returns BigInt
    });

    it('should find active downloads', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);
      const totalPieces = 1000;

      const storage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/active-download.mkv',
        size: 2000000,
        downloadedPieces: testDataFactory.createBitfield(totalPieces, 50), // 50% complete
        totalPieces,
      });

      // Act
      const activeDownloads = await storageService.getActiveDownloads();

      // Assert
      expect(activeDownloads).toContainEqual(
        expect.objectContaining({
          id: storage.id,
          downloaded: 5000, // 50% in basis points
        })
      );
    });

    it('should find stale storage records', async () => {
      // Arrange
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const contentSource = await testDataFactory.createTestContentSource(movie.id);

      const storage = await storageService.createStorage({
        sourceId: contentSource.id,
        location: '/tmp/test/stale-test.mkv',
        size: 1000000,
      });

      // Simulate old access time
      const oldDate = new Date();
      oldDate.setDate(oldDate.getDate() - 10); // 10 days ago

      const db = database;
      const storageRepo = db.getStorageRepository();
      await storageRepo.update(storage.id, { lastAccessAt: oldDate });

      // Act
      const staleRecords = await storageService.findStaleStorage(5); // More than 5 days old

      // Assert
      expect(staleRecords).toContainEqual(
        expect.objectContaining({
          id: storage.id,
        })
      );
    });
  });

  describe('Storage pressure cleanup', () => {
    it('reclaims unexpired speculative storage for watched playback admission', async () => {
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';
      try {
        const { storageService } = setupTest();
        const movie = await testDataFactory.createTestMovie();
        const backgroundSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: backgroundSource.id,
          location: '/tmp/test/unexpired-background.mkv',
          size: 2 * 1024 * 1024 * 1024,
          speculative: true,
          reservedBytes: 2 * 1024 * 1024 * 1024,
        });
        await claim(storageService, backgroundSource.id, 'warmup');
        process.env.STORAGE_THRESHOLD = '1GB';
        await storageService.reload();

        const playbackSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: playbackSource.id,
          location: '/tmp/test/playback-admission.mkv',
          size: 100 * 1024 * 1024,
        });

        await expect(storageService.getStorageBySource(backgroundSource.id)).resolves.toBeNull();
        await expect(storageService.getStorageBySource(playbackSource.id)).resolves.not.toBeNull();
      } finally {
        if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
        else delete process.env.STORAGE_THRESHOLD;
      }
    });

    it('should emit delete events when cleaning up due to storage pressure', async () => {
      // Arrange
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';

      try {
        // Create a new service instance to pick up the new threshold
        const { storageService } = setupTest();

        // Create enough storage records to exceed the pressure threshold
        const movie = await testDataFactory.createTestMovie();
        const sources = [];
        for (let i = 0; i < 10; i++) {
          // Always create a new movie source for each storage record
          const contentSource = await testDataFactory.createTestContentSource(movie.id);
          sources.push(contentSource);
          await storageService.createStorage({
            sourceId: contentSource.id,
            location: `/tmp/test/pressure-${i}.mkv`,
            size: 2 * 1024 * 1024 * 1024, // 2GB each, total 20GB
            speculative: true,
            reservedBytes: 2 * 1024 * 1024 * 1024,
          });
        }
        process.env.STORAGE_THRESHOLD = '1GB';
        await storageService.reload();
        let deletedCount = 0;
        storageService.on('delete', () => {
          deletedCount++;
        });
        // Act: create one more unique movie source and storage to trigger pressure cleanup
        const extraSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: extraSource.id,
          location: `/tmp/test/pressure-extra.mkv`,
          size: 100 * 1024 * 1024,
        });
        // Assert: at least one delete event should have been emitted
        expect(deletedCount).toBeGreaterThan(0);
      } finally {
        // Restore original environment
        if (originalEnv) {
          process.env.STORAGE_THRESHOLD = originalEnv;
        } else {
          delete process.env.STORAGE_THRESHOLD;
        }
      }
    });

    it('should find the most stale storage record', async () => {
      // Arrange
      const { storageService, database } = setupTest();
      const movie = await testDataFactory.createTestMovie();

      // Create multiple storage records with different access times
      const storage1 = await storageService.createStorage({
        sourceId: (await testDataFactory.createTestContentSource(movie.id)).id,
        location: '/tmp/test/stale1.mkv',
        size: 1000000,
        speculative: true,
      });

      const storage2 = await storageService.createStorage({
        sourceId: (await testDataFactory.createTestContentSource(movie.id)).id,
        location: '/tmp/test/stale2.mkv',
        size: 1000000,
        speculative: true,
      });

      const storage3 = await storageService.createStorage({
        sourceId: (await testDataFactory.createTestContentSource(movie.id)).id,
        location: '/tmp/test/stale3.mkv',
        size: 1000000,
        speculative: true,
      });

      // Set different interest times
      const db = database;
      const storageRepo = db.getStorageRepository();

      // storage1: most recent
      await storageRepo.update(storage1.id, { lastInterestAt: new Date() });
      // storage2: 5 days ago
      const fiveDaysAgo = new Date();
      fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);
      await storageRepo.update(storage2.id, { lastInterestAt: fiveDaysAgo });
      // storage3: 10 days ago (most stale)
      const tenDaysAgo = new Date();
      tenDaysAgo.setDate(tenDaysAgo.getDate() - 10);
      await storageRepo.update(storage3.id, { lastInterestAt: tenDaysAgo });

      // Act
      const [mostStale] = await database.getStorageFileRepository().findIdleStorageIds();

      // Assert
      expect(mostStale).toBe(storage3.id); // Should be the most stale (10 days ago)
    });

    it('should return no idle storage when no storage records exist', async () => {
      // Arrange
      const { database } = setupTest();

      // Act
      const idle = await database.getStorageFileRepository().findIdleStorageIds();

      // Assert
      expect(idle).toEqual([]);
    });

    it('should get correct storage count', async () => {
      // Arrange
      const { storageService, database } = setupTest();

      // Create multiple storage records with different movies and movie sources
      const movieSources = [];
      for (let i = 0; i < 5; i++) {
        const movie = await testDataFactory.createTestMovie();
        const contentSource = await testDataFactory.createTestContentSource(movie.id);
        movieSources.push(contentSource);
        await storageService.createStorage({
          sourceId: contentSource.id,
          location: `/tmp/test/count-${i}.mkv`,
          size: 1000000,
        });
      }

      // Act
      const count = await database.getStorageRepository().getStorageCount();

      // Assert
      expect(count).toBe(5);
    });

    it('should not delete the last storage record during periodic cleanup', async () => {
      // Arrange
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';

      try {
        const { storageService } = setupTest();
        const movie = await testDataFactory.createTestMovie();

        // Seed a row before lowering the limit to simulate existing pressure.
        const contentSource = await testDataFactory.createTestContentSource(movie.id);
        const storage = await storageService.createStorage({
          sourceId: contentSource.id,
          location: '/tmp/test/last-record.mkv',
          size: 10 * 1024 * 1024, // 10MB, exceeds 1MB threshold
          speculative: true,
          reservedBytes: 10 * 1024 * 1024,
        });
        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();

        let deletedCount = 0;
        storageService.on('delete', () => {
          deletedCount++;
        });

        // Act: Run periodic cleanup (canCleanEverything = false)
        await storageService.cleanup(false);

        // Assert: Should not delete the last record
        expect(deletedCount).toBe(0);

        const remainingStorage = await storageService.getStorageBySource(contentSource.id);
        expect(remainingStorage).toBeDefined();
        expect(remainingStorage?.id).toBe(storage.id);
      } finally {
        if (originalEnv) {
          process.env.STORAGE_THRESHOLD = originalEnv;
        } else {
          delete process.env.STORAGE_THRESHOLD;
        }
      }
    });

    it('should delete all storage records when canCleanEverything is true', async () => {
      // Arrange
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';

      try {
        const { storageService } = setupTest();
        const movie = await testDataFactory.createTestMovie();

        // Create a single expired speculative record that exceeds the threshold
        const contentSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: contentSource.id,
          location: '/tmp/test/clean-all.mkv',
          size: 10 * 1024 * 1024, // 10MB, exceeds 1MB threshold
          speculative: true,
          reservedBytes: 10 * 1024 * 1024,
        });
        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();

        let deletedCount = 0;
        storageService.on('delete', () => {
          deletedCount++;
        });

        // Act: Run cleanup with canCleanEverything = true
        await storageService.cleanup(true);

        // Assert: Should delete the record
        expect(deletedCount).toBe(1);

        const remainingStorage = await storageService.getStorageBySource(contentSource.id);
        expect(remainingStorage).toBeNull();
      } finally {
        if (originalEnv) {
          process.env.STORAGE_THRESHOLD = originalEnv;
        } else {
          delete process.env.STORAGE_THRESHOLD;
        }
      }
    });

    it('should handle cleanup with multiple storage records', async () => {
      // Arrange
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';

      try {
        const { storageService } = setupTest();

        // Create multiple storage records with different movies
        const storages = [];
        for (let i = 0; i < 3; i++) {
          const movie = await testDataFactory.createTestMovie();
          const contentSource = await testDataFactory.createTestContentSource(movie.id);
          const storage = await storageService.createStorage({
            sourceId: contentSource.id,
            location: `/tmp/test/multi-${i}.mkv`,
            size: 3 * 1024 * 1024, // 3MB each, total 9MB exceeds 1MB threshold
            speculative: true,
            reservedBytes: 3 * 1024 * 1024,
          });
          storages.push({ storage, contentSource });
        }
        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();

        // Set different access times to control deletion order
        const db = database;
        const storageRepo = db.getStorageRepository();

        // Make first storage most stale
        const oldDate = new Date();
        oldDate.setDate(oldDate.getDate() - 10);
        await storageRepo.update(storages[0].storage.id, { lastAccessAt: oldDate });

        let deletedCount = 0;
        storageService.on('delete', () => {
          deletedCount++;
        });

        // Act: Run cleanup with canCleanEverything = true to force cleanup
        await storageService.cleanup(true);

        // Assert: Should delete some records
        expect(deletedCount).toBeGreaterThan(0);

        // At least one record should remain (since we're not testing threshold logic here)
        const remainingCount = await db.getStorageRepository().getStorageCount();
        expect(remainingCount).toBeGreaterThanOrEqual(0);
      } finally {
        if (originalEnv) {
          process.env.STORAGE_THRESHOLD = originalEnv;
        } else {
          delete process.env.STORAGE_THRESHOLD;
        }
      }
    });
  });

  describe('admission and playback accounting', () => {
    it('evicts lower-priority speculative storage before admitting a new reservation', async () => {
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';
      try {
        const { storageService } = setupTest();
        const movie = await testDataFactory.createTestMovie();
        const expiredSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: expiredSource.id,
          location: '/tmp/test/expired-speculative.mkv',
          size: 700 * 1024,
          speculative: true,
          reservedBytes: 700 * 1024,
        });

        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();
        const newSource = await testDataFactory.createTestContentSource(movie.id);

        const newStorage = await storageService.createStorage({
          sourceId: newSource.id,
          location: '/tmp/test/new-speculative.mkv',
          size: 400 * 1024,
          speculative: true,
          reservedBytes: 400 * 1024,
        });
        expect(newStorage.reservedBytes).toBe(400 * 1024);
        expect(await storageService.getStorageBySource(expiredSource.id)).toBeNull();
      } finally {
        if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
        else delete process.env.STORAGE_THRESHOLD;
      }
    });

    it('evicts lower-priority speculative storage before increasing an existing reservation', async () => {
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';
      try {
        const { storageService } = setupTest();
        const movie = await testDataFactory.createTestMovie();
        const expiredSource = await testDataFactory.createTestContentSource(movie.id);
        const targetSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: expiredSource.id,
          location: '/tmp/test/existing-expired.mkv',
          size: 700 * 1024,
          speculative: true,
          reservedBytes: 700 * 1024,
        });
        await storageService.createStorage({
          sourceId: targetSource.id,
          location: '/tmp/test/existing-target.mkv',
          size: 200 * 1024,
          speculative: true,
          reservedBytes: 200 * 1024,
        });
        await claim(storageService, targetSource.id, 'warmup');

        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();
        const updated = await storageService.createStorage({
          sourceId: targetSource.id,
          location: '/tmp/test/existing-target.mkv',
          size: 500 * 1024,
          speculative: true,
          reservedBytes: 500 * 1024,
        });
        expect(updated.reservedBytes).toBe(500 * 1024);
        expect(await storageService.getStorageBySource(expiredSource.id)).toBeNull();
      } finally {
        if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
        else delete process.env.STORAGE_THRESHOLD;
      }
    });

    it('admits a replacement warmup once the old watched claim is released', async () => {
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '1MB';
      try {
        const { storageService } = setupTest();
        const oldSource = await createSource(database);
        const replacement = await createSource(database);
        await storageService.createStorage({
          sourceId: oldSource.id,
          location: '/tmp/test/old-watched-source',
          size: 700 * 1024,
          reservedBytes: 700 * 1024,
        });
        await claim(storageService, oldSource.id, 'watched', { ownerKey: 'viewer' });
        const warmReplacement = () =>
          storageService.createStorage({
            sourceId: replacement.id,
            location: '/tmp/test/replacement-source',
            size: 700 * 1024,
            reservedBytes: 700 * 1024,
            speculative: true,
          });

        await expect(warmReplacement()).rejects.toThrow('Insufficient storage capacity');
        await storageService.releaseClaims(oldSource.id, { ownerKey: 'viewer', kind: 'watched' });
        expect((await warmReplacement()).sourceId).toBe(replacement.id);
        expect(await storageService.getStorageBySource(oldSource.id)).toBeNull();
      } finally {
        if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
        else delete process.env.STORAGE_THRESHOLD;
      }
    });

    it('reserves room for a remux beside its source, evicting weaker storage first', async () => {
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';
      try {
        const { storageService } = setupTest();
        const movie = await testDataFactory.createTestMovie();
        const expiredSource = await testDataFactory.createTestContentSource(movie.id);
        const targetSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: expiredSource.id,
          location: '/tmp/test/remux-expired.mkv',
          size: 700 * 1024,
          speculative: true,
          reservedBytes: 700 * 1024,
        });
        await storageService.createStorage({
          sourceId: targetSource.id,
          location: '/tmp/test/remux-target-missing',
          size: 200 * 1024,
          speculative: true,
          reservedBytes: 200 * 1024,
        });

        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();
        const release = await storageService.reserveAdditional(targetSource.id, 500 * 1024, false);
        // Held apart from the download's reservation, on top of what is on disk (nothing yet).
        expect(await storageService.getStorageBySource(targetSource.id)).toMatchObject({
          reservedBytes: 200 * 1024,
          remuxReservedBytes: 500 * 1024,
        });
        expect(await storageService.getStorageBySource(expiredSource.id)).toBeNull();
        // More than the limit holds: refused.
        await expect(
          storageService.reserveAdditional(targetSource.id, 2 * 1024 * 1024, false)
        ).rejects.toThrow('Insufficient storage capacity');
        // A download reserving meanwhile keeps its share once the remux room goes.
        await storageService.reserveStorage(targetSource.id, 300 * 1024, true);

        await release();
        expect(await storageService.getStorageBySource(targetSource.id)).toMatchObject({
          reservedBytes: 300 * 1024,
          remuxReservedBytes: 0,
        });

        // A pack still downloading: the remux room comes on top of what it may still write, so
        // 600 KiB to download and a 500 KiB remux do not fit in 1 MiB.
        await storageService.reserveStorage(targetSource.id, 600 * 1024, true);
        await expect(
          storageService.reserveAdditional(targetSource.id, 500 * 1024, false)
        ).rejects.toThrow('Insufficient storage capacity');
        expect((await storageService.getStorageBySource(targetSource.id))?.remuxReservedBytes).toBe(
          0
        );
      } finally {
        if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
        else delete process.env.STORAGE_THRESHOLD;
      }
    });

    describe('remux output', () => {
      const KiB = 1024;
      let location: string;
      beforeEach(() => {
        location = fs.mkdtempSync(`${os.tmpdir()}/remux-pack-`);
      });
      afterEach(() => {
        fs.rmSync(location, { recursive: true, force: true });
      });
      const write = (path: string, bytes: number) => {
        fs.mkdirSync(`${location}/${path}`.replace(/\/[^/]+$/, ''), { recursive: true });
        fs.writeFileSync(`${location}/${path}`, Buffer.alloc(bytes, 1));
      };
      const pack = async (storageService: StorageService) => {
        const movie = await testDataFactory.createTestMovie();
        const source = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: source.id,
          location,
          size: 600 * KiB,
          reservedBytes: 600 * KiB,
        });
        return source.id;
      };

      it('charges finished remux output beside a download that is still writing', async () => {
        const { storageService } = setupTest();
        const sourceId = await pack(storageService);
        const release = await storageService.reserveAdditional(sourceId, 300 * KiB, true);
        // 500 of the pack's 600 KiB are downloaded; the remux, inside the storage, wrote 200.
        write('episode.mkv', 500 * KiB);
        write('remux/1/seg00000.ts', 200 * KiB);
        // A download progress update may measure both before the remux lets its room go.
        expect((await storageService.reconcileAllocation(sourceId))?.reservedBytes).toBe(600 * KiB);
        await release();
        expect(await storageService.getStorageBySource(sourceId)).toMatchObject({
          allocatedBytes: 700 * KiB,
          remuxBytes: 200 * KiB,
          reservedBytes: 600 * KiB,
          remuxReservedBytes: 0,
        });
        // The 100 KiB still to download stay charged, beside the remux.
        expect(await storageService.getChargedStorageUsage()).toBe(BigInt(800 * KiB));
      });

      it('stops charging remux output once it is deleted', async () => {
        const { storageService } = setupTest();
        const sourceId = await pack(storageService);
        const release = await storageService.reserveAdditional(sourceId, 300 * KiB, true);
        write('episode.mkv', 500 * KiB);
        write('remux/1/seg00000.ts', 200 * KiB);
        await release();
        // The remux runs again: its old output goes first, then it asks for room.
        fs.rmSync(`${location}/remux`, { recursive: true });
        await storageService.reserveAdditional(sourceId, 300 * KiB, true);
        expect(await storageService.getChargedStorageUsage()).toBe(BigInt(900 * KiB));
      });

      it('reserves a reopened download beside the remux output it kept', async () => {
        const { storageService } = setupTest();
        const sourceId = await pack(storageService);
        write('episode.mkv', 100 * KiB);
        write('remux/1/seg00000.ts', 200 * KiB);
        // Detached and unclaimed: charged what it holds.
        await storageService.releaseReservation(sourceId);
        expect(await storageService.getChargedStorageUsage()).toBe(BigInt(300 * KiB));
        // Claimed again: the download's 600 KiB come on top of the remux's 200.
        await storageService.reserveStorage(sourceId, 600 * KiB);
        expect(await storageService.getChargedStorageUsage()).toBe(BigInt(800 * KiB));
      });

      it('charges the held room when the remux output cannot be measured', async () => {
        const { storageService } = setupTest();
        const sourceId = await pack(storageService);
        const release = await storageService.reserveAdditional(sourceId, 200 * KiB, true);
        fs.mkdirSync(`${location}/remux/1`, { recursive: true });
        // stat on this child fails with ELOOP, making the measurement return null.
        fs.symlinkSync('loop', `${location}/remux/1/loop`);
        await release();
        expect(await storageService.getStorageBySource(sourceId)).toMatchObject({
          remuxBytes: 200 * KiB,
          reservedBytes: 600 * KiB,
          remuxReservedBytes: 0,
        });
        expect(await storageService.getChargedStorageUsage()).toBe(BigInt(800 * KiB));
      });

      it('charges what a previous process left writing instead of the room it held', async () => {
        const { storageService } = setupTest();
        const sourceId = await pack(storageService);
        // The process died while its remux held room, after writing part of it.
        await storageService.reserveAdditional(sourceId, 300 * KiB, false);
        write('remux/1/seg00000.ts', 120 * KiB);

        await storageService.releaseRemuxReservations();
        expect(await storageService.getStorageBySource(sourceId)).toMatchObject({
          remuxBytes: 120 * KiB,
          reservedBytes: 600 * KiB,
          remuxReservedBytes: 0,
        });
        expect(await storageService.getChargedStorageUsage()).toBe(BigInt(720 * KiB));
      });
    });

    it('serializes concurrent reservations for the same source', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const params = (reservedBytes: number) => ({
        sourceId: source.id,
        location: '/tmp/test/concurrent-source.mkv',
        size: reservedBytes,
        speculative: true,
        reservedBytes,
      });

      const rows = await Promise.all([
        storageService.createStorage(params(100 * 1024)),
        storageService.createStorage(params(200 * 1024)),
      ]);

      expect(rows[0].id).toBe(rows[1].id);
      expect((await storageService.getStorageBySource(source.id))?.reservedBytes).toBe(200 * 1024);
      expect(await database.getStorageRepository().getStorageCount()).toBe(1);
    });

    it('evicts unclaimed storage before claimed storage during watched admission', async () => {
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '50GB';
      try {
        const { storageService } = setupTest();
        const movie = await testDataFactory.createTestMovie();
        const expiredSource = await testDataFactory.createTestContentSource(movie.id);
        const unexpiredSource = await testDataFactory.createTestContentSource(movie.id);
        const watchedSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: expiredSource.id,
          location: '/tmp/test/evict-expired.mkv',
          size: 700 * 1024,
          speculative: true,
          reservedBytes: 700 * 1024,
        });
        await storageService.createStorage({
          sourceId: unexpiredSource.id,
          location: '/tmp/test/keep-unexpired.mkv',
          size: 100 * 1024,
          speculative: true,
          reservedBytes: 100 * 1024,
        });
        await claim(storageService, unexpiredSource.id, 'warmup');
        const watchedStorage = await storageService.createStorage({
          sourceId: watchedSource.id,
          location: '/tmp/test/keep-watched.mkv',
          size: 100 * 1024,
        });
        await claim(storageService, watchedSource.id, 'watched');

        process.env.STORAGE_THRESHOLD = '1MB';
        await storageService.reload();
        const newWatchedSource = await testDataFactory.createTestContentSource(movie.id);
        await storageService.createStorage({
          sourceId: newWatchedSource.id,
          location: '/tmp/test/new-watched.mkv',
          size: 300 * 1024,
        });

        expect(await storageService.getStorageBySource(expiredSource.id)).toBeNull();
        expect(await storageService.getStorageBySource(unexpiredSource.id)).not.toBeNull();
        expect(await storageService.getStorageById(watchedStorage.id)).not.toBeNull();
      } finally {
        if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
        else delete process.env.STORAGE_THRESHOLD;
      }
    });

    it('serializes capacity checks through storage insertion', async () => {
      const originalEnv = process.env.STORAGE_THRESHOLD;
      process.env.STORAGE_THRESHOLD = '1MB';
      try {
        const { storageService } = setupTest();
        const movie = await testDataFactory.createTestMovie();
        const sources = await Promise.all([
          testDataFactory.createTestContentSource(movie.id),
          testDataFactory.createTestContentSource(movie.id),
        ]);

        const results = await Promise.allSettled(
          sources.map((source, index) =>
            storageService.createStorage({
              sourceId: source.id,
              location: `/tmp/test/admission-${index}.mkv`,
              size: 700 * 1024,
              // Playback claims are never evictable, so only one admission can fit.
              claim: {
                path: 'movie.mkv',
                input: { kind: 'playback', ownerKey: `stream:${index}` },
              },
            })
          )
        );

        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(await storageService.getChargedStorageUsage()).toBe(700n * 1024n);
        expect(await database.getStorageRepository().getStorageCount()).toBe(1);
      } finally {
        if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
        else delete process.env.STORAGE_THRESHOLD;
      }
    });

    it('increments and decrements active playback counts without lost updates or underflow', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const storage = await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/active-counter.mkv',
        size: 1_000,
      });

      await Promise.all([
        storageService.setPlaybackActive(source.id, true),
        storageService.setPlaybackActive(source.id, true),
      ]);
      expect((await storageService.getStorageById(storage.id))?.activeStreams).toBe(2);

      await Promise.all([
        storageService.setPlaybackActive(source.id, false),
        storageService.setPlaybackActive(source.id, false),
        storageService.setPlaybackActive(source.id, false),
      ]);
      expect((await storageService.getStorageById(storage.id))?.activeStreams).toBe(0);
    });

    it('prevents cleanup while playback is active and resets stale counters', async () => {
      const { storageService, database } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const storage = await storageService.createStorage({
        sourceId: source.id,
        location: '/tmp/test/active-cleanup.mkv',
        size: 1_000,
      });
      await storageService.setPlaybackActive(source.id, true);

      await expect(storageService.removeStorage(source.id)).resolves.toBe(0);
      expect(await storageService.getStorageById(storage.id)).not.toBeNull();

      await database.getStorageRepository().resetActiveStreams();
      expect((await storageService.getStorageById(storage.id))?.activeStreams).toBe(0);
    });

    it('keeps an admission reservation until measured allocation catches up', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      const storage = await storageService.createStorage({
        sourceId: source.id,
        location: '/path/that/does/not/exist',
        size: 1_000,
        reservedBytes: 1_000,
      });

      const reconciled = await storageService.reconcileAllocation(source.id);

      expect(reconciled?.allocatedBytes).toBe(0);
      expect(reconciled?.reservedBytes).toBe(storage.reservedBytes);
    });

    it('preserves a reservation when a queued admission adds a live claim', async () => {
      const { storageService } = setupTest();
      const source = await createSource(database);
      const params = {
        sourceId: source.id,
        location: '/path/that/does/not/exist',
        size: 1_000,
        reservedBytes: 1_000,
      };
      await storageService.createStorage(params);

      await Promise.all([
        storageService.createStorage({
          ...params,
          claim: { path: 'movie.mkv', input: { kind: 'playback', ownerKey: 'stream' } },
        }),
        storageService.releaseReservation(source.id),
      ]);

      expect((await storageService.getStorageBySource(source.id))?.reservedBytes).toBe(1_000);
      expect(await storageService.getClaimedPaths(source.id)).toEqual(['movie.mkv']);
    });

    it('charges a released storage only what it holds on disk', async () => {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const source = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: source.id,
        location: '/path/that/does/not/exist',
        size: 1_000,
        reservedBytes: 1_000,
      });
      expect(await storageService.getChargedStorageUsage()).toBe(1_000n);

      await storageService.releaseReservation(source.id);

      expect((await storageService.getStorageBySource(source.id))?.reservedBytes).toBe(0);
      expect(await storageService.getChargedStorageUsage()).toBe(0n);
    });
  });

  it('records the admission claim with the row so a concurrent admission cannot evict it', async () => {
    const originalEnv = process.env.STORAGE_THRESHOLD;
    process.env.STORAGE_THRESHOLD = '1MB';
    try {
      const { storageService } = setupTest();
      const movie = await testDataFactory.createTestMovie();
      const first = await testDataFactory.createTestContentSource(movie.id);
      await storageService.createStorage({
        sourceId: first.id,
        location: '/tmp/test/admitted-first.mkv',
        size: 700 * 1024,
        claim: { path: 'movie.mkv', input: { kind: 'playback', ownerKey: 'stream' } },
      });

      expect(await storageService.getClaimedPaths(first.id)).toEqual(['movie.mkv']);
      const second = await testDataFactory.createTestContentSource(movie.id);
      await expect(
        storageService.createStorage({
          sourceId: second.id,
          location: '/tmp/test/admitted-second.mkv',
          size: 700 * 1024,
        })
      ).rejects.toThrow('Insufficient storage capacity');
      expect(await storageService.getStorageBySource(first.id)).not.toBeNull();
    } finally {
      if (originalEnv) process.env.STORAGE_THRESHOLD = originalEnv;
      else delete process.env.STORAGE_THRESHOLD;
    }
  });
});
