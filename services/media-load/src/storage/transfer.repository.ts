import type { TransferBucket, TransferSample, VpnHour } from '@miauwatch/service-contracts';
import type { Database } from 'bun:sqlite';

/** One source's 5-second window: the sample, and the bytes to add to its totals. */
export interface TransferWindow extends Required<TransferSample> {
  storageId: number;
  downloaded: number;
  /** Of `downloaded`, the bytes from HTTP web seeds. */
  httpDownloaded: number;
  uploaded: number;
}

/** Every source's transfer is summed in buckets this long. */
export const TRANSFER_BUCKET_MS = 5 * 60 * 1000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
export type VpnMinuteState = 'disabled' | 'protected' | 'unprotected';

export interface TransferTotals {
  totalDownloaded: number;
  totalUploaded: number;
}

/** Lifetime transfer totals (storage columns) and the 5-second samples. */
export class TransferRepository {
  constructor(private readonly db: Database) {}

  /** Where each storage downloads to, to match it with its loaded torrent. */
  locations(): Array<{ id: number; sourceId: number; location: string }> {
    return this.db
      .query<
        { id: number; sourceId: number; location: string },
        []
      >('SELECT id, sourceId, location FROM storage')
      .all();
  }

  /**
   * Add each window's bytes to its storage's totals and store its sample, in one transaction.
   * A sample where nothing moved and no peer was connected is not stored.
   */
  record(windows: TransferWindow[]): void {
    if (!windows.length) return;
    const totals = this.db.query(
      'UPDATE storage SET totalDownloaded = totalDownloaded + ?, totalUploaded = totalUploaded + ? WHERE id = ?'
    );
    const sample = this.db.query(
      `INSERT OR REPLACE INTO transfer_sample
         (storageId, at, downloadSpeed, uploadSpeed, peers, httpDownloadSpeed, seeders, leechers)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE EXISTS (SELECT 1 FROM storage WHERE id = ?1)`
    );
    const bucket = this.db.query(
      `INSERT INTO transfer_bucket (at, torrentDownloaded, httpDownloaded, uploaded) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (at) DO UPDATE SET torrentDownloaded = torrentDownloaded + ?2,
         httpDownloaded = httpDownloaded + ?3, uploaded = uploaded + ?4`
    );
    this.db.transaction(() => {
      for (const window of windows) {
        if (window.downloaded || window.uploaded) {
          totals.run(window.downloaded, window.uploaded, window.storageId);
          const http = Math.min(window.httpDownloaded, window.downloaded);
          bucket.run(
            Math.floor(window.at / TRANSFER_BUCKET_MS) * TRANSFER_BUCKET_MS,
            window.downloaded - http,
            http,
            window.uploaded
          );
        }
        if (window.downloadSpeed || window.uploadSpeed || window.peers)
          sample.run(
            window.storageId,
            window.at,
            window.downloadSpeed,
            window.uploadSpeed,
            window.peers,
            window.httpDownloadSpeed,
            window.seeders,
            window.leechers
          );
      }
    })();
  }

  /** Every source's transfer in buckets starting after `since`, as bytes per second. */
  buckets(since: number): TransferBucket[] {
    const seconds = TRANSFER_BUCKET_MS / 1000;
    return this.db
      .query<
        { at: number; torrentDownloaded: number; httpDownloaded: number; uploaded: number },
        [number]
      >('SELECT * FROM transfer_bucket WHERE at > ? ORDER BY at')
      .all(since)
      .map(row => ({
        at: row.at,
        torrentDownloadSpeed: Math.round(row.torrentDownloaded / seconds),
        httpDownloadSpeed: Math.round(row.httpDownloaded / seconds),
        uploadSpeed: Math.round(row.uploaded / seconds),
      }));
  }

  /** Record the VPN connection's state for the minute holding `at`. */
  recordVpn(at: number, state: VpnMinuteState): void {
    this.db
      .query('INSERT OR REPLACE INTO vpn_minute (at, state) VALUES (?, ?)')
      .run(Math.floor(at / MINUTE) * MINUTE, state);
  }

  /** The VPN's protected and unprotected minutes by hour, after `since`; hours with only `disabled` are left out. */
  vpnHours(since: number): VpnHour[] {
    return this.db
      .query<
        { hour: number; protectedMinutes: number; unprotectedMinutes: number },
        [number, number]
      >(
        `SELECT (at / ?1) * ?1 AS hour,
           SUM(state = 'protected') AS protectedMinutes,
           SUM(state = 'unprotected') AS unprotectedMinutes
         FROM vpn_minute WHERE at > ?2 AND state != 'disabled'
         GROUP BY hour ORDER BY hour`
      )
      .all(HOUR, since)
      .map(({ hour, ...minutes }) => ({ at: hour, ...minutes }));
  }

  totals(): Map<number, TransferTotals> {
    return new Map(
      this.db
        .query<TransferTotals & { sourceId: number }, []>(
          'SELECT sourceId, totalDownloaded, totalUploaded FROM storage'
        )
        .all()
        .map(({ sourceId, ...totals }) => [sourceId, totals])
    );
  }

  /** A source's samples after `since`, oldest first. */
  history(sourceId: number, since = 0): TransferSample[] {
    return this.db
      .query<TransferSample, [number, number]>(
        `SELECT s.at, s.downloadSpeed, s.uploadSpeed, s.peers, s.httpDownloadSpeed, s.seeders,
           s.leechers FROM transfer_sample s
         JOIN storage ON storage.id = s.storageId
         WHERE storage.sourceId = ? AND s.at > ? ORDER BY s.at`
      )
      .all(sourceId, since);
  }

  /** Delete samples taken before `before` (epoch ms); returns how many. */
  prune(before: number): number {
    return this.db.query('DELETE FROM transfer_sample WHERE at < ?').run(before).changes;
  }

  /** Delete transfer buckets and VPN minutes from before `before` (epoch ms). */
  pruneHistory(before: number): void {
    this.db.query('DELETE FROM transfer_bucket WHERE at < ?').run(before);
    this.db.query('DELETE FROM vpn_minute WHERE at < ?').run(before);
  }
}
