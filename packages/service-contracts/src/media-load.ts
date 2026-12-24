import { bytes, call, contract, event } from '@miauwatch/contract';

import type { HttpLink } from './sources.js';

/** Swarm size reported by trackers; each value is the highest any tracker gave. */
export interface SwarmCounts {
  /** Seeders */
  complete: number;
  /** Leechers */
  incomplete: number;
  /**
   * When no tracker reported anyone: the distinct peers a DHT lookup found, seeders and leechers
   * alike (the DHT doesn't tell them apart). Absent when not looked up. Since 1.6.
   */
  dhtPeers?: number;
}

/** `vpn_required`: the service's VPN check is on and its connection is not protected. */
export type SwarmStatsError =
  | 'invalid_hash'
  | 'scrape_timeout'
  | 'scrape_unavailable'
  | 'vpn_required';

/**
 * Engine failures, as the backend's `ErrorWithStatus` codes. `unknown_source` means the service
 * has no descriptor for the source (the host sends it with `putSource` and retries).
 */
export type MediaLoadError =
  | 'add_error'
  | 'add_torrent_timeout'
  | 'added_but_no_file'
  | 'greedy_download_failed'
  | 'invalid_torrent_metadata'
  | 'local_media_incomplete'
  | 'local_media_unavailable'
  | 'source_file_unavailable'
  | 'timeout'
  | 'torrent_closed'
  | 'torrent_not_ready'
  | 'unknown_source'
  | 'vpn_required'
  /** An http source has no link, or its host refused it (401, 403, 410): send a fresh one. */
  | 'source_link_expired'
  /** An http source's host now serves a file of another size: it is another file. */
  | 'source_changed';

/** What the engine needs to fetch a source. Encrypted at rest by the service. */
export interface SourceDescriptor {
  id: number;
  /** A torrent's info hash; an http source's key (see `SourceCandidate.hash`). */
  hash: string;
  /** Empty for an http source. */
  magnetLink: string;
  /** Total bytes the provider reported; 0 when unknown. */
  size: number;
  /** The `.torrent` file, base64, when the backend has it. */
  file?: string;
  /** How the source is fetched (since 1.4); absent means a torrent. */
  transport?: 'torrent' | 'http';
  /** Http sources: the name of the single file the source is. */
  filename?: string;
}

/** How a target file was chosen inside its source. */
export type PlaybackMatchKind = 'combined' | 'movie' | 'single';

/** One file inside a source, as the backend's `PlaybackTarget` with the source by id. */
export interface TargetRef {
  sourceId: number;
  filePath: string;
  matchKind: PlaybackMatchKind;
  /** Runtime of the file when known (probed); sizes the stream's readahead. */
  durationSeconds?: number;
}

/** Why a file of a stored source is wanted. */
export type ClaimKind = 'playback' | 'prefetch' | 'warmup' | 'watched' | 'watchlist';

/** One owner's request for a file. */
export interface ClaimRequest {
  kind: ClaimKind;
  ownerKey: string;
  /** Start of the wanted range in bytes; defaults to the file start. */
  rangeStart?: number;
  /** End of the wanted range in bytes; omitted wants the whole file. */
  rangeEnd?: number;
  /** Lifetime override; defaults to the kind's lifetime, null never expires. */
  ttlMs?: number | null;
}

/** A source's file table and how its encrypted files are named. */
export interface EncryptedStorageLayout {
  storeName: string;
  filenameSalt: string;
  pieceLength: number;
  files: Array<{ path: string; length: number; offset: number }>;
  /** How the stored chunks are encrypted; absent means 1, the scheme before versions existed. */
  encryptionVersion?: 1 | 2;
  /**
   * Version 2: the random value the content key is derived from (`filenameSalt` is random too).
   * Without both, the files cannot be read: they exist only here.
   */
  contentSalt?: string;
}

