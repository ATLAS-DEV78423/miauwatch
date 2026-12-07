import { type EntityManager, In, type Repository } from 'typeorm';

import type { Database } from '@database/database';
import { ContentSource } from '@entities/content-source.entity';
import { MediaProbe } from '@entities/media-probe.entity';
import { probeCodecs } from '@repositories/media-variant.repository';
import { mergeLanguages, probedLanguages } from '@utils/stream-language.util';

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
   * codecs, and its audio and subtitle languages are added to its source's probed ones.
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
      const probe = JSON.parse(kept?.result ?? result);
      await this.recordLanguages(manager, sourceId, probedLanguages(probe));
      await this.db
        .getMediaVariantRepository()
        .save(sourceId, filePath, 'original', 'ready', probeCodecs(probe), manager);
    });
  }

  /**
   * Add a probed file's languages to its source's: a pack's files are probed one by one, and
   * the source has every language any of them has.
   */
  async recordLanguages(
    manager: EntityManager,
    sourceId: number,
    languages: { audio: string[]; subtitles: string[] }
  ): Promise<void> {
    const source = await manager.findOne(ContentSource, {
      select: ['id', 'audioLangProbed', 'subLangProbed'],
      where: { id: sourceId },
    });
    if (!source) return;
    const audio = mergeLanguages(source.audioLangProbed, languages.audio);
    const subtitles = mergeLanguages(source.subLangProbed, languages.subtitles);
    if (
      JSON.stringify(audio) === JSON.stringify(source.audioLangProbed ?? null) &&
      JSON.stringify(subtitles) === JSON.stringify(source.subLangProbed ?? null)
    )
      return;
    await manager.update(ContentSource, sourceId, {
      audioLangProbed: audio,
      subLangProbed: subtitles,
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
