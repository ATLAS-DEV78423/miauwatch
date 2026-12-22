import { createHash } from 'node:crypto';

import type {
  AddCatalogRequest,
  CatalogAttribution,
  CatalogBrowseQuery,
  CatalogBrowseResult,
  CatalogEntryView,
  CatalogPreview,
  CatalogType,
  CatalogView,
  ProviderView,
} from '@miauwatch/service-contracts';

import type { ProviderRow, Store } from '../db/store';
import type { HttpClient } from '../http/http-client';
import { AdminError, LOCAL_REPOSITORY } from '../providers/admin';
import type { DefinitionStore } from '../providers/cardigann/definition-store';
import { parseSource } from '../providers/cardigann/sources';
import {
  apiDefinitionSchema,
  type CatalogEntry,
  type CatalogReference,
  decodeApi,
  decodeStatic,
  isApiDefinition,
  parseCatalogDocument,
} from './catalog';
import { manifestEntrySchema } from './manifest';
import { definitionOf } from './repository.service';

const MAX_DOCUMENT_BYTES = 1024 * 1024;
const REFRESH_AFTER_MS = 24 * 3600_000;
const DEFINITION_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

interface CatalogRow {
  id: string;
  name: string;
  source_url: string | null;
  document: string;
  created_at: number;
}
interface ReferenceRow {
  id: string;
  catalog_id: string;
  ordinal: number;
  type: CatalogType;
  url: string | null;
  definition: string | null;
  attribution: string | null;
  last_fetched_at: number | null;
  last_error: string | null;
}
interface EntryRow {
  catalog_id: string;
  reference_id: string;
  upstream_id: string;
  type: CatalogType;
  name: string;
  payload: string;
  fetched_at: number;
}

export interface CatalogServiceDeps {
  store: Store;
  http: HttpClient;
  definitions: DefinitionStore;
  /** Rechecks the live manifest and installs, like a direct Stremio add. Returns the new view. */
  installStremio: (
    input: { url: string; name?: string },
    signal: AbortSignal
  ) => Promise<ProviderView>;
  viewProvider: (row: ProviderRow) => ProviderView;
  onChange: () => void;
  now?: () => number;
}

/** Display identity derived from one decoded catalog entry. */
function identity(entry: CatalogEntry): { id: string; name: string } {
  switch (entry.catalogType) {
    case 'miauwatch':
      return { id: entry.entry.id, name: entry.entry.name };
    case 'stremio':
      return {
        id: entry.id,
        name: typeof entry.manifest?.name === 'string' ? entry.manifest.name : entry.id,
      };
    case 'nuvio':
      return { id: entry.id, name: entry.name };
    case 'cardigann':
      return { id: entry.id, name: entry.id };
  }
}

function attributionOf(definition: unknown): CatalogAttribution | null {
  if (!isApiDefinition(definition)) return null;
  const parsed = apiDefinitionSchema.safeParse(definition);
  return parsed.success ? (parsed.data.attribution ?? null) : null;
}

export class CatalogService {
  private chains = new Map<string, Promise<unknown>>();
  private now: () => number;
  constructor(private deps: CatalogServiceDeps) {
    this.now = deps.now ?? Date.now;
  }
  private get store(): Store {
    return this.deps.store;
  }

  // --- views -----------------------------------------------------------------

  private catalogRow(id: string): CatalogRow | undefined {
    return (
      this.store.db.query<CatalogRow, [string]>('SELECT * FROM catalogs WHERE id=?').get(id) ??
      undefined
    );
  }
  private referenceRows(catalogId: string): ReferenceRow[] {
    return this.store.db
      .query<
        ReferenceRow,
        [string]
      >('SELECT * FROM catalog_references WHERE catalog_id=? ORDER BY ordinal')
      .all(catalogId);
  }
  private counts(catalogId: string): Partial<Record<CatalogType, number>> {
    const rows = this.store.db
      .query<
        { type: CatalogType; n: number },
        [string]
      >('SELECT type, COUNT(*) AS n FROM catalog_entries WHERE catalog_id=? GROUP BY type')
      .all(catalogId);
    return Object.fromEntries(rows.map(r => [r.type, r.n]));
  }
  private view(row: CatalogRow): CatalogView {
    const references = this.referenceRows(row.id).map(reference => {
      const count =
        this.store.db
          .query<
            { n: number },
            [string, string]
          >('SELECT COUNT(*) AS n FROM catalog_entries WHERE catalog_id=? AND reference_id=?')
          .get(row.id, reference.id)?.n ?? 0;
      return {
        id: reference.id,
        type: reference.type,
        url: reference.url,
        attribution: reference.attribution
          ? (JSON.parse(reference.attribution) as CatalogAttribution)
          : null,
        lastFetchedAt: reference.last_fetched_at
          ? new Date(reference.last_fetched_at).toISOString()
          : null,
        lastError: reference.last_error,
        entryCount: count,
      };
    });
    const entryCounts = this.counts(row.id);
    return {
      id: row.id,
      name: row.name,
      sourceUrl: row.source_url,
      references,
      totalEntries: Object.values(entryCounts).reduce((sum, n) => sum + (n ?? 0), 0),
      entryCounts,
    };
  }
  list(): CatalogView[] {
    return this.store.db
      .query<CatalogRow, []>('SELECT * FROM catalogs ORDER BY created_at,id')
      .all()
      .map(row => this.view(row));
  }

