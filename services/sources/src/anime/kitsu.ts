import type { Store } from '../db/store';
import type { HttpClient } from '../http/http-client';

export const KITSU_URL = 'https://kitsu.io/api/edge';

const DAY = 86_400_000;
/** Sequels followed at most from the mapped entry ("Part 2" → "Part 3" → …). */
const MAX_HOPS = 3;
/** How far a Kitsu episode's air date may be from the one asked for and still be it. */
const AIRDATE_TOLERANCE = 7 * DAY;
const SERIES = new Set(['TV', 'ONA', 'OVA']);
/** How long a search waits for Kitsu before taking the numbering as it is. */
const LOOKUP_TIMEOUT_MS = 4000;

/** What Kitsu says about an entry, cached: its episode count and its series sequels. */
interface KitsuEntry {
  episodeCount: number | null;
  finished: boolean;
  sequels: number[];
}

export interface KitsuEpisode {
  kitsuId: number;
  episode: number;
}

interface JsonApi<T> {
  data: T;
  included?: { id: string; type: string; attributes?: Record<string, unknown> }[];
  links?: { next?: string };
}

/** Pages of an entry's relations read at most (10 relations each). */
const MAX_RELATION_PAGES = 5;

interface Relation {
  attributes: { role?: string };
  relationships: { destination: { data: { type: string; id: string } } };
}

/**
 * Finds an AniList/AniDB entry's episode in Kitsu's numbering, which stream addons (Torrentio)
 * are asked in. Kitsu sometimes splits an entry: AniList's "Stone Ocean Part 2" (26 episodes)
 * is Kitsu's Part 2 (12) and Part 3 (14), so its episode 13 is `kitsu:<Part 3>:1`. Episodes past
 * the mapped entry's end are counted on along its sequels; the result is checked against the
 * episode's air date when both sides have one.
 */
export class KitsuEpisodes {
  constructor(
    private readonly http: HttpClient,
    private readonly store: Store,
    private readonly url = KITSU_URL
  ) {}

  /**
   * The Kitsu entry and number of `episode` (within the entry Kitsu id `kitsuId` is mapped to).
   * Null when Kitsu does not have it, it is ambiguous (several sequels), or the air dates
   * disagree. Without Kitsu (turned off, unreachable or slower than `LOOKUP_TIMEOUT_MS`) the
   * numbering is taken as it is.
   */
  async locate(
    kitsuId: number,
    episode: number,
    airDate: string | null | undefined,
    signal: AbortSignal
  ): Promise<KitsuEpisode | null> {
    if (!this.url) return { kitsuId, episode };
    const lookup = AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
    try {
      let id = kitsuId;
      let number = episode;
      for (let hop = 0; ; hop++) {
        const entry = await this.entry(id, lookup);
        // Still airing, or no count: Kitsu numbers it as the entry does.
        if (entry.episodeCount === null || number <= entry.episodeCount) break;
        if (hop >= MAX_HOPS || entry.sequels.length !== 1) return null;
        number -= entry.episodeCount;
        id = entry.sequels[0]!;
      }
      const asked = airDate ? Date.parse(airDate) : NaN;
      if (Number.isFinite(asked)) {
        const aired = await this.airdate(id, number, lookup);
        if (aired !== null && Math.abs(aired - asked) > AIRDATE_TOLERANCE) return null;
      }
      return { kitsuId: id, episode: number };
    } catch {
      if (signal.aborted) return null;
      return { kitsuId, episode };
    }
  }

  private async entry(id: number, signal: AbortSignal): Promise<KitsuEntry> {
    const key = `kitsu:${id}`;
    const cached = this.store.animeCache<KitsuEntry>(key);
    if (cached) return cached;
    const [anime, relations] = await Promise.all([
      this.get<{ attributes: { episodeCount?: number | null; status?: string } }>(
        `/anime/${id}?fields[anime]=episodeCount,status`,
        signal
      ),
      this.relations(id, signal),
    ]);
    const subtype = new Map(
      (relations.included ?? [])
        .filter(item => item.type === 'anime')
        .map(item => [item.id, String(item.attributes?.subtype ?? '')])
    );
    const sequels = relations.data
      .filter(relation => relation.attributes.role === 'sequel')
      .map(relation => relation.relationships.destination.data)
      .filter(dest => dest.type === 'anime' && SERIES.has(subtype.get(dest.id) ?? ''))
      .map(dest => Number(dest.id));
    const finished = anime.data.attributes.status === 'finished';
    const entry: KitsuEntry = {
      episodeCount: finished ? (anime.data.attributes.episodeCount ?? null) : null,
      finished,
      sequels,
    };
    this.store.putAnimeCache(key, entry, finished ? 7 * DAY : DAY / 2);
    return entry;
  }

  /**
   * Every page of an entry's relations: a sequel on a later page counts too (two are ambiguous).
   * Past `MAX_RELATION_PAGES` the entry fails, and its numbering is taken as it is.
   */
  private async relations(id: number, signal: AbortSignal): Promise<JsonApi<Relation[]>> {
    const all: JsonApi<Relation[]> = { data: [], included: [] };
    let url: string | undefined =
      `${this.url}/anime/${id}/media-relationships?include=destination&fields[anime]=subtype`;
    for (let page = 0; url; page++) {
      if (page >= MAX_RELATION_PAGES) throw new Error(`Kitsu entry ${id} has too many relations`);
      const response: JsonApi<Relation[]> = await this.getUrl<Relation[]>(url, signal);
      all.data.push(...response.data);
      all.included!.push(...(response.included ?? []));
      // Only pages of Kitsu's own API are followed.
      url = response.links?.next?.startsWith(this.url) ? response.links.next : undefined;
    }
    return all;
  }

  /** When Kitsu says an episode aired; null when it does not say. */
  private async airdate(id: number, number: number, signal: AbortSignal): Promise<number | null> {
    const key = `kitsu:${id}:ep:${number}`;
    let found = this.store.animeCache<{ airdate: string | null }>(key);
    if (!found) {
      const response = await this.get<{ attributes: { airdate?: string | null } }[]>(
        `/anime/${id}/episodes?filter[number]=${number}&fields[episodes]=airdate`,
        signal
      );
      found = { airdate: response.data[0]?.attributes.airdate ?? null };
      this.store.putAnimeCache(key, found, 7 * DAY);
    }
    const time = found.airdate ? Date.parse(found.airdate) : NaN;
    return Number.isFinite(time) ? time : null;
  }

  private get<T>(path: string, signal: AbortSignal): Promise<JsonApi<T>> {
    return this.getUrl<T>(`${this.url}${path}`, signal);
  }

  private getUrl<T>(url: string, signal: AbortSignal): Promise<JsonApi<T>> {
    return this.http.json<JsonApi<T>>(url, {
      signal,
      perMinute: 60,
      headers: { accept: 'application/vnd.api+json' },
    });
  }
}
