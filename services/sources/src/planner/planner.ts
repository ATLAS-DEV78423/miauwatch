import {
  type ProviderSearchTiming,
  redactSourceIdentifiers,
  type SourceCandidate,
  type SourceSearchItem,
  type SourceSearchRequest,
} from '@miauwatch/service-contracts';

import type { AnimeResolver } from '../anime/resolver';
import type { SourcesConfigService } from '../config/config.service';
import { BudgetExceeded, ProviderCoolingDown, type Store } from '../db/store';
import { HttpClient, RateLimitError } from '../http/http-client';
import { mergeCandidate, toCandidate } from '../normalize/candidate';
import { providerHttp } from '../providers/budget';
import type { Registry } from '../providers/registry';
import type { Provider, ProviderQuery, RawResult } from '../providers/types';
import { SingleFlight } from '../util/single-flight';
import { builtForAnime, variantsFor } from './query-variants';
import { isSufficient } from './sufficiency';
/** A failure's message as a search summary reports it: no query strings (API keys), no hashes. */
const failureMessage = (error: unknown) =>
  redactSourceIdentifiers(error instanceof Error ? error.message : String(error))
    .replace(/\?\S*/g, '?…')
    .slice(0, 160);

export class Planner {
  private flights = new SingleFlight();
  constructor(
    private store: Store,
    private registry: Registry,
    private config: SourcesConfigService,
    private http: HttpClient,
    private now = Date.now,
    private anime?: AnimeResolver
  ) {}
  /**
   * One provider asked again, live, for the query that found an http source: the cached answer
   * holds the same expired links. Rate-limited and budgeted like an interactive search; the fresh
   * answer replaces the cached one. Concurrent renewals of one query share a single ask. A
   * provider in its failure cooldown is not asked, as a search would skip it.
   */
  async renew(provider: Provider, query: ProviderQuery, signal: AbortSignal): Promise<RawResult[]> {
    const row = this.store.providers().find(r => r.id === provider.id);
    if ((row?.cooldown_until ?? 0) > this.now()) throw new ProviderCoolingDown(provider.id);
    const key = JSON.stringify(query);
    const result = await this.flights.runCancelable(
      `${provider.id}:renew:${key}`,
      signal,
      async sharedSignal => {
        const scoped = providerHttp(this.http, this.store, provider, sharedSignal, 'interactive');
        const page = await provider.search(query, { signal: sharedSignal, http: scoped });
        // The provider answered: its failures are cleared, as after a search.
        this.store.success(provider.id);
        // The shortest search TTL: a renewed link is the kind that expires. An empty answer
        // expires the cached page at once, so a search doesn't offer the file that's gone.
        this.store.putCache(provider.id, key, page, page.results.length ? 1800_000 : 0);
        return page;
      }
    );
    return result.results;
  }