/** A source's state as its viewers experience it, for judging the swarm. */
export interface PlaybackHealth {
  /** Five-second connected peer counts and rates for players requesting live details. */
  transfer?: Pick<
    TransferState,
    'downloadSpeed' | 'uploadSpeed' | 'peers' | 'seeders' | 'leechers'
  >;
  streaming: boolean;
  local: boolean;
  hasMetadata: boolean;
  peers: number;
  downloadSpeed: number;
  blockedSince: number | null;
  lastDeliveryAt: number | null;
  fileLength: number | null;
  /** Where in the file (0–1) viewers last read past the header and index, if they have. */
  readFraction: number | null;
  /**
   * False while the engine is fenced off the network (its VPN is down): every source starves
   * then, so the stall says nothing about this one. Absent from older engines: protected.
   */
  networkProtected?: boolean;
  /**
   * Its download is held back for whoever is watching, so its speed says nothing about it. Since
   * 1.7.
   */
  paused?: boolean;
  /** Bytes its torrent or direct link has so far, unfinished pieces included. */
  downloadedBytes?: number;
}

export interface WarmupResult {
  sourceId: number;
  filePath: string;
  targetBytes: number;
  firstPiece: number;
  lastPiece: number;
}

export interface WarmupRangeProgress {
  verifiedBytes: number;
  targetBytes: number;
  progress: number;
  isComplete: boolean;
}

/** Download state of one stored source. */
export interface StorageState {
  sourceId: number;
  verifiedBytes: number;
  allocatedBytes: number;
  /** Progress in hundredths of a percent (10000 = complete). */
  downloaded: number;
  videoComplete: boolean;
  localOnly: boolean;
}

/** Transfer of one stored source: the last 5-second averages and the lifetime totals. */
export interface TransferState {
  /** Bytes per second received, averaged over the last 5 seconds (0 when not loaded). */
  downloadSpeed: number;
  /** Bytes per second sent, averaged over the last 5 seconds (0 when not loaded). */
  uploadSpeed: number;
  /** Connected peers, averaged over the last 5 seconds (0 when not loaded). */
  peers: number;
  /** Bytes received from peers over the source's lifetime (wasted and duplicate included). */
  totalDownloaded: number;
  /** Bytes sent to peers over the source's lifetime. */
  totalUploaded: number;
  /** Of `downloadSpeed`, what came from HTTP web seeds. Since 1.5. */
  httpDownloadSpeed?: number;
  /** Connected peers that have every piece, and the others (web seeds aside). Since 1.5. */
  seeders?: number;
  leechers?: number;
}

/** One 5-second transfer sample of a source. Samples where nothing moved and no peer was connected are not stored. */
export interface TransferSample {
  /** End of the 5-second window, epoch milliseconds. */
  at: number;
  downloadSpeed: number;
  uploadSpeed: number;
  peers: number;
  /** Since 1.5 (0 in older samples): see `TransferState`. */
  httpDownloadSpeed?: number;
  seeders?: number;
  leechers?: number;
}

/**
 * Every source's transfer over 5 minutes, as average bytes per second (since 1.5): downloads
 * split by where they came from (peers or HTTP web seeds); uploads only go to peers.
 */
export interface TransferBucket {
  /** The bucket's start, epoch milliseconds. */
  at: number;
  torrentDownloadSpeed: number;
  httpDownloadSpeed: number;
  uploadSpeed: number;
}

/** The VPN connection's state in one hour (since 1.5): minutes protected and unprotected. */
export interface VpnHour {
  /** The hour's start, epoch milliseconds. */
  at: number;
  protectedMinutes: number;
  unprotectedMinutes: number;
}

/**
 * Which pieces of a source are verified. Either `added` (pieces verified since the previous
 * update, when that is the smaller message) or `bitfield` (the whole bitfield, base64, most
 * significant bit first, as BitTorrent's). A whole bitfield also follows pieces being lost
 * (reclaims) and the storage being removed (`totalPieces` 0, empty bitfield).
 */
export interface PiecesUpdate {
  sourceId: number;
  totalPieces: number;
  added?: number[];
  bitfield?: string;
}

export interface StorageBitfield {
  sourceId: number;
  totalPieces: number;
  /** Base64, most significant bit first. */
  bitfield: string;
}

export type StorageActivity = 'active' | 'available_offline' | 'inactive' | 'local_only';

export interface StorageItem {
  sourceId: number;
  requestedFiles: string[];
  allocatedBytes: number;
  reservedBytes: number;
  downloaded: number;
  activeStreams: number;
  activity: StorageActivity;
  videoComplete: boolean;
  torrentLoaded: boolean;
  seedEndsAt: string | null;
  /** Since 1.1. */
  transfer?: TransferState;
  /** Of `allocatedBytes`, what the storage's TV remuxes hold. Since 1.2. */
  remuxBytes?: number;
  /**
   * When the storage was last used, as an ISO date: the latest stream starting or ending, read
   * or write; null if never. Since 1.4.
   */
  lastActiveAt?: string | null;
  /** The kinds of the storage's live claims, each once. Since 1.4. */
  claimKinds?: ClaimKind[];
}

