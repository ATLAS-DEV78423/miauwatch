import type { Database } from 'bun:sqlite';

import type { Encryption } from '../lib/encryption';
import type { ContentSource } from './types';

/** Decrypted descriptors kept in memory; torrent files can be large, so the cache is bounded. */
const CACHE_LIMIT = 256;

interface SourceRow {
  id: number;
  descriptor: string;
  file: Uint8Array | null;
}

/**
 * Source descriptors the host sent. They are encrypted at rest, as in the backend database;
 * decrypted descriptors are cached because every engine call looks one up.
 */
export class SourceRepository {
  private readonly cache = new Map<number, ContentSource>();

  constructor(
    private readonly db: Database,
    private readonly encryption: Encryption
  ) {}

  /** Store or replace a descriptor. A descriptor without a file keeps a file stored earlier. */
  async put(source: ContentSource): Promise<void> {
    const descriptor = this.encryption.encryptString(
      JSON.stringify({
        hash: source.hash,
        magnetLink: source.magnetLink,
        size: source.size,
        // A torrent's descriptor keeps its old shape.
        ...(source.transport === 'http' ? { transport: 'http', filename: source.filename } : {}),
      })
    );
    const file = isTorrentFile(source.file) ? this.encryption.encryptBuffer(source.file) : null;
    this.db
      .query(
        `INSERT INTO source (id, descriptor, file, updatedAt) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET descriptor = excluded.descriptor,
           file = COALESCE(excluded.file, source.file), updatedAt = excluded.updatedAt`
      )
      .run(source.id, descriptor, file, Date.now());
    this.cache.delete(source.id);
  }

  async findById(id: number): Promise<ContentSource | null> {
    return this.findByIdSync(id);
  }

  findByIdSync(id: number): ContentSource | null {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const row = this.db
      .query<SourceRow, [number]>('SELECT id, descriptor, file FROM source WHERE id = ?')
      .get(id);
    if (!row) return null;
    const descriptor = JSON.parse(this.encryption.decryptString(row.descriptor)) as Omit<
      ContentSource,
      'file' | 'id'
    >;
    const file = row.file ? this.encryption.decryptBuffer(row.file) : undefined;
    const source: ContentSource = {
      id: row.id,
      ...descriptor,
      // A file that is no torrent (one stored listing its bytes as text) counts as missing: the
      // engine then fetches it from the swarm instead of failing on it.
      ...(isTorrentFile(file) ? { file } : {}),
    };
    if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(id, source);
    return source;
  }
}

/**
 * Whether bytes are a `.torrent` file: one bencoded dictionary, the whole input, whose top level
 * has an `info` dictionary. Media-load once sent WebTorrent's Uint8Array as its bytes listed in
 * text ("100,56,58,…"), which decoded from base64 is neither.
 */
export function isTorrentFile<T extends Uint8Array>(file: T | null | undefined): file is T {
  if (!file || file[0] !== DICT) return false;
  const bytes = file;
  const isDigit = (at: number) => bytes[at]! >= 0x30 && bytes[at]! <= 0x39;
  /** The digits from `at` (at least one, no leading zero unless alone); where they end, or -1. */
  const digits = (at: number): number => {
    let end = at;
    while (end < bytes.length && isDigit(end)) end++;
    return end === at || (bytes[at] === 0x30 && end > at + 1) ? -1 : end;
  };
  /** A string "<length>:<bytes>": where its bytes start and where it ends, or null. */
  const string = (at: number): { from: number; end: number } | null => {
    const colon = digits(at);
    if (colon < 0 || bytes[colon] !== 0x3a) return null;
    let length = 0;
    for (let index = at; index < colon; index++) length = length * 10 + bytes[index]! - 0x30;
    const end = colon + 1 + length;
    return end <= bytes.length ? { from: colon + 1, end } : null;
  };
  let info = false;
  let seenInfo = false;
  /** Where the value starting at `at` ends; -1 when it is not valid bencode (or nested too deep). */
  const value = (at: number, depth: number): number => {
    if (at >= bytes.length || depth > 64) return -1;
    const kind = bytes[at];
    if (kind === 0x69) {
      const start = bytes[at + 1] === 0x2d ? at + 2 : at + 1;
      const end = digits(start);
      if (end < 0 || bytes[end] !== END || (start > at + 1 && bytes[start] === 0x30)) return -1;
      return end + 1;
    }
    if (kind === 0x6c || kind === DICT) {
      let next = at + 1;
      while (next < bytes.length && bytes[next] !== END) {
        if (kind === DICT) {
          const key = string(next);
          if (!key) return -1;
          const isInfo =
            depth === 0 &&
            key.end - key.from === 4 &&
            String.fromCharCode(...bytes.subarray(key.from, key.end)) === 'info';
          // One `info`, a dictionary: a second makes the file ambiguous.
          if (isInfo) {
            if (seenInfo) return -1;
            seenInfo = true;
            if (bytes[key.end] === DICT) info = true;
          }
          next = key.end;
        }
        next = value(next, depth + 1);
        if (next < 0) return -1;
      }
      return next < bytes.length ? next + 1 : -1;
    }
    return string(at)?.end ?? -1;
  };
  return value(0, 0) === bytes.length && info;
}

const DICT = 0x64;
const END = 0x65;
