import { createHash } from 'node:crypto';

import type { SyncMeasurement, SyncRequest } from '@miauwatch/service-contracts';
import { syncKey } from '@miauwatch/service-contracts';
import type { Repository } from 'typeorm';

import type { Database } from '@database/database';
import { SyncMap } from '@entities/sync-map.entity';

/**
 * The stored key of a measurement: a hash, so file paths stay encrypted. A dense measurement
 * replaces the pair's map, so it has the pair's key.
 */
export const syncKeyHash = (request: SyncRequest) =>
  createHash('sha256')
    .update(syncKey({ ...request, dense: undefined }))
    .digest('hex');

/** The measurement a row asks for. */
export function syncRequestOf(row: SyncMap): SyncRequest {
  return {
    a: {
      target: { sourceId: row.aSourceId, filePath: row.aFilePath, matchKind: 'movie' },
      audioIndex: row.aAudio,
    },
    b: {
      target: { sourceId: row.bSourceId, filePath: row.bFilePath, matchKind: 'movie' },
      audioIndex: row.bAudio,
      ...(row.bDub !== null ? { dubIndex: row.bDub } : {}),
    },
    video: true,
    ...(row.dense ? { dense: true } : {}),
  };
}

export class SyncMapRepository {
  private readonly repository: Repository<SyncMap>;

  constructor(db: Database) {
    this.repository = db.getRepository(SyncMap);
  }

  find(keyHash: string): Promise<SyncMap | null> {
    return this.repository.findOne({ where: { keyHash } });
  }

  /** Every map with this file as its audio source (B) or its video (A). */
  forSource(sourceId: number): Promise<SyncMap[]> {
    return this.repository.find({ where: [{ aSourceId: sourceId }, { bSourceId: sourceId }] });
  }

  /** Maps waiting for media-load, to ask again after a restart. */
  pending(): Promise<SyncMap[]> {
    return this.repository.find({ where: { state: 'pending' } });
  }

  /** Records a measurement as requested (again): pending, one more attempt. */
  async requested(request: SyncRequest, language: string, now = new Date()): Promise<SyncMap> {
    const keyHash = syncKeyHash(request);
    const existing = await this.find(keyHash);
    if (existing) {
      await this.repository.update(existing.id, {
        state: 'pending',
        attempts: existing.attempts + 1,
        requestedAt: now,
        error: null,
      });
      return {
        ...existing,
        state: 'pending',
        attempts: existing.attempts + 1,
        requestedAt: now,
        error: null,
      };
    }
    return this.repository.save(
      this.repository.create({
        keyHash,
        aSourceId: request.a.target.sourceId,
        aFilePath: request.a.target.filePath,
        aAudio: request.a.audioIndex,
        bSourceId: request.b.target.sourceId,
        bFilePath: request.b.target.filePath,
        bAudio: request.b.audioIndex,
        bDub: request.b.dubIndex ?? null,
        language,
        state: 'pending',
        confidence: null,
        rejected: null,
        version: null,
        result: null,
        error: null,
        attempts: 1,
        requestedAt: now,
        measuredAt: null,
      })
    );
  }

  /**
   * Stores a result for the measurement the row waits on: only a pending row, and only the
   * kind it asked for (a dense one once reported), so a late or stale result never replaces
   * a newer request or a final state. Whether it landed.
   */
  async complete(
    keyHash: string,
    measurement: SyncMeasurement,
    dense = false,
    now = new Date()
  ): Promise<boolean> {
    const result = await this.repository.update(
      { keyHash, state: 'pending', dense },
      {
        state: 'complete',
        confidence: measurement.confidence,
        rejected: measurement.rejected,
        version: measurement.version,
        result: JSON.stringify(measurement),
        error: null,
        measuredAt: now,
      }
    );
    return Boolean(result.affected);
  }

  /**
   * A viewer reported the map out of sync: measured again with dense windows (pending until
   * then, so nothing plays it), or, when it already was, rejected for good.
   */
  async reported(row: SyncMap, remeasure: boolean, now = new Date()): Promise<void> {
    await this.repository.update(
      row.id,
      remeasure
        ? {
            state: 'pending',
            dense: true,
            reports: row.reports + 1,
            attempts: row.attempts + 1,
            requestedAt: now,
            error: null,
          }
        : { rejected: 'reported', reports: row.reports + 1 }
    );
  }

  /** A failure of the measurement the row waits on; like `complete`, whether it landed. */
  async failed(keyHash: string, error: string, dense = false): Promise<boolean> {
    const result = await this.repository.update(
      { keyHash, state: 'pending', dense },
      { state: 'failed', error: error.slice(0, 2000) }
    );
    return Boolean(result.affected);
  }
}
