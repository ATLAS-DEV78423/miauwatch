import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm, stat, statfs, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { raceSizeOf } from '@miauwatch/service-contracts';
import { EventEmitter } from 'events';
import type TypedEmitter from 'typed-emitter';

import { paddedLength } from '../chunk-stores/encrypted-chunk-store/encrypted-chunk-store';
import type { MediaLoadDatabase } from '../db/database';
import {
  clearPiecesInBitfield,
  isFileCompleteInBitfield,
  isPieceInBitfield,
  pieceRangeOf,
} from '../engine/download.utils';
import type { EngineConfig } from '../engine/engine-config';
import { humanReadableBytes } from '../lib/bytes';
import { logger } from '../lib/logger';
import type { StorageRepository } from './storage.repository';
import type { StorageFileRepository } from './storage-file.repository';
import { StorageImporter } from './storage-import';

/** The running kernel's boot id (Linux): containers on one host share it. */
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';
import {
  CLAIM_RANK,
  type ClaimInput,
  type ClaimKind,
  type EncryptedStorageLayout,
  REMUX_DIRECTORY,
  type Storage,
  type StorageFile,
  type StorageFileClaim,
} from './types';

/** What removing a storage did, the claim check aside. */
type RemovalOutcome =
  | { status: 'active_playback' | 'cleanup_failed' | 'not_found' }
  | { status: 'removed'; bytes: number };

export type StorageRemovalResult = RemovalOutcome | { status: 'claimed' | 'recently_used' };

export type StorageReclaimResult =
  | { status: 'active_playback' | 'cleanup_failed' | 'kept_last' | 'not_found' | 'nothing' }
  | { status: 'reclaimed' | 'removed'; bytes: number };

/** Inclusive piece range. */
export interface PieceRange {
  first: number;
  last: number;
}

/** What the download layer does physically when files of a storage are reclaimed. */
export interface ReclaimHandler {
  /**
   * Delete the encrypted files of `paths` and clear `pieces` (which include boundary pieces shared
   * with neighbors) from any attached torrent. Returns the torrent's bitfield when one is attached.
   */
  reclaim(storage: Storage, paths: string[], pieces: PieceRange[]): Promise<Uint8Array | void>;
  /** Called after the lock is released: reapply selection and refetch what claimed files lost. */
  reselect(storage: Storage): Promise<void>;
}

/** Conditions a removal is checked against, under the source and admission locks. */
export interface RemovalConditions {
  /** Claim kinds the removal may ignore; another live claim refuses it (`claimed`). */
  allowClaims?: readonly ClaimKind[];
  /** Refuse (`recently_used`) when the storage was used after this time. */
  unusedSince?: Date;
  /** Refuse (`claimed`) when the storage was created or claimed (new or renewed) after this. */
  unclaimedSince?: Date;
}

/** Disk space admission always leaves free. */
const FILESYSTEM_HEADROOM_BYTES = 256n * 1024n * 1024n;

async function getFilesystemCapacity(downloadPath: string) {
  const filesystem: Awaited<ReturnType<typeof statfs>> & { frsize?: number } =
    await statfs(downloadPath);
  // Block counts use the fundamental block size. Docker Desktop mounts can report a larger I/O size
  // (`bsize`), which would overstate free space, so a runtime without `frsize` (Bun before 1.4)
  // must not guess.
  if (!filesystem.frsize)
    throw new Error('statfs reports no fundamental block size (frsize): run on Bun 1.4 or later');
  const blockSize = BigInt(filesystem.frsize);
  return {
    totalBytes: BigInt(filesystem.blocks) * blockSize,
    freeBytes: BigInt(filesystem.bavail) * blockSize,
  };
}

/** Name prefix of the allocation probe's temporary file in the download directory. */
const ALLOCATION_PROBE_PREFIX = '.allocation-probe-';
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

/** Speculative admission may evict storage held only by warmups and watchlist downloads. */
const SPECULATIVE_EVICTION_RANK = CLAIM_RANK.watchlist;
/** Retained admission (watching) may also evict watched and prefetched storage, never playback. */
const RETAINED_EVICTION_RANK = CLAIM_RANK.prefetch;

/**
 * How protected a claim keeps its file. A viewer is waiting on a race, so its sources are not
 * speculative like other warmups: they must not evict each other.
 */
const evictionRankOf = (claim: { kind: ClaimKind; ownerKey: string }): number =>
  claim.kind === 'warmup' && raceSizeOf(claim.ownerKey) !== null
    ? CLAIM_RANK.watched
    : CLAIM_RANK[claim.kind];

/**
 * What a storage is charged: its source files (what is on disk besides its remuxes, or the
 * download's larger reservation until it is written), plus what its finished remuxes hold, plus
 * the room a remux being written holds. The reservation estimates the source files only, so
 * remux output is charged beside it, never inside. While a remux writes, its output is counted
 * twice (on disk and in its room) until it ends and its room goes: an overcount, never an under.
 */
function chargeOf(
  storage: Pick<Storage, 'allocatedBytes' | 'remuxBytes' | 'remuxReservedBytes' | 'reservedBytes'>
): number {
  const remux = storage.remuxBytes ?? 0;
  return (
    Math.max((storage.allocatedBytes ?? 0) - remux, storage.reservedBytes ?? 0) +
    remux +
    (storage.remuxReservedBytes ?? 0)
  );
}

export interface StorageInventory {
  items: Array<Storage & { requestedFiles: string[]; claimKinds: ClaimKind[] }>;
  physicalBytes: number | null;
  storageBudgetBytes: number;
  reservedBytes: number;
  chargedBytes: number;
  /** The disk holding the downloads; `device` is its id (`st_dev`), on the host `host` (boot id). */
  filesystem: {
    totalBytes: number;
    freeBytes: number;
    device?: number;
    host?: string | null;
  } | null;
}

/**
 * Service for tracking and managing storage of downloaded movie sources
 */
