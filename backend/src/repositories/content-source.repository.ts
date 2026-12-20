import type { Source } from '@miauwatch/source-metadata-extractor';
import { In, IsNull, LessThan, MoreThan, type Repository } from 'typeorm';

import type { Database } from '@database/database';
import { ContentSource, QUALITIES } from '@entities/content-source.entity';
import { MovieSource } from '@entities/movie-source.entity';
import { calculateStreamingScore } from '@utils/streaming-score.util';
import { isTorrentFile, magnetForTorrentFile } from '@utils/torrent-file.util';

/** Sources whose torrent file is dropped per write: each file is read and parsed first. */
const CLEAR_BATCH = 200;

/**
 * How many sources keep their torrent file, by how likely the title is to be watched: titles
 * someone is watching, titles nobody started but someone may (in a list, upcoming episodes) and
 * every other title. Titles are keyed `m:<movieId>` or `e:<episodeId>`.
 */
export interface SourceFileQuota {
  engaged: number;
  notStarted: number;
  unlikely: number;
  engagedTitles: readonly string[];
  notStartedTitles: readonly string[];
}

/** The same number of files for every title. */
export const flatFileQuota = (files: number): SourceFileQuota => ({
  engaged: files,
  notStarted: files,
  unlikely: files,
  engagedTitles: [],
  notStartedTitles: [],
});

/**
 * SQL for the number of files a title keeps under a quota, given its kind (`'m'` or `'e'`) and
 * id columns; bind `quotaParams(quota)` in its place. SQLite indexes each `IN (SELECT …)` list once.
 */
const filesForTitle = (kind: string, title: string) => `(CASE
    WHEN ${kind} || ':' || ${title} IN (SELECT value FROM json_each(?)) THEN ?
    WHEN ${kind} || ':' || ${title} IN (SELECT value FROM json_each(?)) THEN ?
    ELSE ?
  END)`;

const quotaParams = (quota: SourceFileQuota) => [
  JSON.stringify(quota.engagedTitles),
  quota.engaged,
  JSON.stringify(quota.notStartedTitles),
  quota.notStarted,
  quota.unlikely,
];

const THREED_QUALITY_INDEX = QUALITIES.indexOf('3D');

export type SourceProcessingResult = ContentSource & SourceToProcessMetadata;

interface SourceToProcessMetadata {
  id: number;
  total_src: number;
  done_src: number;
  completion_ratio: number;
  is_playable: number;
  within_movie_rank: number;
}

/** Provider fields refreshed when a known source is reported again. */
const PROVIDER_FIELDS = [
  'magnetLink',
  'url',
  'transport',
  'filename',
  'quality',
  'size',
  'videoCodec',
  'languages',
  'audioLangEstimate',
  'subLangEstimate',
  'source',
  'sourceType',
  'sourceUploadedAt',
] as const satisfies ReadonlyArray<keyof ContentSource>;

/** Columns the streaming score is computed from. */
const SCORE_FIELDS: Array<keyof ContentSource> = [
  'id',
  'transport',
  'broadcasters',
  'watchers',
  'quality',
  'videoCodec',
  'sourceUploadedAt',
];

export type ContentSourceInput = Partial<ContentSource> & Pick<ContentSource, 'hash'>;

/**
 * Every source of every title, one row per title it belongs to: `kind` 'm' (movie) or 'e'
 * (episode) and the title's id. An episode lists a source once, whatever files it matched.
 */
const TITLE_LINKS = `
  SELECT 'm' AS kind, ms.movieId AS title, ms.sourceId AS id FROM movie_source ms
  UNION
  SELECT 'e', es.episodeId, es.sourceId FROM episode_source es`;

/**
 * Each source's place among its title's sources, best streaming score first. Sources judged to
 * hold no video take no place, so the next one moves up.
 */
