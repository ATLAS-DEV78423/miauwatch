import type { EventEmitter } from 'node:events';

import type { StorageActivity } from '@miauwatch/service-contracts';

import type { EncryptedStorageLayout, Storage } from '../../storage/types';

/** Engine startup state, as the backend's `ServiceInstanceStatus`. */
export type EngineStatus =
  | { status: 'initializing'; details: string; startedAt: number }
  | { status: 'ready' }
  | { status: 'error'; errorMessage: string; error: unknown };

export interface GreedyDownload {
  sourceId: number;
  torrent: Download | null;
  storage: Storage;
  layout: EncryptedStorageLayout;
  startTime: Date;
  /** No torrent because the network is fenced (not because the file is stored): attach later. */
  fenced?: boolean;
}

export interface DownloadProgress {
  sourceId: number;
  progress: number; // Percentage (0-100)
  downloadedBytes: number;
  totalBytes: number;
  downloadSpeed: number; // bytes/second
  isComplete: boolean;
}

export interface StorageActivitySnapshot {
  activity: StorageActivity;
  seedEndsAt: Date | null;
  videoComplete: boolean;
  torrentLoaded: boolean;
}

/** A single file in the engine's piece address space. */
export interface DownloadFile {
  readonly path: string;
  readonly name: string;
  readonly length: number;
  readonly offset: number;
  select(priority?: number): void;
  deselect(): void;
}

/** Where each segment of an HLS source starts, in seconds and bytes. */
export interface SegmentTimeline {
  points: Array<{ time: number; offset: number }>;
  duration: number;
  /** The playlist says every segment starts on a keyframe. */
  independent: boolean;
}

/** The data and operations used by claims, playback, storage and transfer accounting. */
export interface Download extends Pick<EventEmitter, 'on' | 'once' | 'removeListener'> {
  /** Stable storage key for both torrents and HTTP sources. */
  readonly infoHash: string;
  readonly name: string;
  readonly path: string;
  readonly files: readonly DownloadFile[];
  readonly length: number;
  readonly pieceLength: number;
  readonly pieces: readonly unknown[];
  readonly bitfield: {
    readonly buffer: Uint8Array;
    get(index: number): boolean;
    set(index: number, value: boolean): void;
  };
  readonly store?: unknown;
  readonly ready: boolean;
  readonly destroyed: boolean;
  done: boolean;
  readonly progress: number;
  readonly downloaded: number;
  readonly received: number;
  readonly uploaded: number;
  readonly downloadSpeed: number;
  readonly numPeers: number;
  /** Segment starts of an HLS source (see `HttpTorrent.timeline`). */
  readonly timeline?: SegmentTimeline | null;
  readonly priority?: number;
  setPriority?(priority: number): void;
  throttleDownloadSpeed?(rate: number): void;
  select(start: number, end: number, priority?: number): void;
  deselect(start: number, end: number): void;
  critical(start: number, end: number): void;
  _markUnverified?(index: number): void;
  /** Stream selections survive ordinary claim changes. */
  _select(
    start: number,
    end: number,
    priority: number,
    notify: (() => void) | undefined,
    isStreamSelection: true
  ): void;
  _deselect(start: number, end: number, isStreamSelection: true): void;
  /** Optional WebTorrent bookkeeping for peer diagnostics, reclaim and tagged selections. */
  readonly wires?: readonly {
    type?: string;
    downloaded?: number;
    isSeeder?: boolean;
    requests?: readonly ({ piece: number } | null)[];
  }[];
  _reservations?: unknown[];
  _selections?: { _items: Array<{ notify?: () => void }> };
  _updateSelections?(): void;
}