  // --- fetching ----------------------------------------------------------------

  private fetchJson(signal: AbortSignal) {
    return async (url: string): Promise<unknown> => {
      let response: Response;
      try {
        response = await this.deps.http.request(url, {
          signal,
          timeoutMs: 10_000,
          maxBytes: MAX_DOCUMENT_BYTES,
          redirect: 'follow',
          blockInternal: true,
          headers: { accept: 'application/json' },
        });
      } catch (error) {
        throw new Error(
          `Could not fetch catalog source: ${error instanceof Error ? error.message : 'request failed'}`
        );
      }
      if (!response.ok) throw new Error(`Catalog source returned HTTP ${response.status}`);
      try {
        return JSON.parse(await response.text());
      } catch {
        throw new Error('Catalog source is not valid JSON');
      }
    };
  }

  private async resolveDocument(
    input: AddCatalogRequest,
    signal: AbortSignal
  ): Promise<{ document: unknown; sourceUrl: string | null }> {
    const hasUrl = typeof input?.url === 'string' && input.url.trim() !== '';
    const hasDocument = input?.document !== undefined;
    if (hasUrl === hasDocument)
      throw new AdminError('bad_request', 'Give either the catalog URL or the pasted catalog JSON');
    if (hasDocument) {
      if (typeof input.document === 'string') {
        try {
          return { document: JSON.parse(input.document), sourceUrl: null };
        } catch {
          throw new AdminError('bad_request', 'Pasted catalog is not valid JSON');
        }
      }
      return { document: input.document, sourceUrl: null };
    }
    let url: URL;
    try {
      url = new URL(String(input.url).trim());
    } catch {
      throw new AdminError('bad_request', 'Catalog URL is invalid');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new AdminError('bad_request', 'Catalog URL must be http(s) without credentials');
    url.hash = '';
    return { document: await this.fetchJson(signal)(url.href), sourceUrl: url.href };
  }

  private parseReferences(document: unknown): CatalogReference[] {
    try {
      return parseCatalogDocument(document);
    } catch (error) {
      throw new AdminError(
        'bad_request',
        error instanceof Error ? error.message : 'Invalid catalog document'
      );
    }
  }

  /** Hosts a catalog would contact: its own URL, reference URLs and API endpoints. */
  private originsOf(sourceUrl: string | null, references: CatalogReference[]): string[] {
    const origins = new Set<string>();
    const add = (raw: string) => {
      try {
        origins.add(new URL(raw).origin);
      } catch {
        // validated elsewhere
      }
    };
    if (sourceUrl) add(sourceUrl);
    for (const reference of references) {
      if (reference.url) add(reference.url);
      if (isApiDefinition(reference.definition)) {
        const parsed = apiDefinitionSchema.safeParse(reference.definition);
        if (parsed.success) add(parsed.data.api.url);
      } else if (reference.definition !== undefined) {
        // Origins the decoded entries themselves point at (addon manifests, indexer endpoints).
        for (const entry of decodeStatic(reference.type, reference.definition)) {
          if (entry.catalogType === 'stremio') add(entry.manifestUrl);
          if (entry.catalogType === 'miauwatch' && entry.entry.baseUrl) add(entry.entry.baseUrl);
        }
      }
    }
    return [...origins];
  }

  private nameOf(
    input: AddCatalogRequest,
    sourceUrl: string | null,
    references: CatalogReference[]
  ): string {
    const given = typeof input?.name === 'string' ? input.name.trim().slice(0, 100) : '';
    if (given) return given;
    for (const reference of references) {
      const attribution = attributionOf(reference.definition);
      if (attribution) return attribution.name;
    }
    if (sourceUrl) {
      try {
        return new URL(sourceUrl).hostname;
      } catch {
        // fall through
      }
    }
    return 'Catalog';
  }

  private documentHash(document: unknown): string {
    return createHash('sha256').update(JSON.stringify(document)).digest('hex');
  }

  async preview(input: AddCatalogRequest, signal: AbortSignal): Promise<CatalogPreview> {
    const { document, sourceUrl } = await this.resolveDocument(input, signal);
    const references = this.parseReferences(document);
    return {
      hash: this.documentHash(document),
      name: this.nameOf(input, sourceUrl, references),
      origins: this.originsOf(sourceUrl, references),
      references: references.map(reference => ({
        type: reference.type,
        url: reference.url ?? null,
        staticCount:
          reference.definition !== undefined && !isApiDefinition(reference.definition)
            ? decodeStatic(reference.type, reference.definition).length
            : null,
        attribution: attributionOf(reference.definition),
      })),
    };
  }

  // --- add / refresh / remove ----------------------------------------------------

  private async createCatalog(
    name: string,
    sourceUrl: string | null,
    document: unknown,
    references: CatalogReference[],
    signal: AbortSignal
  ): Promise<CatalogView> {
    const id = `cat:${createHash('sha256').update(JSON.stringify(document)).digest('hex').slice(0, 12)}`;
    if (
      this.catalogRow(id) ||
      (sourceUrl &&
        this.store.db.query('SELECT id FROM catalogs WHERE source_url=?').get(sourceUrl))
    )
      throw new AdminError('bad_request', 'This catalog is already added');
    const createdAt = this.now();
    this.store.db.transaction(() => {
      this.store.db
        .query('INSERT INTO catalogs (id,name,source_url,document,created_at) VALUES (?,?,?,?,?)')
        .run(id, name, sourceUrl, JSON.stringify(document), createdAt);
      references.forEach((reference, ordinal) => {
        this.store.db
          .query(
            'INSERT INTO catalog_references (id,catalog_id,ordinal,type,url,definition,attribution) VALUES (?,?,?,?,?,?,?)'
          )
          .run(
            `r${ordinal}`,
            id,
            ordinal,
            reference.type,
            reference.url ?? null,
            reference.definition === undefined ? null : JSON.stringify(reference.definition),
            JSON.stringify(attributionOf(reference.definition))
          );
      });
    })();
    for (const reference of this.referenceRows(id))
      await this.refreshReference(reference, signal).catch(() => undefined);
    this.deps.onChange();
    return this.view(this.catalogRow(id)!);
  }

  async add(input: AddCatalogRequest, signal: AbortSignal): Promise<CatalogView> {
    const { document, sourceUrl } = await this.resolveDocument(input, signal);
    if (input.expectedHash && input.expectedHash !== this.documentHash(document))
      throw new AdminError(
        'bad_request',
        'This catalog changed since it was previewed. Preview it again before adding.'
      );
    const references = this.parseReferences(document);
    return this.createCatalog(
      this.nameOf(input, sourceUrl, references),
      sourceUrl,
      document,
      references,
      signal
    );
  }

  /** One reference's refresh, serialized per reference. Failures keep the last snapshot. */
  private refreshReference(reference: ReferenceRow, signal: AbortSignal): Promise<void> {
    const key = `${reference.catalog_id}|${reference.id}`;
    const previous = this.chains.get(key) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          const entries = await this.resolveEntries(reference, signal);
          const fetchedAt = this.now();
          this.store.db.transaction(() => {
            this.store.db
              .query('DELETE FROM catalog_entries WHERE catalog_id=? AND reference_id=?')
              .run(reference.catalog_id, reference.id);
            const insert = this.store.db.query(
              'INSERT INTO catalog_entries (catalog_id,reference_id,upstream_id,type,name,payload,fetched_at) VALUES (?,?,?,?,?,?,?)'
            );
            for (const entry of entries)
              insert.run(
                reference.catalog_id,
                reference.id,
                entry.upstreamId,
                reference.type,
                entry.name,
                JSON.stringify(entry.payload),
                fetchedAt
              );
            this.store.db
              .query(
                'UPDATE catalog_references SET last_fetched_at=?,last_error=? WHERE catalog_id=? AND id=?'
              )
              .run(fetchedAt, null, reference.catalog_id, reference.id);
          })();
        } catch (error) {
          signal.throwIfAborted();
          this.store.db
            .query('UPDATE catalog_references SET last_error=? WHERE catalog_id=? AND id=?')
            .run(
              (error instanceof Error ? error.message : 'Refresh failed')
                .replace(/\?[^\s"']*/g, '')
                .slice(0, 300),
              reference.catalog_id,
              reference.id
            );
          throw error;
        }
      });
    this.chains.set(key, run);
    const cleanup = () => {
      if (this.chains.get(key) === run) this.chains.delete(key);
    };
    void run.then(cleanup, cleanup);
    return run;
  }