/** Sources background processing never fetches a torrent file for: 3D, or of unknown quality. */
const notFetched = (alias: string) =>
  `(${alias}.quality IS NULL OR ${alias}.quality = ${THREED_QUALITY_INDEX})`;

/**
 * The order a title's sources keep their torrent file in: the ones never fetched last (ahead,
 * they would take the title's places and leave it with no file), then by score.
 */
const KEEP_ORDER = `${notFetched('cs')} ASC, cs.streamingScore DESC, cs.id ASC`;

const TITLE_RANKS = `
  SELECT l.id, l.kind, l.title, ROW_NUMBER() OVER (
    PARTITION BY l.kind, l.title ORDER BY ${KEEP_ORDER}
  ) AS title_rank
  FROM (${TITLE_LINKS}) l
  JOIN content_source cs ON cs.id = l.id
  WHERE cs.hasVideo IS NOT 0`;

export class ContentSourceRepository {
  private readonly repository: Repository<ContentSource>;
  private readonly movieSources: Repository<MovieSource>;

  constructor(private readonly db: Database) {
    this.repository = db.getRepository(ContentSource);
    this.movieSources = db.getRepository(MovieSource);
  }

  /**
   * Find all sources linked to a specific movie
   */
  findByMovieId(movieId: number): Promise<ContentSource[]> {
    return this.repository
      .createQueryBuilder('cs')
      .innerJoin(MovieSource, 'ms', 'ms.sourceId = cs.id')
      .where('ms.movieId = :movieId', { movieId })
      .getMany();
  }

  /** True when the source is linked to the movie, used to authorize movie playback grants. */
  isLinkedToMovie(movieId: number, sourceId: number): Promise<boolean> {
    return this.movieSources.exists({ where: { movieId, sourceId } });
  }

  /**
   * Insert a source or refresh the provider metadata of the existing row with the same hash.
   * The unique hash index makes concurrent calls converge on one row. On SQLite `orIgnore`
   * emits `ON CONFLICT DO NOTHING`, which only covers uniqueness conflicts; NOT NULL and
   * other constraint violations still throw.
   */
  async upsertByHash(source: ContentSourceInput): Promise<ContentSource> {
    await this.db.write(() =>
      this.repository
        .createQueryBuilder()
        .insert()
        .into(ContentSource)
        .values(source)
        .orIgnore()
        // SQLite gives a skipped insert no row id, which TypeORM can't map back to the entity
        // (it throws on a fresh connection); the row is read by hash below.
        .updateEntity(false)
        .execute()
    );
    // Read, score and write in one transaction so a concurrent stats update can't interleave
    // and leave a score computed from stale counts.
    return this.db.transaction(async manager => {
      const repository = manager.getRepository(ContentSource);
      // The `ih` transformer normalizes the hash, so any casing finds the canonical row.
      const existing = await repository.findOne({ where: { hash: source.hash } });
      if (!existing) throw new Error('Content source could not be stored');
      const changes = this.providerMetadataChanges(existing, source);
      if (!changes) return existing;
      changes.streamingScore = calculateStreamingScore({ ...existing, ...changes });
      await repository.update(existing.id, changes);
      return Object.assign(existing, changes);
    });
  }

  /** Upsert provider sources and link each one to the movie. */
  async upsertForMovie(movieId: number, sources: ContentSourceInput[]): Promise<ContentSource[]> {
    const results: ContentSource[] = [];
    for (const source of sources) {
      const stored = await this.upsertByHash(source);
      await this.linkMovie(movieId, stored.id);
      results.push(stored);
    }
    return results;
  }

  /** The movie's main video inside the source, if it has been resolved. */
  async findMovieVideoFilePath(movieId: number, sourceId: number): Promise<string | null> {
    const link = await this.movieSources.findOne({ where: { movieId, sourceId } });
    return link?.videoFilePath ?? null;
  }

