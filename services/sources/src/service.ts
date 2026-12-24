import { join } from 'node:path';

import { defineService, type Service } from '@miauwatch/contract';
import { type HttpLink, sources } from '@miauwatch/service-contracts';
import { VpnGuard, vpnSettingsFrom } from '@miauwatch/vpn-guard';
import { z } from 'zod';

import { AnimeLists } from './anime/anime-lists';
import { AnimeResolver } from './anime/resolver';
import { SourcesConfigService } from './config/config.service';
import { openDatabase } from './db/database';
import { TORRENTIO_ID, TORRENTIO_MANIFEST } from './db/migrations';
import { BudgetExceeded, ProviderCoolingDown, Store } from './db/store';
import type { ResolveHost } from './http/destination';
import { type Fetch, HttpClient, RateLimitError } from './http/http-client';
import { httpLink, linkLocations } from './normalize/http-link';
import { Planner } from './planner/planner';
import { AdminError, ProviderAdmin } from './providers/admin';
import { DefinitionIndex } from './providers/cardigann/definition-index';
import { DefinitionStore } from './providers/cardigann/definition-store';
import { parseSources } from './providers/cardigann/sources';
import { disableProviders, preloadProviders } from './providers/preload';
import { Registry } from './providers/registry';
import { ScriptProvider } from './providers/script/script';
import type { Provider, ProviderQuery, RawResult } from './providers/types';
import { CatalogService } from './repositories/catalog.service';
import { RepositoryService } from './repositories/repository.service';
import { TorrentFileService } from './torrent-file/torrent-file.service';
import { createSeal } from './util/seal';

/**
 * The longest provider ID: a Cardigann provider is `<source slug>-<definition ID>`, and a slug made
 * from a hostname can be as long as the hostname (253) before the definition ID (64).
 */
const MAX_PROVIDER_ID_LENGTH = 253 + 1 + 64;
const searchSchema = z
  .object({
    media: z.object({
      kind: z.enum(['movie', 'show']),
      tmdbId: z.number().int().positive(),
      imdbId: z
        .string()
        .regex(/^tt\d+$/)
        .nullable(),
      tvdbId: z.number().int().positive().nullable().optional(),
      title: z.string().trim().min(1).max(500),
      originalTitle: z.string().max(500).optional(),
      localizedTitles: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
      year: z.number().int().min(1800).max(3000).nullable().optional(),
      isAnime: z.boolean().optional(),
      releaseDate: z.string().nullable().optional(),
    }),
    season: z.number().int().nonnegative().optional(),
    episode: z.number().int().positive().optional(),
    airDate: z.string().nullable().optional(),
    purpose: z.enum(['interactive', 'background']),
    skipProviders: z.array(z.string().max(MAX_PROVIDER_ID_LENGTH)).max(1000).optional(),
    audioLanguage: z
      .string()
      .regex(/^[a-z]{2,3}$/)
      .optional(),
    showPreferenceCount: z.number().int().min(0).max(100).optional(),
    preferProviders: z.array(z.string().max(MAX_PROVIDER_ID_LENGTH)).max(100).optional(),
    language: z
      .string()
      .regex(/^[a-z]{2,3}$/)
      .optional(),
    exhaustive: z.boolean().optional(),
    acceptHttp: z.boolean().optional(),
    preferHttp: z.boolean().optional(),
    supplemental: z.boolean().optional(),
    transport: z.enum(['torrent', 'http']).optional(),
  })
  .refine(r => r.media.kind === 'movie' || (r.season !== undefined && r.episode !== undefined));
const httpRefSchema = z.object({ ref: z.string().min(1).max(32000) });
const sealedLinkSchema = z.object({
  // Only a reference sealed for an http source: a torrent's `fileRef` holds a URL with the
  // provider's key or passkey, which must never come back in plain text.
  kind: z.literal('http'),
  provider: z.string(),
  url: z.string(),
  headers: z.record(z.string(), z.unknown()).optional(),
  format: z.unknown().optional(),
  playlist: z.unknown().optional(),
  mirrors: z.unknown().optional(),
  stripPrefixUntilTsSync: z.unknown().optional(),
  // Carried through opaquely like the fields above; `httpLink` re-validates them on resolve.
  subtitles: z.unknown().optional(),
  skip: z.unknown().optional(),
  // What `renewHttp` asks the provider again; absent on refs sealed before renewal existed.
  renew: z
    .object({
      query: z.object({ kind: z.enum(['movie', 'tv', 'anime']) }).passthrough(),
      file: z.string(),
      size: z.number(),
    })
    .optional(),
});