export interface StorageInventory {
  items: StorageItem[];
  physicalBytes: number | null;
  storageBudgetBytes: number;
  reservedBytes: number;
  chargedBytes: number;
  /**
   * The disk holding the downloads; `device` (since 1.4) is its id (`st_dev`), and `host` (since
   * 1.4) the running kernel's boot id, null if unknown: device ids only compare on one host.
   */
  filesystem: {
    totalBytes: number;
    freeBytes: number;
    device?: number;
    host?: string | null;
  } | null;
  /** Media-load's own database on disk (with its write-ahead log); null if unmeasured. Since 1.3. */
  databaseBytes?: number | null;
  /** The id (`st_dev`) of the disk holding media-load's database; null if unknown. Since 1.4. */
  databaseDevice?: number | null;
}

/**
 * `claimed`: the removal named the claim kinds it may ignore (`allowClaims`) and the storage has
 * another live claim, or named a time (`unclaimedSince`) and the storage was created or claimed
 * after it. `recently_used`: the removal named a time (`unusedSince`) and the storage was used
 * after it. Both since 1.4.
 */
export type StorageRemovalResult =
  | {
      status: 'active_playback' | 'claimed' | 'recently_used' | 'cleanup_failed' | 'not_found';
    }
  | { status: 'removed'; bytes: number };

/**
 * Owner keys of the warmup claims a better picture is fetched with while its viewer plays another
 * source start with this. Such a source may download beside a stream that is still incomplete, as
 * long as that stream has its read-ahead (since 1.7).
 */
export const UPGRADE_CLAIM_PREFIX = 'better-video:';

const RACE_CLAIM_PREFIX = 'race:';

/**
 * The owner key of the warmup claims a race of `size` sources is run with. Each racing source is
 * held to the same speed, its equal share of the download limit, until the claim is released.
 */
export const raceClaimKey = (size: number, id: string): string =>
  `${RACE_CLAIM_PREFIX}${size}:${id}`;

/** How many sources race with this owner key; null when it is not a race's. */
export function raceSizeOf(ownerKey: string): number | null {
  if (!ownerKey.startsWith(RACE_CLAIM_PREFIX)) return null;
  const size = Number.parseInt(ownerKey.slice(RACE_CLAIM_PREFIX.length), 10);
  return size >= 1 ? size : null;
}

/**
 * Whether playback from `startSeconds` can run to `endSeconds` on verified bytes alone, by the
 * container's own index (Matroska cues, MP4 sample tables, HLS segments).
 */
export interface TimeCoverage {
  /**
   * How far verified bytes reach without a hole, in seconds, counted from the keyframe before
   * `startSeconds`; null when the file has no usable index, or it isn't downloaded yet.
   */
  verifiedThroughSeconds: number | null;
  /** The whole interval, with its keyframe, audio and the container's index, is verified. */
  covered: boolean;
  /** The file's length by its container; null when unknown. */
  durationSeconds: number | null;
  /**
   * Bytes of the file (`end` exclusive) the interval needs, to claim them: the index alone while
   * that is what is missing. Empty when unknown.
   */
  ranges: Array<{ start: number; end: number }>;
}

type SourceInput = { sourceId: number };
type PieceRangeInput = SourceInput & { filePath: string; firstPiece: number; lastPiece: number };

/**
 * The torrent engine: tracker scrapes, downloads with their claims and priorities, encrypted
 * storage and verified byte ranges. The backend keeps playback sessions, ffmpeg and subtitles,
 * and names sources by id after sending their descriptor once per connection (`putSource`).
 */
