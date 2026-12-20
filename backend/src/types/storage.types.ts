export type StorageActivity = 'active' | 'available_offline' | 'inactive' | 'local_only';

/**
 * What a download holds: a movie, a show's episodes, an anime's (a show numbered by AniList), or
 * `unknown` when its source no longer belongs to anything in the catalog.
 */
export type StorageMediaKind = 'anime' | 'episode' | 'movie' | 'unknown';

export interface StorageItemView {
  sourceId: number;
  kind: StorageMediaKind;
  /** The movie's title or the show's name. */
  title: string;
  /** The movie's year, or which episodes: "S01E02 · Pilot", "Season 1 · 8 episodes". */
  subtitle: string | null;
  /** Landscape artwork as the catalog gives it (a path or URL), else a poster; null if none. */
  image: string | null;
  fileName: string | null;
  quality: string | null;
  /** On disk, its TV remuxes included. */
  physicalBytes: number | null;
  /** Of `physicalBytes`, what its TV remuxes hold. */
  remuxBytes: number;
  reservedBytes: number;
  progressPercent: number;
  videoComplete: boolean;
  activity: StorageActivity;
  torrentLoaded: boolean;
  activeStreams: number;
  seedEndsAt: string | null;
  /**
   * The last 5 seconds' transfer while its torrent is loaded: bytes per second (`httpDownload`
   * is the part from HTTP web seeds) and connected peers; null when not loaded.
   */
  transfer: StorageTransferView | null;
}

export interface StorageTransferView {
  downloadSpeed: number;
  httpDownloadSpeed: number;
  uploadSpeed: number;
  /** Connected peers with every piece, and the others; null from a media-load before 1.5. */
  seeders: number | null;
  leechers: number | null;
}

/**
 * A database Miauwatch keeps: the server's own (`server`), the copies the server takes before
 * schema changes (`backups`), and media-load's (`media-load`).
 */
export type StorageDatabaseKind = 'backups' | 'media-load' | 'server';

export interface StorageDatabaseView {
  kind: StorageDatabaseKind;
  /** On disk, write-ahead log included. */
  bytes: number;
  /** How many files: more than one only for backups. */
  files: number;
  /** On the downloads' disk, the one `summary.filesystem` measures; true when it can't tell. */
  onDownloadsDisk: boolean;
}

/** One table of the server database: its rows and the space it and its indexes take. */
export interface StorageDatabaseTable {
  name: string;
  rows: number;
  /** The table's own pages. */
  bytes: number;
  /** Of `bytes`, what its pages hold no data in. */
  unusedBytes: number;
  indexBytes: number;
  /** Largest first. */
  indexes: Array<{ name: string; bytes: number }>;
}

/** Where the server database's space goes. */
export interface StorageDatabaseSpace {
  /** The database file, without its write-ahead log. */
  fileBytes: number;
  /** Pages left free by deletes, which new data reuses before the file grows. */
  freeBytes: number;
  /** Largest first, indexes included. */
  tables: StorageDatabaseTable[];
}

export interface StorageInventoryResponse {
  summary: {
    physicalBytes: number | null;
    storageBudgetBytes: number;
    reservedBytes: number;
    chargedBytes: number;
    filesystem: { totalBytes: number; freeBytes: number; device?: number } | null;
    /** The databases that could be measured; they may sit on another disk than the downloads. */
    databases: StorageDatabaseView[];
  };
  items: StorageItemView[];
}
