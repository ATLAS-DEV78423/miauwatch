import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HttpLink } from '@miauwatch/service-contracts';
import type { Torrent } from 'webtorrent';
// @ts-expect-error WebTorrent's selection list has no types of its own.
import { Selections } from 'webtorrent/lib/selections.js';

import EncryptedChunkStore, {
  paddedLength,
  storedFilePath,
} from '../../src/chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
import { RESUME_HEADER_BYTES } from '../../src/engine/download/constants';
import type { PlaybackBandwidth } from '../../src/engine/download/playback-bandwidth';
import type { PlaybackState } from '../../src/engine/download/playback-state';
import { ErrorWithStatus } from '../../src/lib/errors';
import { logger } from '../../src/lib/logger';
import type { StorageService } from '../../src/storage/storage.service';
import type { EncryptedStorageLayout, PlaybackTarget, Storage } from '../../src/storage/types';
import WebTorrentMock from '../__mocks__/webtorrent';
import type { AnyMock } from '../helpers/engine';
import {
  advanceTimersByTimeAsync,
  createMockContentSource,
  createMockStorage,
  createMockStorageWithHash,
  createMockStorageWithoutContentSource,
  createMockStorageWithUndefinedHash,
  fakeFileReader,
  loadIpSet,
  type Mocked,
  mocked,
  mockedTorrentInstance,
  mockEngineModules,
  mockInstance,
  testConfig,
  trackerClient,
  units,
} from '../helpers/engine';

mockEngineModules({ fakeReader: true });

const { DownloadService, readaheadPieceCount } = await import('../../src/engine/download.service');
const { StorageService: StorageServiceClass } = await import('../../src/storage/storage.service');
const EncryptedFileReader = fakeFileReader;

const WATCHED = { kind: 'watched', ownerKey: 'user:test' } as const;

const target = (source: unknown, filePath = 'movie.mkv') =>
  ({ source, filePath, matchKind: 'movie' }) as unknown as PlaybackTarget;