  private async resolveEntries(
    reference: ReferenceRow,
    signal: AbortSignal
  ): Promise<{ upstreamId: string; name: string; payload: unknown }[]> {
    // A Cardigann folder (GitHub tree or index folder) lists definitions through the definition
    // store, which owns YAML caching and Git change detection; its URL is not a JSON document.
    if (reference.type === 'cardigann' && reference.url) {
      const source = parseSource(reference.url);
      const folderish =
        source &&
        (source.kind === 'github' || !/\.(json|yml|yaml)$/i.test(new URL(reference.url).pathname));
      if (source && folderish) {
        const listing = await this.deps.definitions.list(source, signal, { blockInternal: true });
        return listing.entries.map(entry => ({
          upstreamId: entry.id,
          name: entry.id,
          payload: {
            id: entry.id,
            source: source.key,
            slug: source.slug,
            folderUrl: reference.url,
            sha: entry.sha,
          },
        }));
      }
    }
    const definition = reference.definition === null ? undefined : JSON.parse(reference.definition);
    const document =
      reference.url !== null ? await this.fetchJson(signal)(reference.url) : definition;
    const decoded: CatalogEntry[] = isApiDefinition(document)
      ? await decodeApi(reference.type, document, this.fetchJson(signal))
      : decodeStatic(reference.type, document);
    return decoded.map(entry => {
      const identified = identity(entry);
      return { upstreamId: identified.id, name: identified.name, payload: entry };
    });
  }

