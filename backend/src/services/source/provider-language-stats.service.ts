import type { Database } from '@database/database';
import type { ProviderSearch, SearchCategory } from '@entities/provider-search.entity';
import type {
  ProviderStatsRepository,
  UnitSourceRow,
} from '@repositories/provider-stats.repository';
import { streamLanguageCode } from '@utils/stream-language.util';

/** The latest episodes of a show that count more: a provider's recent form. */
const RECENT_UNITS = 3;
/** How much the recent episodes weigh against the whole show, once it has more than those. */
const RECENT_WEIGHT = 0.6;
/** How many of a category's latest provider searches its stats are taken from. */
const CATEGORY_SEARCHES = 3000;
const CATEGORY_TTL_MS = 3600_000;

/**
 * How many releases in the language a provider brings per episode, as bands: providers in the
 * same band are as good, and are tried in random order so they share the load.
 * 0: none, 1: under one, 2: one to under three, 3: three to under ten, 4: ten or more.
 */
export function bandOf(perUnit: number): number {
  if (perUnit <= 0) return 0;
  if (perUnit < 1) return 1;
  if (perUnit < 3) return 2;
  if (perUnit < 10) return 3;
  return 4;
}

/**
 * What a source says about a language: 1 when a probed file has it, half when only its name
 * suggests it (names are often wrong: `MULTi` may be subtitles), 0 when probed files lack it.
 * `lacks` marks a probe proving the name wrong or the language absent.
 */
export function languageWeight(
  row: Pick<UnitSourceRow, 'estimate' | 'probed'>,
  language: string
): { weight: number; lacks: boolean } {
  const probed = row.probed?.map(streamLanguageCode) ?? [];
  const estimated = row.estimate?.map(streamLanguageCode) ?? [];
  if (probed.includes(language)) return { weight: 1, lacks: false };
  if (probed.length && !probed.includes('und')) return { weight: 0, lacks: true };
  return { weight: estimated.includes(language) ? 0.5 : 0, lacks: false };
}

export interface ProviderBand {
  providerId: string;
  band: number;
  /** Releases in the language per searched episode (recent ones weigh more). */
  perUnit: number;
}

/**
 * Each provider's band for a language, from the units it was asked for (ordered oldest first)
 * and the sources it returned for them. A unit it returned nothing for counts as none. When probes
 * of its recent units prove the language missing more often than present, it drops a band.
 * `recentUnits` are one title's latest episodes; 0 (across a category's titles) weighs all
 * alike and drops none.
 */