  /**
   * Record the movie's main video inside the source. The first writer wins, so concurrent
   * resolutions agree; returns the stored path.
   */
  async setMovieVideoFilePath(
    movieId: number,
    sourceId: number,
    videoFilePath: string
  ): Promise<string> {
    await this.db.write(() =>
      this.movieSources
        .createQueryBuilder()
        .update(MovieSource)
        .set({ videoFilePath })
        // `k` is the (encrypted) videoFilePath column.
        .where('movieId = :movieId AND sourceId = :sourceId AND k IS NULL', {
          movieId,
          sourceId,
        })
        .execute()
    );
    return (await this.findMovieVideoFilePath(movieId, sourceId)) ?? videoFilePath;
  }

  async linkMovie(movieId: number, sourceId: number): Promise<void> {
    await this.db.write(() =>
      this.movieSources
        .createQueryBuilder()
        .insert()
        .into(MovieSource)
        .values({ movieId, sourceId, videoFilePath: null })
        .orIgnore()
        // A skipped insert has no row id for TypeORM to map back.
        .updateEntity(false)
        .execute()
    );
  }

  private providerMetadataChanges(
    existing: ContentSource,
    source: Partial<ContentSource>
  ): Partial<ContentSource> | null {
    const changes: Partial<Record<(typeof PROVIDER_FIELDS)[number], unknown>> = {};
    for (const field of PROVIDER_FIELDS) {
      const value = source[field];
      if (value === undefined) continue;
      const current = existing[field];
      const same =
        value instanceof Date && current instanceof Date
          ? value.getTime() === current.getTime()
          : Array.isArray(value) && Array.isArray(current)
            ? value.join(',') === current.join(',')
            : value === current;
      if (!same) changes[field] = value;
    }
    return Object.keys(changes).length ? (changes as Partial<ContentSource>) : null;
  }

  /**
   * Sources linked to a movie or an episode whose languages haven't been estimated, oldest first
   * from after `afterId` (where a sweep got to), with the movie or the episode's show and what
   * their release name is read from.
   */
  async findWithoutLanguageEstimate(limit: number, afterId = 0): Promise<ContentSource[]> {
    const rows: Array<{ id: number }> = await this.repository
      .createQueryBuilder('cs')
      .select('cs.id', 'id')
      .where('cs.audio_lang_estimate IS NULL')
      .andWhere('cs.id > :afterId', { afterId })
      .andWhere(
        '(EXISTS (SELECT 1 FROM movie_source ms WHERE ms.sourceId = cs.id) OR ' +
          'EXISTS (SELECT 1 FROM episode_source es WHERE es.sourceId = cs.id))'
      )
      .orderBy('cs.id', 'ASC')
      .limit(limit)
      .getRawMany();
    if (!rows.length) return [];
    return this.repository.find({
      where: { id: In(rows.map(({ id }) => id)) },
      relations: { movies: { movie: true }, episodes: { episode: { season: { tvShow: true } } } },
      order: { id: 'ASC' },
    });
  }

  /**
   * Record a source's estimated languages, unless it has some by now: a provider reporting the
   * source again while the estimate was made refreshes them with its current release name.
   */
  async updateLanguageEstimate(
    sourceId: number,
    estimate: Pick<ContentSource, 'audioLangEstimate' | 'subLangEstimate'>
  ): Promise<void> {
    await this.db.write(() =>
      this.repository
        .createQueryBuilder()
        .update(ContentSource)
        .set(estimate)
        .where('id = :sourceId AND audio_lang_estimate IS NULL', { sourceId })
        .execute()
    );
  }

  /** Sources with their linked movies, for labelling stored downloads. */
  /** Sources with the movies and episodes (their season and show) they belong to. */
  findWithMedia(sourceIds: number[]): Promise<ContentSource[]> {
    if (!sourceIds.length) return Promise.resolve([]);
    return this.repository.find({
      where: { id: In(sourceIds) },
      relations: { movies: { movie: true }, episodes: { episode: { season: { tvShow: true } } } },
    });
  }