/** An http link's file location, stable across re-signing (only the query changes). */
const linkPath = (url: string): string | null => {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return null;
  }
};
/** The link as media-load gets it: with its provider's connection limit, read live. */
const withConnections = (link: HttpLink, provider: Provider | undefined): HttpLink =>
  provider?.connections ? { ...link, connections: provider.connections } : link;
const fileSchema = z.object({
  hash: z.string().regex(/^[0-9a-fA-F]{40}$|^[0-9a-fA-F]{64}$/),
  fileRef: z.string().max(16000).optional(),
});
export interface SourcesServiceOptions {
  dataDir: string;
  keyFile: string;
  encryptionKey?: string;
  fetch?: Fetch;
  resolveHost?: ResolveHost;
  /** Providers to install and enable at startup: `<definition id>@<source URL>` entries. */
  preloadProviders?: string;
  /** Provider ids to switch off at every startup (test environments). */
  disableProviders?: string;
  /** Use git for GitHub-hosted definitions (the service entrypoint turns this on). */
  useGit?: boolean;
  /** Where to clone a GitHub definitions repository from (tests point this at a local repo). */
  definitionsGitUrl?: (owner: string, repo: string) => string;
  now?: () => number;
  /** Where anime mappings come from (tests point these at fixtures; '' turns mapping off). */
  animeListsUrl?: string;
  aniZipUrl?: string;
  /** Kitsu's API, for its episode numbering ('' takes the mapped numbering as it is). */
  kitsuUrl?: string;
}
export function createSourcesService(options: SourcesServiceOptions): {
  service: Service;
  stop: () => Promise<void>;
} {
  const db = openDatabase(options.dataDir),
    config = new SourcesConfigService(),
    codec = createSeal(options.keyFile, options.encryptionKey);
  const store = new Store(db, codec.seal, codec.open, options.now);
  store.moveTorrentioOptions(TORRENTIO_ID, new URL(TORRENTIO_MANIFEST).origin);
  if (options.preloadProviders) {
    const invalid = preloadProviders(store, options.preloadProviders);
    if (invalid.length)
      console.warn(`Sources: ignored SOURCES_PRELOAD_PROVIDERS entries: ${invalid.join(', ')}`);
  }
  if (options.disableProviders) {
    const unknown = disableProviders(store, options.disableProviders);
    if (unknown.length)
      console.warn(`Sources: unknown SOURCES_DISABLE_PROVIDERS entries: ${unknown.join(', ')}`);
  }
  const http = new HttpClient(
    {
      timeout: () => config.number('SOURCES_REQUEST_TIMEOUT_MS') || 15000,
      flareSolverr: () => config.value('FLARESOLVERR_URL'),
    },
    options.fetch,
    options.now,
    options.resolveHost
  );
  const vpnSettings = (values?: Record<string, string>) =>
    vpnSettingsFrom('SOURCES', key => values?.[key] ?? config.value(key));
  const vpn = new VpnGuard({
      settings: () => vpnSettings(),
      fetchJson: (url, init) => http.json(url, init),
      now: options.now,
    }),
    definitions = new DefinitionStore(
      store,
      http,
      () => parseSources(config.value('CARDIGANN_DEFINITION_SOURCES')).sources,
      options.now,
      {
        gitDir: options.useGit ? join(options.dataDir, 'definitions-git') : undefined,
        gitUrlFor: options.definitionsGitUrl,
      }
    ),
    index = new DefinitionIndex(store, definitions, options.now),
    registry = new Registry(store, config, http, definitions),
    anime = new AnimeResolver(
      new AnimeLists(options.dataDir, http, options.now, options.animeListsUrl),
      store,
      http,
      options.now,
      options.aniZipUrl,
      options.kitsuUrl
    ),
    planner = new Planner(store, registry, config, http, options.now, anime),
    files = new TorrentFileService(http, codec.open, store, registry);
  const admin = new ProviderAdmin(store, registry, http, options.now),
    repositories = new RepositoryService(store, http, () => admin.changed(), options.now),
    catalogs = new CatalogService({
      store,
      http,
      definitions,
      installStremio: (input, signal, catalog) => admin.addStremio(input, signal, catalog),
      viewProvider: row => admin.view(row),
      onChange: () => admin.changed(),
      now: options.now,
    });
  const stopping = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const track = <T>(run: () => T | Promise<T>): Promise<T> => {
    stopping.signal.throwIfAborted();
    const task = Promise.resolve().then(run);
    pending.add(task);
    return task.finally(() => pending.delete(task));
  };
  config.registerProber({
    test: async values => ({
      success: true,
      message: (await vpn.isProtected(undefined, vpnSettings(values)))
        ? 'VPN protected or check disabled'
        : 'VPN unprotected; searches will be blocked',
    }),
  });
  const timer = setInterval(() => {
    store.prune();
    void track(() => repositories.refreshStale(stopping.signal)).catch(() => undefined);
    void track(() => catalogs.refreshStale(stopping.signal)).catch(() => undefined);
  }, 3600_000);
  // Existing repositories become catalogs (discovery only); installed providers are untouched.
  void track(() => catalogs.migrateRepositories(stopping.signal)).catch(error => {
    console.warn(
      `Sources: catalog migration failed: ${error instanceof Error ? error.message : 'unknown error'}`
    );
  });
  timer.unref();
  const syncInterval = () => Math.max(1, config.number('CARDIGANN_SYNC_INTERVAL_MINUTES') || 60);
  const startSync = async (): Promise<void> => {
    try {
      stopping.signal.throwIfAborted();
      const syncing = index.sync(stopping.signal);
      await track(async () => {
        const change = await syncing;
        if (change.added || change.updated || change.removed) admin.changed();
      });
    } catch {
      // Sync failures are reported by the index; cancellation is expected during shutdown.
    }
  };
  // Checked often so the first sync starts soon after the service is configured and a changed
  // interval applies at once; a run only starts when one is due.
  const syncTimer = setInterval(() => {
    if (config.ready && index.due(syncInterval())) void startSync();
  }, 5_000);
  syncTimer.unref();
  const guarded = async <T>(ctx: { fail: unknown }, run: () => T | Promise<T>): Promise<T> => {
    try {
      return await track(run);
    } catch (error) {
      if (error instanceof AdminError)
        return (ctx.fail as (code: string, message: string) => never)(error.code, error.message);
      throw error;
    }
  };
  const service = defineService({
    // Shared secret every connection must present (SERVICE_TOKEN, unset: no check)
    token: process.env.SERVICE_TOKEN || undefined,
    info: {
      id: 'sources',
      name: 'Sources',
      description: 'Isolated source search',
      version: '0.1.0',
    },
    configuration: config,
    // `details.vpn` is this service's own connection; refreshed (cached) before reporting.
    status: async () => {
      await vpn.isProtected().catch(() => false);
      return {
        state: config.ready ? 'ready' : 'standby',
        missingConfiguration: config.missingVars(),
        details: { vpn: vpn.state, providers: store.providers().filter(p => p.enabled).length },
      };
    },
    onStop: async () => {
      stopping.abort();
      stopVpnWatch();
      clearInterval(timer);
      clearInterval(syncTimer);
      await Promise.allSettled(pending);
      db.close();
    },
  }).implement(sources, {
    search: async function* (request, ctx) {
      const signal = AbortSignal.any([ctx.signal, stopping.signal]);
      stopping.signal.throwIfAborted();
      if (!searchSchema.safeParse(request).success)
        return ctx.fail('bad_request', 'Invalid source search request');
      let resolve!: () => void;
      const task = new Promise<void>(r => {
        resolve = r;
      });
      pending.add(task);
      const iterator = planner.search(request, signal);
      const finish = () => {
        pending.delete(task);
        resolve();
      };
      // A consumer may be paused at a yield. Close the planner on stop even if it never resumes.
      const abort = () => {
        void iterator.return(undefined).then(finish, finish);
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (!(await vpn.isProtected(signal)))
          return ctx.fail('vpn_required', 'Sources require a protected connection');
        signal.throwIfAborted();
        yield* iterator;
      } finally {
        signal.removeEventListener('abort', abort);
        await iterator.return(undefined);
        finish();
      }
    },
    providers: () => admin.list(),
    updateProvider: ({ id, ...patch }, ctx) =>
      guarded(ctx, () =>
        admin.update(String(id), patch, AbortSignal.any([ctx.signal, stopping.signal]))
      ),
    reorderProviders: ({ ids }, ctx) =>
      guarded(ctx, () => {
        if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string'))
          throw new AdminError('bad_request', 'ids must be strings');
        return admin.reorder(ids);
      }),
    testProvider: ({ id }, ctx) =>
      guarded(ctx, async () => {
        const signal = AbortSignal.any([ctx.signal, stopping.signal]);
        // A script checks protection itself, right before its live sample.
        return admin.test(String(id), signal, sampleSignal => vpn.isProtected(sampleSignal));
      }),
    repositories: () => repositories.list(),
    addRepository: ({ url }, ctx) =>
      guarded(ctx, () =>
        repositories.add(String(url), AbortSignal.any([ctx.signal, stopping.signal]))
      ),
    removeRepository: ({ id }, ctx) => guarded(ctx, () => repositories.remove(String(id))),
    refreshRepository: ({ id }, ctx) =>
      guarded(ctx, () =>
        repositories.refresh(String(id), AbortSignal.any([ctx.signal, stopping.signal]))
      ),
    catalogs: () => catalogs.list(),
    previewCatalog: (input, ctx) =>
      guarded(ctx, () => catalogs.preview(input, AbortSignal.any([ctx.signal, stopping.signal]))),
    addCatalog: (input, ctx) =>
      guarded(ctx, () => catalogs.add(input, AbortSignal.any([ctx.signal, stopping.signal]))),
    refreshCatalog: ({ id }, ctx) =>
      guarded(ctx, () =>
        catalogs.refresh(String(id), AbortSignal.any([ctx.signal, stopping.signal]))
      ),
    removeCatalog: ({ id }, ctx) => guarded(ctx, () => catalogs.remove(String(id))),
    browseCatalog: (query, ctx) => guarded(ctx, () => catalogs.browse(query)),
    installCatalogEntry: ({ catalogId, referenceId, upstreamId, revision }, ctx) =>
      guarded(ctx, () =>
        catalogs.install(
          String(catalogId),
          String(referenceId),
          String(upstreamId),
          String(revision),
          AbortSignal.any([ctx.signal, stopping.signal])
        )
      ),
    providersChanged: emit => admin.subscribe(emit),
    cardigannDefinitions: (query, ctx) =>
      guarded(ctx, () => admin.catalog(query, index, syncInterval())),
    syncCardigannDefinitions: () => {
      void startSync();
      return { ...index.status(), intervalMinutes: syncInterval() };
    },
    addCardigannProvider: ({ id, source }, ctx) =>
      guarded(ctx, () =>
        admin.addCardigann(
          String(id),
          typeof source === 'string' ? source : undefined,
          AbortSignal.any([ctx.signal, stopping.signal])
        )
      ),
    addTorznabProvider: (input, ctx) => guarded(ctx, () => admin.addTorznab(input)),
    addStremioProvider: (input, ctx) =>
      guarded(ctx, () =>
        admin.addStremio(
          {
            url: typeof input?.url === 'string' ? input.url : '',
            name: typeof input?.name === 'string' ? input.name : undefined,
          },
          AbortSignal.any([ctx.signal, stopping.signal])
        )
      ),
    removeProvider: ({ id }, ctx) => guarded(ctx, () => admin.remove(String(id))),
    searchHistory: ({ since, providerId }) =>
      store
        .searchHistory(
          Number.isFinite(since) ? Number(since) : 0,
          typeof providerId === 'string' ? providerId : undefined
        )
        .map(row => ({
          providerId: row.provider_id,
          hour: row.hour,
          searches: row.searches,
          succeeded: row.succeeded,
          failed: row.failed,
        })),
    torrentFile: async (input, ctx) => {
      const parsed = fileSchema.safeParse(input);
      if (!parsed.success) return ctx.fail('bad_request', 'Invalid source file request');
      const { hash, fileRef } = parsed.data;
      return track(async () => {
        const signal = AbortSignal.any([ctx.signal, stopping.signal]);
        if (!(await vpn.isProtected(signal)))
          return ctx.fail('vpn_required', 'Sources require a protected connection');
        return files.resolve(hash, fileRef, signal);
      });
    },
    // The link sealed into the candidate, while its provider is still configured. Links are not
    // re-fetched from the provider yet: one whose link expires is searched for again.
    resolveHttp: async (input, ctx) => {
      const parsed = httpRefSchema.safeParse(input);
      if (!parsed.success) return ctx.fail('not_found', 'Invalid http source reference');
      return track(async () => {
        const signal = AbortSignal.any([ctx.signal, stopping.signal]);
        if (!(await vpn.isProtected(signal)))
          return ctx.fail('vpn_required', 'Sources require a protected connection');
        let sealed: z.infer<typeof sealedLinkSchema>;
        try {
          sealed = sealedLinkSchema.parse(JSON.parse(codec.open(parsed.data.ref)));
        } catch {
          return ctx.fail('not_found', 'Invalid http source reference');
        }
        const provider = (await registry.providers()).find(p => p.id === sealed.provider);
        const link = provider ? httpLink(sealed.url, sealed.headers, sealed) : null;
        if (!link || (provider instanceof ScriptProvider && !provider.allowsLink(link)))
          return ctx.fail('not_found', 'The http source is no longer available');
        return withConnections(link, provider);
      });
    },
    // The link renewed: the provider that found it is asked again, live, for the same query, and
    // the same file is picked from its answer (same location, else same name and size).
    renewHttp: async (input, ctx) => {
      const parsed = httpRefSchema.safeParse(input);
      if (!parsed.success) return ctx.fail('not_found', 'Invalid http source reference');
      return track(async () => {
        const signal = AbortSignal.any([ctx.signal, stopping.signal]);
        if (!(await vpn.isProtected(signal)))
          return ctx.fail('vpn_required', 'Sources require a protected connection');
        let sealed: z.infer<typeof sealedLinkSchema>;
        try {
          sealed = sealedLinkSchema.parse(JSON.parse(codec.open(parsed.data.ref)));
        } catch {
          return ctx.fail('not_found', 'Invalid http source reference');
        }
        const provider = (await registry.providers()).find(p => p.id === sealed.provider);
        if (!provider || !sealed.renew)
          return ctx.fail('not_found', 'The http source can not be renewed');
        let results: RawResult[];
        try {
          results = await planner.renew(provider, sealed.renew.query as ProviderQuery, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          // Out of budget, rate-limited or cooling down is not the provider failing (as in a search).
          if (
            !(
              error instanceof BudgetExceeded ||
              error instanceof RateLimitError ||
              error instanceof ProviderCoolingDown
            )
          )
            store.failure(provider.id, error);
          return ctx.fail('not_found', 'The http source can not be renewed');
        }
        const { file, size } = sealed.renew;
        const path = linkPath(sealed.url);
        const withLink = results.filter((r): r is RawResult & { link: HttpLink } => !!r.link);
        const sameFile = (r: RawResult) =>
          [r.files?.[0] ?? r.title, r.formerFile].includes(file) &&
          Math.max(0, Number(r.size) || 0) === size;
        // The same file (name and size): at the same location first, else moved. A generic
        // `/stream?file=…` path names no file on its own. Ambiguous is not found.
        const same = withLink.filter(sameFile);
        const atPath = path === null ? [] : same.filter(r => linkPath(r.link.url) === path);
        // Inline masters can share their video and differ in audio: the one naming the same
        // playlists is the one it was.
        const named =
          typeof sealed.playlist === 'string'
            ? linkLocations({ url: sealed.url, playlist: sealed.playlist }).join('\n')
            : null;
        const sameNames = atPath.filter(
          r => named !== null && !!r.link.playlist && linkLocations(r.link).join('\n') === named
        );
        const pool = [sameNames, atPath, same].find(matches => matches.length) ?? [];
        const match = pool.length === 1 ? pool[0] : undefined;
        const link = match ? httpLink(match.link.url, match.link.headers, match.link) : null;
        if (!link || (provider instanceof ScriptProvider && !provider.allowsLink(link)))
          return ctx.fail('not_found', 'The http source is no longer available');
        return withConnections(link, provider);
      });
    },
  });
  const stopVpnWatch = vpn.watch(() => service.notifyStatus());
  return { service, stop: () => service.stop() };
}