/** A storage row recorded by the backend before media-load ran the engine. Dates are ISO strings. */
export interface ImportedStorage {
  downloadedPieces: string;
  size: number;
  logicalBytes: number;
  verifiedBytes: number;
  allocatedBytes: number;
  reservedBytes: number;
  totalPieces: number;
  pieceLength: number;
  lastInterestAt: string | null;
  videoCompletedAt: string | null;
  localOnly: boolean;
  encryptedLayout: EncryptedStorageLayout | null;
  downloaded: number;
  location: string;
  lastAccessAt: string | null;
  lastWriteAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ImportedStorageFile {
  path: string;
  offset: number;
  length: number;
  completedAt: string | null;
}

export interface ImportedClaim {
  path: string;
  kind: ClaimKind;
  ownerKey: string;
  rangeStart: number;
  rangeEnd: number | null;
  expiresAt: string | null;
}

/** One stored source, with what the backend knew about it, imported in one transaction. */
export interface ImportedSource {
  source: SourceDescriptor;
  storage: ImportedStorage;
  files: ImportedStorageFile[];
  claims: ImportedClaim[];
}

/** A sealed import or a location outside the service's downloads directories. */
export type StorageImportError = 'import_closed' | 'invalid_storage_location';

/** How important a remux is: a viewer is waiting, the file is expected next, or anything else. */
export type RemuxPriority = 'watching' | 'next' | 'background';

/** One audio track the remux keeps, by its position among the file's audio streams. */
export interface RemuxAudioTrack {
  /** Index among the file's audio streams (`0:a:N`). */
  audioIndex: number;
  /** Copied as it is (the TV decodes it), or converted to E-AC-3. */
  copy: boolean;
  /** Source channel count; conversion keeps up to 5.1. */
  channels: number | null;
  language: string | null;
  title: string | null;
  isDefault: boolean;
}

/** How a subtitle track is kept: text as WebVTT, styled as ASS with fonts, image as it is. */
export type RemuxSubtitleKind = 'text' | 'styled' | 'image';

export interface RemuxSubtitleTrack {
  /** Index among the file's subtitle streams (`0:s:N`). */
  subtitleIndex: number;
  kind: RemuxSubtitleKind;
  /** ffprobe codec name, e.g. `subrip`, `ass`, `hdmv_pgs_subtitle`. */
  codec: string;
  language: string | null;
  title: string | null;
  isDefault: boolean;
  forced: boolean;
  hearingImpaired: boolean;
  /**
   * Where the track comes from (since 1.7); absent means embedded in the file. A file track's
   * `path` is a layout path of the source (never a URL), and its `subtitleIndex` is assigned by
   * the backend rather than being a position among the file's subtitle streams.
   */
  source?: { kind: 'embedded' } | { kind: 'file'; path: string };
}

/**
 * An audio track taken from another file (B) and laid onto this one's timeline by a sync map:
 * B's audio cut into the map's pieces, each moved and re-timed (`atempo`, pitch kept), silence
 * where B has nothing. Always converted to AC-3.
 */
export interface RemuxSyncedTrack {
  /** The file the track comes from; it must be stored and complete when the remux runs. */
  source: TargetRef;
  /** Index among B's audio streams (`1:a:N`). */
  audioIndex: number;
  /** The sync map from this file (A) to B, as measured (`SyncMeasurement.pieces`). */
  pieces: SyncMapPiece[];
  channels: number | null;
  language: string | null;
  title: string | null;
}

/** What a remux keeps, decided by the backend from the file's probe. */
export interface RemuxPlan {
  /** ffprobe codec name of the (copied) video, e.g. `hevc`. */
  videoCodec: string;
  audio: RemuxAudioTrack[];
  subtitles: RemuxSubtitleTrack[];
  /** Duration of the source, to check the finished remux against. */
  durationSeconds: number;
  /**
   * Tracks from other files, after `audio` in the remux. A remux asked for with different
   * synced tracks than it was built with is built again, when every file it reads is still
   * downloaded (see `RemuxStatus.synced`).
   */
  synced?: RemuxSyncedTrack[];
}

/** A subtitle sidecar of a remux, read with `readRemux` by `name`. */
export interface RemuxSidecar extends RemuxSubtitleTrack {
  name: string;
  /** `vtt` (text), `mkv` (styled: ASS with the fonts attached; DVD/DVB image tracks), `sup` (PGS). */
  format: 'vtt' | 'mkv' | 'sup';
}

export type RemuxState = 'queued' | 'running' | 'complete' | 'failed';

export interface RemuxStatus {
  /** False only on a request deferred while another plan remains in use or inputs are missing. Retry after it settles. */
  planAccepted?: false;
  sourceId: number;
  filePath: string;
  state: RemuxState;
  priority: RemuxPriority;
  /** Seconds of video already in the playlist (all of it once complete). */
  readySeconds: number;
  durationSeconds: number;
  /** Bytes of segments and sidecars written. */
  bytes: number;
  /** Sidecars written so far (all of them once complete). */
  subtitles: RemuxSidecar[];
  /**
   * The synced tracks this remux is built with, after the plan's own audio (1.6). A request with
   * other synced tracks is only taken while every file it reads is still downloaded; otherwise
   * the remux keeps these.
   */
  synced?: RemuxSyncedTrack[];
  error?: string;
}

/** One audio track of a stored file, by its position among the file's audio streams. */
export interface SyncTrack {
  target: TargetRef;
  audioIndex: number;
}

/**
 * A sync measurement: where A's audio is in B's. `b.audioIndex` is the track compared with A's
 * (B's original-language track when it has one: the bridge, else the dub itself); `dubIndex`, when
 * set, is the track the map is then moved onto. `video` also checks the map against both files'
 * pictures.
 */
export interface SyncRequest {
  a: SyncTrack;
  b: SyncTrack & { dubIndex?: number };
  video?: boolean;
  /** Measure with denser, shorter windows: the map was reported out of sync. */
  dense?: boolean;
}

/** How soon a measurement is wanted: its source plays next, or any time. */
export type SyncPriority = 'next' | 'background';

/** `tB = bStart + (tA − aStart) × rate` for `tA` in `[aStart, aEnd)`; seconds. */
export interface SyncMapPiece {
  aStart: number;
  aEnd: number;
  bStart: number;
  rate: number;
}

export type SyncRejection = 'duration' | 'no-match' | 'low-confidence' | 'video-disagrees';

export interface SyncMeasurement {
  /** Empty when rejected. Gaps between pieces have no B audio. */
  pieces: SyncMapPiece[];
  confidence: number;
  rejected: SyncRejection | null;
  method: 'audio-onsets';
  /** Version of the measuring code: maps from older versions may be measured again. */
  version: number;
  windows: number;
  inliers: number;
  /** The dub's shift from the bridge, when the map was moved onto `dubIndex`. */
  track?: { shift: number; windows: number; matched: number; spread: number };
  /** The video check, when asked for. */
  video?: {
    verdict: 'agrees' | 'disagrees' | 'unconfirmed';
    windows: number;
    usable: number;
    matched: number;
    /** B's pictures relative to its audio, after A's: reported, not applied. */
    skew: number;
    spread: number;
    cutsSnapped: number;
    cutsAmbiguous: number;
  };
}

export type SyncState = 'queued' | 'running' | 'complete' | 'failed';

export interface SyncStatus {
  /** {@link syncKey} of the request. */
  key: string;
  request: SyncRequest;
  state: SyncState;
  priority: SyncPriority;
  /** Set once complete. */
  result?: SyncMeasurement;
  /** Why it failed (a file unreadable, FFmpeg's error). */
  error?: string;
}

/** The key a measurement is known by: the same tracks of the same files. */
export function syncKey(request: SyncRequest): string {
  const { a, b } = request;
  return JSON.stringify([
    a.target.sourceId,
    a.target.filePath,
    a.audioIndex,
    b.target.sourceId,
    b.target.filePath,
    b.audioIndex,
    b.dubIndex ?? null,
    !!request.video,
    // Only when set, so keys from before stay
    ...(request.dense ? ['dense'] : []),
  ]);
}

/** A remux file name that is not part of the remux. */
export type RemuxReadError = MediaLoadError | 'remux_not_found';

export const mediaLoad = contract('media-load', '1.7', {
  /**
   * The key that encrypts media and the service's records (the backend's `SOURCE_SECURITY_KEY`).
   * The host sends it on every connection, before the configuration; engine calls wait for it.
   */
  attach: call<{ securityKey: string }, void>({ ungated: true }),

  /**
   * Seeders and leechers for a v1 (40-hex) or v2 (64-hex) info hash. Requests within a short
   * window share one multi-hash scrape per tracker, and results are reused for a minute.
   * `trackers` (since 1.6): the source's own, from its magnet, asked on top of the configured
   * ones. When no tracker reports anyone, a DHT lookup counts the peers (`dhtPeers`).
   */
  swarmStats: call<{ hash: string; trackers?: string[] }, SwarmCounts, SwarmStatsError>({
    dedupe: true,
  }),

  /** Store or refresh a source descriptor; later calls name the source by id. */
  putSource: call<{ source: SourceDescriptor }, void>(),
  /**
   * The link an http source is fetched from (since 1.4). Kept in memory only, replacing the one
   * before; a download waiting with `source_link_expired` resumes with it.
   */
  putLink: call<{ sourceId: number; link: HttpLink }, void, 'unknown_source'>({ since: 4 }),
  /** Fetch a source's `.torrent` file from the swarm (base64). */
  sourceMetadataFile: call<
    { link: string; hash: string; timeoutMs: number },
    { file: string },
    MediaLoadError
  >({ dedupe: true }),

  /**
   * Start or keep downloading a target for a background claim. False when it is claimed but
   * nothing downloads it: not stored, while the network is fenced off.
   */
  predownload: call<{ target: TargetRef; claim: ClaimRequest }, boolean, MediaLoadError>(),
  isFileComplete: call<{ sourceId: number; filePath: string }, boolean>(),
  /** The source's file table, from storage, the torrent file, or the swarm. */
  resolveLayout: call<SourceInput, EncryptedStorageLayout, MediaLoadError>(),
  /** The file table of a target's source, attaching the torrent if needed. */
  mediaFiles: call<{ target: TargetRef }, EncryptedStorageLayout, MediaLoadError>(),
  /** Download subtitle sidecars beside a target, kept as long as the target. */
  prepareSubtitleFiles: call<{ target: TargetRef; paths: string[] }, void, MediaLoadError>(),
  playbackHealth: call<
    SourceInput & { filePath?: string; includeTransfer?: boolean },
    PlaybackHealth | null
  >(),
  releaseClaims: call<SourceInput & { ownerKey: string; kind?: ClaimKind }, void>(),

  warmSource: call<
    { target: TargetRef; targetBytes: number; leaseKey: string; startFraction?: number },
    WarmupResult,
    MediaLoadError
  >(),
  pauseSource: call<SourceInput, boolean>(),
  promoteSource: call<{ target: TargetRef; ownerKey: string }, boolean, MediaLoadError>(),
  isRangeVerified: call<PieceRangeInput, boolean>(),
  rangeProgress: call<PieceRangeInput, WarmupRangeProgress>(),
  /** Reads verified bytes only and claims nothing. The interval starts at a time or a fraction. */
  timeCoverage: call<
    SourceInput & {
      filePath: string;
      start: { seconds: number } | { fraction: number };
      /** Length of the interval; it ends at the file's end when that comes first. */
      seconds: number;
    },
    TimeCoverage
  >({ since: 7 }),

  /** Sources with an open stream; `playbackChanged` reports every change after this. */
  playbackActivity: call<void, { activeSourceIds: number[] }>(),
  playbackChanged: event<{ activeSourceIds: number[] }>(),
  /** A source's file table became known for the first time. */
  layoutKnown: event<{ sourceId: number; layout: EncryptedStorageLayout }>(),

  storageStates: call<{ sourceIds: number[] }, StorageState[]>(),
  storageInventory: call<void, StorageInventory>(),
  /**
   * For each item, whether streaming a file of `bytes` (its length in the torrent) from the source
   * could be admitted once every evictable download is freed: within the storage threshold and
   * the disk's free space, less what live playback of other sources holds (the items are one
   * title's alternatives, so playing one replaces the others). A source already stored counts what
   * it holds against the threshold; on disk, only what it holds of `path` (the file's path in the
   * torrent) counts as already allocated. Without `path` none does: the disk check always applies.
   */
  playbackFits: call<
    { items: Array<{ sourceId: number; bytes: number; path?: string }> },
    boolean[]
  >({
    since: 3,
  }),
  /**
   * Remove a source's storage. With `allowClaims` (since 1.4), only when its live claims are all
   * of those kinds; with `unusedSince` (an ISO date, since 1.4), only when it was not used
   * after it (its `lastActiveAt`); with `unclaimedSince` (an ISO date, since 1.4), only when the
   * storage was not created and got no claim, new or renewed, after it. All are checked as it is
   * removed: a cleanup working from an older inventory, or a decision read from older playback
   * state, must not take storage someone started to use or admitted since.
   */
  removeStorage: call<
    SourceInput & { allowClaims?: ClaimKind[]; unusedSince?: string; unclaimedSince?: string },
    StorageRemovalResult
  >(),

  /** The verified pieces of stored sources; `piecesChanged` reports every change after this. */
  storageBitfields: call<{ sourceIds: number[] }, StorageBitfield[]>({ since: 1 }),
  /** Verified pieces changed (batched, at most once a second per source); filter by `sourceIds`. */
  piecesChanged: event<PiecesUpdate, { sourceIds?: number[] }>({ since: 1 }),
  /** A source's 5-second transfer samples of the last day, oldest first, after `since` (epoch ms). */
  transferHistory: call<SourceInput & { since?: number }, TransferSample[]>({ since: 1 }),
  /** Every source's transfer in 5-minute buckets after `since` (epoch ms), oldest first; 30 days. */
  transferBuckets: call<{ since: number }, TransferBucket[]>({ since: 5 }),
  /**
   * The VPN connection by hour after `since` (epoch ms), oldest first; 30 days. Hours with the
   * check turned off are left out: no hours means no VPN in use.
   */
  vpnHistory: call<{ since: number }, VpnHour[]>({ since: 5 }),

  /**
   * The one-time handoff of the storage the backend recorded before media-load ran the engine.
   * `importStatus` distinguishes a finished import from one sealed for adoption.
   * `importStorage` adds sources (each in one
   * transaction, skipping a source the service already stores, so a retried batch is safe);
   * `completeImport` closes it and makes the engine adopt the imported downloads.
   *
   * Until then the service reports `configuring` and refuses engine calls, so nothing creates
   * storage the import would then skip; these calls are ungated for that window.
   */
  importStatus: call<void, { imported: boolean; sealed?: boolean }>({ ungated: true }),
  importStorage: call<
    { items: ImportedSource[] },
    { imported: number; skipped: number },
    StorageImportError
  >({ ungated: true }),
  completeImport: call<void, { imported: number }>({ ungated: true }),

  /**
   * Queue a TV remux of a target (HLS: video copied, one compatible audio track per language,
   * subtitles as sidecars), or raise the priority of the one queued or running. Returns its status.
   */
  requestRemux: call<
    { target: TargetRef; plan: RemuxPlan; priority: RemuxPriority },
    RemuxStatus,
    MediaLoadError
  >({ since: 2 }),
  /** A target's remux, or null when none was requested. */
  remuxStatus: call<{ sourceId: number; filePath: string }, RemuxStatus | null>({ since: 2 }),
  /** A remux progressed (a segment or sidecar was written), finished or failed. */
  remuxChanged: event<RemuxStatus>({ since: 2 }),
  /**
   * Queue a sync measurement (A's audio found in B's, the map from A's time to B's), or raise the
   * priority of the one queued. Measurements run one at a time at the lowest CPU priority. A
   * finished one is kept for a while: the caller stores its result.
   */
  requestSync: call<{ request: SyncRequest; priority: SyncPriority }, SyncStatus, MediaLoadError>({
    since: 6,
  }),
  /** A measurement by key, or null when unknown (never asked, or forgotten since). */
  syncStatus: call<{ key: string }, SyncStatus | null>({ since: 6 }),
  /** A measurement started, finished or failed. */
  syncChanged: event<SyncStatus>({ since: 6 }),
  /**
   * A file of a target's remux, honouring `Range`: `index.m3u8` (the playlist, segment URIs
   * relative to it), an HLS segment, or a subtitle sidecar.
   */
  readRemux: bytes<
    { sourceId: number; filePath: string; name: string; grantExpiresAt?: number },
    RemuxReadError
  >({
    since: 2,
    status: { remux_not_found: 404, unknown_source: 409 },
  }),

  /**
   * Verified bytes of a target, honouring `Range`. Playback reads claim the file and count as an
   * open stream; speculative reads (probes) do neither.
   */
  read: bytes<{ target: TargetRef; speculative?: boolean }, MediaLoadError>({
    status: {
      source_file_unavailable: 404,
      unknown_source: 409,
      local_media_unavailable: 410,
      local_media_incomplete: 503,
      torrent_closed: 503,
      torrent_not_ready: 503,
      timeout: 504,
      add_torrent_timeout: 504,
    },
  }),
});
export type MediaLoad = typeof mediaLoad;