  /** Resolution and release type of a source, as shown on its quality badge. */
  async findQuality(
    sourceId: number
  ): Promise<Pick<ContentSource, 'quality' | 'sourceType'> | null> {
    return this.repository.findOne({
      where: { id: sourceId },
      select: { id: true, quality: true, sourceType: true },
    });
  }

  /** Store whether a source holds a real video; returns whether the stored verdict changed. */
  async setHasVideo(sourceId: number, hasVideo: boolean): Promise<boolean> {
    const result = await this.db.write(() =>
      this.repository
        .createQueryBuilder()
        .update(ContentSource)
        .set({ hasVideo })
        .where('id = :sourceId', { sourceId })
        .andWhere('(hasVideo IS NULL OR hasVideo != :hasVideo)', { hasVideo })
        .execute()
    );
    return Boolean(result.affected);
  }

  /**
   * Record that the source played well today; only the UTC day is kept (see `lastPlayedOn`).
   * `updatedAt` is pinned to its current value: the automatic `CURRENT_TIMESTAMP` would leave
   * the exact play time in a plaintext column next to the encrypted day.
   */
  async recordPlayed(sourceId: number, now = Date.now()): Promise<void> {
    const lastPlayedOn = new Date(now).toISOString().slice(0, 10);
    await this.db.write(() =>
      this.repository
        .createQueryBuilder()
        .update(ContentSource)
        .set({ lastPlayedOn, updatedAt: () => '"updatedAt"' })
        .where('id = :sourceId', { sourceId })
        .execute()
    );
  }

  /**
   * Update a movie source with source file data
   */
  async updateSourceFile(sourceId: number, sourceFile: Buffer) {
    // Bytes that are no torrent file would replace the magnet link the source is fetched by.
    if (!isTorrentFile(sourceFile)) return;
    await this.repository.update(sourceId, {
      file: sourceFile,
      magnetLink: '', // This information is now in the source file we can clear it
      url: '', // We are not going to download it twice, we can clear it
    });
  }

  /**
   * Whether a source is among the best of a movie or episode it belongs to, as many as the
   * title's level keeps under `quota`: the sources that keep their torrent file. A source judged
   * to hold no video, or that belongs to no title, is not.
   */
  async isAmongKeptFiles(
    sourceId: number,
    quota: SourceFileQuota,
    repository: Pick<Repository<ContentSource>, 'query'> = this.repository
  ): Promise<boolean> {
    const rows: unknown[] = await repository.query(
      `
WITH mine AS (
  SELECT id, streamingScore AS score, ${notFetched('content_source')} AS late
  FROM content_source WHERE id = ? AND hasVideo IS NOT 0
),
titles AS (
  SELECT 'm' AS kind, movieId AS title FROM movie_source WHERE sourceId = ?
  UNION
  SELECT 'e', episodeId FROM episode_source WHERE sourceId = ?
)
SELECT 1 FROM titles t, mine m
WHERE (
  SELECT COUNT(*)
  FROM content_source cs
  WHERE cs.id IN (
      SELECT ms.sourceId FROM movie_source ms WHERE t.kind = 'm' AND ms.movieId = t.title
      UNION
      SELECT es.sourceId FROM episode_source es WHERE t.kind = 'e' AND es.episodeId = t.title
    )
    AND cs.hasVideo IS NOT 0
    AND (
      ${notFetched('cs')} < m.late
      OR (${notFetched('cs')} = m.late AND (
        cs.streamingScore > m.score OR (cs.streamingScore = m.score AND cs.id < m.id)
      ))
    )
) < ${filesForTitle('t.kind', 't.title')}
LIMIT 1`,
      [sourceId, sourceId, sourceId, ...quotaParams(quota)]
    );
    return rows.length > 0;
  }