export class StorageService extends (EventEmitter as new () => TypedEmitter<{
  delete: (storage: Storage) => void;
  /** Files of a source just recorded complete (downloaded and verified). */
  filesComplete: (sourceId: number, paths: string[]) => void;
}>) {
  private readonly storageRepository: StorageRepository;
  private readonly storageFiles: StorageFileRepository;
  private readonly importer: StorageImporter;
  /** The database file, absolute; empty when it lives in memory. */
  private readonly databaseFile: string;
  private maxStorageBytes: bigint;
  private playbackReserveBytes: bigint;
  private readonly config: EngineConfig;
  private admissionTail: Promise<void> = Promise.resolve();
  private allocationMode: AllocationMode = 'unknown';
  /** The running or last check of the allocation mode; it never rejects. */
  private allocationProbe: Promise<void>;
  private readonly layoutListeners = new Set<
    (sourceId: number, layout: EncryptedStorageLayout) => void
  >();
  private readonly deleteHandlers: Array<(storage: Storage) => Promise<void> | void> = [];
  private reclaimHandler: ReclaimHandler | null = null;
  private readonly sourceTails = new Map<number, Promise<void>>();
  private readonly admissionTails = new Map<number, Promise<void>>();

  constructor(db: MediaLoadDatabase, config: EngineConfig) {
    super();
    this.config = config;
    this.storageRepository = db.getStorageRepository();
    this.storageFiles = db.getStorageFileRepository();
    this.importer = new StorageImporter(db);
    const filename = db.db.filename;
    this.databaseFile = filename && filename !== ':memory:' ? resolve(filename) : '';
    this.maxStorageBytes = config.getOrThrow('STORAGE_THRESHOLD');
    this.playbackReserveBytes = config.get('STORAGE_PLAYBACK_RESERVE') ?? 0n;
    this.allocationProbe = this.probeAllocationMode();
  }

  async reload(): Promise<void> {
    this.maxStorageBytes = this.config.getOrThrow('STORAGE_THRESHOLD');
    this.playbackReserveBytes = this.config.get('STORAGE_PLAYBACK_RESERVE') ?? 0n;
    // One probe at a time: the constructor's may still be writing its file
    const previous = this.allocationProbe;
    this.allocationProbe = previous.then(() => this.probeAllocationMode());
    await this.allocationProbe;
  }

  /**
   * With DOWNLOAD_PATH_EXCLUSIVE, deletes every entry of the download directory that no storage
   * record owns, such as downloads left behind when the database was deleted: they take disk space
   * the storage threshold cannot see. Waits for the backend's storage import to be sealed, so a
   * download still to be adopted is never mistaken for one. Runs under admission: a storage
   * record is written there before its directory exists, so a directory listed first always
   * finds its record.
   */
  async removeUnknownDownloads(): Promise<number> {
    if (this.config.get('DOWNLOAD_PATH_EXCLUSIVE') === false) return 0;
    if (!this.importer.status().sealed) return 0;
    return this.withAdmission(async () => {
      const downloadPath = resolve(this.config.getOrThrow('DOWNLOAD_PATH'));
      let entries: string[];
      try {
        entries = await readdir(downloadPath);
      } catch {
        return 0; // Not created yet: nothing to remove
      }
      const owned = new Set(
        (await this.storageRepository.findAll())
          .map(storage => resolve(storage.location))
          .filter(location => dirname(location) === downloadPath)
          .map(location => basename(location))
      );
      let removed = 0;
      for (const entry of entries) {
        // Another check of the allocation mode may be writing its probe right now
        if (owned.has(entry) || entry.startsWith(ALLOCATION_PROBE_PREFIX)) continue;
        // The database itself, and its SQLite sidecars (-wal holds uncheckpointed commits), may
        // live in the download directory
        const entryPath = join(downloadPath, entry);
        if (
          this.databaseFile === entryPath ||
          SQLITE_SIDECAR_SUFFIXES.some(suffix => this.databaseFile + suffix === entryPath) ||
          this.databaseFile.startsWith(entryPath + sep)
        )
          continue;
        try {
          await rm(entryPath, { recursive: true, force: true });
          removed += 1;
        } catch (error) {
          logger.warn('StorageService', 'Could not delete an unknown download entry', error);
        }
      }
      if (removed)
        logger.info(
          'StorageService',
          `Deleted ${removed} unknown entr${removed === 1 ? 'y' : 'ies'} from the download directory`
        );
      return removed;
    });
  }

  registerDeleteHandler(handler: (storage: Storage) => Promise<void> | void): void {
    this.deleteHandlers.push(handler);
  }

  registerReclaimHandler(handler: ReclaimHandler): void {
    this.reclaimHandler = handler;
  }

  /**
   * Create a new storage record for a movie source
   * Checks storage pressure and performs cleanup if needed before creating new storage
   */
  async createStorage(params: {
    sourceId: number;
    location: string;
    size: number;
    downloadedPieces?: Uint8Array;
    totalPieces?: number;
    pieceLength?: number;
    /** Speculative admission keeps the playback reserve and evicts only speculative storage. */
    speculative?: boolean;
    reservedBytes?: number;
    /** Reserve only the requested file set when a shared torrent pack is used. */
    partialReservation?: boolean;
    /**
     * The claim this admission is for, recorded in the same admission step so a newly admitted
     * row is never unclaimed (and therefore evictable) before its owner records it.
     */
    claim?: { path: string; input: ClaimInput };
  }): Promise<Storage> {
    const {
      sourceId,
      location,
      size,
      downloadedPieces,
      totalPieces,
      pieceLength,
      speculative = false,
      reservedBytes,
      partialReservation = false,
      claim,
    } = params;
    const requestedReservation = reservedBytes ?? (speculative ? 0 : size);
    const reservation =
      requestedReservation > 0 && this.allocationMode !== 'sparse'
        ? partialReservation
          ? requestedReservation
          : Math.max(requestedReservation, size)
        : requestedReservation;

    // Create empty bitfield if not provided
    const bitfield = downloadedPieces || new Uint8Array(0);

    // Calculate downloaded progress from bitfield if provided
    const downloaded =
      totalPieces && bitfield.length > 0
        ? await this.calculateProgressFromBitfield(bitfield, totalPieces)
        : 0;

    const storageData: Partial<Storage> = {
      sourceId,
      location,
      size,
      downloadedPieces: bitfield,
      downloaded,
      logicalBytes: size,
      verifiedBytes: 0,
      allocatedBytes: 0,
      reservedBytes: reservation,
      totalPieces: totalPieces ?? 0,
      pieceLength: pieceLength ?? 0,
      lastInterestAt: new Date(),
      activeStreams: 0,
      lastAccessAt: null,
      lastWriteAt: null,
      videoCompletedAt: null,
      localOnly: false,
      encryptedLayout: null,
    };

    const reselects: Storage[] = [];
    try {
      return await this.withAdmission(async () => {
        for (;;) {
          const current = await this.storageRepository.findBySourceId(sourceId);
          const currentCharge = current ? chargeOf(current) : 0;
          const nextReservation = Math.max(current?.reservedBytes ?? 0, reservation);
          const nextCharge = current
            ? chargeOf({ ...current, reservedBytes: nextReservation })
            : nextReservation;
          const delta = nextCharge - currentCharge;

          if (delta > 0) {
            await this.cleanupWithinAdmission(
              true,
              delta,
              sourceId,
              speculative,
              speculative ? SPECULATIVE_EVICTION_RANK : RETAINED_EVICTION_RANK,
              reselects
            );
            await this.assertCapacity(delta, speculative);
          }

          // A removal checks the claims under this lock (it holds no global admission), so the
          // row is read again here, and a claim recorded here is never on a row a removal has
          // already judged unclaimed. A row removed (or created) since it was read was admitted
          // against the wrong charge: admit it again, outside this lock.
          const admitted = await this.withAdmissionLock(sourceId, async () => {
            const latest = await this.storageRepository.findBySourceId(sourceId);
            if ((latest?.id ?? null) !== (current?.id ?? null)) return null;
            if (latest) {
              await this.storageRepository.update(latest.id, {
                reservedBytes: nextReservation,
                lastInterestAt: new Date(),
              });
              if (claim) await this.storageFiles.upsertClaim(latest.id, claim.path, claim.input);
              return (await this.storageRepository.findBySourceId(sourceId)) ?? latest;
            }

            const created = await this.storageRepository.create(storageData);
            if (claim) await this.storageFiles.upsertClaim(created.id, claim.path, claim.input);
            return created;
          });
          if (admitted) return admitted;
        }
      });
    } finally {
      this.reselectAfterAdmission(reselects);
    }
  }

  /**
   * Update download progress and bitfield for a storage record
   */
  async updateDownloadProgress(params: {
    sourceId: number;
    downloadedPieces: Uint8Array;
    totalPieces: number;
    size?: number;
  }): Promise<void> {
    const { sourceId, downloadedPieces, totalPieces, size } = params;

    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (!storage) {
      logger.warn('StorageService', `Storage record not found for movie source ${sourceId}`);
      return;
    }

    if (
      !Number.isInteger(totalPieces) ||
      totalPieces <= 0 ||
      (size !== undefined && (!Number.isFinite(size) || size < 0))
    ) {
      logger.warn(
        'StorageService',
        `Ignoring download progress with invalid torrent metadata for movie source ${sourceId}`
      );
      return;
    }

    // Calculate downloaded progress from bitfield
    const downloaded = await this.calculateProgressFromBitfield(downloadedPieces, totalPieces);

    await this.storageRepository.updateDownloadProgress(
      storage.id,
      downloaded,
      downloadedPieces,
      size
    );

    const verifiedBytes = size
      ? Math.min(size, Math.round((downloaded / 10000) * size))
      : storage.verifiedBytes;
    await this.storageRepository.updateAccounting(storage.id, {
      logicalBytes: size ?? storage.logicalBytes ?? storage.size,
      verifiedBytes,
    });

    logger.debug(
      'StorageService',
      `Updated download progress for movie source ${sourceId}: ${(downloaded / 100).toFixed(2)}%`
    );
  }

  async updateTorrentLayout(
    sourceId: number,
    totalPieces: number,
    pieceLength: number,
    logicalBytes: number,
    selectedLogicalBytes?: number
  ): Promise<void> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (!storage) return;
    if (
      !Number.isInteger(totalPieces) ||
      totalPieces <= 0 ||
      !Number.isInteger(pieceLength) ||
      pieceLength <= 0 ||
      !Number.isFinite(logicalBytes) ||
      logicalBytes < 0
    ) {
      logger.warn('StorageService', `Ignoring invalid torrent layout for movie source ${sourceId}`);
      return;
    }
    await this.storageRepository.update(storage.id, {
      totalPieces,
      pieceLength,
      logicalBytes: selectedLogicalBytes ?? logicalBytes,
      size: logicalBytes,
    });
  }

  /**
   * Mark a storage record as accessed
   */
  async markAsAccessed(sourceId: number): Promise<void> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (!storage) {
      logger.warn('StorageService', `Storage record not found for movie source ${sourceId}`);
      return;
    }

    await this.storageRepository.update(storage.id, {
      lastInterestAt: new Date(),
    });
    await this.storageRepository.updateLastAccess(storage.id);

    logger.debug('StorageService', `Updated last access time for storage ${storage.id}`);
  }

  /**
   * Get storage information for a movie source
   */
  async getStorageBySource(sourceId: number): Promise<Storage | null> {
    return this.storageRepository.findBySourceId(sourceId);
  }

  async getStoragesWithCompletion(): Promise<Storage[]> {
    return this.storageRepository.findStoragesWithCompletion();
  }

  async updateEncryptedLayout(
    sourceId: number,
    encryptedLayout: EncryptedStorageLayout
  ): Promise<void> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (!storage) return;
    const existing = storage.encryptedLayout;
    if (!existing) {
      await this.storageRepository.update(storage.id, { encryptedLayout });
      await this.storageFiles.upsertFiles(storage.id, encryptedLayout.files);
      for (const listener of this.layoutListeners) listener(sourceId, encryptedLayout);
      return;
    }
    // Append-only expansion (a pre-feature single-file layout re-attached after multi-file
    // learning): existing files keep path/offset/length and new files sit strictly after
    // them. Only the former partial last piece changes size. Checked before the same-salt
    // no-op, because a re-attach reopens the store with the persisted salt.
    // Invariant: appended paths must be new (unique against existing and each other —
    // upsertFiles keys rows by path, so a duplicate would persist in the layout but be
    // dropped from storage_file) and appended offsets must be cumulative-contiguous from
    // the existing files' total length (no gap, no overlap).
    const appendedPaths = new Set(existing.files.map(file => file.path));
    let appendedOffset = existing.files.reduce((total, file) => total + file.length, 0);
    const expanded =
      encryptedLayout.files.length > existing.files.length &&
      existing.files.every((file, index) => {
        const next = encryptedLayout.files[index];
        return (
          next.path === file.path && next.offset === file.offset && next.length === file.length
        );
      }) &&
      encryptedLayout.files.slice(existing.files.length).every(file => {
        const valid = !appendedPaths.has(file.path) && file.offset === appendedOffset;
        appendedPaths.add(file.path);
        appendedOffset += file.length;
        return valid;
      });
    if (expanded) {
      const next = {
        ...existing,
        filenameSalt: encryptedLayout.filenameSalt,
        files: encryptedLayout.files,
      };
      // Persist invalidation with the layout so a restart cannot restore a short piece.
      const oldLength = encryptedLayout.files[existing.files.length]!.offset;
      const tail = Math.floor(oldLength / existing.pieceLength);
      const invalidated =
        oldLength % existing.pieceLength && isPieceInBitfield(storage.downloadedPieces, tail);
      const progress = invalidated
        ? clearPiecesInBitfield(storage.downloadedPieces, [{ first: tail, last: tail }])
        : undefined;
      await this.storageRepository.update(storage.id, {
        encryptedLayout: next,
        ...(progress
          ? {
              downloadedPieces: progress,
              downloaded: await this.calculateProgressFromBitfield(progress, storage.totalPieces),
              verifiedBytes: Math.min(storage.verifiedBytes, tail * existing.pieceLength),
            }
          : {}),
      });
      await this.storageFiles.upsertFiles(storage.id, next.files);
      for (const listener of this.layoutListeners) listener(sourceId, next);
      return;
    }
    if (existing.filenameSalt === encryptedLayout.filenameSalt) return;
    // Any other update keeps the first layout; only a repaired filename salt is persisted.
    await this.storageRepository.update(storage.id, {
      encryptedLayout: { ...existing, filenameSalt: encryptedLayout.filenameSalt },
    });
  }

  /** Hear each source whose file list becomes known; returns the unsubscribe function. */
  onLayout(listener: (sourceId: number, layout: EncryptedStorageLayout) => void): () => void {
    this.layoutListeners.add(listener);
    return () => this.layoutListeners.delete(listener);
  }

  /**
   * Record a source's file table once its layout is known. The persisted layout is the
   * truth: a caller-passed layout the guard rejected must never leak into storage_file.
   * Before any layout is stored, the caller's list is recorded as given.
   */
  async recordFiles(sourceId: number, layout: EncryptedStorageLayout): Promise<void> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (storage)
      await this.storageFiles.upsertFiles(
        storage.id,
        storage.encryptedLayout?.files ?? layout.files
      );
  }

  async getFiles(sourceId: number): Promise<StorageFile[]> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    return storage ? this.storageFiles.findFiles(storage.id) : [];
  }

  async markFilesComplete(sourceId: number, paths: string[]): Promise<void> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (!storage) return;
    await this.storageFiles.markFilesComplete(storage.id, paths);
    if (paths.length) this.emit('filesComplete', sourceId, paths);
  }

  /**
   * Record one owner's claim on a file. Claiming an incomplete file reopens a completed source,
   * which cancels its seeding window and lets the torrent attach again. Under the admission lock,
   * like every claim write, so a conditional removal judges the claims it sees as final.
   */
  async claimFile(
    sourceId: number,
    path: string,
    claim: ClaimInput,
    fileComplete: boolean
  ): Promise<Storage | null> {
    return this.withAdmissionLock(sourceId, async () => {
      const storage = await this.storageRepository.findBySourceId(sourceId);
      if (!storage) return null;
      await this.storageFiles.upsertClaim(storage.id, path, claim);
      if (fileComplete || (!storage.videoCompletedAt && !storage.localOnly)) return storage;
      return this.storageRepository.update(storage.id, {
        videoCompletedAt: null,
        localOnly: false,
      });
    });
  }

  async releaseClaims(
    sourceId: number,
    where: { ownerKey?: string; kind?: ClaimKind; path?: string } = {}
  ): Promise<void> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (storage) await this.storageFiles.deleteClaims(storage.id, where);
  }

  async getLiveClaims(sourceId: number): Promise<StorageFileClaim[]> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    return storage ? this.storageFiles.findLiveClaims(storage.id) : [];
  }

  /** Paths with at least one live claim. */
  async getClaimedPaths(sourceId: number): Promise<string[]> {
    return [...new Set((await this.getLiveClaims(sourceId)).map(claim => claim.path))];
  }

  /** Subtitle sidecars follow the retention of the video they belong to. */
  async copyClaims(sourceId: number, fromPath: string, toPaths: string[]): Promise<void> {
    await this.withAdmissionLock(sourceId, async () => {
      const storage = await this.storageRepository.findBySourceId(sourceId);
      if (storage) await this.storageFiles.copyClaims(storage.id, fromPath, toPaths);
    });
  }

  /** Drop expired claims (or every claim of a kind); returns the source ids whose claims changed. */
  async deleteClaims(where: { expiredAt?: Date; kind?: ClaimKind }): Promise<number[]> {
    const storageIds = await this.storageFiles.deleteClaimsWhere(where);
    const storages = await Promise.all(storageIds.map(id => this.storageRepository.findById(id)));
    return storages.flatMap(storage => (storage ? [storage.sourceId] : []));
  }

  /** Sources wanted only speculatively; they yield bandwidth to active playback. */
  getSpeculativeSourceIds(): Promise<number[]> {
    return this.storageFiles.findSpeculativeSourceIds();
  }

  async markVideoComplete(
    sourceId: number,
    encryptedLayout: EncryptedStorageLayout
  ): Promise<Storage | null> {
    return this.withSourceLock(sourceId, () =>
      this.markVideoCompleteLocked(sourceId, encryptedLayout)
    );
  }

  /** markVideoComplete for a caller already holding the source lock. */
  async markVideoCompleteLocked(
    sourceId: number,
    encryptedLayout: EncryptedStorageLayout
  ): Promise<Storage | null> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (!storage) return null;
    if (storage.videoCompletedAt) return storage;
    const completed = await this.storageRepository.update(storage.id, {
      videoCompletedAt: new Date(),
      encryptedLayout: storage.encryptedLayout ?? encryptedLayout,
    });
    if (completed) await this.markAsAccessed(sourceId);
    return completed;
  }

  async detachCompletedStorage(
    sourceId: number,
    detachTorrent: () => Promise<void>
  ): Promise<Storage | null> {
    return this.withSourceLock(sourceId, async () => {
      const storage = await this.storageRepository.findBySourceId(sourceId);
      if (!storage || storage.localOnly) return storage;
      await detachTorrent();
      return this.storageRepository.update(storage.id, { localOnly: true });
    });
  }

  /**
   * Get storage information by storage ID
   */
  async getStorageById(id: number): Promise<Storage | null> {
    return this.storageRepository.findById(id);
  }

  /**
   * Remove storage record and associated data
   * Emits 'delete' event
   */
  async removeStorage(sourceId: number): Promise<number> {
    const result = await this.removeStorageWithResult(sourceId);
    return result.status === 'removed' ? result.bytes : 0;
  }

  /**
   * Remove a source's storage unless it is playing. With `allowClaims`, also unless it has a
   * live claim of another kind; with `unusedSince`, also unless it was used after that time;
   * with `unclaimedSince`, also unless it was created or got a live claim (new or renewed) after
   * that time. Claims and admissions are written under the same locks, so an admission that
   * started after the caller decided either shows here or waits for the removal to finish.
   */
  async removeStorageWithResult(
    sourceId: number,
    conditions: RemovalConditions = {}
  ): Promise<StorageRemovalResult> {
    const { allowClaims, unusedSince, unclaimedSince } = conditions;
    return this.withSourceLock(sourceId, () =>
      this.withAdmissionLock(sourceId, async () => {
        const storage =
          allowClaims || unusedSince || unclaimedSince
            ? await this.storageRepository.findBySourceIdWithRelation(sourceId)
            : null;
        if (storage && unusedSince) {
          const used = [storage.lastInterestAt, storage.lastAccessAt, storage.lastWriteAt].some(
            at => at instanceof Date && at.getTime() > unusedSince.getTime()
          );
          if (used) return { status: 'recently_used' };
        }
        if (storage && (allowClaims || unclaimedSince)) {
          const live = await this.storageFiles.findLiveClaims(storage.id);
          if (allowClaims && live.some(claim => !allowClaims.includes(claim.kind)))
            return { status: 'claimed' };
          if (
            unclaimedSince &&
            // Same-millisecond writes count as after: the caller's decision may not have seen them.
            (storage.createdAt.getTime() >= unclaimedSince.getTime() ||
              live.some(claim => claim.updatedAt.getTime() >= unclaimedSince.getTime()))
          )
            return { status: 'claimed' };
        }
        return this.removeStorageLocked(sourceId);
      })
    );
  }

  private async removeStorageLocked(sourceId: number): Promise<RemovalOutcome> {
    const storage = await this.storageRepository.findBySourceIdWithRelation(sourceId);
    if (!storage) {
      logger.warn('StorageService', `Storage record not found for movie source ${sourceId}`);
      return { status: 'not_found' };
    }

    if ((storage.activeStreams ?? 0) > 0) {
      logger.warn('StorageService', `Refusing to remove active storage for source ${sourceId}`);
      return { status: 'active_playback' };
    }

    try {
      await Promise.all(this.deleteHandlers.map(handler => handler(storage)));
    } catch (error) {
      logger.warn(
        'StorageService',
        `Physical cleanup failed for movie source ${sourceId}; keeping the database record`,
        error
      );
      return { status: 'cleanup_failed' };
    }

    const success = await this.storageRepository.deleteBySourceId(sourceId);

    if (success) {
      (storage as Storage & { physicalCleanupDone?: boolean }).physicalCleanupDone = true;
      logger.info(
        'StorageService',
        `Removed storage record for movie source ${sourceId} at ${storage.location}`
      );
      this.emit('delete', storage);
    }

    return success ? { status: 'removed', bytes: storage.size } : { status: 'cleanup_failed' };
  }

  /**
   * Free the files of one storage that `maxClaimRank` allows to go: files whose strongest live
   * claim ranks at most that (unclaimed files rank 0) and that hold data. Files with stronger
   * claims stay and keep downloading. The whole storage is removed only when no file is left
   * with a stronger claim. A file whose boundary piece is shared with a neighbor takes that piece
   * with it, so a kept neighbor is marked incomplete and refetches just that piece; a neighbor
   * under a live playback claim blocks the reclaim instead.
   */
  async reclaimFiles(
    sourceId: number,
    maxClaimRank: number,
    allowRemoval = true
  ): Promise<StorageReclaimResult> {
    const { result, reselect } = await this.reclaimFilesDeferred(
      sourceId,
      maxClaimRank,
      allowRemoval
    );
    if (reselect) await this.reselectQuietly(reselect);
    return result;
  }

  /**
   * Reclaim under the source lock but leave the reselect to the caller, which must run it outside
   * the admission queue: reselect may attach a torrent (network) and takes source locks.
   */
  private async reclaimFilesDeferred(
    sourceId: number,
    maxClaimRank: number,
    allowRemoval: boolean
  ): Promise<{ result: StorageReclaimResult; reselect: Storage | null }> {
    let reselect: Storage | null = null;
    const result = await this.withSourceLock<StorageReclaimResult>(sourceId, () =>
      this.withAdmissionLock(sourceId, async () => {
        const storage = await this.storageRepository.findBySourceIdWithRelation(sourceId);
        if (!storage) return { status: 'not_found' };
        if ((storage.activeStreams ?? 0) > 0) return { status: 'active_playback' };

        const plan = await this.planReclaim(storage, maxClaimRank);
        if (!plan.kept.length) {
          if (!allowRemoval) return { status: 'kept_last' };
          return this.removeStorageLocked(sourceId);
        }
        const handler = this.reclaimHandler;
        if (!plan.reclaim.length || !handler) return { status: 'nothing' };

        const chargeBefore = chargeOf(storage);
        let failed = false;
        try {
          // Drop the weak claims first so nothing reselects these files while they are removed.
          for (const path of plan.reclaim)
            await this.storageFiles.deleteClaims(storage.id, { path });
          const live = await handler.reclaim(storage, plan.reclaim, plan.pieces);
          await this.commitReclaim(storage, plan, live ?? storage.downloadedPieces);
        } catch (error) {
          failed = true;
          logger.warn(
            'StorageService',
            `Physical reclaim failed for source ${sourceId}; marking its files as possibly missing`,
            error
          );
          await this.markReclaimUncertain(storage, plan).catch(markError =>
            logger.warn(
              'StorageService',
              `Could not record the failed reclaim of source ${sourceId}`,
              markError
            )
          );
        }

        // Claimed files must be reselected whether or not the reclaim went through.
        reselect = await this.storageRepository.findBySourceIdWithRelation(sourceId);
        if (failed) return { status: 'cleanup_failed' };
        const chargeAfter = reselect ? chargeOf(reselect) : 0;
        logger.info(
          'StorageService',
          `Reclaimed ${plan.reclaim.length} file(s) of source ${sourceId}, kept ${plan.kept.length}`
        );
        return { status: 'reclaimed', bytes: Math.max(0, chargeBefore - chargeAfter) };
      })
    );
    return { result, reselect };
  }

  private async reselectQuietly(storage: Storage): Promise<void> {
    await this.reclaimHandler
      ?.reselect(storage)
      .catch(error =>
        logger.warn(
          'StorageService',
          `Could not reselect source ${storage.sourceId} after reclaim`,
          error
        )
      );
  }

  /** Run reselects collected during admission once the admission queue is free, unawaited. */
  private reselectAfterAdmission(pending: Storage[]): void {
    for (const storage of pending) void this.reselectQuietly(storage);
  }

  /**
   * Whether evicting all this admission may evict frees `missing` bytes. Asked before anything
   * goes: a request that can't fit must not cost the others their files.
   */
  private async canReclaim(
    missing: bigint,
    excludeSourceId: number,
    maxClaimRank: number
  ): Promise<boolean> {
    let freed = 0n;
    for (const id of await this.storageFiles.findIdleStorageIds(excludeSourceId)) {
      const storage = await this.storageRepository.findById(id);
      if (!storage || this.isBusy(storage.sourceId)) continue;
      const plan = await this.planReclaim(storage, maxClaimRank);
      const left = plan.kept.length ? this.chargeAfterReclaim(storage, plan) : 0;
      freed += BigInt(Math.max(0, chargeOf(storage) - left));
      if (freed >= missing) return true;
    }
    return false;
  }

  /** What a storage will be charged once `plan`'s files are gone and the others stay. */
  private chargeAfterReclaim(
    storage: Storage,
    { kept, reclaim, rangeOf, rows }: Awaited<ReturnType<StorageService['planReclaim']>>
  ): number {
    const layout = storage.encryptedLayout;
    if (!layout || !reclaim.length) return chargeOf(storage);
    const padded =
      this.config.getOrThrow('STORAGE_PAD_FILE_SIZES') && layout.encryptionVersion !== 1;
    const sparse = this.getAllocationMode() === 'sparse';
    /** Bytes a file holds on disk: all of it once complete, else its verified pieces. */
    const onDisk = ({ path, offset, length }: EncryptedStorageLayout['files'][number]) => {
      const range = rangeOf(path);
      if (!range) return 0;
      let held = 0;
      for (let piece = range.first; piece <= range.last; piece++)
        if (isPieceInBitfield(storage.downloadedPieces, piece))
          held +=
            Math.min(offset + length, (piece + 1) * layout.pieceLength) -
            Math.max(offset, piece * layout.pieceLength);
      if (rows.get(path)?.completedAt || (held && !sparse)) held = length;
      return held && padded ? held + paddedLength(length) - length : held;
    };
    const remuxBytes = storage.remuxBytes ?? 0;
    const staying = layout.files
      .filter(file => !reclaim.includes(file.path))
      .reduce((total, file) => total + onDisk(file), 0);
    return chargeOf({
      ...storage,
      allocatedBytes: remuxBytes + Math.min((storage.allocatedBytes ?? 0) - remuxBytes, staying),
      reservedBytes: this.reservationAfterReclaim(storage, kept),
    });
  }

  /** The reservation a storage keeps for the files that stay, with their boundary pieces. */
  private reservationAfterReclaim(storage: Storage, kept: string[]): number {
    const reserved = storage.reservedBytes ?? 0;
    const layout = storage.encryptedLayout;
    if (!layout) return reserved;
    const bytesOf = (files: EncryptedStorageLayout['files']) =>
      files.reduce((total, file) => total + file.length, 0);
    const files = layout.files.filter(file => kept.includes(file.path));
    return Math.min(
      reserved,
      bytesOf(layout.files),
      bytesOf(files) + layout.pieceLength * 2 * files.length
    );
  }

  /** Split a storage's files into those that stay (stronger claim) and those holding data to free. */
  private async planReclaim(storage: Storage, maxClaimRank: number) {
    const layout = storage.encryptedLayout;
    const rank = new Map<string, number>();
    for (const claim of await this.storageFiles.findLiveClaims(storage.id)) {
      rank.set(claim.path, Math.max(rank.get(claim.path) ?? 0, evictionRankOf(claim)));
    }
    const rows = new Map(
      (await this.storageFiles.findFiles(storage.id)).map(file => [file.path, file])
    );
    const geometry = new Map<string, { offset: number; length: number }>();
    for (const file of layout?.files ?? []) geometry.set(file.path, file);
    for (const file of rows.values()) if (!geometry.has(file.path)) geometry.set(file.path, file);
    const rangeOf = (path: string) => {
      const file = geometry.get(path);
      return file && layout ? pieceRangeOf(layout.pieceLength, file.offset, file.length) : null;
    };

    // Once the files are known, a claim on a path the source does not contain has no data and
    // must not keep the rest. Before that (admission just claimed a path) every claim counts.
    const paths = new Set(geometry.size ? geometry.keys() : rank.keys());
    const kept = [...paths].filter(path => (rank.get(path) ?? 0) > maxClaimRank);
    const keptRanges = kept.flatMap(path => rangeOf(path) ?? []);
    const overlaps = (a: PieceRange, b: PieceRange) => a.first <= b.last && b.first <= a.last;
    const playingRanges = kept
      .filter(path => (rank.get(path) ?? 0) >= CLAIM_RANK.playback)
      .flatMap(path => rangeOf(path) ?? []);

    // Data a file owns alone: a piece shared only with a kept neighbor is the neighbor's to keep.
    const holdsData = (path: string) => {
      const complete = Boolean(rows.get(path)?.completedAt);
      const range = rangeOf(path);
      if (!range || !layout) return complete;
      for (let piece = range.first; piece <= range.last; piece++) {
        if (
          (complete || isPieceInBitfield(storage.downloadedPieces, piece)) &&
          !keptRanges.some(kept => kept.first <= piece && piece <= kept.last)
        )
          return true;
      }
      return false;
    };

    const reclaim: string[] = [];
    const pieces: PieceRange[] = [];
    for (const path of paths) {
      if (kept.includes(path) || !holdsData(path)) continue;
      const range = rangeOf(path);
      if (range && playingRanges.some(playing => overlaps(range, playing))) continue;
      reclaim.push(path);
      if (range) pieces.push(range);
    }
    return { kept, reclaim, pieces, rangeOf, rows };
  }

  /** Persist a reclaim: bitfield, per-file completion, accounting and the source's open state. */
  private async commitReclaim(
    storage: Storage,
    plan: Awaited<ReturnType<StorageService['planReclaim']>>,
    liveBitfield: Uint8Array
  ): Promise<void> {
    const layout = storage.encryptedLayout;
    const bitfield = clearPiecesInBitfield(liveBitfield, plan.pieces);
    const packBytes = layout?.files.reduce((total, file) => total + file.length, 0) ?? 0;
    const totalPieces =
      storage.totalPieces || (layout ? Math.ceil(packBytes / layout.pieceLength) : 0);
    const downloaded = totalPieces
      ? await this.calculateProgressFromBitfield(bitfield, totalPieces)
      : 0;

    // Kept neighbors that lost a boundary piece are no longer complete.
    const lostPieces = (path: string) => {
      const range = plan.rangeOf(path);
      return Boolean(
        range && plan.pieces.some(p => p.first <= range.last && range.first <= p.last)
      );
    };
    const neighbors = plan.kept.filter(
      path => plan.rows.get(path)?.completedAt && lostPieces(path)
    );
    await this.storageFiles.clearFilesComplete(storage.id, [...plan.reclaim, ...neighbors]);

    const stillComplete = (path: string) =>
      !neighbors.includes(path) &&
      (Boolean(plan.rows.get(path)?.completedAt) ||
        Boolean(layout && isFileCompleteInBitfield(layout, path, bitfield)));
    const reopen = plan.kept.some(
      path => layout?.files.some(file => file.path === path) && !stillComplete(path)
    );

    const keptFiles = layout?.files.filter(file => plan.kept.includes(file.path)) ?? [];
    const keptBytes = keptFiles.reduce((total, file) => total + file.length, 0);
    await this.storageRepository.update(storage.id, {
      downloadedPieces: bitfield,
      downloaded,
      logicalBytes: layout ? keptBytes : storage.logicalBytes,
      verifiedBytes: Math.min(storage.size, Math.round((downloaded / 10000) * storage.size)),
      reservedBytes: this.reservationAfterReclaim(storage, plan.kept),
      ...(reopen ? { videoCompletedAt: null, localOnly: false } : {}),
    });
    await this.reconcileAllocation(storage.sourceId);
  }

  /**
   * A reclaim failed after it started deleting: the files may be partly gone. Record the planned
   * pieces and files as missing rather than claim data that may not be there; a kept neighbor
   * that shared a piece with them refetches it.
   */
  private async markReclaimUncertain(
    storage: Storage,
    plan: Awaited<ReturnType<StorageService['planReclaim']>>
  ): Promise<void> {
    const current = (await this.storageRepository.findById(storage.id)) ?? storage;
    const bitfield = clearPiecesInBitfield(
      current.downloadedPieces ?? new Uint8Array(0),
      plan.pieces
    );
    const totalPieces = current.totalPieces || storage.totalPieces;
    const downloaded = totalPieces
      ? await this.calculateProgressFromBitfield(bitfield, totalPieces)
      : 0;
    const neighbors = plan.kept.filter(path => {
      const range = plan.rangeOf(path);
      return Boolean(
        range && plan.pieces.some(p => p.first <= range.last && range.first <= p.last)
      );
    });
    await this.storageFiles.clearFilesComplete(storage.id, [...plan.reclaim, ...neighbors]);
    await this.storageRepository.update(storage.id, {
      downloadedPieces: bitfield,
      downloaded,
      ...(neighbors.length ? { videoCompletedAt: null, localOnly: false } : {}),
    });
  }

  async getInventory(): Promise<StorageInventory> {
    const storages = await this.storageRepository.findAll();
    const claimed = new Map<number, Set<string>>();
    const kinds = new Map<number, Set<ClaimKind>>();
    for (const claim of await this.storageFiles.findLiveClaims()) {
      const paths = claimed.get(claim.storageId) ?? new Set<string>();
      paths.add(claim.path);
      claimed.set(claim.storageId, paths);
      const storageKinds = kinds.get(claim.storageId) ?? new Set<ClaimKind>();
      storageKinds.add(claim.kind);
      kinds.set(claim.storageId, storageKinds);
    }
    const items = storages.map(storage =>
      Object.assign(storage, {
        requestedFiles: [...(claimed.get(storage.id) ?? [])],
        claimKinds: [...(kinds.get(storage.id) ?? [])],
      })
    );

    let filesystem: StorageInventory['filesystem'] = null;
    try {
      const downloadPath = this.config.getOrThrow('DOWNLOAD_PATH');
      const [capacity, { dev }, host] = await Promise.all([
        getFilesystemCapacity(downloadPath),
        stat(downloadPath),
        readFile(BOOT_ID_PATH, 'utf8').then(
          id => id.trim() || null,
          () => null
        ),
      ]);
      filesystem = {
        totalBytes: Number(capacity.totalBytes),
        freeBytes: Number(capacity.freeBytes),
        device: dev,
        host,
      };
    } catch {
      filesystem = null;
    }

    return {
      items,
      physicalBytes: items.reduce((sum, storage) => sum + (storage.allocatedBytes ?? 0), 0),
      storageBudgetBytes: Number(this.maxStorageBytes),
      reservedBytes: Number(await this.storageRepository.getTotalReservedStorageUsage()),
      chargedBytes: Number(await this.storageRepository.getChargedStorageUsage()),
      filesystem,
    };
  }

  /**
   * Get total storage usage in bytes
   */
  async getTotalStorageUsage(): Promise<bigint> {
    return this.storageRepository.getTotalStorageUsage();
  }

  async getChargedStorageUsage(): Promise<bigint> {
    return this.storageRepository.getChargedStorageUsage();
  }

  getAllocationMode(): AllocationMode {
    return this.allocationMode;
  }

  async reconcileAllocation(sourceId: number): Promise<Storage | null> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (!storage) return null;
    const measured = await this.measureStorage(storage.location);
    if (!measured) return storage;
    await this.storageRepository.reconcileAllocation(storage.id, measured.total, measured.remux);
    return this.storageRepository.findBySourceId(sourceId);
  }

  /**
   * Drop a storage's reservation once its torrent is detached: a download nobody claims no longer
   * grows, so it is charged what it holds on disk instead of its full size. A new claim reserves
   * again before it downloads.
   */
  async releaseReservation(sourceId: number): Promise<void> {
    await this.withAdmission(async () => {
      const storage = await this.storageRepository.findBySourceId(sourceId);
      if (!storage || !storage.reservedBytes) return;
      if ((await this.storageFiles.findLiveClaims(storage.id)).length) return;
      const measured = await this.measureStorage(storage.location).catch(() => null);
      await this.storageRepository.releaseReservation(
        storage.id,
        measured?.total ?? storage.allocatedBytes ?? 0,
        measured?.remux ?? storage.remuxBytes ?? 0
      );
    });
  }

  /** The storages still holding a reservation, with their sources. */
  findReservedStorages(): Promise<Storage[]> {
    return this.storageRepository.findReserved();
  }

  async setPlaybackActive(sourceId: number, active: boolean): Promise<boolean> {
    const storage = await this.storageRepository.findBySourceId(sourceId);
    if (!storage) return false;
    return this.storageRepository.changeActiveStreams(storage.id, active ? 1 : -1);
  }

  /** Serialize a source's stream startup against cleanup and removal. */
  withSourceLock<T>(sourceId: number, operation: () => Promise<T>): Promise<T> {
    return serialize(this.sourceTails, sourceId, operation);
  }

  /**
   * Whether something holds a source's lock. Making room must skip such a source, never wait for
   * it: one that is starting may itself be waiting for the admission queue to reserve its room.
   */
  private isBusy(sourceId: number): boolean {
    return this.sourceTails.has(sourceId);
  }

  /**
   * Serialize counting a viewer's stream (`activeStreams`) against removing or reclaiming the
   * source's files, which refuse while it counts one. Never held while waiting on peers, unlike
   * the source lock (a torrent attach holds that until its metadata arrives), so a stream of
   * stored pieces starts without waiting for an attach. Removal and reclaim take it inside the
   * source lock; nothing takes the source lock inside it.
   */
  withAdmissionLock<T>(sourceId: number, operation: () => Promise<T>): Promise<T> {
    return serialize(this.admissionTails, sourceId, operation);
  }

  /** Increase a row's reservation; speculative requests keep the playback reserve free. */
  async reserveStorage(sourceId: number, bytes: number, speculative = false): Promise<void> {
    const reselects: Storage[] = [];
    try {
      await this.withAdmission(async () => {
        const storage = await this.storageRepository.findBySourceId(sourceId);
        if (!storage) throw new Error(`Storage not found for movie source ${sourceId}`);
        const requested = Math.max(0, Math.floor(bytes));
        const nextReservation = Math.max(storage.reservedBytes ?? 0, requested);
        const currentCharge = chargeOf(storage);
        const nextCharge = chargeOf({ ...storage, reservedBytes: nextReservation });
        const delta = nextCharge - currentCharge;
        if (delta > 0) {
          await this.cleanupWithinAdmission(
            true,
            delta,
            sourceId,
            speculative,
            speculative ? SPECULATIVE_EVICTION_RANK : RETAINED_EVICTION_RANK,
            reselects
          );
          await this.assertCapacity(delta, speculative);
        }
        await this.storageRepository.update(storage.id, {
          reservedBytes: nextReservation,
          lastInterestAt: new Date(),
        });
      });
    } finally {
      this.reselectAfterAdmission(reselects);
    }
  }

  /**
   * Reserve room for `bytes` more on top of everything a storage is committed to (what it holds,
   * and what its download may still write), for a TV remux written beside the source (in its
   * `remux` directory). Weaker storage is evicted first, as for a download's reservation: a remux
   * a viewer waits for may evict prefetched storage; any other keeps the playback reserve free and
   * evicts only speculative storage. Rejects when there is no room.
   *
   * The storage is measured first, so files left by an earlier remux that were deleted since are
   * no longer charged. The room is held apart (`remuxReservedBytes`), added to the download's
   * commitment, so a pack still downloading keeps its share and a later reservation adds to it.
   * The returned function measures the storage again and lets the room go: what the remuxes hold
   * is then charged as `remuxBytes`, beside the download's reservation (all the room it held, when
   * the storage cannot be measured).
   */
  async reserveAdditional(
    sourceId: number,
    bytes: number,
    retained: boolean
  ): Promise<() => Promise<void>> {
    const reselects: Storage[] = [];
    const room = Math.max(0, Math.floor(bytes));
    try {
      await this.withAdmission(async () => {
        const storage = await this.storageRepository.findBySourceId(sourceId);
        if (!storage) throw new Error(`Storage not found for movie source ${sourceId}`);
        const measured = await this.measureStorage(storage.location).catch(() => null);
        if (measured)
          await this.storageRepository.reconcileAllocation(
            storage.id,
            measured.total,
            measured.remux
          );
        if (room > 0) {
          await this.cleanupWithinAdmission(
            true,
            room,
            sourceId,
            !retained,
            retained ? RETAINED_EVICTION_RANK : SPECULATIVE_EVICTION_RANK,
            reselects
          );
          await this.assertCapacity(room, !retained);
        }
        await this.storageRepository.update(storage.id, { remuxReservedBytes: room });
      });
    } finally {
      this.reselectAfterAdmission(reselects);
    }
    return () =>
      this.withAdmission(async () => {
        const storage = await this.storageRepository.findBySourceId(sourceId);
        if (storage) await this.settleRemuxRoom(storage);
      });
  }

  /**
   * Let a storage's remux room go, charging what its remuxes hold instead: measured, or, when the
   * storage cannot be measured, all the room on top of what was last measured.
   */
  private async settleRemuxRoom(storage: Storage): Promise<void> {
    const measured = await this.measureStorage(storage.location).catch(() => null);
    const held = storage.remuxReservedBytes ?? 0;
    await this.storageRepository.update(storage.id, {
      allocatedBytes: measured?.total ?? (storage.allocatedBytes ?? 0) + held,
      remuxBytes: measured?.remux ?? (storage.remuxBytes ?? 0) + held,
      remuxReservedBytes: 0,
    });
  }

  /**
   * Let go of the room remuxes of a previous process held: their remuxes are queued again. What
   * they wrote before it ended is measured and charged until it is deleted. Called at startup,
   * before any remux runs or download is admitted.
   */
  async releaseRemuxReservations(): Promise<void> {
    for (const storage of await this.storageRepository.findWithRemuxReservations())
      await this.settleRemuxRoom(storage);
  }

  private async withAdmission<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.admissionTail.then(operation);
    this.admissionTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * For each item, whether streaming a file of `bytes` from the source could be admitted once
   * every evictable download is freed. Live playback (an open stream or a live playback claim)
   * stays, so its charge and disk space are not available, except for the sources asked about:
   * they are one title's alternatives, so playing one replaces the others (a failing source and
   * its backup must not crowd out the rest). Admission still decides when a stream starts. The
   * file is padded as its reservation would be, unless the source's stored layout is version 1
   * (never padded). A source already stored keeps its charge (admission does not evict it) but
   * for its reservation, which the request replaces; only what it holds of the item's own file
   * (`path`) counts as already allocated, on disk and against the threshold, since its directory
   * may hold other files (episodes, extras, remuxes).
   */
  async playbackFits(
    items: Array<{ sourceId: number; bytes: number; path?: string }>
  ): Promise<boolean[]> {
    if (!items.length) return [];
    const storages = await this.storageRepository.findAll();
    const candidates = new Set(items.map(item => item.sourceId));
    const pinned = new Set(await this.storageFiles.findPinnedStorageIds());
    for (const storage of storages) if (candidates.has(storage.sourceId)) pinned.delete(storage.id);
    let pinnedCharge = 0;
    let evictableAllocated = 0;
    for (const storage of storages) {
      if (pinned.has(storage.id)) pinnedCharge += chargeOf(storage);
      else evictableAllocated += storage.allocatedBytes ?? 0;
    }
    const budget = Number(this.maxStorageBytes) - pinnedCharge;
    let disk = Number.POSITIVE_INFINITY;
    try {
      const { freeBytes } = await getFilesystemCapacity(this.config.getOrThrow('DOWNLOAD_PATH'));
      disk = Number(freeBytes) + evictableAllocated - Number(FILESYSTEM_HEADROOM_BYTES);
    } catch {
      // Unknown free space: the threshold alone decides, as admission does
    }
    const pad = this.config.get('STORAGE_PAD_FILE_SIZES') !== false;
    const bySource = new Map(storages.map(storage => [storage.sourceId, storage]));
    return Promise.all(
      items.map(async ({ sourceId, bytes, path }) => {
        const own = bySource.get(sourceId);
        // Sized as the source stores it: version 1 stores never pad; without a stored layout
        // version the store will be a padded one, as the download sizes it
        const padded = pad && (own?.encryptedLayout?.encryptionVersion ?? 2) !== 1;
        const needed = padded && bytes > 0 ? paddedLength(bytes) : bytes;
        const ownPinned = !!own && pinned.has(own.id);
        const ownAllocated = own?.allocatedBytes ?? 0;
        // Admission never evicts the source it admits for: its charge stays, except for its
        // reservation, which this request replaces (charged without one, it is what it holds)
        const budgetRoom = budget + (own && ownPinned ? chargeOf(own) : 0);
        const retained = own ? chargeOf({ ...own, reservedBytes: 0 }) : 0;
        const diskRoom = disk - (own && !ownPinned ? ownAllocated : 0);
        // Only what the source holds of this very file is already allocated for it
        const held =
          own && path ? Math.min(needed, await this.fileHeldBytes(own, path, needed)) : 0;
        // Headroom guards new allocation only: a source that already holds its file needs no disk
        const additional = needed - held;
        // What it holds of the file is in its retained charge already: only the rest is added
        return retained + additional <= budgetRoom && (additional <= 0 || additional <= diskRoom);
      })
    );
  }

  /**
   * What a storage holds on disk of one file: all of it (`stored`, its size as stored) once the
   * file is complete, else the bytes of its verified pieces that fall within the file. Never more
   * than the storage's measured source data, so files it no longer holds are not credited.
   */
  private async fileHeldBytes(storage: Storage, path: string, stored: number): Promise<number> {
    const row = (await this.storageFiles.findFiles(storage.id)).find(file => file.path === path);
    const file = storage.encryptedLayout?.files.find(entry => entry.path === path) ?? row;
    if (!file) return 0;
    const onDisk = Math.max(0, (storage.allocatedBytes ?? 0) - (storage.remuxBytes ?? 0));
    if (row?.completedAt) return Math.min(stored, onDisk);
    const pieceLength = storage.encryptedLayout?.pieceLength || storage.pieceLength;
    const range = pieceRangeOf(pieceLength, file.offset, file.length);
    if (!range) return 0;
    const end = file.offset + file.length;
    let verified = 0;
    for (let piece = range.first; piece <= range.last; piece++) {
      if (!isPieceInBitfield(storage.downloadedPieces, piece)) continue;
      const start = piece * pieceLength;
      verified += Math.min(end, start + pieceLength) - Math.max(file.offset, start);
    }
    return Math.min(verified, onDisk);
  }

  private async assertCapacity(bytes: number, preservePlaybackReserve = false): Promise<void> {
    const charged = await this.storageRepository.getChargedStorageUsage();
    const reserve = preservePlaybackReserve ? this.playbackReserveBytes : 0n;
    if (charged + BigInt(bytes) + reserve > this.maxStorageBytes) {
      throw new Error('Insufficient storage capacity');
    }

    try {
      const downloadPath = this.config.getOrThrow('DOWNLOAD_PATH');
      const { freeBytes } = await getFilesystemCapacity(downloadPath);
      const filesystemReserve = FILESYSTEM_HEADROOM_BYTES + reserve;
      if (freeBytes < BigInt(bytes) + filesystemReserve) {
        throw new Error('Insufficient filesystem capacity');
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Insufficient')) throw error;
      // A failed probe is conservative: application threshold still applies,
      // and the backing store will be reconciled after it is opened.
    }
  }

  private async probeAllocationMode(): Promise<void> {
    let probePath: string | undefined;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const downloadPath = this.config.getOrThrow('DOWNLOAD_PATH');
      await mkdir(downloadPath, { recursive: true });
      probePath = `${downloadPath}/${ALLOCATION_PROBE_PREFIX}${randomUUID()}`;
      const logicalSize = 64 * 1024 * 1024;
      handle = await open(probePath, 'w+');
      await handle.truncate(logicalSize);
      const block = Buffer.alloc(4096);
      await handle.write(block, 0, block.length, 0);
      await handle.write(block, 0, block.length, logicalSize - block.length);
      const measured = await stat(probePath);
      const allocated = measured.blocks > 0 ? measured.blocks * 512 : measured.size;
      this.allocationMode = allocated < logicalSize / 2 ? 'sparse' : 'full';
    } catch {
      this.allocationMode = 'unknown';
    } finally {
      await handle?.close().catch(() => undefined);
      if (probePath) await unlink(probePath).catch(() => undefined);
    }
  }

  /** What a storage holds on disk, and its remuxes' share of it; null when it cannot be told. */
  private async measureStorage(location: string): Promise<{ total: number; remux: number } | null> {
    const total = await this.measureAllocatedBytes(location);
    if (total === null) return null;
    const remux = await this.measureAllocatedBytes(join(location, REMUX_DIRECTORY));
    return remux === null ? null : { total, remux: Math.min(remux, total) };
  }

  private async measureAllocatedBytes(location: string): Promise<number | null> {
    const visit = async (path: string, isRoot: boolean): Promise<number | null> => {
      let entry;
      try {
        entry = await stat(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        if (isRoot) throw error;
        return null;
      }
      if (!entry.isDirectory()) {
        return entry.blocks > 0 ? entry.blocks * 512 : entry.size;
      }
      const children = await readdir(path);
      const sizes = await Promise.all(children.map(child => visit(`${path}/${child}`, false)));
      if (sizes.some(size => size === null)) return null;
      return (sizes as number[]).reduce((sum, value) => sum + value, 0);
    };
    return visit(location, true);
  }

  /**
   * Find storage records that haven't been accessed recently
   * Useful for cleanup operations
   */
  async findStaleStorage(daysSinceLastAccess: number, limit?: number): Promise<Storage[]> {
    return this.storageRepository.findOldUnaccessed(daysSinceLastAccess, limit);
  }

  /**
   * Get storage records with completed downloads (100% progress)
   */
  async getCompletedDownloads(): Promise<Storage[]> {
    return this.storageRepository.findByDownloadedRange(10000, 10000);
  }

  /**
   * Get storage records currently downloading (0% < progress < 100%)
   */
  async getActiveDownloads(): Promise<Storage[]> {
    return this.storageRepository.findByDownloadedRange(1, 9999);
  }

  /**
   * Validate bitfield data integrity
   */
  async validateBitfield(bitfield: Uint8Array, expectedPieces: number): Promise<boolean> {
    const expectedBytes = Math.ceil(expectedPieces / 8);
    return bitfield.length === expectedBytes;
  }

  /**
   * Calculate actual download percentage from bitfield
   */
  async calculateProgressFromBitfield(bitfield: Uint8Array, totalPieces: number): Promise<number> {
    if (!Number.isInteger(totalPieces) || totalPieces <= 0) return 0;

    let downloadedPieces = 0;

    for (let byteIndex = 0; byteIndex < bitfield.length; byteIndex++) {
      const byte = bitfield[byteIndex];
      for (let bitIndex = 0; bitIndex < 8; bitIndex++) {
        const pieceIndex = byteIndex * 8 + bitIndex;
        if (pieceIndex >= totalPieces) break;

        if ((byte & (1 << (7 - bitIndex))) !== 0) {
          downloadedPieces++;
        }
      }
    }

    return Math.round((downloadedPieces / totalPieces) * 10000);
  }

  /**
   * Checks storage pressure and deletes old storage records if needed.
   * Emits 'delete' event for each removed storage record.
   * @param canCleanEverything - If false, avoids deleting the last storage record
   */
  async cleanup(canCleanEverything = false): Promise<void> {
    const reselects: Storage[] = [];
    try {
      await this.withAdmission(() =>
        this.cleanupWithinAdmission(canCleanEverything, 0, undefined, false, 0, reselects)
      );
    } finally {
      this.reselectAfterAdmission(reselects);
    }
  }

  /**
   * Free storage, least protected first, until the request fits: file by file where a storage also
   * holds stronger claims, whole storage once nothing stronger is left. `maxClaimRank` bounds
   * which files may go: 0 only unclaimed files, higher ranks also files whose strongest live
   * claim is that weak (see CLAIM_RANK). Live playback claims and active streams are never evicted.
   */
  private async cleanupWithinAdmission(
    canCleanEverything: boolean,
    additionalBytes: number,
    excludeSourceId: number | undefined,
    preservePlaybackReserve: boolean,
    maxClaimRank: number,
    reselects: Storage[]
  ): Promise<void> {
    let currentUsage = await this.storageRepository.getChargedStorageUsage();
    const requested = BigInt(additionalBytes);
    const reserve = preservePlaybackReserve ? this.playbackReserveBytes : 0n;
    if (currentUsage + requested + reserve <= this.maxStorageBytes) {
      return; // No cleanup needed
    }
    // Reject impossible admissions before evicting anything. Periodic cleanup has no target.
    if (excludeSourceId !== undefined) {
      const excluded = await this.storageRepository.getExcludedCharge(excludeSourceId);
      if (excluded + requested + reserve > this.maxStorageBytes)
        throw new Error('Insufficient storage capacity');
      const missing = currentUsage + requested + reserve - this.maxStorageBytes;
      if (!(await this.canReclaim(missing, excludeSourceId, maxClaimRank)))
        throw new Error('Insufficient storage capacity');
    }

    logger.warn(
      'StorageService',
      `Storage pressure detected: ${humanReadableBytes(currentUsage)} used`
    );

    // Safety limit to prevent infinite loops. Every storage may have to go: stopping short of the
    // request would have evicted the others for nothing.
    const maxCleanupAttempts = Math.max(100, await this.storageRepository.getStorageCount());
    let cleanupAttempts = 0;
    let totalCleanedUp = 0n;

    while (
      currentUsage + requested + reserve > this.maxStorageBytes &&
      cleanupAttempts < maxCleanupAttempts
    ) {
      let outcome: StorageReclaimResult | null = null;
      for (const candidateId of await this.storageFiles.findIdleStorageIds(excludeSourceId)) {
        const candidate = await this.storageRepository.findById(candidateId);
        if (!candidate) continue;
        // During periodic cleanup, avoid deleting the last storage record
        const allowRemoval =
          canCleanEverything || (await this.storageRepository.getStorageCount()) > 1;
        // Checked in the same step as its lock is taken
        if (this.isBusy(candidate.sourceId)) continue;
        const { result, reselect } = await this.reclaimFilesDeferred(
          candidate.sourceId,
          maxClaimRank,
          allowRemoval
        );
        if (reselect) reselects.push(reselect);
        if (['nothing', 'not_found', 'active_playback'].includes(result.status)) continue;
        outcome = result;
        break;
      }
      if (!outcome) {
        logger.warn('StorageService', 'No reclaimable storage found');
        break;
      }
      if (outcome.status === 'kept_last') {
        logger.info(
          'StorageService',
          'Stopping periodic cleanup to avoid deleting the last storage record'
        );
        break;
      }
      if (outcome.status === 'cleanup_failed') {
        logger.warn('StorageService', 'Failed to free the least protected storage');
        // If we can't free this record, we can't continue since it's the most stale
        break;
      }
      if (outcome.status === 'removed' || outcome.status === 'reclaimed') {
        totalCleanedUp += BigInt(outcome.bytes);
        logger.info(
          'StorageService',
          `${outcome.status === 'removed' ? 'Removed' : 'Reclaimed files of'} storage (${humanReadableBytes(outcome.bytes)})`
        );
        // Recalculate current usage to get accurate state
        currentUsage = await this.storageRepository.getChargedStorageUsage();
      }

      cleanupAttempts++;
    }

    if (cleanupAttempts >= maxCleanupAttempts) {
      logger.error(
        'StorageService',
        `Storage cleanup stopped after ${maxCleanupAttempts} attempts. Current usage: ${humanReadableBytes(currentUsage)}`
      );
    } else if (currentUsage + requested + reserve <= this.maxStorageBytes) {
      logger.info(
        'StorageService',
        `Storage cleanup completed successfully. Cleaned up ${humanReadableBytes(totalCleanedUp)}, current usage: ${humanReadableBytes(currentUsage)}`
      );
    } else {
      logger.warn(
        'StorageService',
        `Storage cleanup completed but usage still exceeds threshold. Cleaned up ${humanReadableBytes(totalCleanedUp)}, current usage: ${humanReadableBytes(currentUsage)}`
      );
    }
  }
}

export type AllocationMode = 'full' | 'sparse' | 'unknown';

/** Run `operation` after every earlier one queued on `key` in `tails`. */
async function serialize<T>(
  tails: Map<number, Promise<void>>,
  key: number,
  operation: () => Promise<T>
): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => (release = resolve));
  tails.set(key, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (tails.get(key) === current) tails.delete(key);
  }
}
