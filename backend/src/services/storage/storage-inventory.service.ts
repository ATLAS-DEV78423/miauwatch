import type { StorageInventory } from '@miauwatch/service-contracts';
import { readFile, stat } from 'fs/promises';
import path from 'path';

import type { Database } from '@database/database';
import { BACKUP_FILE_PATTERN, deleteBackups } from '@database/schema-upgrade';
import type { ContentSource } from '@entities/content-source.entity';
import type { Episode } from '@entities/episode.entity';
import type {
  StorageDatabaseSpace,
  StorageDatabaseView,
  StorageInventoryResponse,
  StorageItemView,
  StorageMediaKind,
} from '@mytypes/storage.types';
import type { ContentSourceRepository } from '@repositories/content-source.repository';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import { isVideoFile } from '@services/source/video-files';
import { matchingFilesBytes, sqliteFileBytes } from '@utils/sqlite-size.util';

export type StorageRemovalStatus = Awaited<
  ReturnType<MediaLoadClientService['removeStorageWithResult']>
>['status'];

export interface StorageInventoryServiceOptions {
  contentSources: Pick<ContentSourceRepository, 'findWithMedia'>;
  mediaLoadClient: Pick<MediaLoadClientService, 'getInventory' | 'removeStorageWithResult'>;
  /** The server's data folder, holding its database and backups; unmeasured when absent. */
  dataDir?: string;
  /** The server database, for its table-by-table breakdown. */
  database?: Pick<Database, 'describeSpace'>;
  /** Where the running kernel's boot id is read, to tell whether media-load shares this host. */
  bootIdPath?: string;
}

const pad = (value: number) => String(value).padStart(2, '0');

/** Which episodes a source holds, in a few words. */
function describeEpisodes(episodes: Episode[]): string {
  if (episodes.length === 1) {
    const [episode] = episodes as [Episode];
    const code = `S${pad(episode.season.seasonNumber)}E${pad(episode.episodeNumber)}`;
    return episode.name ? `${code} · ${episode.name}` : code;
  }
  const seasons = new Set(episodes.map(episode => episode.season.seasonNumber));
  return seasons.size === 1
    ? `Season ${[...seasons][0]} · ${episodes.length} episodes`
    : `${seasons.size} seasons · ${episodes.length} episodes`;
}

/** What a source holds, from the catalog: a movie first, else a show's episodes. */
function describeMedia(
  source: ContentSource | undefined,
  sourceId: number
): Pick<StorageItemView, 'image' | 'kind' | 'subtitle' | 'title'> {
  const movie = source?.movies?.[0]?.movie;
  if (movie)
    return {
      kind: 'movie',
      title: movie.title,
      subtitle: movie.releaseDate?.slice(0, 4) || null,
      image: movie.backdrop || movie.poster || null,
    };
  const episodes = (source?.episodes ?? [])
    .map(link => link.episode)
    .filter(episode => episode?.season?.tvShow)
    .sort(
      (a, b) => a.season.seasonNumber - b.season.seasonNumber || a.episodeNumber - b.episodeNumber
    );
  const show = episodes[0]?.season.tvShow;
  if (show) {
    // A show numbered by AniList entry is an anime (the catalog's season layout)
    const kind: StorageMediaKind = show.seasonLayoutVersion ? 'anime' : 'episode';
    return {
      kind,
      title: show.name,
      subtitle: describeEpisodes(episodes),
      image: show.backdrop || episodes[0]!.stillPath || show.poster || null,
    };
  }
  return { kind: 'unknown', title: `Download ${sourceId}`, subtitle: null, image: null };
}

/**
 * What media-load keeps on disk, joined with the catalog titles of the sources, for the admin
 * storage screen. Only display data leaves here: never hashes or magnet links.
 */
export class StorageInventoryService {
  private readonly contentSources: StorageInventoryServiceOptions['contentSources'];
  private readonly mediaLoadClient: StorageInventoryServiceOptions['mediaLoadClient'];
  private readonly dataDir: string | undefined;
  private readonly database: StorageInventoryServiceOptions['database'];
  private readonly bootIdPath: string;

  constructor({
    contentSources,
    mediaLoadClient,
    dataDir,
    database,
    bootIdPath = '/proc/sys/kernel/random/boot_id',
  }: StorageInventoryServiceOptions) {
    this.bootIdPath = bootIdPath;
    this.contentSources = contentSources;
    this.mediaLoadClient = mediaLoadClient;
    this.dataDir = dataDir;
    this.database = database;
  }