  /**
   * The sources whose stored torrent file is surplus: not among the best of any movie or episode
   * they belong to, as many as its level keeps under `quota` (which covers sources judged to hold no video and sources of
   * no title). Sources that played well keep theirs, and so do the `stored` ones: media-load's
   * downloads, which only it knows of.
   */
  async findSurplusFileIds(quota: SourceFileQuota, stored: number[] = []): Promise<number[]> {
    const rows: Array<{ id: number }> = await this.repository.query(
      `
WITH kept AS (
  SELECT id FROM (${TITLE_RANKS}) WHERE title_rank <= ${filesForTitle('kind', 'title')}
)
SELECT cs.id FROM content_source cs
WHERE cs.file IS NOT NULL
  AND cs.pd IS NULL
  AND cs.id NOT IN (SELECT id FROM kept)
ORDER BY cs.id`,
      quotaParams(quota)
    );
    const downloaded = new Set(stored);
    return rows.map(row => row.id).filter(id => !downloaded.has(id));
  }

  /**
   * Drop every surplus torrent file (see `findSurplusFileIds`), a batch per write. Returns how
   * many were dropped.
   */
  async dropSurplusFiles(quota: SourceFileQuota, stored: number[] = []): Promise<number> {
    const surplus = await this.findSurplusFileIds(quota, stored);
    let cleared = 0;
    for (let at = 0; at < surplus.length; at += CLEAR_BATCH) {
      cleared += await this.clearSourceFiles(surplus.slice(at, at + CLEAR_BATCH), quota);
    }
    return cleared;
  }

  /**
   * Drop the torrent files of `sourceIds`, giving each source a magnet link (with the file's
   * trackers) to fetch it by again: storing the file cleared the link. A source that played well
   * since it was picked keeps its file, and so, with `quota`, does one that became one of its
   * title's kept sources since (another lost its place): both are checked in the write itself.
   * Returns how many dropped.
   */
  async clearSourceFiles(sourceIds: number[], quota?: SourceFileQuota): Promise<number> {
    if (!sourceIds.length) return 0;
    const sources = await this.repository.find({
      select: ['id', 'hash', 'magnetLink', 'file'],
      where: { id: In(sourceIds) },
    });
    const cleared = await Promise.all(
      sources
        .filter(source => source.file)
        .map(async source => ({
          id: source.id,
          magnetLink: source.magnetLink || (await magnetForTorrentFile(source.hash, source.file!)),
        }))
    );
    if (!cleared.length) return 0;
    return this.db.transaction(async manager => {
      const repository = manager.getRepository(ContentSource);
      let dropped = 0;
      for (const { id, magnetLink } of cleared) {
        const [protectedSource] = await repository.query(
          'SELECT 1 FROM content_source WHERE id = ? AND pd IS NOT NULL',
          [id]
        );
        if (protectedSource) continue;
        if (quota && (await this.isAmongKeptFiles(id, quota, repository))) continue;
        // The magnet link goes first: a source with neither could not be fetched again.
        await repository.update(id, { magnetLink });
        // The column's transformer writes nothing for an empty file: clear it directly.
        await repository.query('UPDATE content_source SET file = NULL WHERE id = ?', [id]);
        dropped++;
      }
      return dropped;
    });
  }

  /**
   * Store fresh seed/peer counts and the streaming score they produce. The score is computed
   * from the row as stored inside the transaction, so provider metadata refreshed since the
   * caller read the source is not overwritten with a stale score.
   */
  updateStats(
    source: Pick<ContentSource, 'id'>,
    broadcasters: number,
    watchers: number,
    nextStatsCheckAt: Date
  ) {
    return this.db.transaction(async manager => {
      const repository = manager.getRepository(ContentSource);
      const current = await repository.findOne({
        select: SCORE_FIELDS,
        where: { id: source.id },
      });
      if (!current) return;
      await repository.update(source.id, {
        broadcasters,
        watchers,
        streamingScore: calculateStreamingScore({ ...current, broadcasters, watchers }),
        lastStatsCheck: new Date(),
        nextStatsCheckAt,
      });
    });
  }