  async *search(
    request: SourceSearchRequest,
    signal: AbortSignal
  ): AsyncGenerator<SourceSearchItem> {
    const [all, anime] = await Promise.all([
      this.registry.providers(),
      this.anime?.resolve(request, signal) ?? null,
    ]);
    const isAnime = !!(request.media.isAnime || anime);
    const kind = request.media.kind === 'movie' ? 'movie' : 'tv';
    const providers = all.filter(
      p =>
        (p.caps[kind].length || (isAnime && p.caps.anime.length)) &&
        (!request.transport || (p.transports ?? ['torrent']).includes(request.transport))
    );
    const seen = new Map<string, SourceCandidate>();
    const searched = new Set<string>(),
      failed = new Set<string>(),
      skipped = new Set<string>();
    const retryTimes: number[] = [];
    const startedAt = this.now();
    const timings: Record<string, ProviderSearchTiming> = {};
    // A search in a language is remembered apart: it doesn't stand for the title's own search.
    // So is a search for one transport: searching torrents doesn't stand for having asked for
    // http, whose only capable provider may be the one the torrent search just asked.
    const memoryKey = `${request.media.kind === 'movie' ? 'movie' : 'tv'}:${request.media.tmdbId}${kind === 'tv' ? `:s${request.season}:e${request.episode}` : ''}${request.language ? `:lang:${request.language}` : ''}${request.transport ? `:transport:${request.transport}` : ''}`;
    const audioScope =
      request.audioLanguage && !request.language ? ':audio:' + request.audioLanguage : '';
    const preferHttp = request.preferHttp && request.acceptHttp && request.transport !== 'torrent';
    const coverageKey = memoryKey + audioScope + (preferHttp ? ':prefer-http' : '');
    const ttl =
      kind === 'movie'
        ? 12 * 3600_000
        : request.airDate && this.now() - Date.parse(request.airDate) < 7 * 86400_000
          ? 1800_000
          : 86400_000;
    // A search in a language, or an exhaustive one, looks for every release, not for enough to
    // play: an anime's first tier (AnimeTosho, Nyaa) can be enough with Japanese audio alone.
    const sufficient = () =>
      !request.language &&
      !request.exhaustive &&
      isSufficient(request, [...seen.values()], {
        minSeeders: this.config.number('SOURCES_MIN_SEEDERS'),
        movieMinHealthy: this.config.number('SOURCES_MOVIE_MIN_HEALTHY'),
        anime: isAnime,
      });
    const queue: SourceCandidate[] = [];
    let wake: (() => void) | undefined;
    const emit = (c: SourceCandidate) => {
      const previous = seen.get(c.hash);
      const priority = (id: string) =>
        this.store.providers().find(p => p.id === id)?.priority ?? Infinity;
      const merged = previous
        ? priority(c.provider) < priority(previous.provider)
          ? mergeCandidate(c, previous)
          : mergeCandidate(previous, c)
        : c;
      seen.set(c.hash, merged);
      queue.push(merged);
      wake?.();
    };
    const run = async (provider: Provider) => {
      const row = this.store.providers().find(r => r.id === provider.id)!;
      const memory = this.store.memory(coverageKey, provider.id);
      if (
        (row.cooldown_until ?? 0) > this.now() ||
        (provider.requiresFlareSolverr && !this.config.value('FLARESOLVERR_URL')) ||
        ((request.supplemental || request.skipProviders?.includes(provider.id)) &&
          memory &&
          memory.searched_at + ttl > this.now())
      ) {
        skipped.add(provider.id);
        const cooling = (row.cooldown_until ?? 0) > this.now();
        if (cooling) retryTimes.push(row.cooldown_until!);
        timings[provider.id] = {
          outcome: 'skipped',
          reason: cooling
            ? 'cooldown'
            : provider.requiresFlareSolverr && !this.config.value('FLARESOLVERR_URL')
              ? 'flaresolverr'
              : 'searched_recently',
        };
        return;
      }
      let count = 0;
      const timing: ProviderSearchTiming = {
        outcome: 'searched',
        startMs: this.now() - startedAt,
        queries: 0,
        cached: 0,
        releases: 0,
      };
      timings[provider.id] = timing;
      const finish = (outcome: ProviderSearchTiming['outcome'], extra = {}) => {
        Object.assign(timing, extra, {
          outcome,
          durationMs: this.now() - startedAt - timing.startMs!,
          releases: count,
        });
        try {
          this.store.recordSearch(provider.id, outcome);
        } catch {
          console.warn('Sources: could not record provider search history');
        }
      };
      try {
        for (const variant of variantsFor(provider, request, anime)) {
          for (
            let page = 1;
            page <= (provider.caps[variant.query.kind].includes('page') ? provider.maxPages : 1);
            page++
          ) {
            signal.throwIfAborted();
            if (sufficient()) break;
            const query = {
              ...variant.query,
              ...(provider.caps[variant.query.kind].includes('page') ? { page } : {}),
            };
            const key = JSON.stringify(query);
            const cached = this.store.cache(provider.id, key);
            timing.queries!++;
            if (cached) timing.cached!++;
            const result =
              cached ??
              (await this.flights.runCancelable(
                `${provider.id}:${request.purpose}:${key}`,
                signal,
                async sharedSignal => {
                  const scoped = providerHttp(
                    this.http,
                    this.store,
                    provider,
                    sharedSignal,
                    request.purpose
                  );
                  const result = await provider.search(query, {
                    signal: sharedSignal,
                    http: scoped,
                  });
                  this.store.putCache(
                    provider.id,
                    key,
                    result,
                    result.results.length ? ttl : 2 * 3600_000
                  );
                  return result;
                }
              ));
            const candidates = result.results
              .map(raw =>
                toCandidate(
                  raw,
                  provider,
                  variant.matchedBy,
                  query,
                  request,
                  this.store.seal,
                  anime
                )
              )
              .filter((c): c is SourceCandidate => c !== null);
            const hasMore = result.hasMore;
            for (const c of candidates) {
              count++;
              emit(c);
            }
            if (!hasMore) break;
          }
          if (sufficient()) break;
        }
        searched.add(provider.id);
        finish('searched');
        this.store.remember(coverageKey, provider.id, count);
        this.store.success(provider.id);
      } catch (error) {
        if (signal.aborted) {
          finish('aborted');
          return;
        }
        if (error instanceof BudgetExceeded || error instanceof RateLimitError) {
          finish('skipped', {
            reason: error instanceof RateLimitError ? 'rate_limited' : 'budget',
          });
          skipped.add(provider.id);
          retryTimes.push(
            error instanceof RateLimitError
              ? error.retryAt
              : Date.parse(this.store.day()) + 86400_000
          );
        } else {
          finish('failed', { reason: 'error', error: failureMessage(error) });
          failed.add(provider.id);
          this.store.failure(provider.id, error);
        }
      }
    };
    // Providers the caller wants first (the best for the viewer's audio language), each asked on
    // its own: one that answers with enough spares the others, which is how ties share the load.
    const wanted = request.language ?? request.audioLanguage;
    const learned = request.preferProviders ?? [];
    const showCount = request.showPreferenceCount ?? 0;
    const matches = wanted ? providers.filter(p => p.targetLanguages?.includes(wanted)) : [];
    const preferredIds = new Set([
      ...learned.slice(0, showCount),
      ...matches.map(p => p.id),
      ...learned.slice(showCount),
    ]);
    const preferred = [...preferredIds]
      .map(id => providers.find(p => p.id === id))
      .filter((p): p is Provider => !!p);

    // Anime: providers with an anime category (Nyaa) or built for anime (AnimeTosho) join the
    // first tier. A general indexer's release can look healthy enough to stop the search, while
    // the anime providers have the fansub releases. Within a tier, built-for-anime ones go first.
    const animeRank = (p: Provider) =>
      !isAnime || !p.caps.anime.length ? 0 : builtForAnime(p, kind) ? 2 : 1;
    const animeFirst = (p: Provider) => animeRank(p) > 0;
    const ordered = providers
      .filter(p => !preferred.includes(p))
      .map(p => ({
        p,
        // Explicit matches are already preferred. A tracker locale only promotes a match.
        group: !wanted
          ? 'general'
          : p.targetLanguages?.length
            ? 'fallback'
            : p.languageHint === wanted
              ? 'hint'
              : 'general',
        priority: this.store.providers().find(r => r.id === p.id)!.priority,
      }));
    const tiers: Provider[][] = [];
    for (const name of ['hint', 'general', 'fallback']) {
      const group = ordered.filter(item => item.group === name);
      const firstTier = Math.min(
        ...group.filter(({ p }) => !animeFirst(p)).map(({ priority }) => Math.floor(priority / 10))
      );
      const byPriority = new Map<number, Provider[]>();
      for (const { p, priority } of group.sort((a, b) => a.priority - b.priority)) {
        const key =
          animeFirst(p) && Number.isFinite(firstTier) ? firstTier : Math.floor(priority / 10);
        byPriority.set(key, [...(byPriority.get(key) ?? []), p]);
      }
      tiers.push(...byPriority.values());
    }
    for (const tier of tiers)
      tier.sort(
        (a, b) =>
          animeRank(b) - animeRank(a) ||
          Number(b.caps[kind].some(p => ['imdbid', 'tmdbid', 'tvdbid'].includes(p))) -
            Number(a.caps[kind].some(p => ['imdbid', 'tmdbid', 'tvdbid'].includes(p)))
      );
    if (preferHttp) {
      const http = (p: Provider) => !!p.transports?.includes('http');
      preferred.sort((a, b) => Number(http(b)) - Number(http(a)));
      tiers.sort((a, b) => Number(b.some(http)) - Number(a.some(http)));
    }
    // Direct links are few and often dead, and someone is waiting: everyone is asked at once.
    const groups =
      request.transport === 'http' && request.purpose === 'interactive'
        ? [[...preferred, ...tiers.flat()]]
        : [...preferred.map(p => [p]), ...tiers];
    if (request.purpose === 'background') {
      for (const tier of groups) {
        tier.sort((a, b) => {
          const ratio = (p: Provider) =>
            p.rate.dailyBudget === null ? 1 : 1 - this.store.usage(p.id) / p.rate.dailyBudget;
          return (
            animeRank(b) - animeRank(a) ||
            ratio(b) - ratio(a) ||
            (this.store.providers().find(r => r.id === a.id)!.last_used_at ?? 0) -
              (this.store.providers().find(r => r.id === b.id)!.last_used_at ?? 0)
          );
        });
        for (const p of tier) {
          if (signal.aborted || sufficient()) break;
          await run(p);
          while (queue.length) yield { type: 'candidate', candidate: queue.shift()! };
        }
        if (signal.aborted || sufficient()) break;
      }
    } else {
      let index = 0;
      const running = new Set<Promise<void>>();
      let next = this.now();
      // A slow language provider must not block fallback discovery during startup.
      const hedging = () => !!request.audioLanguage || index > preferred.length;
      try {
        while (!signal.aborted && (index < groups.length || running.size)) {
          if (
            index < groups.length &&
            !sufficient() &&
            ((hedging() && this.now() >= next) || running.size === 0)
          ) {
            for (const p of groups[index++]) {
              const task = run(p).finally(() => {
                running.delete(task);
                wake?.();
              });
              running.add(task);
            }
            next = this.now() + this.config.number('SOURCES_HEDGE_MS');
          }
          while (queue.length) yield { type: 'candidate', candidate: queue.shift()! };
          if (!running.size && (sufficient() || index === groups.length)) break;
          await new Promise<void>(resolve => {
            const timer = setTimeout(
              done,
              Math.max(
                1,
                index < groups.length && !sufficient() && hedging() ? next - this.now() : 1000
              )
            );
            function done() {
              clearTimeout(timer);
              signal.removeEventListener('abort', done);
              resolve();
            }
            wake = done;
            signal.addEventListener('abort', done, { once: true });
          });
        }
      } finally {
        await Promise.allSettled(running);
      }
      while (queue.length) yield { type: 'candidate', candidate: queue.shift()! };
    }
    const complete = providers.every(
      p =>
        searched.has(p.id) ||
        (this.store.memory(coverageKey, p.id)?.searched_at ?? 0) + ttl > this.now()
    );
    let retryAfter: string | null = null;
    if (request.purpose === 'background') {
      const recent =
        kind === 'movie'
          ? request.media.releaseDate
            ? this.now() - Date.parse(request.media.releaseDate) < 90 * 86400_000
            : !!request.media.year && request.media.year >= new Date(this.now()).getUTCFullYear()
          : !!request.airDate && this.now() - Date.parse(request.airDate) < 14 * 86400_000;
      let retry =
        this.now() +
        (kind === 'movie'
          ? recent
            ? 6 * 3600_000
            : 7 * 86400_000
          : recent
            ? 2 * 3600_000
            : 3 * 86400_000);
      if (retryTimes.length) retry = Math.min(retry, ...retryTimes);
      retryAfter = new Date(retry).toISOString();
    }
    // Eligible providers never asked: the search had enough before their turn.
    for (const provider of providers) timings[provider.id] ??= { outcome: 'not_needed' };
    yield {
      type: 'summary',
      providersSearched: [...searched],
      providersFailed: [...failed],
      providersSkipped: [...skipped],
      complete,
      retryAfter,
      category: isAnime ? 'anime' : kind,
      providers: timings,
    };
  }
}
