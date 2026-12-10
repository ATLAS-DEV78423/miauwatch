import { logger } from '@logger';
import parseTorrent from 'parse-torrent';

import type { ContentSource } from '@entities/content-source.entity';
import type { CatalogClientService } from '@services/catalog/catalog-client.service';
import { MIRROR_LANGUAGE } from '@services/media/mirror-language';
import { isAnimeDetail } from '@utils/media-language.util';
import {
  estimateReleaseLanguages,
  type ReleaseLanguageContext,
  type ReleaseLanguages,
} from '@utils/release-language-estimate.util';

import type { SearchTitlesService } from './search-titles.service';

export type TitleKind = 'movie' | 'show';

/** How long a title's context is reused: its original language and names rarely change. */
const CONTEXT_TTL_MS = 30 * 60_000;
const CONTEXT_CACHE_LIMIT = 500;

/** The context of a title the catalog doesn't know: the name alone is read. */
const UNKNOWN_TITLE: ReleaseLanguageContext = { anime: false, originalLanguage: null };

/**
 * Estimates release languages (`audio_lang_estimate`, `sub_lang_estimate`) with what the catalog
 * knows about the title: whether it's anime, its original language, and its names in English and
 * in the languages the server's profiles use.
 */
export class ReleaseLanguageService {
  private readonly contexts = new Map<
    string,
    { expiresAt: number; context: Promise<ReleaseLanguageContext> }
  >();

  constructor(
    private readonly catalog: Pick<CatalogClientService, 'getMovie' | 'getTVShow'>,
    private readonly searchTitles?: Pick<SearchTitlesService, 'languages'>,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * The title's context; `UNKNOWN_TITLE`'s when the catalog doesn't have it. Rejects when the
   * catalog can't be reached, so nothing is estimated without it.
   */
  contextFor(kind: TitleKind, mediaId: number): Promise<ReleaseLanguageContext> {
    const key = `${kind}:${mediaId}`;
    const cached = this.contexts.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.context;
    const context = this.loadContext(kind, mediaId);
    if (this.contexts.size >= CONTEXT_CACHE_LIMIT) this.contexts.clear();
    this.contexts.set(key, { expiresAt: this.now() + CONTEXT_TTL_MS, context });
    context.catch(() => this.contexts.delete(key));
    return context;
  }

  /** The context, or null (logged) when the catalog can't be reached. */
  async tryContextFor(kind: TitleKind, mediaId: number): Promise<ReleaseLanguageContext | null> {
    try {
      return await this.contextFor(kind, mediaId);
    } catch (error) {
      logger.warn('ReleaseLanguages', `No language context for ${kind} ${mediaId}`, error);
      return null;
    }
  }

  estimate(name: string, context: ReleaseLanguageContext): ReleaseLanguages {
    return estimateReleaseLanguages(name, context);
  }

  /** The estimate as the columns store it. */
  estimateColumns(
    name: string,
    context: ReleaseLanguageContext
  ): Pick<ContentSource, 'audioLangEstimate' | 'subLangEstimate'> {
    const { audio, subtitles } = this.estimate(name, context);
    return { audioLangEstimate: audio, subLangEstimate: subtitles };
  }

  private async loadContext(kind: TitleKind, mediaId: number): Promise<ReleaseLanguageContext> {
    const detailIn = (language: string) =>
      kind === 'movie'
        ? this.catalog.getMovie(mediaId, language)
        : this.catalog.getTVShow(mediaId, language);
    const detail = await detailIn(MIRROR_LANGUAGE);
    if (!detail) return UNKNOWN_TITLE;
    const nameOf = (item: NonNullable<typeof detail>) =>
      item.mediaType === 'movie' ? item.title : item.name;
    const titles = [{ language: MIRROR_LANGUAGE, title: nameOf(detail) }];
    const languages = (await this.searchTitles?.languages().catch(() => [])) ?? [];
    const localized = await Promise.all(
      languages.map(async language => {
        const item = await detailIn(language).catch(() => null);
        return item ? { language, title: nameOf(item) } : null;
      })
    );
    for (const item of localized) if (item) titles.push(item);
    return {
      anime: isAnimeDetail(detail),
      originalLanguage: detail.originalLanguage ?? null,
      titles,
    };
  }
}

/**
 * A stored source's release name: the magnet link's display name, else the torrent's own name,
 * or an http source's file name. Null when none is known.
 */
export async function storedReleaseName(
  source: Partial<Pick<ContentSource, 'filename' | 'transport'>> &
    Pick<ContentSource, 'file' | 'magnetLink'>
): Promise<string | null> {
  if (source.transport === 'http') return source.filename?.trim() || null;
  try {
    const name = new URL(source.magnetLink).searchParams.get('dn')?.trim();
    if (name) return name;
  } catch {
    // Not a parseable magnet link: try the torrent.
  }
  if (!source.file) return null;
  try {
    const parsed = await parseTorrent(source.file);
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    return name || null;
  } catch {
    return null;
  }
}