  findSourceThatNeedsStatsUpdate(batchSize: number): Promise<ContentSource[]> {
    return this.repository.find({
      where: {
        nextStatsCheckAt: LessThan(new Date(Date.now())),
        // Swarm counts mean nothing for an http source.
        transport: 'torrent',
      },
      order: {
        nextStatsCheckAt: 'ASC',
      },
      take: batchSize,
    });
  }

  /**
   * Find a movie source by its ID
   */
  findById(sourceId: number): Promise<ContentSource | null> {
    return this.repository.findOne({ where: { id: sourceId } });
  }

  /**
   * Get next batch of sources that need link processing
   */
  async getNextSourcesToProcess(
    batchSize: number,
    quota: SourceFileQuota,
    minBrPerGb = 20,
    minBcWcRatio = 1.0
  ): Promise<SourceProcessingResult[]> {
    const rawRows: SourceToProcessMetadata[] = await this.repository.query(
      `
WITH params(min_broadcasters_per_gb , min_bc_wc_ratio) AS (VALUES (?, ?)),
-- Only the sources that keep a torrent file are worth fetching one for.
kept_rank AS (
  SELECT ms.movieId, ms.sourceId, ROW_NUMBER() OVER (
    PARTITION BY ms.movieId ORDER BY ${KEEP_ORDER}
  ) AS score_rank
  FROM movie_source ms
  JOIN content_source cs ON cs.id = ms.sourceId
  WHERE cs.hasVideo IS NOT 0
),
movie_progress AS (
  SELECT
    ms.movieId,
    COUNT(*)                     AS total_src,
    SUM(cs.file IS NOT NULL OR cs.transport = 'http') AS done_src
  FROM movie_source ms
  JOIN content_source cs ON cs.id = ms.sourceId
  GROUP BY ms.movieId
),
ranked AS (
  SELECT
    cs.id,                       -- keep only PK here
    ms.movieId,
    mp.total_src,
    mp.done_src,
    1.0 * mp.done_src / mp.total_src AS completion_ratio,
    CASE
      WHEN cs.broadcasters IS NULL OR cs.broadcasters = 0 THEN 0
      WHEN cs.size IS NULL        OR cs.size        = 0 THEN 0
      WHEN (1.0 * cs.broadcasters * 1000000000.0) / cs.size
           < (SELECT min_broadcasters_per_gb FROM params)      THEN 0
      WHEN cs.watchers IS NOT NULL AND cs.watchers > 0 AND
           (1.0 * cs.broadcasters) / cs.watchers
           < (SELECT min_bc_wc_ratio FROM params)              THEN 0
      ELSE 1
    END AS is_playable,
    ROW_NUMBER() OVER (
      PARTITION BY ms.movieId
      ORDER BY
        CASE
          WHEN cs.broadcasters IS NULL OR cs.broadcasters = 0 THEN 0
          WHEN cs.size IS NULL        OR cs.size        = 0 THEN 0
          WHEN (1.0 * cs.broadcasters * 1000000000.0) / cs.size
            < (SELECT min_broadcasters_per_gb FROM params)    THEN 0
          WHEN cs.watchers IS NOT NULL AND cs.watchers > 0 AND
            (1.0 * cs.broadcasters) / cs.watchers
              < (SELECT min_bc_wc_ratio FROM params)          THEN 0
          ELSE 1
        END DESC,
        cs.quality   DESC,
        cs.broadcasters DESC,
        cs.size         ASC
    ) AS within_movie_rank
  FROM content_source cs
  JOIN movie_source ms ON ms.sourceId = cs.id
  JOIN movie_progress mp ON mp.movieId = ms.movieId
  JOIN kept_rank kr ON kr.movieId = ms.movieId AND kr.sourceId = cs.id AND kr.score_rank <= ${filesForTitle("'m'", 'ms.movieId')}
  WHERE cs.file IS NULL
    -- An http source has no torrent file to fetch: it would hold its place in every batch.
    AND cs.transport = 'torrent'
    AND cs.quality != ${THREED_QUALITY_INDEX}
),
-- A source shared by several movies keeps only its most urgent ranking.
deduped AS (
  SELECT
    ranked.*,
    ROW_NUMBER() OVER (
      PARTITION BY id
      ORDER BY within_movie_rank ASC, completion_ratio ASC
    ) AS duplicate_rank
  FROM ranked
)
SELECT id, total_src, done_src, completion_ratio, is_playable, within_movie_rank
FROM deduped
WHERE duplicate_rank = 1
ORDER BY
  within_movie_rank ASC,
  completion_ratio  ASC,
  is_playable       DESC
LIMIT ?
`,
      [minBrPerGb, minBcWcRatio, ...quotaParams(quota), batchSize]
    );

    /* === 2. Hydrate entities (runs all transformers) ============== */
    const ids = rawRows.map((r: SourceToProcessMetadata) => r.id);
    const entities = await this.repository.find({ where: { id: In(ids) } });
    const entityById = new Map<number, ContentSource>(entities.map(e => [e.id, e]));

    /* === 3. Merge & keep original order =========================== */
    const merged: (ContentSource & SourceToProcessMetadata)[] = rawRows.map(
      (r: SourceToProcessMetadata) => {
        const base = entityById.get(r.id)!; // transformers applied
        return {
          ...base,
          total_src: r.total_src,
          done_src: r.done_src,
          completion_ratio: r.completion_ratio,
          is_playable: r.is_playable,
          within_movie_rank: r.within_movie_rank,
        };
      }
    );

    return merged;
  }