describe('DownloadService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const setupTest = (
    mockConfig: {
      seedDurationSeconds?: number;
      /** The best-trackers list body, or the error fetching it rejects with. */
      trackers?: string | Error;
      loadIPSetMock?: (mock: typeof loadIpSet) => void;
    } = {}
  ) => {
    const configService = testConfig({
      CONTENT_SEED_DURATION_SECONDS: mockConfig.seedDurationSeconds ?? 3600,
    });
    const setSeedDurationSeconds = (seconds: number) =>
      configService.set('CONTENT_SEED_DURATION_SECONDS', seconds);

    const mockBTClient = {
      once: jest.fn(),
      scrape: jest.fn(),
      destroy: jest.fn(),
    };
    trackerClient.mockImplementation(() => mockBTClient);

    const { trackers } = mockConfig;
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation((async () => {
      if (trackers instanceof Error) throw trackers;
      return new Response(trackers ?? '');
    }) as unknown as typeof fetch);

    if (mockConfig.loadIPSetMock) mockConfig.loadIPSetMock(loadIpSet);

    const mockStorageService = mockInstance(StorageServiceClass) as Mocked<StorageService>;

    // Claim-aware defaults: no files recorded and no live claims until a test says otherwise.
    mockStorageService.getFiles.mockResolvedValue([]);
    mockStorageService.getClaimedPaths.mockResolvedValue([]);
    mockStorageService.getLiveClaims.mockResolvedValue([]);
    mockStorageService.deleteClaims.mockResolvedValue([]);
    mockStorageService.getSpeculativeSourceIds.mockResolvedValue([]);
    mockStorageService.findReservedStorages.mockResolvedValue([]);

    const service = new DownloadService(mockStorageService, configService);
    mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => operation());
    mockStorageService.withAdmissionLock.mockImplementation(async (_id, operation) => operation());

    return {
      service,
      configService: Object.assign(configService, { setSeedDurationSeconds }),
      mockBTClient,
      fetchMock,
      mockLoadIPSet: loadIpSet,
      mockStorageService,
    };
  };

  describe('DHT bootstrap', () => {
    const build = (bootstrap?: string[], DISABLE_DISCOVERY = false, TORRENTS_ALLOWED = true) =>
      new DownloadService(
        mockInstance(StorageServiceClass) as Mocked<StorageService>,
        testConfig({ DISABLE_DISCOVERY, TORRENTS_ALLOWED }),
        bootstrap
      );
    const dhtOption = () => (WebTorrentMock.lastOptions as { dht?: unknown }).dht;

    it('passes resolved bootstrap nodes to the DHT', () => {
      build(['1.1.1.1:6881']);
      expect(dhtOption()).toEqual({ bootstrap: ['1.1.1.1:6881'] });
    });

    it("keeps the DHT's own bootstrap when none is given", () => {
      build();
      expect(dhtOption()).toBeUndefined();
    });

    it('turns the DHT off when discovery is disabled, whatever the bootstrap', () => {
      build(['1.1.1.1:6881'], true);
      expect(dhtOption()).toBe(false);
    });

    it('turns the DHT off in http-only mode, whatever the bootstrap', () => {
      build(['1.1.1.1:6881'], false, false);
      expect(dhtOption()).toBe(false);
    });
  });

  describe('torrent cutoff (http-only)', () => {
    const fakeTorrent = () => {
      const discovery = { destroy: jest.fn() };
      const torrent = {
        infoHash: 'b'.repeat(40),
        pause: jest.fn(),
        resume: jest.fn(),
        removePeer: jest.fn(),
        _peers: new Map([['peer-1', {}]]),
        discovery: discovery as typeof discovery | null,
        _startDiscovery: jest.fn(),
      };
      return { torrent, discovery };
    };

    it('fences and removes every client torrent, keeping its files', async () => {
      const { service } = setupTest();
      const { torrent, discovery } = fakeTorrent();
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [torrent];

      await service.setTorrentAllowed(false);

      expect(torrent.pause).toHaveBeenCalled();
      expect(discovery.destroy).toHaveBeenCalled();
      expect(mockedTorrentInstance.remove).toHaveBeenCalledWith(torrent, {
        destroyStore: false,
      });
    });

    it('refuses new torrents and metadata lookups while torrents are off', async () => {
      const { service, configService } = setupTest();
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [];
      configService.set('TORRENTS_ALLOWED', false);
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';

      await expect(
        service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 5000)
      ).rejects.toMatchObject({ status: 'torrent_closed' });
      await expect(
        (
          units(service).torrents as unknown as {
            addTorrent: (source: object, storage: object) => Promise<Torrent>;
          }
        ).addTorrent({ hash, magnetLink: `magnet:?xt=urn:btih:${hash}` }, { location: '/x' })
      ).rejects.toMatchObject({ status: 'torrent_closed' });
      expect(mockedTorrentInstance.add).not.toHaveBeenCalled();
    });
  });

  describe('http source links', () => {
    it('keeps a link sent while a run with the old one was refused', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'http-links-'));
      let refuseRun!: () => void;
      const fetch = async (_url: URL, init: RequestInit) => {
        const range = new Headers(init.headers).get('range');
        if (range === 'bytes=0-0')
          return new Response(new Uint8Array(1), {
            status: 206,
            headers: { 'content-range': 'bytes 0-0/10' },
          });
        // The run's answer comes once the host has sent a newer link.
        await new Promise<void>(resolve => (refuseRun = resolve));
        return new Response('expired', { status: 403 });
      };
      try {
        const service = new DownloadService(
          mockInstance(StorageServiceClass) as Mocked<StorageService>,
          testConfig(),
          undefined,
          { http: { fetch, allowInternal: true } }
        );
        const attacher = units(service).torrents as unknown as {
          putLink: (sourceId: number, link: HttpLink) => void;
          links: Map<number, HttpLink>;
          addTorrent: (source: object, storage: object) => Promise<Torrent>;
        };
        const old: HttpLink = { url: 'http://127.0.0.1:9/old', headers: {} };
        const fresh: HttpLink = { url: 'http://127.0.0.1:9/fresh', headers: {} };
        attacher.putLink(4, old);
        const download = (await attacher.addTorrent(
          { id: 4, hash: 'http:4', transport: 'http', filename: 'video.mp4', size: 10 },
          { location: dir }
        )) as unknown as EventEmitter & { files: Array<{ select(): void }> };
        const failed = new Promise(resolve => download.once('error', resolve));
        download.files[0]!.select();
        while (!refuseRun) await new Promise(resolve => setTimeout(resolve, 1));
        attacher.putLink(4, fresh);
        refuseRun();
        expect(await failed).toMatchObject({ status: 'source_link_expired' });

        expect(attacher.links.get(4)).toBe(fresh);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('http cutoff (torrent-only)', () => {
    it('aborts an active HTTP request and detaches the download without removing peers', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'http-cutoff-'));
      try {
        let started!: (signal: AbortSignal) => void;
        const request = new Promise<AbortSignal>(resolve => (started = resolve));
        const config = testConfig();
        const service = new DownloadService(mockInstance(StorageServiceClass), config, undefined, {
          http: {
            allowInternal: true,
            fetch: async (_, init) => {
              if (new Headers(init.headers).get('range') === 'bytes=0-0')
                return new Response(new Uint8Array(1), {
                  status: 206,
                  headers: { 'content-range': 'bytes 0-0/10' },
                });
              const signal = init.signal!;
              started(signal);
              return new Promise<Response>((_, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              );
            },
          },
        });
        service.putLink(4, { url: 'https://example.org/video', headers: {} });
        const attacher = units(service)
          .torrents as import('../../src/engine/download/torrent-attacher').TorrentAttacher;
        const download = await attacher.addTorrent(
          {
            id: 4,
            hash: 'http:4',
            transport: 'http',
            filename: 'video.mp4',
            size: 10,
            magnetLink: '',
          },
          { location: dir, encryptedLayout: null, downloadedPieces: new Uint8Array() }
        );
        download.files[0]!.select();
        const signal = await request;
        config.set('HTTP_ALLOWED', false);
        await service.stopHttpDownloads();
        expect(signal.aborted).toBe(true);
        expect(attacher.get('http:4')).toBeUndefined();
        expect(mockedTorrentInstance.remove).not.toHaveBeenCalled();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('refuses to attach an http source while http sources are off', async () => {
      const { service, configService } = setupTest();
      configService.set('HTTP_ALLOWED', false);

      await expect(
        (
          units(service).torrents as unknown as {
            addTorrent: (source: object, storage: object) => Promise<Torrent>;
          }
        ).addTorrent(
          { id: 4, hash: 'http:4', transport: 'http', filename: 'video.mp4', size: 10 },
          { location: '/x' }
        )
      ).rejects.toMatchObject({ status: 'torrent_closed' });
    });
  });

  describe('storage activity snapshot', () => {
    it('distinguishes incomplete activity from complete offline and local-only content', () => {
      const { service } = setupTest({ seedDurationSeconds: 3600 });
      const completedAt = new Date('2026-10-08T10:00:00Z');
      const baseStorage = {
        location: '/downloads/item',
        localOnly: false,
        videoCompletedAt: null,
        contentSource: { hash: 'AbCd' },
      };
      const torrentList: Torrent[] = [];
      (service.client as unknown as { torrents: Torrent[] }).torrents = torrentList;

      expect(service.getStorageActivity(baseStorage)).toMatchObject({
        activity: 'inactive',
        videoComplete: false,
        torrentLoaded: false,
      });
      expect(service.getStorageActivity({ ...baseStorage, localOnly: true })).toMatchObject({
        activity: 'local_only',
        videoComplete: true,
        torrentLoaded: false,
      });
      expect(service.getStorageActivity({ ...baseStorage, videoCompletedAt: completedAt })).toEqual(
        {
          activity: 'available_offline',
          seedEndsAt: new Date('2026-10-08T11:00:00Z'),
          videoComplete: true,
          torrentLoaded: false,
        }
      );

      torrentList.push({
        infoHash: 'unrelated',
        path: baseStorage.location,
        paused: false,
        done: false,
      } as Torrent);
      expect(service.getStorageActivity(baseStorage).activity).toBe('inactive');
      torrentList[0] = {
        ...torrentList[0],
        infoHash: 'aBcD',
        path: '/downloads/different-path',
      } as Torrent;
      expect(service.getStorageActivity(baseStorage)).toMatchObject({
        activity: 'active',
        videoComplete: false,
        torrentLoaded: true,
      });
      expect(service.getStorageActivity({ ...baseStorage, videoCompletedAt: completedAt })).toEqual(
        {
          activity: 'available_offline',
          seedEndsAt: new Date('2026-10-08T11:00:00Z'),
          videoComplete: true,
          torrentLoaded: true,
        }
      );

      torrentList[0] = { ...torrentList[0], paused: true } as Torrent;
      expect(service.getStorageActivity(baseStorage).activity).toBe('active');
      torrentList[0] = { ...torrentList[0], paused: false } as Torrent;
      (
        units(service).bandwidth as unknown as { pausedForPlayback: Set<number> }
      ).pausedForPlayback.add(1);
      expect(service.getStorageActivity(baseStorage).activity).toBe('active');

      torrentList[0] = {
        ...torrentList[0],
        done: false,
        ready: true,
        bitfield: {
          get: (piece: number) => piece < 2,
          buffer: Uint8Array.of(0b11000000),
        },
      } as Torrent;
      // Completion comes from videoCompletedAt, which recordCompletion sets from claims.
      expect(service.getStorageActivity(baseStorage)).toMatchObject({
        activity: 'active',
        videoComplete: false,
        torrentLoaded: true,
      });
    });
  });

  describe('range progress without an attached torrent', () => {
    const layout: EncryptedStorageLayout = {
      storeName: 'test',
      filenameSalt: 'download-AbCd',
      pieceLength: 4,
      files: [{ path: 'video.mkv', length: 5, offset: 3 }],
    };

    it.each([
      [
        'completed',
        {
          videoCompletedAt: new Date('2026-10-10T12:00:00Z'),
          downloadedPieces: new Uint8Array([0b11000000]),
        },
      ],
      ['local-only', { localOnly: true, downloadedPieces: new Uint8Array([0b11000000]) }],
    ])('reports the requested video bytes verified for %s media', async (_name, completion) => {
      const { service, mockStorageService } = setupTest();
      const storage = createMockStorage({
        id: 1,
        sourceId: 1,
        location: '/downloads/item',
        encryptedLayout: layout,
        ...completion,
      });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      (service.client as unknown as { torrents: Torrent[] }).torrents = [];

      await expect(service.getRangeProgress(1, 'video.mkv', 0, 1)).resolves.toEqual({
        verifiedBytes: 5,
        targetBytes: 5,
        progress: 100,
        isComplete: true,
      });
      await expect(service.getRangeProgress(1, 'video.mkv', 2, 2)).resolves.toEqual({
        verifiedBytes: 0,
        targetBytes: 0,
        progress: 0,
        isComplete: false,
      });
    });

    it('measures a completed source from its stored pieces, which cover only claimed files', async () => {
      const { service, mockStorageService } = setupTest();
      mockStorageService.getStorageBySource.mockResolvedValue(
        createMockStorage({
          encryptedLayout: layout,
          videoCompletedAt: new Date('2026-10-10T12:00:00Z'),
          localOnly: false,
          downloadedPieces: new Uint8Array([0b10000000]),
        })
      );
      (service.client as unknown as { torrents: Torrent[] }).torrents = [];

      await expect(service.getRangeProgress(1, 'video.mkv', 0, 1)).resolves.toEqual({
        verifiedBytes: 1,
        targetBytes: 5,
        progress: 20,
        isComplete: false,
      });
    });

    it('does not count an unclaimed file of a local-only source as stored', async () => {
      const { service, mockStorageService } = setupTest();
      // Seeding ended for a source completed by its claimed files; this file was never fetched.
      mockStorageService.getStorageBySource.mockResolvedValue(
        createMockStorage({
          encryptedLayout: layout,
          videoCompletedAt: new Date('2026-10-10T12:00:00Z'),
          localOnly: true,
          downloadedPieces: new Uint8Array([0]),
        })
      );
      (service.client as unknown as { torrents: Torrent[] }).torrents = [];

      await expect(service.isRangeVerified(1, 'video.mkv', 0, 1)).resolves.toBe(false);
      await expect(service.getRangeProgress(1, 'video.mkv', 0, 1)).resolves.toMatchObject({
        verifiedBytes: 0,
        targetBytes: 5,
        isComplete: false,
      });
    });

    it('walks only the pieces of the file for a range reaching far past it', async () => {
      const { service, mockStorageService } = setupTest();
      const pieceReads: number[] = [];
      const downloadedPieces = new Proxy(new Uint8Array([0b11000000]), {
        get(target, key) {
          if (typeof key === 'string' && /^\d+$/.test(key)) pieceReads.push(Number(key));
          return Reflect.get(target, key);
        },
      });
      mockStorageService.getStorageBySource.mockResolvedValue(
        createMockStorage({
          encryptedLayout: layout,
          videoCompletedAt: new Date('2026-10-10T12:00:00Z'),
          localOnly: false,
          downloadedPieces,
        })
      );
      (service.client as unknown as { torrents: Torrent[] }).torrents = [];

      await expect(service.getRangeProgress(1, 'video.mkv', 0, 10_000)).resolves.toEqual({
        verifiedBytes: 5,
        targetBytes: 5,
        progress: 100,
        isComplete: true,
      });
      // The file spans pieces 0 and 1 (one byte of the bitfield).
      expect(pieceReads).toHaveLength(2);
    });

    it('keeps an incomplete result when detached storage is not marked complete', async () => {
      const { service, mockStorageService } = setupTest();
      mockStorageService.getStorageBySource.mockResolvedValue(
        createMockStorage({ encryptedLayout: layout })
      );
      (service.client as unknown as { torrents: Torrent[] }).torrents = [];

      await expect(service.getRangeProgress(1, 'video.mkv', 0, 1)).resolves.toMatchObject({
        verifiedBytes: 0,
        targetBytes: 0,
        progress: 0,
        isComplete: false,
      });
    });

    it('counts only the requested file bytes in boundary pieces for an active torrent', async () => {
      const { service, mockStorageService } = setupTest();
      const storage = createMockStorage({ location: '/downloads/item', encryptedLayout: layout });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      (service.client as unknown as { torrents: Torrent[] }).torrents = [
        {
          path: storage.location,
          length: 12,
          pieceLength: 4,
          pieces: [{}, {}, {}],
          bitfield: { get: (piece: number) => piece === 0 },
        } as unknown as Torrent,
      ];

      await expect(service.getRangeProgress(storage.sourceId, 'video.mkv', 0, 1)).resolves.toEqual({
        verifiedBytes: 1,
        targetBytes: 5,
        progress: 20,
        isComplete: false,
      });
    });
  });

  describe('download progress while torrent metadata loads', () => {
    it('returns incomplete progress instead of null before torrent metadata is ready', async () => {
      const { service, mockStorageService } = setupTest();
      const storage = createMockStorage({
        id: 1,
        sourceId: 1,
        location: '/downloads/item',
        encryptedLayout: null,
        downloaded: 2500,
        size: 12,
      });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      (service.client as unknown as { torrents: Torrent[] }).torrents = [
        {
          path: storage.location,
          ready: false,
          progress: 0.25,
          downloaded: 3,
          length: 12,
          downloadSpeed: 0,
          done: false,
        } as Torrent,
      ];

      await expect(service.getDownloadProgress(1)).resolves.toMatchObject({
        sourceId: 1,
        progress: 25,
        downloadedBytes: 3,
        totalBytes: 12,
        isComplete: false,
      });
    });

    it('returns progress when a ready torrent has unusable file metadata', async () => {
      const { service, mockStorageService } = setupTest();
      const storage = createMockStorage({
        id: 1,
        sourceId: 1,
        location: '/downloads/item',
        encryptedLayout: null,
        downloaded: 2500,
        size: 12,
      });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      (service.client as unknown as { torrents: Torrent[] }).torrents = [
        {
          path: storage.location,
          infoHash: storage.contentSource!.hash,
          name: 'pending',
          ready: true,
          files: [],
          progress: 0.25,
          downloaded: 3,
          length: 12,
          downloadSpeed: 0,
          done: false,
        } as unknown as Torrent,
      ];

      await expect(service.getDownloadProgress(1)).resolves.toMatchObject({
        sourceId: 1,
        progress: 25,
        isComplete: false,
      });
    });
  });

  describe('download progress of a selective download', () => {
    it('counts only the claimed files, like the completed result', async () => {
      const { service, mockStorageService } = setupTest();
      const storage = createMockStorage({
        id: 1,
        sourceId: 1,
        location: '/downloads/item',
        encryptedLayout: {
          storeName: 'test',
          filenameSalt: 'download-AbCd',
          pieceLength: 4,
          files: [
            { path: 'e1.mkv', offset: 0, length: 8 },
            { path: 'e2.mkv', offset: 8, length: 92 },
          ],
        },
        size: 100,
      });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      mockStorageService.getClaimedPaths.mockResolvedValue(['e1.mkv']);
      (service.client as unknown as { torrents: Torrent[] }).torrents = [
        {
          path: storage.location,
          ready: true,
          progress: 0.04,
          downloaded: 4,
          length: 100,
          downloadSpeed: 7,
          done: false,
          bitfield: { get: (piece: number) => piece === 0 },
        } as unknown as Torrent,
      ];

      await expect(service.getDownloadProgress(1)).resolves.toMatchObject({
        progress: 50,
        downloadedBytes: 4,
        totalBytes: 8,
        downloadSpeed: 7,
        isComplete: false,
      });
    });
  });

  describe('tracker loading', () => {
    it('should load trackers and IP sets on initialization', async () => {
      const { fetchMock, mockLoadIPSet } = setupTest({
        trackers: 'udp://tracker1.example.com:1337\nudp://tracker2.example.com:1337\n# comment\n',
      });

      // Wait for async initialization
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(fetchMock).toHaveBeenCalledWith(
        'https://example.com/trackers_best.txt',
        expect.any(Object)
      );
      expect(mockLoadIPSet).toHaveBeenCalledWith(
        'https://example.com/blacklist.txt',
        expect.any(Object),
        expect.any(Function)
      );
    });

    it('should handle tracker fetch errors gracefully', async () => {
      setupTest({
        trackers: new Error('Network error'),
      });

      // Wait for async initialization
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(logger.error).toHaveBeenCalledWith(
        'DownloadService',
        'Error fetching trackers:',
        expect.any(Error)
      );
    });

    it('should handle IP set loading errors gracefully', async () => {
      setupTest({
        loadIPSetMock: mock => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (mock as any).mockImplementation(
            (
              url: string,
              options: unknown,
              callback: (err: Error | null, ipSet: unknown) => void
            ) => {
              callback(new Error('IP set error'), null);
            }
          );
        },
      });

      // Wait for async initialization
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(logger.error).toHaveBeenCalledWith(
        'DownloadService',
        'Error loading IP set:',
        expect.any(Error)
      );
    });
  });

  describe('generateLink', () => {
    it('should generate a valid magnet link', async () => {
      const { service } = setupTest({
        trackers: 'udp://tracker2.example.com:1337\nudp://tracker3.example.com:1337',
        loadIPSetMock: mock => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (mock as any).mockImplementation(
            (
              url: string,
              options: unknown,
              callback: (err: Error | null, ipSet: unknown) => void
            ) => {
              callback(null, { contains: jest.fn() });
            }
          );
        },
      });

      // Wait for async initialization
      await new Promise(resolve => setTimeout(resolve, 0));

      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const trackers = ['udp://tracker5.example.com:1337'];
      const name = 'Test Movie';

      const result = service.generateLink(hash, trackers, name);

      // Check that each tracker is a separate 'tr' parameter
      expect(result).toContain('tr=udp%3A%2F%2Ftracker5.example.com%3A1337');
      expect(result).toContain('tr=udp%3A%2F%2Ftracker2.example.com%3A1337');
      expect(result).toContain('tr=udp%3A%2F%2Ftracker3.example.com%3A1337');
      expect(result).toContain('tr=udp%3A%2F%2Ftracker1.example.com%3A1337');
      expect(result).toContain('dn=Test+Movie'); // URL encoding uses + for spaces

      // Verify the structure: should have multiple tr= parameters, not comma-separated
      const trParams = result.match(/tr=[^&]+/g);
      expect(trParams).toHaveLength(4);

      // Verify no comma-separated trackers
      expect(result).not.toContain('tr=udp%3A%2F%2Ftracker5.example.com%3A1337%2C');
    });

    it('should handle empty trackers array', async () => {
      const { service } = setupTest({
        trackers: 'udp://tracker2.example.com:1337\nudp://tracker3.example.com:1337',
        loadIPSetMock: mock => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (mock as any).mockImplementation(
            (
              url: string,
              options: unknown,
              callback: (err: Error | null, ipSet: unknown) => void
            ) => {
              callback(null, { contains: jest.fn() });
            }
          );
        },
      });

      // Wait for async initialization
      await new Promise(resolve => setTimeout(resolve, 0));

      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const trackers: string[] = [];

      const result = service.generateLink(hash, trackers);

      // Should only contain the best trackers (no user trackers)
      expect(result).toContain('tr=udp%3A%2F%2Ftracker2.example.com%3A1337');
      expect(result).toContain('tr=udp%3A%2F%2Ftracker3.example.com%3A1337');
      expect(result).toContain('tr=udp%3A%2F%2Ftracker1.example.com%3A1337');

      // Verify the structure: should have 3 tr= parameters
      const trParams = result.match(/tr=[^&]+/g);
      expect(trParams).toHaveLength(3);

      // Verify no comma-separated trackers
      expect(result).not.toContain('tr=udp%3A%2F%2Ftracker2.example.com%3A1337%2C');
    });

    it('should deduplicate trackers', async () => {
      const { service } = setupTest({
        trackers: 'udp://tracker2.example.com:1337\nudp://tracker3.example.com:1337',
        loadIPSetMock: mock => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (mock as any).mockImplementation(
            (
              url: string,
              options: unknown,
              callback: (err: Error | null, ipSet: unknown) => void
            ) => {
              callback(null, { contains: jest.fn() });
            }
          );
        },
      });

      // Wait for async initialization
      await new Promise(resolve => setTimeout(resolve, 0));

      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const trackers = ['udp://tracker4.example.com:1337', 'udp://tracker4.example.com:1337'];

      const result = service.generateLink(hash, trackers);

      // Should deduplicate user trackers and include best trackers
      expect(result).toContain('tr=udp%3A%2F%2Ftracker4.example.com%3A1337');
      expect(result).toContain('tr=udp%3A%2F%2Ftracker2.example.com%3A1337');
      expect(result).toContain('tr=udp%3A%2F%2Ftracker3.example.com%3A1337');
      expect(result).toContain('tr=udp%3A%2F%2Ftracker1.example.com%3A1337');

      // Verify the structure: should have 4 tr= parameters (1 unique user + 3 best)
      const trParams = result.match(/tr=[^&]+/g);
      expect(trParams).toHaveLength(4);

      // Verify no comma-separated trackers
      expect(result).not.toContain('tr=udp%3A%2F%2Ftracker4.example.com%3A1337%2C');
    });
  });

  describe('getSourceMetadataFile', () => {
    it('does not remove an existing torrent', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const torrentFile = Buffer.from('existing');
      const torrent = { infoHash: hash, torrentFile } as unknown as Torrent;
      (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [torrent];

      await expect(
        service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 5000)
      ).resolves.toEqual(torrentFile);
      expect(mockedTorrentInstance.remove).not.toHaveBeenCalled();
    });

    it('removes only a torrent created for metadata lookup', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const torrentFile = Buffer.from('temporary');
      const torrent = Object.assign(new EventEmitter(), { infoHash: hash, torrentFile });
      (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [];
      mockedTorrentInstance.add.mockImplementation((_link, _options, callback) => {
        callback?.(torrent as unknown as Torrent);
        return torrent as unknown as Torrent;
      });

      await expect(
        service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 5000)
      ).resolves.toEqual(torrentFile);
      expect(mockedTorrentInstance.remove).toHaveBeenCalledWith(hash, { destroyStore: true });
      expect(torrent.listenerCount('error')).toBe(0);
      expect(torrent.listenerCount('close')).toBe(0);
    });

    it("returns WebTorrent's Uint8Array as a Buffer, so it encodes as base64", async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const bytes = new TextEncoder().encode('d4:infod4:name1:aee');
      (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [
        { infoHash: hash, torrentFile: bytes } as unknown as Torrent,
      ];

      const file = await service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 5000);
      expect(Buffer.isBuffer(file)).toBe(true);
      expect(file.toString('base64')).toBe(Buffer.from(bytes).toString('base64'));
    });

    it('fails at once when the metadata torrent errors, with the configured trackers', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const torrent = Object.assign(new EventEmitter(), { infoHash: hash });
      (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [];
      mockedTorrentInstance.add.mockImplementation(() => torrent as unknown as Torrent);

      const lookup = service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 60000);
      torrent.emit('error', new Error('boom'));

      await expect(lookup).rejects.toMatchObject({ status: 'add_error' });
      expect(mockedTorrentInstance.add.mock.calls[0][1]).toHaveProperty('announce');
      // A standalone lookup keeps WebTorrent's default priority.
      expect(mockedTorrentInstance.add.mock.calls[0][1]).not.toHaveProperty('priority');
      expect(mockedTorrentInstance.remove).toHaveBeenCalledWith(hash, { destroyStore: true });
      expect(torrent.listenerCount('close')).toBe(0);
    });

    it("fetches metadata for a start at that start's priority", async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const torrent = Object.assign(new EventEmitter(), { infoHash: hash });
      (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [];
      mockedTorrentInstance.add.mockImplementation(() => torrent as unknown as Torrent);

      const lookup = service['torrents'].getSourceMetadataFile(
        `magnet:?xt=urn:btih:${hash}`,
        hash,
        60000,
        6
      );
      expect(mockedTorrentInstance.add.mock.calls[0][1]).toMatchObject({ priority: 6 });
      torrent.emit('close');
      await expect(lookup).rejects.toMatchObject({ status: 'add_error' });
    });

    it('waits for the metadata of a torrent another operation is still adding', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const torrent = Object.assign(new EventEmitter(), {
        infoHash: hash,
        torrentFile: undefined as Buffer | undefined,
      });
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [torrent];

      const lookup = service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 5000);
      torrent.torrentFile = Buffer.from('arrived');
      torrent.emit('metadata');

      await expect(lookup).resolves.toEqual(Buffer.from('arrived'));
      expect(mockedTorrentInstance.add).not.toHaveBeenCalled();
      expect(mockedTorrentInstance.remove).not.toHaveBeenCalled();
      expect(torrent.listenerCount('metadata')).toBe(0);
      expect(torrent.listenerCount('error')).toBe(0);
    });

    it('stops waiting when the torrent another operation is adding is removed', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const torrent = Object.assign(new EventEmitter(), { infoHash: hash, torrentFile: undefined });
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [torrent];

      const lookup = service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 5000);
      torrent.emit('close');

      await expect(lookup).rejects.toMatchObject({ status: 'add_error' });
      expect(mockedTorrentInstance.remove).not.toHaveBeenCalled();
      expect(torrent.listenerCount('metadata')).toBe(0);
      expect(torrent.listenerCount('close')).toBe(0);
    });
  });

  describe('metadata lookups joined', () => {
    it('keeps the deadline of a caller that joins a lookup in flight', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const torrent = Object.assign(new EventEmitter(), { infoHash: hash });
      (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [];
      mockedTorrentInstance.add.mockImplementation(() => torrent as unknown as Torrent);

      const first = service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 300);
      first.catch(() => undefined);
      const joined = service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 50);

      await expect(joined).rejects.toMatchObject({ status: 'timeout' });
      // The first caller still waits: its torrent stays for it.
      expect(mockedTorrentInstance.add).toHaveBeenCalledTimes(1);
      expect(mockedTorrentInstance.remove).not.toHaveBeenCalled();
      await expect(first).rejects.toMatchObject({ status: 'timeout' });
      expect(mockedTorrentInstance.remove).toHaveBeenCalledWith(hash, { destroyStore: true });
    });
  });

  describe('addTorrent', () => {
    it('removes the torrent it added, keeping its store, when the start times out', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const torrent = Object.assign(new EventEmitter(), { infoHash: hash, destroyed: false });
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [];
      mockedTorrentInstance.add.mockImplementation(() => torrent as unknown as Torrent);

      await expect(
        (
          units(service).torrents as unknown as {
            addTorrent: (
              source: object,
              storage: object,
              priority: number,
              timeout: number
            ) => Promise<Torrent>;
          }
        ).addTorrent({ hash, magnetLink: `magnet:?xt=urn:btih:${hash}` }, { location: '/x' }, 1, 5)
      ).rejects.toMatchObject({ status: 'add_torrent_timeout' });
      expect(mockedTorrentInstance.remove).toHaveBeenCalledWith(torrent, { destroyStore: false });
      expect(torrent.listenerCount('error')).toBe(0);
    });

    it('fetches the metadata of a fresh magnet first, so the empty store is not hashed', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      // A .torrent of one file in 17 pieces of 16 KiB (bencoded by hand)
      const pieces = Buffer.alloc(17 * 20, 1);
      const torrentFile = Buffer.concat([
        Buffer.from('d4:infod6:lengthi278528e4:name9:movie.mkv12:piece lengthi16384e6:pieces340:'),
        pieces,
        Buffer.from('ee'),
      ]);
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [];
      const metadataTorrent = Object.assign(new EventEmitter(), {
        infoHash: hash,
        torrentFile,
        _peers: new Map(
          [
            { addr: '1.1.1.1:1', type: 'tcpOutgoing', connected: false },
            { addr: '2.2.2.2:2', type: 'tcpIncoming', connected: true },
            { addr: '3.3.3.3:3', type: 'tcpOutgoing', connected: true },
          ].map(peer => [peer.addr, peer])
        ),
      });
      const addPeer = jest.fn((_peer: string) => true);
      const added = Object.assign(new EventEmitter(), {
        addPeer,
        infoHash: hash,
        destroyed: false,
      });
      mockedTorrentInstance.add
        .mockImplementationOnce((_id: unknown, _opts: unknown, onReady: (t: unknown) => void) => {
          setImmediate(() => onReady(metadataTorrent));
          return metadataTorrent as unknown as Torrent;
        })
        .mockImplementationOnce((_id: unknown, _opts: unknown, onReady: (t: unknown) => void) => {
          setImmediate(() => onReady(added));
          return added as unknown as Torrent;
        });

      const torrent = await (
        units(service).torrents as unknown as {
          addTorrent: (source: object, storage: object) => Promise<Torrent>;
        }
      ).addTorrent(
        { hash, magnetLink: `magnet:?xt=urn%3Abtih%3A${hash}` },
        { location: '/x', downloadedPieces: new Uint8Array(0), verifiedBytes: 0 }
      );

      expect(torrent).toBe(added as unknown as Torrent);
      const [[metadataId], [contentId, contentOptions]] = mockedTorrentInstance.add.mock.calls as [
        [unknown],
        [unknown, { bitfield?: Uint8Array }],
      ];
      expect(metadataId).toBe(`magnet:?xt=urn:btih:${hash}`);
      expect(contentId).toEqual(torrentFile);
      expect(contentOptions.bitfield).toEqual(new Uint8Array(3));
      // Those the lookup could reach, the connected one first
      expect(addPeer.mock.calls).toEqual([['3.3.3.3:3'], ['1.1.1.1:1']]);
    });

    it.each([
      ['without a torrent file', undefined],
      ['with a torrent file of its own', Buffer.from('own torrent file')],
    ])(
      'waits for a metadata lookup in flight instead of adopting its torrent, %s',
      async (_, file) => {
        const { service } = setupTest();
        const hash = 'abcdef1234567890abcdef1234567890abcdef12';
        const torrentFile = Buffer.from(
          'd4:infod6:lengthi16e4:name9:movie.mkv12:piece lengthi16e6:pieces20:aaaaaaaaaaaaaaaaaaaaee'
        );
        const client = mockedTorrentInstance as unknown as { torrents: unknown[] };
        client.torrents = [];
        // The lookup's torrent: ready once its metadata arrives, then removed, its files emptied.
        const metadataTorrent = Object.assign(new EventEmitter(), {
          infoHash: hash,
          torrentFile,
          ready: true,
          destroyed: false,
          files: [{ path: 'movie.mkv', length: 16 }],
        });
        let metadataArrived = (_torrent: unknown) => {};
        const added = Object.assign(new EventEmitter(), { infoHash: hash, destroyed: false });
        mockedTorrentInstance.add
          .mockImplementationOnce((_id: unknown, _opts: unknown, onReady: (t: unknown) => void) => {
            client.torrents = [metadataTorrent];
            metadataArrived = onReady;
            return metadataTorrent as unknown as Torrent;
          })
          .mockImplementationOnce((_id: unknown, _opts: unknown, onReady: (t: unknown) => void) => {
            setImmediate(() => onReady(added));
            return added as unknown as Torrent;
          });
        mockedTorrentInstance.remove.mockImplementation(async () => {
          client.torrents = [];
          Object.assign(metadataTorrent, { destroyed: true, files: [] });
        });

        const lookup = service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 5000);
        const start = (
          units(service).torrents as unknown as {
            addTorrent: (source: object, storage: object) => Promise<Torrent>;
          }
        ).addTorrent(
          { hash, magnetLink: `magnet:?xt=urn:btih:${hash}`, file },
          { location: '/x', downloadedPieces: new Uint8Array(0), verifiedBytes: 0 }
        );
        metadataArrived(metadataTorrent);

        await expect(lookup).resolves.toEqual(torrentFile);
        await expect(start).resolves.toBe(added as unknown as Torrent);
        // The content torrent is added from its own file, else the lookup's, not fetched again.
        expect(mockedTorrentInstance.add).toHaveBeenCalledTimes(2);
        expect(mockedTorrentInstance.add.mock.calls[1][0]).toEqual(file ?? torrentFile);
      }
    );
    it('keeps its own deadline when it joins a slower metadata lookup', async () => {
      const { service } = setupTest();
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';
      const metadataTorrent = Object.assign(new EventEmitter(), { infoHash: hash });
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [];
      mockedTorrentInstance.add.mockImplementationOnce(() => metadataTorrent as unknown as Torrent);

      const lookup = service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 300);
      lookup.catch(() => undefined);
      const start = (
        units(service).torrents as unknown as {
          addTorrent: (
            source: object,
            storage: object,
            priority: number,
            timeout: number
          ) => Promise<Torrent>;
        }
      ).addTorrent(
        { hash, magnetLink: `magnet:?xt=urn:btih:${hash}`, file: Buffer.from('own') },
        { location: '/x' },
        1,
        20
      );

      await expect(start).rejects.toMatchObject({ status: 'timeout' });
      // The lookup goes on for its own caller.
      expect(mockedTorrentInstance.remove).not.toHaveBeenCalled();
      await expect(lookup).rejects.toMatchObject({ status: 'timeout' });
    });
  });

  describe('network fence', () => {
    const fakeTorrent = () => {
      const discovery = { destroy: jest.fn() };
      const torrent = {
        infoHash: 'a'.repeat(40),
        pause: jest.fn(),
        resume: jest.fn(),
        removePeer: jest.fn(),
        _peers: new Map([
          ['peer-1', {}],
          ['peer-2', {}],
        ]),
        discovery: discovery as typeof discovery | null,
        _startDiscovery: jest.fn(),
      };
      return { torrent, discovery };
    };

    it('disconnects every torrent while blocked and reconnects them when allowed', async () => {
      const { service } = setupTest();
      const { torrent, discovery } = fakeTorrent();
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [torrent];

      await service.setNetworkAllowed(false);

      expect(torrent.pause).toHaveBeenCalled();
      expect(torrent.removePeer.mock.calls).toEqual([['peer-1'], ['peer-2']]);
      expect(discovery.destroy).toHaveBeenCalled();
      expect(torrent.discovery).toBeNull();

      await service.setNetworkAllowed(true);

      expect(torrent.resume).toHaveBeenCalled();
      expect(torrent._startDiscovery).toHaveBeenCalled();
    });

    it('drops peers kept in a plain object (older WebTorrent)', async () => {
      const { service } = setupTest();
      const { torrent } = fakeTorrent();
      const legacy = { ...torrent, _peers: { 'peer-1': {}, 'peer-2': {} } };
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [legacy];

      await service.setNetworkAllowed(false);

      expect(legacy.removePeer.mock.calls).toEqual([['peer-1'], ['peer-2']]);
    });

    it('fences every other torrent when one fails', async () => {
      const { service } = setupTest();
      const broken = fakeTorrent().torrent;
      broken.pause.mockImplementation(() => {
        throw new Error('boom');
      });
      const healthy = fakeTorrent().torrent;
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [broken, healthy];
      jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      await service.setNetworkAllowed(false);

      expect(healthy.pause).toHaveBeenCalled();
      expect(healthy.discovery).toBeNull();
    });

    it('still drops the peers of a torrent whose pause fails, and removes it', async () => {
      const { service } = setupTest();
      const { torrent: broken, discovery } = fakeTorrent();
      broken.pause.mockImplementation(() => {
        throw new Error('boom');
      });
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [broken];
      jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      await service.setNetworkAllowed(false);
      await new Promise(resolve => setImmediate(resolve));

      expect(broken.removePeer.mock.calls).toEqual([['peer-1'], ['peer-2']]);
      expect(discovery.destroy).toHaveBeenCalled();
      expect(mockedTorrentInstance.remove).toHaveBeenCalledWith(broken, { destroyStore: false });
    });

    it('destroys a torrent it cannot fence when removing it fails too', async () => {
      const { service } = setupTest();
      const { torrent } = fakeTorrent();
      const broken = { ...torrent, destroyed: false, destroy: jest.fn() };
      broken.pause.mockImplementation(() => {
        throw new Error('boom');
      });
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [broken];
      (mockedTorrentInstance.remove as AnyMock).mockRejectedValueOnce(new Error('busy'));
      jest.spyOn(logger, 'error').mockImplementation(() => undefined);

      await service.setNetworkAllowed(false);
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

      expect(broken.destroy).toHaveBeenCalledWith({ destroyStore: false });
    });

    it('refuses new torrents and metadata lookups while blocked', async () => {
      const { service } = setupTest();
      (mockedTorrentInstance as unknown as { torrents: unknown[] }).torrents = [];
      await service.setNetworkAllowed(false);
      const hash = 'abcdef1234567890abcdef1234567890abcdef12';

      await expect(
        service.getSourceMetadataFile(`magnet:?xt=urn:btih:${hash}`, hash, 5000)
      ).rejects.toMatchObject({ status: 'vpn_required' });
      await expect(
        (
          units(service).torrents as unknown as {
            addTorrent: (source: object, storage: object) => Promise<Torrent>;
          }
        ).addTorrent({ hash, magnetLink: `magnet:?xt=urn:btih:${hash}` }, { location: '/x' })
      ).rejects.toMatchObject({ status: 'vpn_required' });
      expect(mockedTorrentInstance.add).not.toHaveBeenCalled();
    });

    it('streams the stored part of a partly downloaded file while blocked', async () => {
      const { service, mockStorageService } = setupTest();
      const layout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 10,
        files: [{ path: 'movie.mkv', length: 20, offset: 0 }],
      };
      // Piece 0 is stored, piece 1 is not.
      const storage = {
        id: 1,
        sourceId: 1,
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array([128]),
        encryptedLayout: layout,
      };
      const webtorrent = service.client as unknown as { ready: boolean; torrents: unknown[] };
      webtorrent.ready = true;
      webtorrent.torrents = [];
      mockStorageService.getStorageBySource.mockResolvedValue(storage as never);
      mockStorageService.setPlaybackActive.mockResolvedValue(true as never);
      await service.setNetworkAllowed(false);

      const start = await service.startDownload(target({ id: 1, size: 20 }), {
        kind: 'playback',
      } as never);
      expect(start.torrent).toBeNull();
      expect(start.layout.files).toEqual(layout.files);
      expect(mockedTorrentInstance.add).not.toHaveBeenCalled();

      // Fenced, not stored: attached once the network is back
      expect(start.fenced).toBe(true);

      const stored = Buffer.from('0123456789');
      const readPiece = jest.fn().mockResolvedValue(stored);
      mocked(EncryptedFileReader).mockImplementationOnce(
        () => ({ readPiece, close: jest.fn().mockResolvedValue(undefined) }) as never
      );
      const response = await service.streamFile(target({ id: 1, size: 20 }), 'bytes=0-9');
      expect(response.status).toBe(206);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(stored);
      expect(readPiece).toHaveBeenCalledWith(0);
      expect(mockedTorrentInstance.add).not.toHaveBeenCalled();
    });

    it('keeps an attached torrent for a partly stored file while blocked', async () => {
      const { service, mockStorageService } = setupTest();
      const layout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 10,
        files: [{ path: 'movie.mkv', length: 20, offset: 0 }],
      };
      const storage = {
        id: 1,
        sourceId: 1,
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array([128]),
        encryptedLayout: layout,
      };
      const torrents = units(service).torrents as unknown as {
        torrentAt: (location?: string) => unknown;
        addTorrentWithLock: () => Promise<Torrent>;
      };
      const attached = { infoHash: 'a'.repeat(40) } as unknown as Torrent;
      jest
        .spyOn(torrents, 'torrentAt')
        .mockImplementation(location => (location === storage.location ? attached : undefined));
      const add = jest.spyOn(torrents, 'addTorrentWithLock');
      const follow = jest
        .spyOn(
          (service as unknown as { lifecycle: object }).lifecycle as unknown as {
            followAttachedTorrent: () => Promise<void>;
          },
          'followAttachedTorrent'
        )
        .mockResolvedValue(undefined);
      mockStorageService.getStorageBySource.mockResolvedValue(storage as never);
      await service.setNetworkAllowed(false);

      const start = await service.startDownload(target({ id: 1, size: 20 }), {
        kind: 'playback',
      } as never);
      expect(start.torrent).toBe(attached);
      expect(add).not.toHaveBeenCalled();
      expect(follow).toHaveBeenCalledTimes(1);
    });

    it('defers the seeding restore until the network is allowed', async () => {
      const { service, mockStorageService } = setupTest();
      await service.setNetworkAllowed(false);
      mockStorageService.getStoragesWithCompletion.mockClear();
      mockStorageService.getStoragesWithCompletion.mockResolvedValue([]);
      const internals = units(service).startup as unknown as {
        restoreCompletedDownloads: () => Promise<void>;
        _initStatus: { status: string };
      };

      await internals.restoreCompletedDownloads();
      expect(mockStorageService.getStoragesWithCompletion).not.toHaveBeenCalled();

      internals._initStatus = { status: 'ready' };
      await service.setNetworkAllowed(true);
      expect(mockStorageService.getStoragesWithCompletion).toHaveBeenCalledTimes(1);
    });

    it('retries the seeding restore when the network is blocked while it runs', async () => {
      const { service, mockStorageService } = setupTest();
      const internals = units(service).startup as unknown as {
        restoreCompletedDownloads: () => Promise<void>;
        _initStatus: { status: string };
      };
      const torrents = units(service).torrents as unknown as {
        addTorrentWithLock: () => Promise<Torrent>;
      };
      internals._initStatus = { status: 'ready' };
      const storage = createMockStorage({ videoCompletedAt: new Date(), localOnly: false });
      mockStorageService.getStoragesWithCompletion.mockResolvedValue([storage]);
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      // The VPN drops while this source is being restored.
      jest.spyOn(torrents, 'addTorrentWithLock').mockImplementation(async () => {
        await service.setNetworkAllowed(false);
        throw new ErrorWithStatus('blocked', 'vpn_required');
      });
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

      await internals.restoreCompletedDownloads();
      mockStorageService.getStoragesWithCompletion.mockClear();
      mockStorageService.getStoragesWithCompletion.mockResolvedValue([]);
      internals._initStatus = { status: 'ready' };
      await service.setNetworkAllowed(true);

      expect(mockStorageService.getStoragesWithCompletion).toHaveBeenCalledTimes(1);
    });

    it('retries the seeding restore when the network returns before the failure is seen', async () => {
      const { service, mockStorageService } = setupTest();
      const internals = units(service).startup as unknown as {
        restoreCompletedDownloads: () => Promise<void>;
        _initStatus: { status: string };
      };
      const torrents = units(service).torrents as unknown as {
        addTorrentWithLock: () => Promise<Torrent>;
      };
      // The constructor's init runs its own restore pass; let it finish first.
      for (let i = 0; i < 100 && internals._initStatus.status === 'initializing'; i++)
        await new Promise(resolve => setImmediate(resolve));
      for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
      internals._initStatus = { status: 'ready' };
      const storage = createMockStorage({ videoCompletedAt: new Date(), localOnly: false });
      // Only the passes this test starts are counted, whenever init's own pass runs.
      let counting = false;
      let passes = 0;
      mockStorageService.getStoragesWithCompletion.mockImplementation(async () => {
        if (!counting) return [];
        passes++;
        return passes === 1 ? [storage] : [];
      });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      // The VPN drops and comes back before the failed add reaches the restore loop.
      jest.spyOn(torrents, 'addTorrentWithLock').mockImplementation(async () => {
        await service.setNetworkAllowed(false);
        await service.setNetworkAllowed(true);
        throw new ErrorWithStatus('blocked', 'vpn_required');
      });
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

      counting = true;
      await internals.restoreCompletedDownloads();

      expect(passes).toBe(2);
    });
  });

  describe('torrent priorities', () => {
    const flush = async () => {
      for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
    };

    it('adds playback torrents at playback priority, raises them while streamed and lowers them after', async () => {
      // Another attached torrent nobody watches: capped while the stream buffers.
      const background = {
        infoHash: 'b'.repeat(40),
        destroyed: false,
        setPriority: jest.fn(),
        throttleDownloadSpeed: jest.fn(),
      };
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as {
        ready: boolean;
        add: AnyMock;
        torrents: unknown[];
      };
      const storage = {
        id: 1,
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
        size: 10,
      };
      webtorrent.ready = true;
      mockStorageService.createStorage.mockResolvedValue(storage as never);
      mockStorageService.getStorageBySource.mockResolvedValue(storage as never);
      mockStorageService.setPlaybackActive.mockResolvedValue(true);
      const file = {
        name: 'movie.mkv',
        path: 'movie.mkv',
        length: 10,
        offset: 0,
        select: jest.fn(),
      };
      const torrent = {
        infoHash: 'a'.repeat(40),
        name: 'movie',
        bitfield: undefined,
        pieces: new Array(1),
        ready: true,
        pieceLength: 10,
        length: 10,
        files: [file],
        on: jest.fn(),
        once: jest.fn(),
        removeListener: jest.fn(),
        off: jest.fn(),
        _select: jest.fn(),
        _deselect: jest.fn(),
        critical: jest.fn(),
        setPriority: jest.fn(),
        throttleDownloadSpeed: jest.fn(),
      };
      webtorrent.torrents = [background];
      (
        units(service).tracker as unknown as {
          bitfieldTrackedTorrents: WeakMap<object, Set<number>>;
        }
      ).bitfieldTrackedTorrents.set(background, new Set([2]));
      webtorrent.add.mockImplementation((_input, _options, callback) => {
        webtorrent.torrents.push(torrent);
        queueMicrotask(() => callback?.(torrent as never));
        return torrent as never;
      });

      const response = await service.streamFile(
        target({
          id: 1,
          size: 10,
          hash: 'a'.repeat(40),
          magnetLink: 'magnet:?xt=urn:btih:test',
          file: null,
        })
      );
      expect(webtorrent.add.mock.calls[0][1]).toMatchObject({ priority: 6 });
      await flush();
      expect(torrent.setPriority).toHaveBeenLastCalledWith(10);
      // A stream is never capped; the stream has no file layout yet, so it is still buffering.
      expect(torrent.throttleDownloadSpeed).not.toHaveBeenCalled();
      // A quarter of CONTENT_DOWNLOAD_LIMIT (1,000,000).
      expect(background.throttleDownloadSpeed).toHaveBeenLastCalledWith(250_000);

      await response.body!.cancel();
      await flush();
      // No stream and no live claim left: idle priority, and the cap is lifted.
      expect(torrent.setPriority).toHaveBeenLastCalledWith(1);
      expect(background.throttleDownloadSpeed).toHaveBeenLastCalledWith(-1);
    });
  });

  describe('torrent priorities after buffering', () => {
    type Internals = {
      bufferingCapsApplied: boolean;
      refreshTorrentPriorities: () => void;
      resumeSpeculativeDownloadsWhenPlaybackReady: () => Promise<void>;
    };

    it('lifts buffering caps once playback is ready even with nothing paused', async () => {
      const { service } = setupTest();
      const internals = units(service).bandwidth as unknown as Internals;
      const refresh = jest
        .spyOn(internals, 'refreshTorrentPriorities')
        .mockImplementation(() => {});

      // Nothing was capped: progress events do not trigger a pass.
      await internals.resumeSpeculativeDownloadsWhenPlaybackReady();
      expect(refresh).not.toHaveBeenCalled();

      internals.bufferingCapsApplied = true;
      await internals.resumeSpeculativeDownloadsWhenPlaybackReady();
      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });

  describe('stream cancellation', () => {
    it('reads speculative inspection ranges without acquiring playback claims or activity', async () => {
      const { service, mockStorageService } = setupTest();
      const layout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 10,
        files: [{ path: 'movie.mkv', length: 10, offset: 0 }],
      };
      const storage = {
        id: 1,
        sourceId: 1,
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array([128]),
        encryptedLayout: layout,
      };
      const webtorrent = service.client as unknown as { ready: boolean; torrents: unknown[] };
      webtorrent.ready = true;
      webtorrent.torrents = [];
      mockStorageService.getStorageBySource.mockResolvedValue(storage as never);
      const startDownload = jest.spyOn(service, 'startDownload');
      const response = await service.streamFile(target({ id: 1, size: 10 }), 'bytes=0-1', true);
      await response.body!.cancel();
      expect(startDownload).not.toHaveBeenCalled();
      expect(mockStorageService.claimFile).not.toHaveBeenCalled();
      expect(mockStorageService.setPlaybackActive).not.toHaveBeenCalled();
      expect(service.hasActivePlayback()).toBe(false);
    });

    it.each([
      ['a downloading source', false],
      // Seeding ended for a source completed by its claimed files: other files were never stored.
      ['a local-only source', true],
    ])(
      'refuses a speculative read of an unstored range of %s before responding',
      async (_name, localOnly) => {
        const { service, mockStorageService } = setupTest();
        const layout = {
          storeName: 'movie',
          filenameSalt: 'salt',
          pieceLength: 10,
          files: [{ path: 'movie.mkv', length: 20, offset: 0 }],
        };
        // Piece 0 is stored, piece 1 is not, and no torrent is attached to fetch it.
        mockStorageService.getStorageBySource.mockResolvedValue({
          id: 1,
          sourceId: 1,
          location: '/tmp/test-downloads/movie',
          downloadedPieces: new Uint8Array([128]),
          localOnly,
          encryptedLayout: layout,
        } as never);
        const webtorrent = service.client as unknown as { ready: boolean; torrents: unknown[] };
        webtorrent.ready = true;
        webtorrent.torrents = [];

        await expect(
          service.streamFile(target({ id: 1, size: 20 }), 'bytes=10-19', true)
        ).rejects.toMatchObject({ status: 'local_media_incomplete' });
        expect(fakeFileReader).not.toHaveBeenCalled();

        const stored = await service.streamFile(target({ id: 1, size: 20 }), 'bytes=0-9', true);
        expect(stored.status).toBe(206);
        await stored.body!.cancel();
      }
    );

    it('releases stream activity once when cancellation interrupts a pending piece read', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as {
        ready: boolean;
        add: AnyMock;
        torrents: unknown[];
      };
      const storage = {
        id: 1,
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
        size: 10,
      };
      webtorrent.ready = true;
      mockStorageService.withSourceLock.mockImplementation(async (_sourceId, operation) =>
        operation()
      );
      mockStorageService.createStorage.mockResolvedValue(storage as never);
      mockStorageService.getStorageBySource.mockResolvedValue(storage as never);
      mockStorageService.setPlaybackActive.mockResolvedValue(true);

      const file = {
        name: 'movie.mkv',
        path: 'movie.mkv',
        length: 10,
        offset: 0,
        select: jest.fn(),
      };
      const torrent = {
        infoHash: 'a'.repeat(40),
        name: 'movie',
        bitfield: undefined,
        pieces: new Array(1),
        ready: true,
        pieceLength: 10,
        length: 10,
        files: [file],
        on: jest.fn(),
        once: jest.fn(),
        removeListener: jest.fn(),
        off: jest.fn(),
        _select: jest.fn(),
        _deselect: jest.fn(),
        critical: jest.fn(),
      };
      webtorrent.torrents = [];
      webtorrent.add.mockImplementation((_input, _options, callback) => {
        queueMicrotask(() => callback?.(torrent as never));
        return torrent as never;
      });

      const response = await service.streamFile(
        target({
          id: 1,
          size: 10,
          hash: 'a'.repeat(40),
          magnetLink: 'magnet:?xt=urn:btih:test',
          file: null,
        })
      );
      const cancel = response.body!.cancel();
      await cancel;

      expect(service.hasActivePlayback()).toBe(false);
      expect(service.isPlaybackActive(1)).toBe(false);
      expect(mockStorageService.setPlaybackActive).toHaveBeenNthCalledWith(1, 1, true);
      expect(mockStorageService.setPlaybackActive).toHaveBeenNthCalledWith(2, 1, false);
    });

    it('resumes what it paused when pausing for a new stream fails', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as {
        ready: boolean;
        add: AnyMock;
        torrents: unknown[];
      };
      const storage = {
        id: 1,
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
        size: 10,
      };
      webtorrent.ready = true;
      mockStorageService.createStorage.mockResolvedValue(storage as never);
      mockStorageService.getStorageBySource.mockResolvedValue(storage as never);
      mockStorageService.setPlaybackActive.mockResolvedValue(true);
      const file = {
        name: 'movie.mkv',
        path: 'movie.mkv',
        length: 10,
        offset: 0,
        select: jest.fn(),
      };
      const torrent = {
        infoHash: 'a'.repeat(40),
        name: 'movie',
        bitfield: undefined,
        pieces: new Array(1),
        ready: true,
        pieceLength: 10,
        length: 10,
        files: [file],
        on: jest.fn(),
        once: jest.fn(),
        removeListener: jest.fn(),
        off: jest.fn(),
        _select: jest.fn(),
        _deselect: jest.fn(),
        critical: jest.fn(),
        setPriority: jest.fn(),
        throttleDownloadSpeed: jest.fn(),
      };
      webtorrent.torrents = [];
      mockStorageService.withSourceLock.mockImplementation(async (_sourceId, operation) =>
        operation()
      );
      webtorrent.add.mockImplementation((_input, _options, callback) => {
        queueMicrotask(() => callback?.(torrent as never));
        return torrent as never;
      });

      const bandwidth = units(service).bandwidth as unknown as {
        pauseSpeculativeDownloads: (sourceId: number) => Promise<void>;
        resumeSpeculativeDownloads: () => Promise<void>;
      };
      jest
        .spyOn(bandwidth, 'pauseSpeculativeDownloads')
        .mockRejectedValue(new Error('pause failed'));
      const resume = jest.spyOn(bandwidth, 'resumeSpeculativeDownloads').mockResolvedValue();

      await expect(
        service.streamFile(
          target({
            id: 1,
            size: 10,
            hash: 'a'.repeat(40),
            magnetLink: 'magnet:?xt=urn:btih:test',
            file: null,
          })
        )
      ).rejects.toThrow('pause failed');

      expect(resume).toHaveBeenCalledTimes(1);
      expect(service.hasActivePlayback()).toBe(false);
    });

    it('keeps an active response readable after seeding expires and removes the torrent without its files', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as {
        ready: boolean;
        torrents: Torrent[];
        remove: AnyMock;
      };
      webtorrent.ready = true;
      const layout: EncryptedStorageLayout = {
        storeName: 'movie - abcdef12',
        filenameSalt: 'download-a',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/movie',
        size: 8,
        videoCompletedAt: new Date(),
        localOnly: false,
        encryptedLayout: layout,
      });
      const file = { path: 'movie.mkv', select: jest.fn() };
      const torrent = {
        path: storage.location,
        files: [file],
        bitfield: { get: () => true },
        destroyed: false,
        ready: true,
        _select: jest.fn(),
        _deselect: jest.fn(),
      } as unknown as Torrent;
      webtorrent.torrents = [torrent];
      webtorrent.remove.mockResolvedValue(undefined);
      mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => operation());
      mockStorageService.setPlaybackActive.mockResolvedValue(true);
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      mockStorageService.detachCompletedStorage.mockImplementation(async (_id, detach) => {
        await detach();
        return { ...storage, localOnly: true };
      });
      jest.spyOn(service, 'startDownload').mockResolvedValue({
        sourceId: storage.sourceId,
        torrent,
        storage,
        layout,
        startTime: new Date(),
      });

      const response = await service.streamFile(target({ id: storage.sourceId, size: 8 }));
      const reader = response.body!.getReader();
      const first = await reader.read();
      const detach = (
        units(service).seeding as unknown as {
          detachCompletedTorrent: (sourceId: number) => Promise<void>;
        }
      ).detachCompletedTorrent;
      await detach.call(units(service).seeding, storage.sourceId);
      const second = await reader.read();
      const end = await reader.read();

      expect(Buffer.concat([Buffer.from(first.value!), Buffer.from(second.value!)])).toHaveLength(
        8
      );
      expect(end.done).toBe(true);
      expect(webtorrent.remove).toHaveBeenCalledWith(torrent, { destroyStore: false });
      expect(service.hasActivePlayback()).toBe(false);
    });

    it('caps a partial range inside an encrypted piece', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as {
        ready: boolean;
        torrents: Torrent[];
        remove: AnyMock;
      };
      webtorrent.ready = true;
      const layout: EncryptedStorageLayout = {
        storeName: 'movie - abcdef12',
        filenameSalt: 'download-a',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/movie',
        size: 8,
        videoCompletedAt: new Date(),
        localOnly: false,
        encryptedLayout: layout,
      });
      const file = { path: 'movie.mkv', select: jest.fn() };
      const torrent = {
        path: storage.location,
        files: [file],
        bitfield: { get: () => true },
        destroyed: false,
        ready: true,
        _select: jest.fn(),
        _deselect: jest.fn(),
      } as unknown as Torrent;
      webtorrent.torrents = [torrent];
      webtorrent.remove.mockResolvedValue(undefined);
      mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => operation());
      mockStorageService.setPlaybackActive.mockResolvedValue(true);
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      mockStorageService.detachCompletedStorage.mockImplementation(async (_id, detach) => {
        await detach();
        return { ...storage, localOnly: true };
      });
      jest.spyOn(service, 'startDownload').mockResolvedValue({
        sourceId: storage.sourceId,
        torrent,
        storage,
        layout,
        startTime: new Date(),
      });

      const response = await service.streamFile(
        target({ id: storage.sourceId, size: 8 }),
        'bytes=0-2'
      );
      expect(response.headers.get('Content-Length')).toBe('3');
      expect((await response.arrayBuffer()).byteLength).toBe(3);
      expect(service.hasActivePlayback()).toBe(false);
    });

    it('does not reattach a torrent when requested subtitles are already complete', async () => {
      const { service, mockStorageService } = setupTest();
      const layout: EncryptedStorageLayout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [
          { path: 'movie.mkv', offset: 0, length: 8 },
          { path: 'movie.en.srt', offset: 8, length: 4 },
        ],
      };
      const storage = createMockStorage({
        sourceId: 12,
        encryptedLayout: layout,
        downloadedPieces: Uint8Array.of(0b00100000),
        localOnly: true,
        videoCompletedAt: new Date(),
      });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      const startDownload = jest.spyOn(service, 'startDownload');

      await service.prepareSubtitleFiles(target({ id: 12, hash: 'a'.repeat(40), size: 12 }), [
        'movie.en.srt',
      ]);

      expect(startDownload).not.toHaveBeenCalled();
      // The sidecar still follows the video's retention.
      expect(mockStorageService.copyClaims).toHaveBeenCalledWith(12, 'movie.mkv', ['movie.en.srt']);
    });

    it('selects the requested subtitle and waits for its verified pieces even when the video is complete', async () => {
      const { service, mockStorageService } = setupTest();
      (service.client as unknown as { ready: boolean }).ready = true;
      const layout: EncryptedStorageLayout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [
          { path: 'movie.mkv', offset: 0, length: 8 },
          { path: 'movie.en.srt', offset: 8, length: 4 },
        ],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/movie',
        size: 12,
        videoCompletedAt: new Date(),
        localOnly: false,
        encryptedLayout: layout,
      });
      let subtitleVerified = false;
      const subtitleFile = { path: 'movie.en.srt', select: jest.fn() };
      const streamSelection = { _select: jest.fn(), _deselect: jest.fn(), critical: jest.fn() };
      const torrent = Object.assign(new EventEmitter(), {
        path: storage.location,
        files: [subtitleFile],
        pieces: new Array(3),
        bitfield: { get: (piece: number) => piece < 2 || subtitleVerified },
        destroyed: false,
        ready: true,
        ...streamSelection,
      }) as unknown as Torrent;
      const startDownload = jest.spyOn(service, 'startDownload').mockResolvedValue({
        sourceId: storage.sourceId,
        torrent,
        storage,
        layout,
        startTime: new Date(),
      });
      // Reads find the torrent the claim attached on the client, as a real attach leaves it.
      (service.client as unknown as { torrents: Torrent[] }).torrents = [torrent];
      mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => operation());
      mockStorageService.setPlaybackActive.mockResolvedValue(true);
      // Never stored before: the open claims first, then counts the stream on the new record.
      mockStorageService.getStorageBySource.mockResolvedValueOnce(null).mockResolvedValue(storage);
      const subtitle = target({ id: storage.sourceId, size: 12 }, 'movie.en.srt');
      const response = await service.streamFile(subtitle);
      // Reading claims the sidecar for playback, which selects it at playback priority.
      expect(startDownload).toHaveBeenCalledWith(subtitle, {
        kind: 'playback',
        ownerKey: 'stream',
      });
      expect(response.headers.get('Content-Length')).toBe('4');
      let finished = false;
      const body = response.arrayBuffer().then(bytes => {
        finished = true;
        return bytes;
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(finished).toBe(false);
      // The blocked reader fetches its own window (clamped to the last piece) ahead of claims.
      expect(streamSelection._select).toHaveBeenCalledWith(2, 2, 100, undefined, true);
      expect(streamSelection.critical).toHaveBeenCalledWith(2, 2);
      expect(streamSelection._deselect).not.toHaveBeenCalled();
      subtitleVerified = true;
      torrent.emit('verified', 2);
      expect((await body).byteLength).toBe(4);
      expect(streamSelection._deselect).toHaveBeenCalledWith(2, 2, true);
      expect(service.hasActivePlayback()).toBe(false);
      await expect(
        service.streamFile(target({ id: storage.sourceId, size: 12 }, '../../unrelated.srt'))
      ).rejects.toThrow('Requested file is not part of this source');
    });

    it('reports a blocked playback read and the last delivery for source health', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as { ready: boolean; torrents: Torrent[] };
      webtorrent.ready = true;
      const layout: EncryptedStorageLayout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/movie',
        size: 8,
        localOnly: false,
        encryptedLayout: layout,
      });
      let verified = false;
      const torrent = Object.assign(new EventEmitter(), {
        path: storage.location,
        files: [],
        pieces: new Array(2),
        bitfield: { get: () => verified },
        destroyed: false,
        ready: true,
        numPeers: 3,
        downloadSpeed: 2048,
        _select: jest.fn(),
        _deselect: jest.fn(),
        critical: jest.fn(),
      }) as unknown as Torrent;
      webtorrent.torrents = [torrent];
      jest.spyOn(service, 'startDownload').mockResolvedValue({
        sourceId: storage.sourceId,
        torrent,
        storage,
        layout,
        startTime: new Date(),
      });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      mockStorageService.setPlaybackActive.mockResolvedValue(true);

      const response = await service.streamFile(target({ id: storage.sourceId, size: 8 }));
      const body = response.arrayBuffer();
      await new Promise(resolve => setTimeout(resolve, 0));
      const waiting = await service.getPlaybackHealth(storage.sourceId, 'movie.mkv');
      expect(waiting).toMatchObject({
        streaming: true,
        hasMetadata: true,
        peers: 3,
        downloadSpeed: 2048,
        lastDeliveryAt: null,
        fileLength: 8,
      });
      expect(waiting?.blockedSince).toEqual(expect.any(Number));

      // What it held back may go on as soon as it stops waiting
      const blockedAtBalance: Array<number | null> = [];
      const { bandwidth, playback } = units(service) as unknown as {
        bandwidth: PlaybackBandwidth;
        playback: PlaybackState;
      };
      jest
        .spyOn(bandwidth, 'balanceUpgrades')
        .mockImplementation(
          () => void blockedAtBalance.push(playback.blockedSince(storage.sourceId))
        );
      verified = true;
      torrent.emit('verified', 0);
      await body;
      expect(blockedAtBalance).toContain(null);
      const delivered = await service.getPlaybackHealth(storage.sourceId, 'movie.mkv');
      expect(delivered?.blockedSince).toBeNull();
      expect(delivered?.lastDeliveryAt).toEqual(expect.any(Number));
    });

    it('logs a playback read that waits for a piece, and when the piece arrives', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as { ready: boolean; torrents: Torrent[] };
      webtorrent.ready = true;
      const layout: EncryptedStorageLayout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/movie',
        size: 8,
        localOnly: false,
        encryptedLayout: layout,
      });
      let verified = false;
      const torrent = Object.assign(new EventEmitter(), {
        path: storage.location,
        files: [],
        pieces: [{}, null],
        bitfield: { get: () => verified },
        destroyed: false,
        ready: true,
        numPeers: 3,
        downloadSpeed: 0,
        wires: [{ requests: [{ piece: 0 }] }, { requests: [] }],
        _select: jest.fn(),
        _deselect: jest.fn(),
        critical: jest.fn(),
      }) as unknown as Torrent;
      webtorrent.torrents = [torrent];
      jest.spyOn(service, 'startDownload').mockResolvedValue({
        sourceId: storage.sourceId,
        torrent,
        storage,
        layout,
        startTime: new Date(),
      });
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      mockStorageService.setPlaybackActive.mockResolvedValue(true);
      // Left in place like the file's other logger spies: later tests assert on them
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const info = jest.spyOn(logger, 'info').mockImplementation(() => undefined);
      jest.useFakeTimers();
      const flush = async () => {
        for (let turn = 0; turn < 5; turn++) await Promise.resolve();
      };
      const advance = async (ms: number) => {
        await flush();
        jest.advanceTimersByTime(ms);
        await flush();
      };
      try {
        const response = await service.streamFile(target({ id: storage.sourceId, size: 8 }));
        const body = response.arrayBuffer();
        await advance(999);
        expect(warn).not.toHaveBeenCalledWith(
          'DownloadService',
          'Playback read is waiting for a piece',
          expect.anything()
        );
        await advance(1);
        const waiting = {
          sourceId: storage.sourceId,
          piece: 0,
          verifiedPieces: '1/2',
          peers: 3,
          wires: 2,
          wiresRequestingPiece: 1,
          downloadBytesPerSecond: 0,
        };
        expect(warn).toHaveBeenLastCalledWith(
          'DownloadService',
          'Playback read is waiting for a piece',
          expect.objectContaining(waiting)
        );
        await advance(5_000);
        expect(
          warn.mock.calls.filter(call => call[1] === 'Playback read is waiting for a piece')
        ).toHaveLength(2);
        verified = true;
        torrent.emit('verified', 0);
        await advance(0);
        await body;
        expect(info).toHaveBeenCalledWith(
          'DownloadService',
          'Playback read stopped waiting for a piece',
          expect.objectContaining({ piece: 0, arrived: true })
        );
      } finally {
        jest.useRealTimers();
      }
    });

    describe('opening from stored pieces', () => {
      const layout: EncryptedStorageLayout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const deferred = <T>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>(done => {
          resolve = done;
        });
        return { promise, resolve };
      };
      const setup = (downloadedPieces: Uint8Array) => {
        const { service, mockStorageService } = setupTest();
        const webtorrent = service.client as unknown as { ready: boolean; torrents: Torrent[] };
        webtorrent.ready = true;
        webtorrent.torrents = [];
        const storage = createMockStorage({
          location: '/tmp/test-downloads/movie',
          size: 8,
          localOnly: false,
          downloadedPieces,
          encryptedLayout: layout,
        });
        mockStorageService.getStorageBySource.mockResolvedValue(storage);
        mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => operation());
        mockStorageService.setPlaybackActive.mockResolvedValue(true);
        const claim = deferred<Awaited<ReturnType<typeof service.startDownload>>>();
        const startDownload = jest.spyOn(service, 'startDownload').mockReturnValue(claim.promise);
        const movie = target({ id: storage.sourceId, size: 8 });
        return { service, mockStorageService, webtorrent, storage, claim, startDownload, movie };
      };

      it('serves stored pieces without waiting for the claim, once per file', async () => {
        const { service, startDownload, movie } = setup(Uint8Array.of(0b11000000));
        const first = await service.streamFile(movie, 'bytes=0-3');
        const second = await service.streamFile(movie, 'bytes=4-7');
        expect((await first.arrayBuffer()).byteLength).toBe(4);
        expect((await second.arrayBuffer()).byteLength).toBe(4);
        // Both range requests share the one background claim, still running.
        expect(startDownload).toHaveBeenCalledTimes(1);
      });

      it('does not read a local-only pack file that is not stored from disk', async () => {
        const { service, webtorrent, storage, claim, startDownload, movie } = setup(
          Uint8Array.of(0b10000000)
        );
        // Completed with the first piece's file only (episode A): piece 1 (episode B) is missing.
        storage.localOnly = true;
        const readPiece = jest.fn(async () => Buffer.from('bbbb'));
        mocked(EncryptedFileReader).mockImplementationOnce(
          () => ({ readPiece, close: jest.fn().mockResolvedValue(undefined) }) as never
        );
        let state: 'pending' | 'opened' | 'failed' = 'pending';
        const response = service.streamFile(movie, 'bytes=4-7');
        response.then(
          () => (state = 'opened'),
          () => (state = 'failed')
        );
        await new Promise(resolve => setTimeout(resolve, 50));
        // Waits for the claim instead of reading piece 1 from disk
        expect(state).toBe('pending');
        expect(readPiece).not.toHaveBeenCalled();
        expect(startDownload).toHaveBeenCalledTimes(1);

        // The claim attaches the torrent, which has piece 1: only now is it read
        const torrent = Object.assign(new EventEmitter(), {
          path: storage.location,
          pieces: new Array(2),
          bitfield: { get: () => true },
          destroyed: false,
          ready: true,
          _select: jest.fn(),
          _deselect: jest.fn(),
          critical: jest.fn(),
        }) as unknown as Torrent;
        webtorrent.torrents = [torrent];
        claim.resolve({
          sourceId: storage.sourceId,
          torrent,
          storage,
          layout,
          startTime: new Date(),
        });
        expect(Buffer.from(await (await response).arrayBuffer()).toString()).toBe('bbbb');
        expect(readPiece).toHaveBeenCalledWith(1);
      });

      it('lets a new open retry a claim that failed', async () => {
        const { service, startDownload, movie } = setup(Uint8Array.of(0b10000000));
        startDownload.mockRejectedValue(
          new ErrorWithStatus('Timeout adding download', 'add_torrent_timeout')
        );
        // Piece 1 is missing: each open waits for its claim
        await expect(service.streamFile(movie, 'bytes=4-7')).rejects.toThrow('Timeout adding');
        await expect(service.streamFile(movie, 'bytes=4-7')).rejects.toThrow('Timeout adding');
        expect(startDownload).toHaveBeenCalledTimes(2);
      });

      it('reports a failed claim to the read waiting on it, however old the claim is', async () => {
        const { service, startDownload, movie } = setup(Uint8Array.of(0b10000000));
        let fail!: (error: Error) => void;
        startDownload.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
        // Any claim made after this one would wait forever
        startDownload.mockReturnValue(new Promise(() => undefined));
        const response = await service.streamFile(movie);
        const body = response.arrayBuffer();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
        try {
          // Past the age a claim is renewed at, it fails
          fail(new ErrorWithStatus('Timeout adding download', 'add_torrent_timeout'));
          await expect(body).rejects.toThrow('Timeout adding');
          expect(startDownload).toHaveBeenCalledTimes(1);
        } finally {
          clock.mockRestore();
        }
      });

      it('refuses a stream starting on a missing piece while fenced with nothing attached', async () => {
        const { service, mockStorageService, storage, claim, movie } = setup(
          Uint8Array.of(0b10000000)
        );
        await service.setNetworkAllowed(false);
        claim.resolve({
          sourceId: storage.sourceId,
          torrent: null,
          storage,
          layout,
          startTime: new Date(),
          fenced: true,
        });
        await expect(service.streamFile(movie, 'bytes=4-7')).rejects.toMatchObject({
          status: 'vpn_required',
        });
        expect(mockStorageService.setPlaybackActive).toHaveBeenLastCalledWith(
          storage.sourceId,
          false
        );
        // A stored range still plays
        const stored = await service.streamFile(movie, 'bytes=0-3');
        expect((await stored.arrayBuffer()).byteLength).toBe(4);
      });

      it('claims again instead of refusing when the network came back after a fenced claim', async () => {
        const { service, webtorrent, storage, startDownload, claim, movie } = setup(
          Uint8Array.of(0b10000000)
        );
        await service.setNetworkAllowed(false);
        claim.resolve({
          sourceId: storage.sourceId,
          torrent: null,
          storage,
          layout,
          startTime: new Date(),
          fenced: true,
        });
        // Fenced while the open starts; the network is back before it decides
        const opening = service.streamFile(movie, 'bytes=4-7');
        await service.setNetworkAllowed(true);
        const torrent = Object.assign(new EventEmitter(), {
          path: storage.location,
          pieces: new Array(2),
          bitfield: { get: () => true },
          destroyed: false,
          ready: true,
          _select: jest.fn(),
          _deselect: jest.fn(),
          critical: jest.fn(),
        }) as unknown as Torrent;
        startDownload.mockImplementation(async () => {
          webtorrent.torrents = [torrent];
          return { sourceId: storage.sourceId, torrent, storage, layout, startTime: new Date() };
        });
        expect((await (await opening).arrayBuffer()).byteLength).toBe(4);
        expect(startDownload).toHaveBeenCalledTimes(2);
      });

      it('keeps a pending claim joinable past the delay that forgets settled ones', async () => {
        const { service, startDownload, movie } = setup(Uint8Array.of(0b11000000));
        jest.useFakeTimers();
        try {
          await (await service.streamFile(movie, 'bytes=0-3')).arrayBuffer();
          jest.advanceTimersByTime(61_000);
          await (await service.streamFile(movie, 'bytes=4-7')).arrayBuffer();
          expect(startDownload).toHaveBeenCalledTimes(1);
        } finally {
          jest.useRealTimers();
        }
      });

      it('checks the first piece again on the record it admitted the stream with', async () => {
        const { service, mockStorageService, storage, startDownload, movie } = setup(
          Uint8Array.of(0b11000000)
        );
        // Reclaimed between the open's lookup and its admission: piece 1 is gone
        mockStorageService.getStorageBySource
          .mockResolvedValueOnce(storage)
          .mockResolvedValue({ ...storage, downloadedPieces: Uint8Array.of(0b10000000) });
        startDownload.mockRejectedValue(
          new ErrorWithStatus('Timeout adding download', 'add_torrent_timeout')
        );
        await expect(service.streamFile(movie, 'bytes=4-7')).rejects.toThrow('Timeout adding');
        // Counted, then released when the claim failed
        expect(mockStorageService.setPlaybackActive).toHaveBeenCalledWith(storage.sourceId, true);
        expect(mockStorageService.setPlaybackActive).toHaveBeenLastCalledWith(
          storage.sourceId,
          false
        );
      });

      it('waits at a missing piece until the background claim attaches the torrent', async () => {
        const { service, webtorrent, storage, claim, movie } = setup(Uint8Array.of(0b10000000));
        const response = await service.streamFile(movie);
        let finished = false;
        const body = response.arrayBuffer().then(bytes => {
          finished = true;
          return bytes;
        });
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(finished).toBe(false);
        let verified = false;
        const torrent = Object.assign(new EventEmitter(), {
          path: storage.location,
          pieces: new Array(2),
          bitfield: { get: (piece: number) => piece === 0 || verified },
          destroyed: false,
          ready: true,
          _select: jest.fn(),
          _deselect: jest.fn(),
          critical: jest.fn(),
        }) as unknown as Torrent;
        webtorrent.torrents = [torrent];
        claim.resolve({
          sourceId: storage.sourceId,
          torrent,
          storage,
          layout,
          startTime: new Date(),
        });
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(torrent.critical).toHaveBeenCalledWith(1, 1);
        verified = true;
        torrent.emit('verified', 1);
        expect((await body).byteLength).toBe(8);
      });

      it('claims again once the network is back when it ran fenced', async () => {
        const { service, storage, startDownload, claim, movie } = setup(Uint8Array.of(0b10000000));
        await service.setNetworkAllowed(false);
        claim.resolve({
          sourceId: storage.sourceId,
          torrent: null,
          storage,
          layout,
          startTime: new Date(),
          fenced: true,
        });
        const response = await service.streamFile(movie);
        const reading = response.body!.getReader();
        await reading.read();
        expect(startDownload).toHaveBeenCalledTimes(1);
        await service.setNetworkAllowed(true);
        await new Promise(resolve => setTimeout(resolve, 1_100));
        expect(startDownload).toHaveBeenCalledTimes(2);
        await reading.cancel();
      });
    });

    it('sizes readahead to 90 seconds of average bitrate, within its bounds', () => {
      const MiB = 1024 * 1024;
      // 14.5 GB over 2h25: ~150 MB for 90 s, in 16 MiB pieces.
      expect(readaheadPieceCount(14_466_000_000, 8_700, 16 * MiB)).toBe(9);
      // A small episode still reads 32 MiB ahead.
      expect(readaheadPieceCount(300 * MiB, 2_700, 4 * MiB)).toBe(8);
      // A remux cannot select more than 512 MiB.
      expect(readaheadPieceCount(80_000 * MiB, 3_600, 16 * MiB)).toBe(32);
      // Huge pieces keep at least the reader window.
      expect(readaheadPieceCount(MiB, 3_600, 64 * MiB)).toBe(2);
    });

    it('keeps the readahead window ahead of a viewer and decrypts each piece once', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as { ready: boolean; torrents: Torrent[] };
      webtorrent.ready = true;
      const MiB = 1024 * 1024;
      const pieceLength = MiB;
      const layout: EncryptedStorageLayout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength,
        files: [{ path: 'movie.mkv', offset: 0, length: 3 * MiB }],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/movie',
        size: 3 * MiB,
        localOnly: false,
        encryptedLayout: layout,
      });
      const readPiece = jest.fn().mockResolvedValue(Buffer.alloc(pieceLength));
      mocked(EncryptedFileReader).mockImplementationOnce(
        () =>
          ({
            readPiece,
            close: jest.fn().mockResolvedValue(undefined),
          }) as never
      );
      const streamSelection = { _select: jest.fn(), _deselect: jest.fn(), critical: jest.fn() };
      const torrent = Object.assign(new EventEmitter(), {
        path: storage.location,
        files: [],
        pieces: new Array(3),
        bitfield: { get: () => true },
        destroyed: false,
        ready: true,
        ...streamSelection,
      }) as unknown as Torrent;
      webtorrent.torrents = [torrent];
      jest.spyOn(service, 'startDownload').mockResolvedValue({
        sourceId: storage.sourceId,
        torrent,
        storage,
        layout,
        startTime: new Date(),
      });
      mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => operation());
      mockStorageService.setPlaybackActive.mockResolvedValue(true);

      // Never stored before: the open claims first, then counts the stream on the new record.
      mockStorageService.getStorageBySource.mockResolvedValueOnce(null).mockResolvedValue(storage);
      const response = await service.streamFile(
        { ...target({ id: storage.sourceId, size: 3 * MiB }), durationSeconds: 3_600 },
        'bytes=0-'
      );
      expect((await response.arrayBuffer()).byteLength).toBe(3 * MiB);

      // Four 256 KiB slices per piece, but every piece is read and decrypted once.
      expect(readPiece.mock.calls).toEqual([[0], [1], [2]]);
      // The window (32 MiB minimum, clamped to the file) moves with the read position.
      expect(streamSelection._select.mock.calls).toEqual([
        [0, 2, 99, undefined, true],
        [1, 2, 99, undefined, true],
        [2, 2, 99, undefined, true],
      ]);
      expect(streamSelection._deselect.mock.calls).toEqual([
        [0, 2, true],
        [1, 2, true],
        [2, 2, true],
      ]);
      // Every piece was already verified, so nothing was marked critical.
      expect(streamSelection.critical).not.toHaveBeenCalled();
    });

    it('does not read ahead for inspection reads', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as { ready: boolean; torrents: Torrent[] };
      webtorrent.ready = true;
      const layout: EncryptedStorageLayout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/movie',
        size: 8,
        localOnly: false,
        encryptedLayout: layout,
      });
      const streamSelection = { _select: jest.fn(), _deselect: jest.fn(), critical: jest.fn() };
      const torrent = Object.assign(new EventEmitter(), {
        path: storage.location,
        files: [],
        pieces: new Array(2),
        bitfield: { get: () => true },
        destroyed: false,
        ready: true,
        ...streamSelection,
      }) as unknown as Torrent;
      webtorrent.torrents = [torrent];
      mockStorageService.getStorageBySource.mockResolvedValue(storage);

      const response = await service.streamFile(
        target({ id: storage.sourceId, size: 8 }),
        undefined,
        true
      );
      await response.arrayBuffer();
      expect(streamSelection._select).not.toHaveBeenCalled();
    });

    it('plays a detached encrypted source without adding it back to WebTorrent', async () => {
      const { service, mockStorageService } = setupTest();
      const webtorrent = service.client as unknown as {
        ready: boolean;
        torrents: Torrent[];
        add: AnyMock;
      };
      webtorrent.ready = true;
      webtorrent.torrents = [];
      const layout: EncryptedStorageLayout = {
        storeName: 'movie - abcdef12',
        filenameSalt: 'download-a',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/movie',
        size: 8,
        videoCompletedAt: new Date(Date.now() - 60 * 60_000),
        localOnly: true,
        encryptedLayout: layout,
      });
      mockStorageService.createStorage.mockResolvedValue(storage);
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      mockStorageService.getFiles.mockResolvedValue([
        { path: 'movie.mkv', completedAt: new Date() } as never,
      ]);
      mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => operation());
      mockStorageService.setPlaybackActive.mockResolvedValue(true);

      const response = await service.streamFile(
        target({ id: storage.sourceId, size: 8, hash: storage.contentSource!.hash })
      );
      const media = await response.arrayBuffer();

      expect(media.byteLength).toBe(8);
      expect(webtorrent.add).not.toHaveBeenCalled();
    });
  });

  describe('source promotion', () => {
    it('starts the watched download with a reservation and marks the selected file accessed', async () => {
      const { service, mockStorageService } = setupTest();
      const file = { name: 'movie.mkv', path: 'movie.mkv', length: 10, select: jest.fn() };
      const download = { torrent: { files: [file] } };
      const startDownload = jest
        .spyOn(service, 'startDownload')
        .mockResolvedValue(download as never);
      const movie = target({
        id: 12,
        size: 100,
        hash: 'a'.repeat(40),
        magnetLink: 'magnet:?xt=urn:btih:test',
      });

      await expect(service.promoteSource(movie, 'user:1:m:12')).resolves.toBe(true);

      expect(startDownload).toHaveBeenCalledWith(movie, {
        kind: 'watched',
        ownerKey: 'user:1:m:12',
      });
      expect(mockStorageService.reserveStorage).not.toHaveBeenCalled();
      expect(mockStorageService.markAsAccessed).toHaveBeenCalledWith(12);
    });

    it('claims a warmup prefix for the lease and reports its piece range', async () => {
      const { service } = setupTest();
      const torrent = {
        files: [{ path: 'movie.mkv', offset: 0, length: 10 }],
        pieces: new Array(5),
        pieceLength: 2,
        length: 10,
      };
      const startDownload = jest.spyOn(service, 'startDownload').mockResolvedValue({
        torrent,
        layout: { pieceLength: 2, files: [{ path: 'movie.mkv', offset: 0, length: 10 }] },
      } as never);
      const movie = target({ id: 12, size: 10 });

      await expect(service.warmSource(movie, 4, 'lease-a')).resolves.toEqual({
        sourceId: 12,
        filePath: 'movie.mkv',
        targetBytes: 4,
        firstPiece: 0,
        lastPiece: 1,
      });
      expect(startDownload).toHaveBeenCalledWith(
        movie,
        { kind: 'warmup', ownerKey: 'lease-a', rangeEnd: 4 },
        { reservedBytes: 10 }
      );
    });

    describe('sparse warmup reservation', () => {
      const MB = 1024 * 1024;
      const GB = 1024 * MB;
      const reserve = async (before: number) => {
        const { service, configService, mockStorageService } = setupTest();
        configService.set('STORAGE_PAD_FILE_SIZES', true);
        mockStorageService.getAllocationMode.mockReturnValue('sparse');
        const layout = {
          pieceLength: MB,
          encryptionVersion: 2,
          files: [
            { path: 'extras.mkv', offset: 0, length: before },
            { path: 'movie.mkv', offset: before, length: 4 * GB },
          ],
        } as EncryptedStorageLayout;
        const lifecycle = (service as unknown as Record<string, unknown>).lifecycle as {
          getSelectedFilesReservation(...args: unknown[]): Promise<{ bytes: number }>;
        };
        const { bytes } = await lifecycle.getSelectedFilesReservation(
          target({ id: 12, size: before + 4 * GB }),
          'movie.mkv',
          { kind: 'warmup', ownerKey: 'lease-a', rangeEnd: 32 * MB },
          { reservedBytes: 32 * MB },
          null,
          layout
        );
        return bytes;
      };

      it('reserves the padding of a neighbour its first piece opens', async () => {
        // The shared first piece opens extras.mkv, padded to 32.5 GiB on opening
        const shared = await reserve(32 * GB + 1);
        const aligned = await reserve(32 * GB);
        expect(shared - aligned).toBeGreaterThanOrEqual(512 * MB - 1);
        expect(aligned).toBeLessThan(GB);
      });

      it('reserves only the windows of two races trying one source, not its whole file', async () => {
        const { service, mockStorageService } = setupTest();
        mockStorageService.getAllocationMode.mockReturnValue('sparse');
        const layout = {
          pieceLength: MB,
          encryptionVersion: 2,
          files: [{ path: 'movie.mkv', offset: 0, length: 16 * GB }],
        } as EncryptedStorageLayout;
        const lifecycle = (service as unknown as Record<string, unknown>).lifecycle as {
          getSelectedFilesReservation(...args: unknown[]): Promise<{ bytes: number }>;
        };
        const reserved = async (other: Record<string, unknown>) => {
          mockStorageService.getLiveClaims.mockResolvedValue([
            { path: 'movie.mkv', ownerKey: 'race:5:b', rangeStart: 0, ...other },
          ] as never);
          const { bytes } = await lifecycle.getSelectedFilesReservation(
            target({ id: 12, size: 16 * GB }),
            'movie.mkv',
            { kind: 'warmup', ownerKey: 'race:5:a', rangeEnd: 4 * MB },
            { reservedBytes: 20 * MB },
            null,
            layout
          );
          return bytes;
        };
        const both = await reserved({ kind: 'warmup', rangeEnd: 64 * MB });
        expect(both).toBeGreaterThanOrEqual(84 * MB);
        expect(both).toBeLessThan(128 * MB);
        // One that resumes keeps the file's header as well as its window
        const resumed = await reserved({
          kind: 'warmup',
          rangeStart: 8 * GB,
          rangeEnd: 8 * GB + 64 * MB,
        });
        expect(resumed - both).toBe(RESUME_HEADER_BYTES + 2 * MB);
        // A viewer's claim still reserves all of it
        expect(await reserved({ kind: 'watched', rangeEnd: null })).toBeGreaterThanOrEqual(16 * GB);
      });

      it("counts another claimed file once, not again as the warmed file's data", async () => {
        const { service, mockStorageService } = setupTest();
        mockStorageService.getAllocationMode.mockReturnValue('sparse');
        // extras.mkv (2 GiB, pieces 0-2047) is claimed and fully written
        mockStorageService.getLiveClaims.mockResolvedValue([
          { path: 'extras.mkv', kind: 'watched', ownerKey: 'user:1' },
        ] as never);
        const downloadedPieces = new Uint8Array(1024 + 512);
        downloadedPieces.fill(0xff, 0, 256);
        const layout = {
          pieceLength: MB,
          encryptionVersion: 2,
          files: [
            { path: 'extras.mkv', offset: 0, length: 2 * GB },
            { path: 'movie.mkv', offset: 2 * GB, length: 4 * GB },
          ],
        } as EncryptedStorageLayout;
        const lifecycle = (service as unknown as Record<string, unknown>).lifecycle as {
          getSelectedFilesReservation(...args: unknown[]): Promise<{ bytes: number }>;
        };
        const { bytes } = await lifecycle.getSelectedFilesReservation(
          target({ id: 12, size: 6 * GB }),
          'movie.mkv',
          { kind: 'warmup', ownerKey: 'lease-a', rangeEnd: 32 * MB },
          { reservedBytes: 32 * MB },
          { allocatedBytes: 2 * GB, remuxBytes: 0, downloadedPieces } as Storage,
          layout
        );
        expect(bytes).toBeLessThan(2 * GB + 64 * MB);
      });

      describe('padding on disk', () => {
        // 4 GiB + 1 byte pads to 4 GiB + 64 MiB
        const movie = { path: 'movie.mkv', offset: 0, length: 4 * GB + 1 };
        const layout = {
          pieceLength: MB,
          encryptionVersion: 2,
          filenameSalt: 'name-salt',
          contentSalt: 'content-salt',
          files: [movie],
        } as EncryptedStorageLayout;
        let location: string;
        beforeEach(() => {
          location = mkdtempSync(join(tmpdir(), 'reservation-'));
        });
        afterEach(() => rmSync(location, { recursive: true, force: true }));

        const reserve = async (downloadedPieces: Uint8Array) => {
          const { service, configService, mockStorageService } = setupTest();
          configService.set('STORAGE_PAD_FILE_SIZES', true);
          mockStorageService.getAllocationMode.mockReturnValue('sparse');
          const lifecycle = (service as unknown as Record<string, unknown>).lifecycle as {
            getSelectedFilesReservation(...args: unknown[]): Promise<{ bytes: number }>;
          };
          const { bytes } = await lifecycle.getSelectedFilesReservation(
            target({ id: 12, size: movie.length }),
            'movie.mkv',
            { kind: 'warmup', ownerKey: 'lease-a', rangeEnd: 32 * MB },
            { reservedBytes: 32 * MB },
            { location, allocatedBytes: 0, remuxBytes: 0, downloadedPieces } as Storage,
            layout
          );
          return bytes;
        };
        const fileOnDisk = () =>
          storedFilePath(
            location,
            movie.path,
            testConfig().getOrThrow('SOURCE_SECURITY_KEY'),
            'name-salt'
          );
        const padding = paddedLength(movie.length) - movie.length;

        it('finds the file where the store keeps it', () => {
          const store = new EncryptedChunkStore(MB, {
            path: location,
            files: [{ ...movie }],
            encryptionKey: testConfig().getOrThrow('SOURCE_SECURITY_KEY'),
            encryptionVersion: 2,
            filenameSalt: 'name-salt',
            contentSalt: 'content-salt',
          });
          expect((store as unknown as { files: Array<{ path: string }> }).files[0]!.path).toBe(
            fileOnDisk()
          );
        });

        it('reserves the padding of a file stored while padding was off', async () => {
          // Its first window is verified, but the file on disk stops at the data
          writeFileSync(fileOnDisk(), '');
          truncateSync(fileOnDisk(), 32 * MB);
          const bytes = await reserve(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
          expect(bytes).toBeGreaterThanOrEqual(32 * MB + padding);
        });

        it('leaves out padding the file already has, even before any piece is verified', async () => {
          writeFileSync(fileOnDisk(), '');
          truncateSync(fileOnDisk(), paddedLength(movie.length));
          const bytes = await reserve(new Uint8Array(0));
          expect(bytes).toBeLessThan(padding);
        });
      });

      it('reserves its windows on top of the unclaimed data the source already holds', async () => {
        const { service, configService, mockStorageService } = setupTest();
        configService.set('STORAGE_PAD_FILE_SIZES', false);
        mockStorageService.getAllocationMode.mockReturnValue('sparse');
        // extras.mkv (2 GiB) is written but nobody claims it; movie.mkv is empty
        const downloadedPieces = new Uint8Array(1024 + 512);
        downloadedPieces.fill(0xff, 0, 256);
        const layout = {
          pieceLength: MB,
          encryptionVersion: 2,
          files: [
            { path: 'extras.mkv', offset: 0, length: 2 * GB },
            { path: 'movie.mkv', offset: 2 * GB, length: 4 * GB },
          ],
        } as EncryptedStorageLayout;
        const lifecycle = (service as unknown as Record<string, unknown>).lifecycle as {
          getSelectedFilesReservation(...args: unknown[]): Promise<{ bytes: number }>;
        };
        const { bytes } = await lifecycle.getSelectedFilesReservation(
          target({ id: 12, size: 6 * GB }),
          'movie.mkv',
          { kind: 'warmup', ownerKey: 'lease-a', rangeEnd: 32 * MB },
          { reservedBytes: 32 * MB },
          { allocatedBytes: 2 * GB, remuxBytes: 0, downloadedPieces } as Storage,
          layout
        );
        expect(bytes).toBeGreaterThanOrEqual(2 * GB + 32 * MB);
        expect(bytes).toBeLessThan(2 * GB + 64 * MB);
      });
    });

    describe('resume warmups', () => {
      const MB = 1024 * 1024;
      const setupResume = () => {
        const setup = setupTest();
        const file = { path: 'movie.mkv', offset: 0, length: 200 * MB };
        const torrent = {
          files: [file],
          pieces: new Array(200),
          pieceLength: MB,
          length: file.length,
        };
        const startDownload = jest.spyOn(setup.service, 'startDownload').mockResolvedValue({
          torrent,
          layout: { pieceLength: MB, files: [file] },
        } as never);
        return { ...setup, startDownload, movie: target({ id: 12, size: file.length }) };
      };

      it('claims the header first, then moves the window ahead of the resume offset', async () => {
        const { service, mockStorageService, startDownload, movie } = setupResume();

        await expect(service.warmSource(movie, 64 * MB, 'lease-a', 0.5)).resolves.toEqual({
          sourceId: 12,
          filePath: 'movie.mkv',
          targetBytes: 64 * MB,
          firstPiece: 84,
          lastPiece: 147,
        });
        expect(startDownload).toHaveBeenCalledWith(
          movie,
          { kind: 'warmup', ownerKey: 'lease-a', rangeEnd: 4 * MB },
          { reservedBytes: 70 * MB }
        );
        expect(mockStorageService.claimFile).toHaveBeenCalledWith(
          12,
          'movie.mkv',
          expect.objectContaining({ kind: 'warmup', rangeStart: 84 * MB, rangeEnd: 148 * MB }),
          true
        );
      });

      it('warms the plain prefix when the resume point is near the start', async () => {
        const { service, mockStorageService, movie } = setupResume();

        await expect(service.warmSource(movie, 64 * MB, 'lease-a', 0.05)).resolves.toMatchObject({
          firstPiece: 0,
          lastPiece: 63,
        });
        expect(mockStorageService.claimFile).toHaveBeenCalledWith(
          12,
          'movie.mkv',
          expect.objectContaining({ rangeStart: 0, rangeEnd: 64 * MB }),
          true
        );
      });

      it('keeps the window inside the file near its end', async () => {
        const { service, movie } = setupResume();

        await expect(service.warmSource(movie, 64 * MB, 'lease-a', 0.99)).resolves.toMatchObject({
          firstPiece: 136,
          lastPiece: 199,
        });
      });
    });
  });

  describe('claim-driven selection', () => {
    const claim = (
      path: string,
      kind: string,
      ownerKey: string,
      rangeEnd: number | null = null,
      rangeStart = 0
    ) => ({ path, kind, ownerKey, rangeStart, rangeEnd, expiresAt: null }) as never;

    const setupSelection = () => {
      const setup = setupTest();
      const files = ['Show.S01E01.mkv', 'Show.S01E02.mkv'].map((path, index) => ({
        path,
        offset: index * 8,
        length: 8,
        select: jest.fn(),
        deselect: jest.fn(),
      }));
      const torrent = {
        path: '/tmp/test-downloads/pack',
        files,
        pieces: new Array(4),
        pieceLength: 4,
        select: jest.fn(),
        deselect: jest.fn(),
        _select: jest.fn(),
        _deselect: jest.fn(),
        critical: jest.fn(),
        bitfield: { get: () => false },
      } as unknown as Torrent & { _select: AnyMock; _deselect: AnyMock };
      (setup.service.client as unknown as { torrents: Torrent[] }).torrents = [torrent];
      const stored = createMockStorage({ sourceId: 7, location: '/tmp/test-downloads/pack' });
      setup.mockStorageService.getStorageBySource.mockImplementation(async () => stored);
      const reconcile = (
        units(setup.service).selection as unknown as {
          reconcileSelection: (sourceId: number) => Promise<void>;
        }
      ).reconcileSelection.bind(units(setup.service).selection);
      return { ...setup, files, torrent, reconcile };
    };

    it('selects whole files at the strongest claim priority and prefixes as piece ranges', async () => {
      const { mockStorageService, files, torrent, reconcile } = setupSelection();
      mockStorageService.getLiveClaims.mockResolvedValue([
        claim('Show.S01E01.mkv', 'watched', 'user:1'),
        claim('Show.S01E01.mkv', 'playback', 'stream'),
        claim('Show.S01E02.mkv', 'warmup', 'lease', 5),
      ]);

      await reconcile(7);

      expect(files[0].select).toHaveBeenCalledWith(10);
      expect(files[1].select).not.toHaveBeenCalled();
      expect(torrent.select).toHaveBeenCalledWith(2, 3, 1);
      // Only the opening is urgent, not a whole file.
      expect(torrent.critical).toHaveBeenCalledTimes(1);
      expect(torrent.critical).toHaveBeenCalledWith(2, 3);
    });

    it('keeps a small Matroska tail selected with its warm prefix and releases both together', async () => {
      const { mockStorageService, files, torrent, reconcile } = setupSelection();
      files[1].offset = 8 * 1024 * 1024;
      files[1].length = 8 * 1024 * 1024;
      Object.assign(torrent, { pieceLength: 1024 * 1024, pieces: new Array(16) });
      mockStorageService.getLiveClaims.mockResolvedValue([
        claim('Show.S01E02.mkv', 'warmup', 'lease', 1024 * 1024),
      ]);
      await reconcile(7);
      expect(torrent.select).toHaveBeenCalledWith(8, 8, 1);
      // A region of its own: a plain selection would merge with the file's at its priority.
      expect(torrent._select).toHaveBeenCalledWith(14, 15, 2, expect.any(Function), true);
      mocked(torrent.select).mockClear();
      torrent._select.mockClear();
      mockStorageService.getLiveClaims.mockResolvedValue([]);
      await reconcile(7);
      expect(torrent.select).not.toHaveBeenCalled();
      expect(torrent._select).not.toHaveBeenCalled();
      expect(torrent._deselect).toHaveBeenCalledWith(14, 15, true);
    });

    it("drops its own unfinished tail, not a reader's selection over the same pieces", async () => {
      const { mockStorageService, files, torrent, reconcile } = setupSelection();
      files[1].offset = 8 * 1024 * 1024;
      files[1].length = 8 * 1024 * 1024;
      // WebTorrent's own selection list, as `_select` and `_deselect` keep it.
      const selections = new Selections();
      const updated = jest.fn();
      Object.assign(torrent, {
        pieceLength: 1024 * 1024,
        pieces: new Array(16),
        _selections: selections,
        _updateSelections: updated,
      });
      torrent._select.mockImplementation(
        (from: number, to: number, priority: number, notify: () => void, stream: boolean) => {
          selections.insert({ from, to, offset: 0, priority, notify, isStreamSelection: stream });
          // Highest priority first, as WebTorrent keeps them: the reader's goes before the tail.
          selections.sort(
            (left: { priority: number }, right: { priority: number }) =>
              right.priority - left.priority
          );
        }
      );
      torrent._deselect.mockImplementation((from: number, to: number, stream: boolean) =>
        selections.remove({ from, to, isStreamSelection: stream })
      );
      mockStorageService.getLiveClaims.mockResolvedValue([
        claim('Show.S01E02.mkv', 'warmup', 'lease', 1024 * 1024),
      ]);
      await reconcile(7);
      // A player reads the index at the end: its readahead spans the tail's very pieces.
      torrent._select(14, 15, 100, undefined, true);

      mockStorageService.getLiveClaims.mockResolvedValue([]);
      await reconcile(7);

      expect(selections._items).toEqual([
        expect.objectContaining({ from: 14, to: 15, priority: 100, isStreamSelection: true }),
      ]);
      expect(updated).toHaveBeenCalled();
    });

    it('selects a resume window with the file header and tail', async () => {
      const { mockStorageService, files, torrent, reconcile } = setupSelection();
      const MB = 1024 * 1024;
      files[1].offset = 64 * MB;
      files[1].length = 64 * MB;
      Object.assign(torrent, { pieceLength: MB, pieces: new Array(128) });
      mockStorageService.getLiveClaims.mockResolvedValue([
        claim('Show.S01E02.mkv', 'warmup', 'lease', 40 * MB, 30 * MB),
      ]);

      await reconcile(7);

      expect(torrent.select).toHaveBeenCalledWith(94, 103, 1);
      expect(torrent.select).toHaveBeenCalledWith(64, 67, 1);
      expect(torrent._select).toHaveBeenCalledWith(126, 127, 2, expect.any(Function), true);
    });

    it('keeps a file selected while another owner still claims it', async () => {
      const { mockStorageService, files, reconcile } = setupSelection();
      mockStorageService.getLiveClaims.mockResolvedValue([
        claim('Show.S01E01.mkv', 'watched', 'user:1'),
        claim('Show.S01E02.mkv', 'prefetch', 'next:2'),
      ]);
      await reconcile(7);

      // user:1 releases episode 1; next:2 still wants episode 2.
      mockStorageService.getLiveClaims.mockResolvedValue([
        claim('Show.S01E02.mkv', 'prefetch', 'next:2'),
      ]);
      files.forEach(file => file.select.mockClear());
      await reconcile(7);

      expect(files[0].deselect).toHaveBeenCalled();
      expect(files[0].select).not.toHaveBeenCalled();
      expect(files[1].select).toHaveBeenCalledWith(1);
    });

    it('keeps nothing selected while the source is paused', async () => {
      const { service, mockStorageService, files, torrent, reconcile } = setupSelection();
      mockStorageService.getLiveClaims.mockResolvedValue([
        claim('Show.S01E01.mkv', 'watchlist', 'watchlist:tv:1'),
      ]);
      await service.pauseDownload(7);
      await reconcile(7);

      expect(files[0].select).not.toHaveBeenCalled();
      expect(torrent.deselect).toHaveBeenCalledWith(0, 3);

      await service.resumeDownload(7);
      expect(files[0].select).toHaveBeenCalledWith(0);
    });

    it('renews the playback claim of files being streamed before sweeping', async () => {
      const { service, mockStorageService } = setupSelection();
      mockStorageService.deleteClaims.mockResolvedValue([]);
      (
        units(service).playback as unknown as {
          activeSourceFiles: Map<number, Map<string, number>>;
        }
      ).activeSourceFiles.set(7, new Map([['Show.S01E01.mkv', 1]]));

      await service.sweepExpiredClaims();

      expect(mockStorageService.claimFile).toHaveBeenCalledWith(
        7,
        'Show.S01E01.mkv',
        expect.objectContaining({ kind: 'playback', ownerKey: 'stream', rangeEnd: null }),
        true
      );
      expect(mockStorageService.claimFile.mock.invocationCallOrder[0]).toBeLessThan(
        mockStorageService.deleteClaims.mock.invocationCallOrder[0]
      );
    });

    it('stops a warmup by releasing only its warmup claims', async () => {
      const { service, mockStorageService } = setupSelection();

      await expect(service.pauseSource(7)).resolves.toBe(true);

      expect(mockStorageService.releaseClaims).toHaveBeenCalledWith(7, { kind: 'warmup' });
    });

    it('sweeps expired claims and reselects the affected sources', async () => {
      const { service, mockStorageService, files } = setupSelection();
      mockStorageService.deleteClaims.mockResolvedValue([7]);

      await service.sweepExpiredClaims();

      expect(mockStorageService.deleteClaims).toHaveBeenCalledWith({ expiredAt: expect.any(Date) });
      expect(files[0].deselect).toHaveBeenCalled();
      expect(files[0].select).not.toHaveBeenCalled();
    });

    it('detaches the torrent, keeping its files, once its last claim expires', async () => {
      const { service, mockStorageService, torrent } = setupSelection();
      mockStorageService.deleteClaims.mockResolvedValue([7]);

      await service.sweepExpiredClaims();

      expect(service.client.remove).toHaveBeenCalledWith(torrent, { destroyStore: false });
      // Nothing grows it any more: it stops reserving its full size.
      expect(mockStorageService.releaseReservation).toHaveBeenCalledWith(7);
    });

    it('releases the reservation of a storage whose torrent is not loaded', async () => {
      const { service, mockStorageService } = setupSelection();
      const abandoned = createMockStorage({ sourceId: 9, location: '/tmp/test-downloads/old' });
      const attached = createMockStorage({ sourceId: 7, location: '/tmp/test-downloads/pack' });
      const playing = createMockStorage({ sourceId: 11, location: '/tmp/test-downloads/live' });
      (
        units(service).playback as unknown as { activeSourceCounts: Map<number, number> }
      ).activeSourceCounts.set(11, 1);
      mockStorageService.findReservedStorages.mockResolvedValue(
        [abandoned, attached, playing].map(storage => ({ ...storage, contentSource: null }))
      );

      await service.sweepExpiredClaims();

      // The loaded torrent (matched by its location) and the one playing keep theirs.
      expect(mockStorageService.releaseReservation.mock.calls).toEqual([[9]]);
    });

    it('keeps the reservation of an attached http source', async () => {
      const { service, mockStorageService } = setupSelection();
      const http = createMockStorage({ sourceId: 12, location: '/tmp/test-downloads/http' });
      // An http download sits beside WebTorrent's: never in `client.torrents`.
      (
        units(service).torrents as unknown as { httpTorrents: Map<string, unknown> }
      ).httpTorrents.set('http:12', { infoHash: 'http:12', path: '/tmp/test-downloads/http' });
      mockStorageService.findReservedStorages.mockResolvedValue([
        { ...http, contentSource: createMockContentSource({ id: 12, hash: 'HTTP:12' }) },
      ]);

      await service.sweepExpiredClaims();

      expect(mockStorageService.releaseReservation).not.toHaveBeenCalled();
    });

    it('admits a viewer arriving while it saves the progress only once the torrent is off', async () => {
      const { service, mockStorageService, torrent } = setupSelection();
      mockStorageService.deleteClaims.mockResolvedValue([7]);
      Object.assign(torrent, { bitfield: { buffer: new ArrayBuffer(1) } });
      // The admission lock serializes for real here
      const tails = new Map<number, Promise<unknown>>();
      mockStorageService.withAdmissionLock.mockImplementation(async (id, operation) => {
        const run = (tails.get(id) ?? Promise.resolve()).then(operation, operation);
        tails.set(
          id,
          run.catch(() => undefined)
        );
        return run;
      });
      const remove = service.client.remove as unknown as { mock: { calls: unknown[] } };
      let admitted: Promise<number> | undefined;
      mockStorageService.updateDownloadProgress.mockImplementation(async () => {
        // A viewer is admitted after the detach found no activity, while it saves the progress
        admitted = mockStorageService.withAdmissionLock(7, async () => remove.mock.calls.length);
        await new Promise(resolve => setTimeout(resolve, 5));
      });

      await service.sweepExpiredClaims();

      // It waited: its stream claims and attaches the torrent again, instead of losing it mid-read
      expect(await admitted).toBe(1);
    });

    it('releases remaining shared reservations and logs detachment when one release fails', async () => {
      const { service, mockStorageService, torrent } = setupSelection();
      mockStorageService.deleteClaims.mockResolvedValue([7]);
      (
        units(service).tracker as unknown as {
          bitfieldTrackedTorrents: WeakMap<object, Set<number>>;
        }
      ).bitfieldTrackedTorrents.set(torrent, new Set([7, 8]));
      const error = new Error('reservation release failed');
      mockStorageService.releaseReservation.mockRejectedValueOnce(error);

      await service.sweepExpiredClaims();

      expect(mockStorageService.releaseReservation).toHaveBeenCalledWith(8);
      expect(logger.warn).toHaveBeenCalledWith(
        'DownloadService',
        'Failed to release reservation for source 7',
        error
      );
      expect(logger.info).toHaveBeenCalledWith(
        'DownloadService',
        'Detached unclaimed torrent for source 7'
      );
    });

    it('still detaches the other sources when one fails during a sweep', async () => {
      const { service, mockStorageService, torrent } = setupSelection();
      mockStorageService.deleteClaims.mockResolvedValue([3, 7]);
      const storageBySource = mockStorageService.getStorageBySource.getMockImplementation()!;
      mockStorageService.getStorageBySource.mockImplementation(async (sourceId: number) => {
        if (sourceId === 3) throw new Error('storage unavailable');
        return storageBySource(sourceId);
      });

      await service.sweepExpiredClaims();

      expect(service.client.remove).toHaveBeenCalledWith(torrent, { destroyStore: false });
    });

    it('detaches the torrent when a paused warmup leaves no claim', async () => {
      const { service, torrent } = setupSelection();

      await service.pauseSource(7);

      expect(service.client.remove).toHaveBeenCalledWith(torrent, { destroyStore: false });
    });

    it('keeps the torrent attached while another claim is live', async () => {
      const { service, mockStorageService } = setupSelection();
      mockStorageService.getLiveClaims.mockResolvedValue([
        claim('Show.S01E01.mkv', 'watched', 'user:1'),
      ]);

      await service.pauseSource(7);

      expect(service.client.remove).not.toHaveBeenCalled();
    });

    it('keeps the torrent attached while the source is streaming', async () => {
      const { service, mockStorageService } = setupSelection();
      mockStorageService.deleteClaims.mockResolvedValue([7]);
      (
        units(service).playback as unknown as { activeSourceCounts: Map<number, number> }
      ).activeSourceCounts.set(7, 1);

      await service.sweepExpiredClaims();

      expect(service.client.remove).not.toHaveBeenCalled();
    });

    it('keeps a completed torrent attached for its seed window', async () => {
      const { service, mockStorageService } = setupSelection();
      mockStorageService.deleteClaims.mockResolvedValue([7]);
      mockStorageService.getStorageBySource.mockResolvedValue(
        createMockStorage({
          sourceId: 7,
          location: '/tmp/test-downloads/pack',
          videoCompletedAt: new Date(),
          localOnly: false,
        })
      );

      await service.sweepExpiredClaims();

      expect(service.client.remove).not.toHaveBeenCalled();
    });
  });

  describe('download tracking and allocation reconciliation', () => {
    it('starts completion from the selected video pieces even when auxiliary torrent pieces are missing', async () => {
      const { service, mockStorageService } = setupTest();
      mockStorageService.getClaimedPaths.mockResolvedValue(['movie.mkv']);
      mockStorageService.getFiles.mockResolvedValue([
        { path: 'movie.mkv', completedAt: null },
        { path: 'extras.nfo', completedAt: null },
      ] as never);
      const completedStorage = createMockStorage({
        videoCompletedAt: new Date(),
        localOnly: false,
      });
      mockStorageService.markVideoCompleteLocked.mockResolvedValue(completedStorage);
      const schedule = jest.spyOn(
        units(service).seeding as unknown as { scheduleSeedExpiry: (storage: Storage) => void },
        'scheduleSeedExpiry'
      );
      const layout = {
        storeName: 'movie - abcdef12',
        filenameSalt: 'download-a'.repeat(5),
        pieceLength: 4,
        files: [
          { path: 'movie.mkv', offset: 0, length: 8 },
          { path: 'extras.nfo', offset: 8, length: 4 },
        ],
      };
      const torrent = {
        bitfield: { get: (index: number) => index < 2, buffer: Uint8Array.of(0b11000000) },
      };
      const recordCompletion = (
        units(service).tracker as unknown as {
          recordCompletion: (
            torrent: Torrent,
            id: number,
            layout: EncryptedStorageLayout
          ) => Promise<void>;
        }
      ).recordCompletion;

      await recordCompletion.call(units(service).tracker, torrent as never, 42, layout);

      expect(mockStorageService.markFilesComplete).toHaveBeenCalledWith(42, ['movie.mkv']);
      expect(mockStorageService.markVideoCompleteLocked).toHaveBeenCalledWith(42, layout);
      expect(schedule).toHaveBeenCalledWith(completedStorage);
    });

    it('detaches at the configured deadline and preserves a completed storage row', async () => {
      const { service, mockStorageService } = setupTest();
      jest.useFakeTimers();
      try {
        const completionTime = new Date(Date.now());
        let storage = createMockStorage({ videoCompletedAt: completionTime, localOnly: false });
        mockStorageService.getStorageBySource.mockImplementation(async () => storage);
        mockStorageService.detachCompletedStorage.mockImplementation(async (_id, detach) => {
          await detach();
          storage = { ...storage, localOnly: true };
          return storage;
        });
        const torrent = { path: storage.location } as Torrent;
        (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [torrent];
        mockedTorrentInstance.remove.mockResolvedValue(undefined);
        const schedule = (
          units(service).seeding as unknown as { scheduleSeedExpiry: (item: Storage) => void }
        ).scheduleSeedExpiry;

        schedule.call(units(service).seeding, storage);
        await advanceTimersByTimeAsync(3_599_999);
        expect(mockStorageService.detachCompletedStorage).not.toHaveBeenCalled();
        await advanceTimersByTimeAsync(1);

        expect(mockStorageService.detachCompletedStorage).toHaveBeenCalledWith(
          storage.sourceId,
          expect.any(Function)
        );
        expect(storage.localOnly).toBe(true);
        expect(mockedTorrentInstance.remove).toHaveBeenCalledWith(torrent, {
          destroyStore: false,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('detaches immediately when the configured seeding duration is zero', async () => {
      const { service, mockStorageService } = setupTest({ seedDurationSeconds: 0 });
      jest.useFakeTimers();
      try {
        const storage = createMockStorage({ videoCompletedAt: new Date(), localOnly: false });
        mockStorageService.getStorageBySource.mockResolvedValue(storage);
        mockStorageService.detachCompletedStorage.mockImplementation(async (_id, detach) => {
          await detach();
          return { ...storage, localOnly: true };
        });
        (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [
          { path: storage.location } as Torrent,
        ];
        mockedTorrentInstance.remove.mockResolvedValue(undefined);

        const schedule = (
          units(service).seeding as unknown as { scheduleSeedExpiry: (item: Storage) => void }
        ).scheduleSeedExpiry;
        schedule.call(units(service).seeding, storage);
        await advanceTimersByTimeAsync(0);

        expect(mockedTorrentInstance.remove).toHaveBeenCalledWith(expect.any(Object), {
          destroyStore: false,
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('recalculates pending deadlines when the configuration reloads', async () => {
      const { service, configService, mockStorageService } = setupTest();
      jest.useFakeTimers();
      try {
        const storage = createMockStorage({ videoCompletedAt: new Date(), localOnly: false });
        mockStorageService.getStoragesWithCompletion.mockResolvedValue([storage]);
        mockStorageService.getStorageBySource.mockResolvedValue(storage);
        mockStorageService.detachCompletedStorage.mockImplementation(async (_id, detach) => {
          await detach();
          return { ...storage, localOnly: true };
        });
        (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [
          { path: storage.location } as Torrent,
        ];
        mockedTorrentInstance.remove.mockResolvedValue(undefined);
        jest
          .spyOn(units(service).startup as unknown as { init: () => Promise<void> }, 'init')
          .mockResolvedValue(undefined);

        await service.reload();
        configService.setSeedDurationSeconds(0);
        await service.reload();
        await advanceTimersByTimeAsync(0);

        expect(mockStorageService.detachCompletedStorage).toHaveBeenCalledWith(
          storage.sourceId,
          expect.any(Function)
        );
      } finally {
        jest.useRealTimers();
      }
    });

    it('restores seeding after restart only while the saved deadline remains', async () => {
      const { service, mockStorageService } = setupTest();
      mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => operation());
      (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [];
      const layout: EncryptedStorageLayout = {
        storeName: 'movie - abcdef12',
        filenameSalt: 'download-abc',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const activeStorage = createMockStorage({
        videoCompletedAt: new Date(Date.now() - 30 * 60_000),
        localOnly: false,
        encryptedLayout: layout,
      });
      mockStorageService.getLiveClaims.mockResolvedValue([
        { path: 'movie.mkv', kind: 'watched', ownerKey: 'user:1', rangeEnd: null } as never,
      ]);
      mockStorageService.getStoragesWithCompletion.mockResolvedValue([activeStorage]);
      mockStorageService.getStorageBySource.mockResolvedValue(activeStorage);
      const file = { path: 'movie.mkv', select: jest.fn(), deselect: jest.fn() };
      const torrent = {
        path: activeStorage.location,
        files: [file],
        bitfield: { get: () => true },
        pieces: new Array(2),
        pieceLength: 4,
        length: 8,
        on: jest.fn(),
        once: jest.fn(),
        removeListener: jest.fn(),
        deselect: jest.fn(),
      } as unknown as Torrent;
      const addTorrent = jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrentWithLock: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrentWithLock'
        )
        .mockImplementation(async () => {
          (mockedTorrentInstance as unknown as { torrents: Torrent[] }).torrents = [torrent];
          return torrent;
        });
      const restore = (
        units(service).startup as unknown as { restoreCompletedDownloads: () => Promise<void> }
      ).restoreCompletedDownloads;

      await restore.call(units(service).startup);

      expect(addTorrent).toHaveBeenCalledWith(activeStorage.contentSource, activeStorage);
      expect(file.select).toHaveBeenCalledTimes(1);

      const expiredStorage = createMockStorage({
        videoCompletedAt: new Date(Date.now() - 2 * 60 * 60_000),
        localOnly: false,
        encryptedLayout: layout,
      });
      mockStorageService.getStoragesWithCompletion.mockResolvedValue([expiredStorage]);
      mockStorageService.getStorageBySource.mockResolvedValue(expiredStorage);
      addTorrent.mockClear();
      await restore.call(units(service).startup);

      expect(addTorrent).not.toHaveBeenCalled();
      expect(mockStorageService.detachCompletedStorage).toHaveBeenCalledWith(
        expiredStorage.sourceId,
        expect.any(Function)
      );
    });

    it('ends and schedules http source windows after a restart in http-only mode', async () => {
      const { service, configService, mockStorageService } = setupTest();
      configService.set('TORRENTS_ALLOWED', false);
      const http = (minutesAgo: number) => {
        const sourceId = minutesAgo;
        return createMockStorage({
          sourceId,
          contentSource: createMockContentSource({ id: sourceId, transport: 'http' }),
          videoCompletedAt: new Date(Date.now() - minutesAgo * 60_000),
          localOnly: false,
        });
      };
      const live = http(30);
      const expired = http(120);
      mockStorageService.getStoragesWithCompletion.mockResolvedValue([live, expired]);
      const seeding = units(service).seeding as unknown as {
        detachOrRetry: (sourceId: number, message: string) => Promise<void>;
        scheduleSeedExpiry: (storage: Storage) => void;
      };
      const detach = jest.spyOn(seeding, 'detachOrRetry').mockResolvedValue(undefined);
      const schedule = jest.spyOn(seeding, 'scheduleSeedExpiry').mockImplementation(() => {});
      const startup = units(service).startup as unknown as {
        restoreCompletedDownloads: () => Promise<void>;
      };

      await startup.restoreCompletedDownloads.call(startup);

      expect(schedule.mock.calls).toEqual([[live]]);
      expect(detach.mock.calls.map(([sourceId]) => sourceId)).toEqual([expired.sourceId]);
    });

    it('retries detaching an expired source when startup removal fails', async () => {
      const { service, mockStorageService } = setupTest();
      const storage = createMockStorage({
        videoCompletedAt: new Date(Date.now() - 2 * 60 * 60_000),
        localOnly: false,
      });
      mockStorageService.getStoragesWithCompletion.mockResolvedValue([storage]);
      const seeding = units(service).seeding as unknown as {
        detachCompletedTorrent: (sourceId: number) => Promise<void>;
        scheduleDetachRetry: (sourceId: number) => void;
      };
      const startup = units(service).startup as unknown as {
        restoreCompletedDownloads: () => Promise<void>;
      };
      const detach = jest
        .spyOn(seeding, 'detachCompletedTorrent')
        .mockRejectedValue(new Error('remove failed'));
      const retry = jest.spyOn(seeding, 'scheduleDetachRetry');

      await startup.restoreCompletedDownloads();

      expect(detach).toHaveBeenCalledWith(storage.sourceId);
      expect(retry).toHaveBeenCalledWith(storage.sourceId);
    });

    it('drops its claim when an unknown layout turns out not to contain the file', async () => {
      const { service, mockStorageService } = setupTest();
      const torrent = {
        infoHash: 'b'.repeat(40),
        name: 'pack',
        files: [{ name: 'Show.S01E01.mkv', path: 'Show.S01E01.mkv', length: 10, offset: 0 }],
        pieces: new Array(1),
        pieceLength: 10,
        length: 10,
        on: jest.fn(),
      } as unknown as Torrent;
      const storage = { location: '/tmp/test-downloads/pack', downloadedPieces: new Uint8Array(0) };
      mockStorageService.createStorage.mockResolvedValue(storage as never);
      mockStorageService.getStorageBySource.mockResolvedValue(storage as never);
      jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrent: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrent'
        )
        .mockResolvedValue(torrent);
      const episode = target(
        { id: 3, size: 10, hash: 'b'.repeat(40), magnetLink: 'magnet:?xt=urn:btih:pack' },
        'Show.S01E02.mkv'
      );

      await expect(service.startDownload(episode, WATCHED)).rejects.toThrow(
        'Requested file is not part of this source'
      );
      expect(mockStorageService.releaseClaims).toHaveBeenCalledWith(3, {
        kind: 'watched',
        ownerKey: 'user:test',
        path: 'Show.S01E02.mkv',
      });
      expect(mockStorageService.updateEncryptedLayout).not.toHaveBeenCalled();
    });

    it('completes a source even if a stray claim names a file it does not contain', async () => {
      const { service, mockStorageService } = setupTest();
      mockStorageService.getClaimedPaths.mockResolvedValue(['movie.mkv', 'missing.mkv']);
      mockStorageService.getFiles.mockResolvedValue([
        { path: 'movie.mkv', completedAt: null },
      ] as never);
      mockStorageService.markVideoCompleteLocked.mockResolvedValue(null);
      const layout = {
        storeName: 'movie',
        filenameSalt: 'salt',
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
      };
      const torrent = { bitfield: { buffer: Uint8Array.of(0b11000000) } };
      const recordCompletion = (
        units(service).tracker as unknown as {
          recordCompletion: (
            torrent: Torrent,
            id: number,
            layout: EncryptedStorageLayout
          ) => Promise<void>;
        }
      ).recordCompletion;

      await recordCompletion.call(units(service).tracker, torrent as never, 9, layout);

      expect(mockStorageService.markVideoCompleteLocked).toHaveBeenCalledWith(9, layout);
    });

    it('uses the runtime WebTorrent piece list for persisted layout', async () => {
      const { service, mockStorageService } = setupTest();
      const sourceHash = 'ABCDEF1234'.padEnd(40, 'A');
      const torrent = {
        infoHash: sourceHash.toLowerCase(),
        name: 'movie',
        files: [{ name: 'movie.mkv', path: 'movie.mkv', length: 50, offset: 0 }],
        pieces: new Array(5),
        bitfield: undefined,
        pieceLength: 10,
        length: 50,
        on: jest.fn(),
      } as unknown as Torrent;
      mockStorageService.createStorage.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      mockStorageService.getStorageBySource.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      mockStorageService.getClaimedPaths.mockResolvedValue(['movie.mkv']);
      jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrent: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrent'
        )
        .mockResolvedValue(torrent);

      await service.startDownload(
        target({
          id: 1,
          size: 50,
          hash: sourceHash,
          magnetLink: 'magnet:?xt=urn:btih:test',
        }),
        WATCHED
      );

      expect(mockStorageService.updateDownloadProgress).toHaveBeenCalledWith(
        expect.objectContaining({ totalPieces: 5 })
      );
      expect(mockStorageService.updateTorrentLayout).toHaveBeenCalledWith(1, 5, 10, 50, 50);
      expect(mockStorageService.updateEncryptedLayout).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ filenameSalt: `download-${sourceHash}` })
      );
    });

    it('repairs a completed local layout to use the exact source hash before skipping WebTorrent', async () => {
      const { service, mockStorageService } = setupTest();
      const sourceHash = 'ABCDEF1234'.padEnd(40, 'A');
      const layout: EncryptedStorageLayout = {
        storeName: 'movie - abcdef12',
        filenameSalt: `download-${sourceHash.toLowerCase()}`,
        pieceLength: 4,
        files: [{ path: 'movie.mkv', offset: 0, length: 4 }],
      };
      const storage = createMockStorage({
        location: '/tmp/test-downloads/local-movie',
        videoCompletedAt: new Date(),
        localOnly: true,
        encryptedLayout: layout,
      });
      mockStorageService.createStorage.mockResolvedValue(storage);
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      mockStorageService.getFiles.mockResolvedValue([
        { path: 'movie.mkv', completedAt: new Date() } as never,
      ]);

      const result = await service.startDownload(
        target({
          id: storage.sourceId,
          hash: sourceHash,
          magnetLink: `magnet:?xt=urn:btih:${sourceHash}`,
          size: 4,
        }),
        WATCHED
      );

      expect(result.torrent).toBeNull();
      expect(result.layout?.filenameSalt).toBe(`download-${sourceHash}`);
      expect(mockStorageService.updateEncryptedLayout).toHaveBeenCalledWith(
        storage.sourceId,
        expect.objectContaining({ filenameSalt: `download-${sourceHash}` })
      );
    });

    it('records completion when the selected video is already verified on open', async () => {
      const { service, mockStorageService } = setupTest();
      const sourceId = 44;
      const hash = 'a'.repeat(40);
      const storage = createMockStorage({
        sourceId: sourceId,
        location: '/tmp/test-downloads/completed-movie',
        size: 8,
      });
      mockStorageService.getClaimedPaths.mockResolvedValue(['movie.mkv']);
      mockStorageService.getFiles.mockResolvedValue([
        { path: 'movie.mkv', completedAt: null } as never,
      ]);
      mockStorageService.createStorage.mockResolvedValue(storage);
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      mockStorageService.markVideoCompleteLocked.mockResolvedValue(
        createMockStorage({ videoCompletedAt: new Date(), localOnly: false })
      );
      const torrent = {
        infoHash: hash,
        name: 'movie',
        files: [{ name: 'movie.mkv', path: 'movie.mkv', offset: 0, length: 8, select: jest.fn() }],
        pieces: new Array(2),
        bitfield: { get: () => true, buffer: Uint8Array.of(0b11000000) },
        pieceLength: 4,
        length: 8,
        on: jest.fn(),
      } as unknown as Torrent;
      jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrent: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrent'
        )
        .mockResolvedValue(torrent);

      await service.startDownload(
        target({
          id: sourceId,
          size: 8,
          hash,
          magnetLink: `magnet:?xt=urn:btih:${hash}`,
        }),
        WATCHED
      );

      expect(mockStorageService.markVideoCompleteLocked).toHaveBeenCalledWith(
        sourceId,
        expect.objectContaining({})
      );
    });

    it('shares an in-flight torrent start for concurrent requests of the same hash', async () => {
      const { service, mockStorageService } = setupTest();
      const torrent = {
        infoHash: 'a'.repeat(40),
        name: 'movie',
        files: [{ name: 'movie.mkv', path: 'movie.mkv', length: 10, offset: 0 }],
        pieces: new Array(1),
        bitfield: undefined,
        pieceLength: 10,
        length: 10,
        on: jest.fn(),
      } as unknown as Torrent;
      mockStorageService.createStorage.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      mockStorageService.getStorageBySource.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      let resolveStart!: (value: Torrent) => void;
      const addTorrent = jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrent: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrent'
        )
        .mockImplementation(() => new Promise(resolve => (resolveStart = resolve)));
      const source = target({
        id: 1,
        size: 10,
        hash: 'a'.repeat(40),
        magnetLink: 'magnet:?xt=urn:btih:test',
      });

      const first = service.startDownload(source, WATCHED);
      const second = service.startDownload(source, WATCHED);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(addTorrent).toHaveBeenCalledTimes(1);

      resolveStart(torrent);
      await Promise.all([first, second]);
      expect(addTorrent).toHaveBeenCalledTimes(1);
    });

    it('sets up bitfield tracking once when a torrent is reused', async () => {
      const { service, mockStorageService } = setupTest();
      const torrent = {
        infoHash: 'a'.repeat(40),
        name: 'movie',
        files: [{ name: 'movie.mkv', path: 'movie.mkv', length: 10, offset: 0 }],
        bitfield: undefined,
        pieces: new Array(1),
        pieceLength: 10,
        length: 10,
        on: jest.fn(),
      } as unknown as Torrent;
      mockStorageService.createStorage.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      mockStorageService.getStorageBySource.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrent: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrent'
        )
        .mockResolvedValue(torrent);
      const source = target({
        id: 1,
        size: 10,
        hash: 'a'.repeat(40),
        magnetLink: 'magnet:?xt=urn:btih:test',
      });

      await service.startDownload(source, WATCHED);
      await service.startDownload(source, WATCHED);

      expect(torrent.on).toHaveBeenCalledTimes(2);
      expect(torrent.on).toHaveBeenNthCalledWith(1, 'verified', expect.any(Function));
      expect(torrent.on).toHaveBeenNthCalledWith(2, 'done', expect.any(Function));
    });

    it('tracks each source when different sources reuse one torrent', async () => {
      const { service, mockStorageService } = setupTest();
      const torrent = {
        infoHash: 'a'.repeat(40),
        name: 'movie',
        files: [{ name: 'movie.mkv', path: 'movie.mkv', length: 10, offset: 0 }],
        bitfield: undefined,
        pieces: new Array(1),
        pieceLength: 10,
        length: 10,
        on: jest.fn(),
      } as unknown as Torrent;
      mockStorageService.createStorage.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      mockStorageService.getStorageBySource.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrent: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrent'
        )
        .mockResolvedValue(torrent);
      const source = (id: number) =>
        target({
          id,
          size: 10,
          hash: 'a'.repeat(40),
          magnetLink: 'magnet:?xt=urn:btih:test',
        });

      await service.startDownload(source(1), WATCHED);
      await service.startDownload(source(2), WATCHED);

      expect(torrent.on).toHaveBeenCalledTimes(4);
      expect(torrent.on).toHaveBeenNthCalledWith(1, 'verified', expect.any(Function));
      expect(torrent.on).toHaveBeenNthCalledWith(2, 'done', expect.any(Function));
      expect(torrent.on).toHaveBeenNthCalledWith(3, 'verified', expect.any(Function));
      expect(torrent.on).toHaveBeenNthCalledWith(4, 'done', expect.any(Function));

      mockStorageService.updateDownloadProgress.mockClear();
      const verifiedHandlers = (torrent.on as AnyMock).mock.calls
        .filter(([event]) => event === 'verified')
        .map(([, handler]) => handler as () => Promise<void>);
      await Promise.all(verifiedHandlers.map(handler => handler()));

      expect(mockStorageService.updateDownloadProgress).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 1 })
      );
      expect(mockStorageService.updateDownloadProgress).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 2 })
      );
    });

    it('writes the bitfield under the source lock from a fresh snapshot, coalescing verifies', async () => {
      const { service, mockStorageService } = setupTest();
      const bitfield = { buffer: new Uint8Array([0b11000000]) };
      const torrent = {
        infoHash: 'a'.repeat(40),
        name: 'movie',
        files: [{ name: 'movie.mkv', path: 'movie.mkv', length: 10, offset: 0 }],
        bitfield,
        pieces: new Array(2),
        pieceLength: 5,
        length: 10,
        on: jest.fn(),
      } as unknown as Torrent;
      mockStorageService.createStorage.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      mockStorageService.getStorageBySource.mockResolvedValue({
        location: '/tmp/test-downloads/movie',
        downloadedPieces: new Uint8Array(0),
      } as never);
      jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrent: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrent'
        )
        .mockResolvedValue(torrent);
      await service.startDownload(
        target({
          id: 1,
          size: 10,
          hash: 'a'.repeat(40),
          magnetLink: 'magnet:?xt=urn:btih:test',
        }),
        WATCHED
      );
      const [, onVerified] = (torrent.on as AnyMock).mock.calls.find(
        ([event]) => event === 'verified'
      )!;

      // A serial lock, held by a reclaim while verifies arrive.
      let tail: Promise<void> = Promise.resolve();
      mockStorageService.withSourceLock.mockImplementation(async (_id, operation) => {
        const previous = tail;
        let release!: () => void;
        tail = new Promise<void>(resolve => (release = resolve));
        await previous;
        try {
          return await operation();
        } finally {
          release();
        }
      });
      let finishReclaim!: () => void;
      const reclaim = mockStorageService.withSourceLock(
        1,
        () => new Promise<void>(resolve => (finishReclaim = resolve))
      );
      mockStorageService.updateDownloadProgress.mockClear();

      const first = onVerified();
      const second = onVerified();
      await new Promise(resolve => setImmediate(resolve));
      expect(mockStorageService.updateDownloadProgress).not.toHaveBeenCalled();

      // The reclaim clears the pieces, then lets go of the lock.
      bitfield.buffer = new Uint8Array([0b00000000]);
      finishReclaim();
      await reclaim;
      await Promise.all([first, second]);

      expect(mockStorageService.updateDownloadProgress).toHaveBeenCalledTimes(1);
      expect(mockStorageService.updateDownloadProgress).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 1, downloadedPieces: new Uint8Array([0]) })
      );
    });

    it('joins an in-flight reconciliation for non-forced calls', async () => {
      const { service, mockStorageService } = setupTest();
      let resolveReconcile!: (value: null) => void;
      const pending = new Promise<null>(resolve => {
        resolveReconcile = resolve;
      });
      mockStorageService.reconcileAllocation.mockReturnValueOnce(pending);
      const reconcile = (
        units(service).tracker as unknown as {
          reconcileAllocationIfDue: (sourceId: number, force?: boolean) => Promise<void>;
        }
      ).reconcileAllocationIfDue.bind(units(service).tracker);

      const firstCall = reconcile(1);
      const joinedCall = reconcile(1);
      expect(mockStorageService.reconcileAllocation).toHaveBeenCalledTimes(1);

      resolveReconcile(null);
      await expect(firstCall).resolves.toBeUndefined();
      await expect(joinedCall).resolves.toBeUndefined();
    });

    it('runs a fresh forced reconciliation after an in-flight call rejects', async () => {
      const { service, mockStorageService } = setupTest();
      let rejectReconcile!: (error: Error) => void;
      const pending = new Promise<null>((_resolve, reject) => {
        rejectReconcile = reject;
      });
      mockStorageService.reconcileAllocation
        .mockReturnValueOnce(pending)
        .mockResolvedValueOnce(null);
      const reconcile = (
        units(service).tracker as unknown as {
          reconcileAllocationIfDue: (sourceId: number, force?: boolean) => Promise<void>;
        }
      ).reconcileAllocationIfDue.bind(units(service).tracker);

      const firstCall = reconcile(1);
      const forcedCall = reconcile(1, true);
      expect(mockStorageService.reconcileAllocation).toHaveBeenCalledTimes(1);
      rejectReconcile(new Error('initial reconciliation failed'));

      await expect(firstCall).rejects.toThrow('initial reconciliation failed');
      await expect(forcedCall).resolves.toBeUndefined();
      expect(mockStorageService.reconcileAllocation).toHaveBeenCalledTimes(2);
    });
  });

  //   describe('getSourceMetadataFile', () => {
  //     beforeEach(() => {
  //       mockRequestService.request.mockResolvedValue(
  //         new Response('udp://tracker1.example.com:1337', {
  //           status: 200,
  //         })
  //       );

  //       mockLoadIPSet.mockImplementation((url: LoadIPSetInput, callback: LoadIPSetCallback) => {
  //         callback(null, { contains: jest.fn() });
  //       });

  //       service = new DownloadService();
  //     });

  //     it('should successfully get source metadata file', async () => {
  //       const sourceLink = 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12';
  //       const hash = 'abcdef1234567890abcdef1234567890abcdef12';
  //       const mockTorrentFile = Buffer.from('torrent file content');

  //       mockMagnet.mockReturnValue({ infoHash: hash });
  //       mockWebTorrentClient.add.mockImplementation(
  //         (magnetLink: string, callback: ((torrent: Torrent) => void) | undefined) => {
  //           const mockTorrent = { torrentFile: mockTorrentFile } as Torrent;
  //           callback?.(mockTorrent);
  //           return mockTorrent;
  //         }
  //       );

  //       const result = await service.getSourceMetadataFile(sourceLink, hash, 5000);

  //       expect(result).toBe(mockTorrentFile);
  //       expect(mockWebTorrentClient.add).toHaveBeenCalledWith(
  //         sourceLink,
  //         { deselect: true, destroyStoreOnDestroy: true, skipVerify: true },
  //         expect.any(Function)
  //       );
  //     });

  //     it('should handle existing torrent in client', async () => {
  //       const sourceLink = 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12';
  //       const hash = 'abcdef1234567890abcdef1234567890abcdef12';
  //       const mockTorrentFile = Buffer.from('existing torrent file content');

  //       mockMagnet.mockReturnValue({ infoHash: hash });
  //       mockWebTorrentClient.torrents = [{ infoHash: hash, torrentFile: mockTorrentFile } as Torrent];

  //       const result = await service.getSourceMetadataFile(sourceLink, hash, 5000);

  //       expect(result).toBe(mockTorrentFile);
  //       expect(mockWebTorrentClient.add).not.toHaveBeenCalled();
  //     });

  //     it('should correct malformed magnet links', async () => {
  //       const sourceLink = 'magnet:?xt=urn%3Abtih%3Aabcdef1234567890abcdef1234567890abcdef12';
  //       const hash = 'abcdef1234567890abcdef1234567890abcdef12';
  //       const correctedLink = 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12';

  //       mockMagnet.mockReturnValue({ infoHash: hash });
  //       mockWebTorrentClient.add.mockImplementation((magnetLink, options, callback) => {
  //         expect(magnetLink).toBe(correctedLink);
  //         const mockTorrent = { torrentFile: Buffer.from('content') };
  //         callback(mockTorrent as any);
  //         return mockTorrent as any;
  //       });

  //       await service.getSourceMetadataFile(sourceLink, hash, 5000);

  //       expect(mockWebTorrentClient.add).toHaveBeenCalledWith(
  //         correctedLink,
  //         expect.any(Object),
  //         expect.any(Function)
  //       );
  //     });

  //     it('should timeout and reject if timeout is reached', async () => {
  //       const sourceLink = 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12';
  //       const hash = 'abcdef1234567890abcdef1234567890abcdef12';

  //       mockMagnet.mockReturnValue({ infoHash: hash });
  //       mockWebTorrentClient.add.mockImplementation(() => {
  //         // Don't call the callback to simulate timeout
  //         return {} as any;
  //       });

  //       await expect(service.getSourceMetadataFile(sourceLink, hash, 100)).rejects.toThrow(
  //         'Timeout after 100 ms while adding file'
  //       );
  //     });

  //     it('should reject if magnet link hash does not match', async () => {
  //       const sourceLink = 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12';
  //       const hash = 'differenthash1234567890abcdef1234567890abc';

  //       mockMagnet.mockReturnValue({ infoHash: 'abcdef1234567890abcdef1234567890abcdef12' });

  //       await expect(service.getSourceMetadataFile(sourceLink, hash, 5000)).rejects.toThrow(
  //         'Invalid magnet link'
  //       );
  //     });

  //     it('should reject if magnet parsing fails', async () => {
  //       const sourceLink = 'invalid-magnet-link';
  //       const hash = 'abcdef1234567890abcdef1234567890abcdef12';

  //       mockMagnet.mockImplementation(() => {
  //         throw new Error('Invalid magnet link');
  //       });

  //       await expect(service.getSourceMetadataFile(sourceLink, hash, 5000)).rejects.toThrow(
  //         'Error parsing magnet link'
  //       );
  //     });

  //     it('should reject if torrent file is not found', async () => {
  //       const sourceLink = 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12';
  //       const hash = 'abcdef1234567890abcdef1234567890abcdef12';

  //       mockMagnet.mockReturnValue({ infoHash: hash });
  //       mockWebTorrentClient.add.mockImplementation((magnetLink, options, callback) => {
  //         const mockTorrent = { torrentFile: null };
  //         callback(mockTorrent as any);
  //         return mockTorrent as any;
  //       });

  //       await expect(service.getSourceMetadataFile(sourceLink, hash, 5000)).rejects.toThrow(
  //         'File not found'
  //       );
  //     });

  //     it('should reject if WebTorrent add throws an error', async () => {
  //       const sourceLink = 'magnet:?xt=urn:btih:abcdef1234567890abcdef1234567890abcdef12';
  //       const hash = 'abcdef1234567890abcdef1234567890abcdef12';

  //       mockMagnet.mockReturnValue({ infoHash: hash });
  //       mockWebTorrentClient.add.mockImplementation(() => {
  //         throw new Error('WebTorrent error');
  //       });

  //       await expect(service.getSourceMetadataFile(sourceLink, hash, 5000)).rejects.toThrow(
  //         'Error adding file to client'
  //       );
  //     });
  //   });

  //   describe('getStats', () => {
  //     beforeEach(() => {
  //       mockEnhancedFetch.mockResolvedValue({
  //         status: 200,
  //         text: async () => 'udp://tracker1.example.com:1337',
  //       } as any);

  //       mockLoadIPSet.mockImplementation((url, options, callback) => {
  //         callback(null, { contains: jest.fn() } as any);
  //       });

  //       service = new DownloadService();
  //     });

  //     it('should successfully get torrent stats', async () => {
  //       const infoHash = 'abcdef1234567890abcdef1234567890abcdef12';
  //       const mockScrapeData = { complete: 5, incomplete: 3 };

  //       mockBTClient.once.mockImplementation((event, callback) => {
  //         if (event === 'scrape') {
  //           setTimeout(() => callback(mockScrapeData), 0);
  //         }
  //         return mockBTClient;
  //       });

  //       const result = await service.getStats(infoHash);

  //       expect(result).toEqual({
  //         broadcasters: 5,
  //         watchers: 3,
  //       });
  //       expect(BTClient).toHaveBeenCalledWith({
  //         infoHash: infoHash.toLowerCase(),
  //         announce: ['udp://tracker.opentrackr.org:1337'],
  //         peerId: Buffer.from('01234567890123456789'),
  //         port: 6881,
  //       });
  //     });

  //     it('should handle missing complete/incomplete data', async () => {
  //       const infoHash = 'abcdef1234567890abcdef1234567890abcdef12';
  //       const mockScrapeData = {};

  //       mockBTClient.once.mockImplementation((event, callback) => {
  //         if (event === 'scrape') {
  //           setTimeout(() => callback(mockScrapeData), 0);
  //         }
  //         return mockBTClient;
  //       });

  //       const result = await service.getStats(infoHash);

  //       expect(result).toEqual({
  //         broadcasters: 0,
  //         watchers: 0,
  //       });
  //     });

  //     it('should handle scrape errors', async () => {
  //       const infoHash = 'abcdef1234567890abcdef1234567890abcdef12';
  //       const error = new Error('Scrape error');

  //       mockBTClient.once.mockImplementation((event, callback) => {
  //         if (event === 'error') {
  //           setTimeout(() => callback(error), 0);
  //         }
  //         return mockBTClient;
  //       });

  //       await expect(service.getStats(infoHash)).rejects.toThrow('Scrape error');
  //     });

  //     it('should handle scrape timeout', async () => {
  //       const infoHash = 'abcdef1234567890abcdef1234567890abcdef12';

  //       mockBTClient.once.mockImplementation(() => {
  //         // Don't call any callbacks to simulate timeout
  //         return mockBTClient;
  //       });

  //       await expect(service.getStats(infoHash)).rejects.toThrow(
  //         expect.objectContaining({
  //           message: expect.stringContaining('Scrape request timed out'),
  //         })
  //       );
  //     }, 10000);

  //     it('should destroy client on success', async () => {
  //       const infoHash = 'abcdef1234567890abcdef1234567890abcdef12';
  //       const mockScrapeData = { complete: 1, incomplete: 2 };

  //       mockBTClient.once.mockImplementation((event, callback) => {
  //         if (event === 'scrape') {
  //           setTimeout(() => callback(mockScrapeData), 0);
  //         }
  //         return mockBTClient;
  //       });

  //       await service.getStats(infoHash);

  //       expect(mockBTClient.destroy).toHaveBeenCalled();
  //     });

  //     it('should destroy client on error', async () => {
  //       const infoHash = 'abcdef1234567890abcdef1234567890abcdef12';
  //       const error = new Error('Scrape error');

  //       mockBTClient.once.mockImplementation((event, callback) => {
  //         if (event === 'error') {
  //           setTimeout(() => callback(error), 0);
  //         }
  //         return mockBTClient;
  //       });

  //       try {
  //         await service.getStats(infoHash);
  //       } catch (e) {
  //         // Expected to throw
  //       }

  //       expect(mockBTClient.destroy).toHaveBeenCalled();
  //     });
  //   });

  describe('storage delete event handling', () => {
    it('should remove torrent when storage is deleted with valid hash', async () => {
      const { service, mockStorageService } = setupTest();

      // Mock a torrent in the client; the hook finds it among every attached download.
      const mockTorrent = {
        infoHash: 'testhash123',
        destroy: jest.fn(),
      };
      Object.defineProperty(service.client, 'torrents', {
        value: [mockTorrent],
        configurable: true,
      });
      service.client.remove = jest.fn();

      // Get the delete event handler that was registered
      const deleteCall = mockStorageService.on.mock.calls.find(call => call[0] === 'delete');
      const deleteHandler = deleteCall?.[1] as ((storage: Storage) => unknown) | undefined;
      if (!deleteHandler) {
        throw new Error('Delete event handler not found');
      }

      // Create a mock storage with ContentSource relation
      const mockStorage = createMockStorageWithHash('testhash123', {
        id: 1,
        sourceId: 123,
        location: '/test/location',
      });

      // Trigger the delete event
      await deleteHandler(mockStorage);

      expect(service.client.remove).toHaveBeenCalledWith(mockTorrent, { destroyStore: true });
      expect(logger.info).toHaveBeenCalledWith(
        'DownloadService',
        'Removed torrent for deleted storage: /test/location'
      );
    });

    it('should handle storage deletion without hash gracefully', () => {
      const { mockStorageService } = setupTest();

      // Get the delete event handler that was registered
      const deleteCall = mockStorageService.on.mock.calls.find(call => call[0] === 'delete');
      const deleteHandler = deleteCall?.[1] as ((storage: Storage) => unknown) | undefined;
      if (!deleteHandler) {
        throw new Error('Delete event handler not found');
      }

      // Create a mock storage without ContentSource relation
      const mockStorage = createMockStorageWithoutContentSource({
        id: 1,
        sourceId: 123,
        location: '/test/location',
      });

      // Trigger the delete event
      deleteHandler(mockStorage);

      expect(logger.warn).toHaveBeenCalledWith(
        'DownloadService',
        'No hash found for storage 1, cannot remove torrent'
      );
    });

    it('should handle storage deletion with undefined hash gracefully', () => {
      const { mockStorageService } = setupTest();

      // Get the delete event handler that was registered
      const deleteCall = mockStorageService.on.mock.calls.find(call => call[0] === 'delete');
      const deleteHandler = deleteCall?.[1] as ((storage: Storage) => unknown) | undefined;
      if (!deleteHandler) {
        throw new Error('Delete event handler not found');
      }

      // Create a mock storage with undefined hash
      const mockStorage = createMockStorageWithUndefinedHash({
        id: 1,
        sourceId: 123,
        location: '/test/location',
      });

      // Trigger the delete event
      deleteHandler(mockStorage);

      expect(logger.warn).toHaveBeenCalledWith(
        'DownloadService',
        'No hash found for storage 1, cannot remove torrent'
      );
    });
  });

  describe('error handling', () => {
    it.each([
      'source_file_unavailable',
      'local_media_unavailable',
      'local_media_incomplete',
      'torrent_closed',
      'torrent_not_ready',
      'timeout',
      'add_torrent_timeout',
    ] as const)('preserves %s when torrent startup fails during playback', async status => {
      const { service, mockStorageService } = setupTest();
      const source = {
        id: 3,
        size: 8,
        hash: 'b'.repeat(40),
        magnetLink: 'magnet:?xt=urn:btih:test',
      };
      const storage = createMockStorage({
        sourceId: source.id,
        encryptedLayout: {
          storeName: 'movie',
          filenameSalt: 'salt',
          pieceLength: 4,
          files: [{ path: 'movie.mkv', offset: 0, length: 8 }],
        },
      });
      mockStorageService.createStorage.mockResolvedValue(storage);
      mockStorageService.getStorageBySource.mockResolvedValue(storage);
      const error = new ErrorWithStatus('Torrent startup failed', status);
      jest
        .spyOn(
          units(service).torrents as unknown as {
            addTorrent: (...args: never[]) => Promise<Torrent>;
          },
          'addTorrent'
        )
        .mockRejectedValue(error);
      (service.client as unknown as { ready: boolean }).ready = true;
      mockStorageService.setPlaybackActive.mockResolvedValue(true);

      await expect(service.streamFile(target(source))).rejects.toBe(error);
    });

    it('should log WebTorrent client errors', () => {
      setupTest();

      // Get the error handler that was registered
      const errorHandler = mockedTorrentInstance.on.mock.calls.find(
        call => call[0] === 'error'
      )![1];

      const testError = new Error('Test WebTorrent error');
      errorHandler(testError);

      expect(logger.error).toHaveBeenCalledWith(
        'DownloadService',
        'Error:',
        'Test WebTorrent error',
        testError
      );
    });
  });
});