  async refresh(id: string, signal: AbortSignal): Promise<CatalogView> {
    const catalog = this.catalogRow(id);
    if (!catalog) throw new AdminError('not_found', `Unknown catalog ${id}`);
    if (catalog.source_url) await this.reconcileDocument(catalog, signal);
    for (const reference of this.referenceRows(id))
      await this.refreshReference(reference, signal).catch(() => undefined);
    this.deps.onChange();
    return this.view(this.catalogRow(id)!);
  }

  /**
   * Re-reads the catalog document at its URL and stages reference changes: a reference matched
   * by type + URL (or canonical inline content) keeps its id and snapshot; unmatched references
   * are dropped with their entries, new ones start fresh. A fetch/parse failure changes nothing.
   */
  private async reconcileDocument(catalog: CatalogRow, signal: AbortSignal): Promise<void> {
    let document: unknown;
    try {
      document = await this.fetchJson(signal)(catalog.source_url!);
    } catch (error) {
      throw new AdminError(
        'bad_request',
        error instanceof Error ? error.message : 'Could not fetch the catalog document'
      );
    }
    const references = this.parseReferences(document);
    const keyOf = (type: string, url: string | null, definition: string | null) =>
      `${type}|${url ?? definition ?? ''}`;
    const existing = this.referenceRows(catalog.id);
    const byKey = new Map(existing.map(row => [keyOf(row.type, row.url, row.definition), row]));
    const usedIds = new Set(existing.map(row => row.id));
    const matched = new Set<string>();
    let freshOrdinal = existing.reduce((max, row) => Math.max(max, row.ordinal), -1) + 1;
    this.store.db.transaction(() => {
      references.forEach((reference, ordinal) => {
        const key = keyOf(
          reference.type,
          reference.url ?? null,
          reference.definition === undefined ? null : JSON.stringify(reference.definition)
        );
        const row = byKey.get(key);
        if (row && !matched.has(row.id)) {
          matched.add(row.id);
          this.store.db
            .query(
              'UPDATE catalog_references SET ordinal=?,type=?,url=?,definition=?,attribution=? WHERE catalog_id=? AND id=?'
            )
            .run(
              ordinal,
              reference.type,
              reference.url ?? null,
              reference.definition === undefined ? null : JSON.stringify(reference.definition),
              JSON.stringify(attributionOf(reference.definition)),
              catalog.id,
              row.id
            );
        } else {
          let freshId = `r${freshOrdinal++}`;
          while (usedIds.has(freshId)) freshId = `r${freshOrdinal++}`;
          usedIds.add(freshId);
          this.store.db
            .query(
              'INSERT INTO catalog_references (id,catalog_id,ordinal,type,url,definition,attribution) VALUES (?,?,?,?,?,?,?)'
            )
            .run(
              freshId,
              catalog.id,
              ordinal,
              reference.type,
              reference.url ?? null,
              reference.definition === undefined ? null : JSON.stringify(reference.definition),
              JSON.stringify(attributionOf(reference.definition))
            );
        }
      });
      for (const row of existing) {
        if (matched.has(row.id)) continue;
        this.store.db
          .query('DELETE FROM catalog_entries WHERE catalog_id=? AND reference_id=?')
          .run(catalog.id, row.id);
        this.store.db
          .query('DELETE FROM catalog_references WHERE catalog_id=? AND id=?')
          .run(catalog.id, row.id);
      }
      this.store.db
        .query('UPDATE catalogs SET document=? WHERE id=?')
        .run(JSON.stringify(document), catalog.id);
    })();
  }