  /**
   * Update source metadata (sourceType and sourceUploadedAt)
   */
  updateSourceMetadata(
    sourceId: number,
    updateData: { sourceType?: Source | null; sourceUploadedAt?: Date }
  ) {
    return this.repository.update(sourceId, updateData);
  }

  /**
   * Recompute streaming scores that were never calculated (rows stored before scoring was
   * wired in); later stats checks keep them current.
   */
  async backfillStreamingScores(batchSize = 500): Promise<number> {
    // One transaction: a commit per row would make startup crawl on a large library.
    return this.db.transaction(async manager => {
      const repository = manager.getRepository(ContentSource);
      let updated = 0;
      for (;;) {
        const sources = await repository.find({
          select: SCORE_FIELDS,
          where: { streamingScore: 0 },
          order: { id: 'ASC' },
          take: batchSize,
        });
        const scored = sources
          .map(source => ({ id: source.id, streamingScore: calculateStreamingScore(source) }))
          .filter(source => source.streamingScore > 0);
        for (const { id, streamingScore } of scored) {
          await repository.update(id, { streamingScore });
        }
        updated += scored.length;
        // Rows that still score 0 (no seeds, unknown everything) would be fetched forever.
        if (sources.length < batchSize || scored.length === 0) return updated;
      }
    });
  }

  /** Recalculates the stored score of every source with no seeders; returns how many changed. */
  async rescoreUnseededSources(batchSize = 500): Promise<number> {
    return this.db.transaction(async manager => {
      const repository = manager.getRepository(ContentSource);
      let updated = 0;
      let after = 0;
      for (;;) {
        const sources = await repository.find({
          select: [...SCORE_FIELDS, 'streamingScore'],
          // Unknown seeders score like none
          where: [
            { broadcasters: 0, id: MoreThan(after) },
            { broadcasters: IsNull(), id: MoreThan(after) },
          ],
          order: { id: 'ASC' },
          take: batchSize,
        });
        for (const source of sources) {
          const streamingScore = calculateStreamingScore(source);
          if (streamingScore === source.streamingScore) continue;
          await repository.update(source.id, { streamingScore });
          updated++;
        }
        if (sources.length < batchSize) return updated;
        after = sources[sources.length - 1].id;
      }
    });
  }
}