export function providerBands(
  searches: ReadonlyArray<Pick<ProviderSearch, 'providerId' | 'unit'>>,
  sources: readonly UnitSourceRow[],
  language: string,
  recentUnits = RECENT_UNITS
): ProviderBand[] {
  const value = new Map<string, { weight: number; has: number; lacks: number }>();
  const seen = new Set<string>();
  for (const row of sources) {
    // A source linked to an episode by two files counts once
    const id = `${row.unit}|${row.providerId}|${row.sourceId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const key = `${row.unit}|${row.providerId}`;
    const entry = value.get(key) ?? { weight: 0, has: 0, lacks: 0 };
    const { weight, lacks } = languageWeight(row, language);
    entry.weight += weight;
    if (weight === 1) entry.has++;
    if (lacks) entry.lacks++;
    value.set(key, entry);
  }
  const byProvider = new Map<string, string[]>();
  for (const search of searches)
    byProvider.set(search.providerId, [...(byProvider.get(search.providerId) ?? []), search.unit]);
  return [...byProvider].map(([providerId, units]) => {
    const values = units.map(unit => value.get(`${unit}|${providerId}`));
    const mean = (list: typeof values) =>
      list.reduce((sum, entry) => sum + (entry?.weight ?? 0), 0) / Math.max(list.length, 1);
    const recent = recentUnits ? values.slice(-recentUnits) : [];
    const perUnit =
      recentUnits && values.length > recentUnits
        ? RECENT_WEIGHT * mean(recent) + (1 - RECENT_WEIGHT) * mean(values)
        : mean(values);
    const has = recent.reduce((sum, entry) => sum + (entry?.has ?? 0), 0);
    const lacks = recent.reduce((sum, entry) => sum + (entry?.lacks ?? 0), 0);
    const band = Math.max(0, bandOf(perUnit) - (lacks > has ? 1 : 0));
    return { providerId, band, perUnit };
  });
}

/** Best band first, providers within a band shuffled; band 0 left out. */
export function preferenceOrder(bands: readonly ProviderBand[], random = Math.random): string[] {
  const byBand = new Map<number, string[]>();
  for (const { providerId, band } of bands)
    if (band > 0) byBand.set(band, [...(byBand.get(band) ?? []), providerId]);
  return [...byBand.keys()]
    .sort((a, b) => b - a)
    .flatMap(band => {
      const list = [...byBand.get(band)!];
      for (let index = list.length - 1; index > 0; index--) {
        const other = Math.floor(random() * (index + 1));
        [list[index], list[other]] = [list[other]!, list[index]!];
      }
      return list;
    });
}

export interface SearchPlan {
  /** Providers to ask first, best band first. */
  preferProviders: string[];
  showPreferenceCount?: number;
  /** Ask every provider: the title has no searches yet to learn from. */
  exhaustive: boolean;
}

/**
 * Learns which providers bring releases in each audio language, from the sources they returned
 * (`source_provider`, with each source's estimated and probed languages) and what they were asked
 * for (`provider_search`), and plans searches with it. A show's own episodes decide; providers it
 * hasn't asked yet take their standing across its category (anime, TV, movies).
 */
export class ProviderLanguageStatsService {
  private readonly repository: ProviderStatsRepository;
  private readonly categoryCache = new Map<
    string,
    { at: number; bands: Promise<ProviderBand[]> }
  >();

  constructor(
    db: Database,
    private readonly random: () => number = Math.random,
    private readonly now: () => number = Date.now
  ) {
    this.repository = db.getProviderStatsRepository();
  }

  /** A show's episode search: the providers to ask first for `language`, and whether to ask all. */
  async planEpisode(showTmdbId: number, language: string | undefined): Promise<SearchPlan> {
    const searches = await this.repository.searchesOf(showTitle(showTmdbId));
    // The show's first search asks everyone: what it finds is what the next ones learn from
    if (!searches.length) return { preferProviders: [], exhaustive: true };
    if (!language) return { preferProviders: [], exhaustive: false };
    const wanted = streamLanguageCode(language);
    const ordered = [...searches].sort((a, b) => a.position - b.position);
    const own = providerBands(ordered, await this.repository.sourcesOf(units(ordered)), wanted);
    const category = searches.find(search => search.category)?.category ?? null;
    const known = new Set(own.map(band => band.providerId));
    const others = category
      ? (await this.categoryBands(category, wanted)).filter(band => !known.has(band.providerId))
      : [];
    const show = preferenceOrder(own, this.random);
    return {
      preferProviders: [...show, ...preferenceOrder(others, this.random)],
      showPreferenceCount: show.length,
      exhaustive: false,
    };
  }

  /** A movie's search: the providers that bring `language` for movies, best first. */
  async planMovie(language: string | undefined): Promise<SearchPlan> {
    if (!language) return { preferProviders: [], exhaustive: false };
    const bands = await this.categoryBands('movie', streamLanguageCode(language));
    return { preferProviders: preferenceOrder(bands, this.random), exhaustive: false };
  }

  /** Record the providers that returned a source. */
  addSourceProviders(sourceId: number, providerIds: readonly string[]): Promise<void> {
    return this.repository.addSourceProviders(sourceId, providerIds);
  }

  /** Credit the providers with the source for the episode (`e:<id>`) or movie (`m:<id>`) searched. */
  addUnitSourceProviders(
    unit: string,
    sourceId: number,
    providerIds: readonly string[]
  ): Promise<void> {
    return this.repository.addUnitSourceProviders(unit, sourceId, providerIds);
  }

  /** Record the providers a search of an episode asked. */
  recordEpisodeSearch(search: {
    episodeId: number;
    showTmdbId: number;
    seasonNumber: number;
    episodeNumber: number;
    providerIds: readonly string[];
    category?: SearchCategory;
    /** Providers some of whose sources could not be credited for the episode. */
    unattributed?: readonly string[];
  }): Promise<void> {
    return this.repository.recordSearch({
      unit: `e:${search.episodeId}`,
      title: showTitle(search.showTmdbId),
      position: search.seasonNumber * 10000 + search.episodeNumber,
      category: search.category ?? null,
      providerIds: search.providerIds,
      ...(search.unattributed?.length ? { unattributed: search.unattributed } : {}),
    });
  }

  /** Record the providers a search of a movie asked. */
  recordMovieSearch(search: {
    movieId: number;
    providerIds: readonly string[];
    category?: SearchCategory;
    /** Providers some of whose sources could not be credited for the movie. */
    unattributed?: readonly string[];
  }): Promise<void> {
    return this.repository.recordSearch({
      unit: `m:${search.movieId}`,
      title: `m:${search.movieId}`,
      position: 0,
      category: search.category ?? 'movie',
      providerIds: search.providerIds,
      ...(search.unattributed?.length ? { unattributed: search.unattributed } : {}),
    });
  }

  /** A category's bands, from its latest searches; kept an hour. */
  private categoryBands(category: SearchCategory, language: string): Promise<ProviderBand[]> {
    const key = `${category}|${language}`;
    const cached = this.categoryCache.get(key);
    if (cached && this.now() - cached.at < CATEGORY_TTL_MS) return cached.bands;
    const bands = (async () => {
      const searches = (await this.repository.latestOf(category, CATEGORY_SEARCHES)).reverse();
      // The latest searches are of unrelated titles: no recent form to weigh.
      return providerBands(searches, await this.repository.sourcesOf(units(searches)), language, 0);
    })();
    // A failed read isn't kept; a newer one that replaced it stays.
    bands.catch(() => {
      if (this.categoryCache.get(key)?.bands === bands) this.categoryCache.delete(key);
    });
    this.categoryCache.set(key, { at: this.now(), bands });
    return bands;
  }
}

const showTitle = (tmdbId: number) => `s:${tmdbId}`;
const units = (searches: readonly Pick<ProviderSearch, 'unit'>[]) => [
  ...new Set(searches.map(search => search.unit)),
];