  /** Refresh every stale remote reference not fetched for a day; failures keep snapshots. */
  async refreshStale(signal: AbortSignal): Promise<void> {
    const catalogs = this.store.db
      .query<CatalogRow, []>('SELECT * FROM catalogs ORDER BY id')
      .all();
    for (const catalog of catalogs) {
      const references = this.referenceRows(catalog.id);
      const stale = (row: ReferenceRow) =>
        (row.last_fetched_at ?? 0) + REFRESH_AFTER_MS <= this.now();
      if (catalog.source_url) {
        if (references.length === 0 || references.some(stale))
          await this.refresh(catalog.id, signal).catch(() => undefined);
        continue;
      }
      for (const reference of references) {
        const remote =
          reference.url !== null ||
          (reference.definition !== null && isApiDefinition(JSON.parse(reference.definition)));
        if (remote && stale(reference))
          await this.refreshReference(reference, signal).catch(() => undefined);
      }
    }
  }

  remove(id: string): void {
    const catalog = this.catalogRow(id);
    if (!catalog) throw new AdminError('not_found', `Unknown catalog ${id}`);
    // Discovery only: installed providers and their definitions stay.
    this.store.db.transaction(() => {
      this.store.db.query('DELETE FROM catalog_entries WHERE catalog_id=?').run(id);
      this.store.db.query('DELETE FROM catalog_references WHERE catalog_id=?').run(id);
      this.store.db.query('DELETE FROM catalogs WHERE id=?').run(id);
      // A catalog migrated from a repository must not resurrect on the next startup.
      if (catalog.source_url)
        this.store.db
          .query('INSERT OR IGNORE INTO catalog_migration_dismissals (source_url) VALUES (?)')
          .run(catalog.source_url);
    })();
    this.deps.onChange();
  }

  /** Creates one catalog per existing external repository. Idempotent; providers untouched. */
  async migrateRepositories(signal: AbortSignal): Promise<number> {
    let created = 0;
    for (const repository of this.store.repositories()) {
      if (repository.built_in || repository.id === LOCAL_REPOSITORY) continue;
      if (this.store.db.query('SELECT id FROM catalogs WHERE source_url=?').get(repository.url))
        continue;
      if (
        this.store.db
          .query('SELECT source_url FROM catalog_migration_dismissals WHERE source_url=?')
          .get(repository.url)
      )
        continue;
      try {
        const document = { type: 'miauwatch', url: repository.url };
        const id = `cat:${this.documentHash(document).slice(0, 12)}`;
        if (this.catalogRow(id)) continue; // the same catalog was added manually
        const references = this.parseReferences(document);
        await this.createCatalog(
          repository.name ?? repository.url,
          repository.url,
          document,
          references,
          signal
        );
        created++;
      } catch {
        // One bad repository must not block the rest; it is retried next startup.
        signal.throwIfAborted();
      }
    }
    return created;
  }

  // --- browse ----------------------------------------------------------------------