  /** The server database table by table; null when the service has no database. */
  async describeDatabase(): Promise<StorageDatabaseSpace | null> {
    return this.database ? this.database.describeSpace() : null;
  }

  /**
   * The server's database and its backups, then media-load's when it reports it, each marked
   * with whether it shares the downloads' disk (by device id; assumed when either is unknown).
   * Device ids only compare on one host: the server's are not on the downloads' disk when
   * media-load runs on another host (by boot id).
   */
  private async databases(inventory: StorageInventory) {
    const downloads = inventory.filesystem?.device;
    const onDownloadsDisk = (device: number | null | undefined) =>
      downloads === undefined || device === null || device === undefined || device === downloads;
    const databases: StorageDatabaseView[] = [];
    if (this.dataDir) {
      const [server, backups, device, host] = await Promise.all([
        sqliteFileBytes(path.join(this.dataDir, 'database.sqlite')),
        matchingFilesBytes(path.join(this.dataDir, 'backups'), BACKUP_FILE_PATTERN),
        stat(this.dataDir).then(
          found => found.dev,
          () => null
        ),
        readFile(this.bootIdPath, 'utf8').then(
          id => id.trim() || null,
          () => null
        ),
      ]);
      const remoteHost = inventory.filesystem?.host;
      const otherHost = Boolean(host && remoteHost && host !== remoteHost);
      const shared = !otherHost && onDownloadsDisk(device);
      if (server !== null)
        databases.push({ kind: 'server', bytes: server, files: 1, onDownloadsDisk: shared });
      if (backups.files > 0)
        databases.push({ kind: 'backups', ...backups, onDownloadsDisk: shared });
    }
    // Older media-load versions don't report it
    if (typeof inventory.databaseBytes === 'number')
      databases.push({
        kind: 'media-load',
        bytes: inventory.databaseBytes,
        files: 1,
        onDownloadsDisk: onDownloadsDisk(inventory.databaseDevice),
      });
    return databases;
  }

  async getInventory(): Promise<StorageInventoryResponse> {
    const inventory = await this.mediaLoadClient.getInventory();
    const databases = await this.databases(inventory);
    const sources = new Map(
      (await this.contentSources.findWithMedia(inventory.items.map(item => item.sourceId))).map(
        source => [source.id, source]
      )
    );
    const items = inventory.items.map((storage): StorageItemView => {
      const source = sources.get(storage.sourceId);
      return {
        sourceId: storage.sourceId,
        ...describeMedia(source, storage.sourceId),
        fileName: storage.requestedFiles.find(isVideoFile)?.split('/').pop() ?? null,
        quality: source?.quality ?? null,
        physicalBytes: storage.allocatedBytes,
        remuxBytes: storage.remuxBytes ?? 0,
        reservedBytes: storage.reservedBytes,
        progressPercent: storage.downloaded / 100,
        videoComplete: storage.videoComplete,
        activity: storage.activity,
        torrentLoaded: storage.torrentLoaded,
        activeStreams: storage.activeStreams,
        seedEndsAt: storage.seedEndsAt,
        transfer:
          storage.torrentLoaded && storage.transfer
            ? {
                downloadSpeed: storage.transfer.downloadSpeed,
                httpDownloadSpeed: storage.transfer.httpDownloadSpeed ?? 0,
                uploadSpeed: storage.transfer.uploadSpeed,
                seeders: storage.transfer.seeders ?? null,
                leechers: storage.transfer.leechers ?? null,
              }
            : null,
      };
    });
    return {
      summary: {
        physicalBytes: inventory.physicalBytes,
        storageBudgetBytes: inventory.storageBudgetBytes,
        reservedBytes: inventory.reservedBytes,
        chargedBytes: inventory.chargedBytes,
        filesystem: inventory.filesystem,
        databases,
      },
      // Largest charge first (the service's order), then by title.
      items: items.sort(
        (a, b) =>
          (b.physicalBytes ?? 0) - (a.physicalBytes ?? 0) ||
          b.reservedBytes - a.reservedBytes ||
          a.title.localeCompare(b.title)
      ),
    };
  }

  /** Delete the server database's backups; none without a data folder. */
  async removeBackups(): Promise<{ files: number; bytes: number }> {
    return this.dataDir ? deleteBackups(this.dataDir) : { files: 0, bytes: 0 };
  }

  async remove(sourceId: number): Promise<StorageRemovalStatus> {
    return (await this.mediaLoadClient.removeStorageWithResult(sourceId)).status;
  }
}
