import { In, type Repository } from 'typeorm';

import type { Database } from '@database/database';
import { MediaProbe } from '@entities/media-probe.entity';
import { probeCodecs } from '@repositories/media-variant.repository';

/**
 * The fields probes ask ffprobe for. 2 added the video's profile, pixel format, size and frame
 * rate (10-bit H.264 and conversion costs); a probe stored before is probed again.
 */
export const MEDIA_PROBE_VERSION = 2;

export class MediaProbeRepository {
  private readonly repository: Repository<MediaProbe>;

  constructor(private readonly db: Database) {
    this.repository = db.getRepository(MediaProbe);
  }

  /** The file's probe; null when it is unknown or out of date (probed again). */
  async find(sourceId: number, filePath: string): Promise<string | null> {
    const probe = await this.repository.findOne({ where: { sourceId, filePath } });
    return probe && probe.version >= MEDIA_PROBE_VERSION ? probe.result : null;
  }

  /**
   * First writer wins: concurrent probes of one file produce the same result. An out-of-date
   * probe is replaced. The file is also recorded as its source's original version, with its
   * codecs.
   */
  async save(sourceId: number, filePath: string, result: string): Promise<void> {
    // One transaction: a stored probe always has its original version recorded, from the probe
    // kept (the first one, when another was stored meanwhile).
    await this.db.transaction(async manager => {
      const existing = await manager.findOne(MediaProbe, { where: { sourceId, filePath } });
      if (existing && existing.version < MEDIA_PROBE_VERSION)
        await manager.update(MediaProbe, existing.id, { result, version: MEDIA_PROBE_VERSION });
      await manager
        .createQueryBuilder()
        .insert()
        .into(MediaProbe)
        .values({ sourceId, filePath, result, version: MEDIA_PROBE_VERSION })
        .orIgnore()
        .execute();
      const kept = await manager.findOne(MediaProbe, { where: { sourceId, filePath } });
      await this.db
        .getMediaVariantRepository()
        .save(
          sourceId,
          filePath,
          'original',
          'ready',
          probeCodecs(JSON.parse(kept?.result ?? result)),
          manager
        );
    });
  }

  /** The stored probes of these sources' files. */
  findBySourceIds(
    sourceIds: readonly number[]
  ): Promise<Array<{ sourceId: number; filePath: string; result: string }>> {
    if (!sourceIds.length) return Promise.resolve([]);
    return this.repository.find({
      select: ['sourceId', 'filePath', 'result'],
      where: { sourceId: In([...sourceIds]) },
    });
  }

  /** Every stored probe, for backfills. */
  all(): Promise<Array<{ sourceId: number; filePath: string; result: string }>> {
    return this.repository.find({ select: ['sourceId', 'filePath', 'result'] });
  }
}