  async browse(query: CatalogBrowseQuery): Promise<CatalogBrowseResult> {
    const offset = Number(query?.offset ?? 0);
    const limit = Number(query?.limit ?? 40);
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 0 ||
      limit > 100
    )
      throw new AdminError('bad_request', 'Ask for 0 to 100 entries at a time');
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (typeof query?.catalogId === 'string' && query.catalogId) {
      clauses.push('e.catalog_id=?');
      params.push(query.catalogId);
    }
    const search = typeof query?.query === 'string' ? query.query.trim().slice(0, 100) : '';
    if (search) {
      clauses.push('(instr(lower(e.name),lower(?))>0 OR instr(lower(e.upstream_id),lower(?))>0)');
      params.push(search, search);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const counts = Object.fromEntries(
      this.store.db
        .query<{ type: CatalogType; n: number }, (string | number)[]>(
          `SELECT e.type, COUNT(*) AS n FROM catalog_entries e${where} GROUP BY e.type`
        )
        .all(...params)
        .map(row => [row.type, row.n])
    ) as Partial<Record<CatalogType, number>>;

    const filterClauses = [...clauses];
    const filterParams = [...params];
    if (query?.type) {
      filterClauses.push('e.type=?');
      filterParams.push(query.type);
    }
    const filterWhere = filterClauses.length ? ` WHERE ${filterClauses.join(' AND ')}` : '';
    const total =
      this.store.db
        .query<
          { n: number },
          (string | number)[]
        >(`SELECT COUNT(*) AS n FROM catalog_entries e${filterWhere}`)
        .get(...filterParams)?.n ?? 0;
    const rows =
      limit === 0
        ? []
        : this.store.db
            .query<
              EntryRow & { attribution: string | null },
              (string | number)[]
            >(`SELECT e.*, r.attribution FROM catalog_entries e JOIN catalog_references r ON r.catalog_id=e.catalog_id AND r.id=e.reference_id${filterWhere} ORDER BY lower(e.name), e.upstream_id LIMIT ? OFFSET ?`)
            .all(...filterParams, limit, offset);
    const installed = this.store.catalogInstalled();
    const providerVersions = new Map(this.store.providers().map(row => [row.id, row.version]));
    return {
      entries: rows.map(row => this.entryView(row, installed, providerVersions)),
      total,
      counts,
    };
  }

  private entryView(
    row: EntryRow & { attribution: string | null },
    installed: Map<string, string | null>,
    providerVersions: Map<string, string | null>
  ): CatalogEntryView {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    const provenanceVersion = installed.get(
      `${row.catalog_id}|${row.reference_id}|${row.upstream_id}`
    );
    // Providers installed before provenance existed show as installed by their well-known id.
    const candidateId =
      row.type === 'miauwatch'
        ? row.upstream_id
        : row.type === 'cardigann'
          ? `${typeof payload.slug === 'string' && payload.slug ? payload.slug : 'catalog'}-${row.upstream_id}`
          : null;
    const fallbackVersion = candidateId ? providerVersions.get(candidateId) : undefined;
    const isInstalled =
      installed.has(`${row.catalog_id}|${row.reference_id}|${row.upstream_id}`) ||
      fallbackVersion !== undefined;
    const installedVersion = provenanceVersion ?? fallbackVersion ?? null;
    let version: string | null = null;
    let kind: string | null = null;
    let manifestUrl: string | null = null;
    let configureUrl: string | null = null;
    let instanceCount = 0;
    let supportedTypes: string[] = [];
    let destination: string | null = null;
    if (row.type === 'miauwatch') {
      const entry = payload.entry as {
        kind?: string;
        version?: string;
        baseUrl?: string;
        source?: string;
        cardigann?: string;
      };
      kind = entry.kind ?? null;
      version = entry.version ?? null;
      manifestUrl = entry.kind === 'stremio' ? (entry.baseUrl ?? null) : null;
      destination = entry.baseUrl ?? entry.source ?? null;
    } else if (row.type === 'cardigann') {
      destination =
        (typeof payload.source === 'string' ? payload.source : null) ??
        (typeof payload.folderUrl === 'string' ? payload.folderUrl : null);
    } else if (row.type === 'stremio') {
      destination = typeof payload.manifestUrl === 'string' ? payload.manifestUrl : null;
      manifestUrl = typeof payload.manifestUrl === 'string' ? payload.manifestUrl : null;
      configureUrl = typeof payload.configureUrl === 'string' ? payload.configureUrl : null;
      instanceCount = Array.isArray(payload.instances) ? payload.instances.length : 0;
      const manifest = payload.manifest as { version?: unknown } | undefined;
      version = typeof manifest?.version === 'string' ? manifest.version : null;
    } else if (row.type === 'nuvio') {
      destination = typeof payload.filename === 'string' ? payload.filename : null;
      version = typeof payload.version === 'string' ? payload.version : null;
      supportedTypes = Array.isArray(payload.supportedTypes)
        ? (payload.supportedTypes as string[])
        : [];
    }
    const available = row.type !== 'nuvio';
    return {
      catalogId: row.catalog_id,
      referenceId: row.reference_id,
      upstreamId: row.upstream_id,
      type: row.type,
      name: row.name,
      kind,
      version,
      manifestUrl,
      configureUrl,
      destination,
      instanceCount,
      supportedTypes,
      attribution: row.attribution ? (JSON.parse(row.attribution) as CatalogAttribution) : null,
      installed: isInstalled,
      updateAvailable: isInstalled && version !== null && installedVersion !== version,
      available,
      unavailableReason: available ? null : 'Nuvio scripts are not runnable yet',
      snapshotAt: new Date(row.fetched_at).toISOString(),
    };
  }

  // --- install -----------------------------------------------------------------------

  private nextPriority(): number {
    return Math.min(999, Math.max(0, ...this.store.providers().map(p => p.priority)) + 10);
  }

  /** Canonical JSON (sorted keys) so a live re-read compares equal to the reviewed snapshot. */
  private canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(item => this.canonical(item)).join(',')}]`;
    if (value !== null && typeof value === 'object')
      return `{${Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => `${JSON.stringify(key)}:${this.canonical(item)}`)
        .join(',')}}`;
    return JSON.stringify(value) ?? 'null';
  }

  /** Re-reads a URL-backed reference live; the entry must match the reviewed snapshot exactly. */
  private async recheckFresh(
    reference: ReferenceRow | undefined,
    row: EntryRow,
    signal: AbortSignal
  ): Promise<void> {
    if (!reference?.url) return; // inline snapshots are the source of truth
    const fresh = (await this.resolveEntries(reference, signal)).find(
      entry => entry.upstreamId === row.upstream_id
    );
    if (!fresh || this.canonical(fresh.payload) !== this.canonical(JSON.parse(row.payload)))
      throw new AdminError(
        'bad_request',
        'This entry changed since the catalog was reviewed. Refresh the catalog and choose again.'
      );
  }

  private byProvenance(
    catalogId: string,
    referenceId: string,
    upstreamId: string
  ): ProviderRow | undefined {
    return this.store
      .providers()
      .find(
        provider =>
          provider.catalog_id === catalogId &&
          provider.catalog_reference_id === referenceId &&
          provider.catalog_upstream_id === upstreamId
      );
  }

  async install(
    catalogId: string,
    referenceId: string,
    upstreamId: string,
    signal: AbortSignal
  ): Promise<ProviderView> {
    const row =
      this.store.db
        .query<
          EntryRow,
          [string, string, string]
        >('SELECT * FROM catalog_entries WHERE catalog_id=? AND reference_id=? AND upstream_id=?')
        .get(catalogId, referenceId, upstreamId) ?? undefined;
    if (!row) throw new AdminError('not_found', 'Unknown catalog entry');
    if (row.type === 'nuvio')
      throw new AdminError('bad_request', 'Nuvio scripts are not runnable yet');
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    const reference = this.referenceRows(catalogId).find(r => r.id === referenceId);
    await this.recheckFresh(reference, row, signal);

    const existing = this.byProvenance(catalogId, referenceId, upstreamId);
    if (existing) return this.updateInstalled(existing, row, payload, signal);

    let view: ProviderView;
    if (row.type === 'miauwatch') {
      const entry = manifestEntrySchema.parse(payload.entry);
      if (this.store.provider(entry.id))
        throw new AdminError('bad_request', `${entry.id} is already available; enable it instead`);
      if (entry.kind === 'cardigann' && entry.cardigann) {
        // Retain the approved definition before the provider exists, so it can never be broken.
        const ready = await this.deps.definitions.ensure(entry.source, entry.cardigann, signal, {
          blockInternal: true,
        });
        if (ready instanceof Error) throw new AdminError('bad_request', ready.message);
      }
      this.store.ensureLocalRepository();
      this.store.insertProvider({
        id: entry.id,
        kind: entry.kind,
        repositoryId: LOCAL_REPOSITORY,
        name: entry.name,
        version: entry.version,
        definition: definitionOf(entry),
        enabled: false, // remote enablement is ignored; the admin turns it on deliberately
        priority: this.nextPriority(),
      });
      view = this.deps.viewProvider(this.store.provider(entry.id)!);
    } else if (row.type === 'cardigann') {
      if (!DEFINITION_ID.test(upstreamId))
        throw new AdminError('bad_request', 'Invalid definition id');
      const sourceKey =
        typeof payload.source === 'string' && payload.source
          ? payload.source
          : `catalog:${catalogId}:${referenceId}`;
      const slug = typeof payload.slug === 'string' && payload.slug ? payload.slug : 'catalog';
      const providerId = `${slug}-${upstreamId}`;
      if (this.store.provider(providerId))
        throw new AdminError(
          'bad_request',
          `${upstreamId} is already available; enable it instead`
        );
      if (typeof payload.yaml === 'string') {
        this.deps.definitions.put(sourceKey, upstreamId, payload.yaml);
      } else if (!this.deps.definitions.row(sourceKey, upstreamId)) {
        const source =
          this.deps.definitions.source(sourceKey) ??
          (reference?.url ? (parseSource(reference.url) ?? undefined) : undefined);
        if (!source)
          throw new AdminError('bad_request', 'This definition source is no longer available');
        await this.deps.definitions.download(source, upstreamId, signal, null, {
          blockInternal: true,
        });
      }
      const ready = await this.deps.definitions.ensure(sourceKey, upstreamId, signal, {
        blockInternal: true,
      });
      if (ready instanceof Error) throw new AdminError('bad_request', ready.message);
      this.store.ensureLocalRepository();
      this.store.insertProvider({
        id: providerId,
        kind: 'cardigann',
        repositoryId: LOCAL_REPOSITORY,
        name: row.name,
        version: null,
        definition: { cardigann: upstreamId, source: sourceKey },
        enabled: false,
        priority: this.nextPriority(),
      });
      view = this.deps.viewProvider(this.store.provider(providerId)!);
    } else {
      // Stremio: recheck the live manifest through the direct-add flow before installing.
      view = await this.deps.installStremio(
        {
          url: String(payload.manifestUrl ?? ''),
          name: typeof payload.name === 'string' ? payload.name : undefined,
        },
        signal
      );
    }
    this.store.setCatalogProvenance(view.id, catalogId, referenceId, upstreamId);
    this.deps.onChange();
    return view;
  }

  /**
   * Applies a reviewed update to an installed entry. Version/YAML changes apply in place
   * (settings, credentials and enabled state are preserved by `updateProviderDefinition`);
   * an endpoint change is refused — removing and re-adding is the deliberate acceptance.
   */
  private async updateInstalled(
    existing: ProviderRow,
    row: EntryRow,
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ProviderView> {
    if (row.type === 'miauwatch') {
      const entry = manifestEntrySchema.parse(payload.entry);
      if (entry.version === existing.version)
        throw new AdminError('bad_request', 'This entry is already installed');
      const before = JSON.parse(existing.definition) as Record<string, unknown>;
      const after = definitionOf(entry) as unknown as Record<string, unknown>;
      for (const field of ['baseUrl', 'cardigann', 'source'])
        if (before[field] !== after[field])
          throw new AdminError(
            'bad_request',
            'This update changes where the source goes. Remove it and add it again to accept.'
          );
      if (entry.kind === 'cardigann' && entry.cardigann) {
        const ready = await this.deps.definitions.ensure(entry.source, entry.cardigann, signal, {
          blockInternal: true,
        });
        if (ready instanceof Error) throw new AdminError('bad_request', ready.message);
      }
      this.store.updateProviderDefinition(existing.id, {
        name: entry.name,
        version: entry.version,
        kind: entry.kind,
        definition: definitionOf(entry),
      });
      this.deps.onChange();
      return this.deps.viewProvider(this.store.provider(existing.id)!);
    }
    if (row.type === 'cardigann') {
      const sourceKey =
        typeof payload.source === 'string' && payload.source
          ? payload.source
          : `catalog:${row.catalog_id}:${row.reference_id}`;
      const cached = this.deps.definitions.row(sourceKey, row.upstream_id);
      if (typeof payload.yaml === 'string') {
        if (cached?.yaml === payload.yaml)
          throw new AdminError('bad_request', 'This entry is already installed');
        this.deps.definitions.put(sourceKey, row.upstream_id, payload.yaml);
      } else {
        if (typeof payload.sha === 'string' && cached?.sha === payload.sha)
          throw new AdminError('bad_request', 'This entry is already installed');
        const reference = this.referenceRows(row.catalog_id).find(r => r.id === row.reference_id);
        const source =
          this.deps.definitions.source(sourceKey) ??
          (reference?.url ? (parseSource(reference.url) ?? undefined) : undefined);
        if (!source)
          throw new AdminError('bad_request', 'This definition source is no longer available');
        await this.deps.definitions.download(source, row.upstream_id, signal, null, {
          blockInternal: true,
        });
      }
      const ready = await this.deps.definitions.ensure(sourceKey, row.upstream_id, signal, {
        blockInternal: true,
      });
      if (ready instanceof Error) throw new AdminError('bad_request', ready.message);
      this.deps.onChange();
      return this.deps.viewProvider(existing);
    }
    // Stremio addons fetch their manifest live at prepare time; re-adding only rechecks it.
    return this.deps.viewProvider(existing);
  }
}
