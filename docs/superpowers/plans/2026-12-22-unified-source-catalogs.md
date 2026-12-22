# Unified Source Catalogs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement `docs/plans/source-catalogs.md`: admin adds a catalog once (URL or pasted JSON), browses one compatible list, installs explicitly; refresh never installs or moves credentials; fresh servers make no discovery requests.

**Architecture:** New `CatalogService` in `services/sources/src/repositories/catalog.service.ts` owns catalog/reference/entry snapshot tables (migration 12) and reuses the pure contract decoders in `catalog.ts`, the guarded `HttpClient`, `DefinitionStore` (folder listing/YAML cache), and `ProviderAdmin` install flows. `RepositoryService` stays untouched for legacy repos. Contract v1.11 adds catalog + browse + install calls; backend Hono routes proxy them; frontend adds one `SourceCatalogs` component used in Settings (Advanced) and onboarding.

**Tech Stack:** TypeScript, Bun + bun:sqlite, Zod 4, Hono, React + RTK Query (frontend), Vitest (frontend tests), bun:test (service tests).

**Spec:** `docs/plans/source-catalogs.md` (copy of the approved draft, checkboxes updated as steps land)

## Global Constraints

- Refreshing a catalog must never install a provider, run a script or change where an installed provider sends credentials.
- Fresh setup makes zero catalog requests; direct Stremio and Torznab setup still works.
- Scripts start disabled; remote enablement defaults are ignored on catalog install.
- Removing a catalog removes discovery only; installed providers and their definitions survive.
- Keep the 500-entry native manifest limit; API bounds: 100 pages / 10,000 entries (already in `catalog.ts`).
- Reuse existing engines (`cardigann`, `torznab`, `stremio`, `http` kinds); Nuvio entries are discovery-only until a runner exists (flagged unavailable).
- Ponytail: no new dependencies (Zod, existing HttpClient, existing design system only).

## Review Focus

- Malicious catalog URL must not reach internal hosts (guarded HTTP client, `blockInternal`).
- Refresh failure mid-pagination must retain the last complete snapshot, never publish a partial one.
- Catalog removal must not cascade-delete installed providers (provenance columns only).
- Re-adding the same catalog URL or colliding provider id must conflict cleanly, not overwrite.
- Migration rerun must be idempotent and must not touch existing providers/settings/credentials.

---

### Task 1: Contract types + RPC surface (sources 1.11)

**Files:**

- Modify: `packages/service-contracts/src/sources.ts` — add `CatalogView`, `CatalogReferenceView`, `CatalogPreview`, `CatalogBrowseQuery`, `CatalogEntryView`, `CatalogBrowseResult`, `AddCatalogRequest`; bump contract to `1.11`; add calls `catalogs`, `previewCatalog`, `addCatalog`, `refreshCatalog`, `removeCatalog`, `browseCatalog`, `installCatalogEntry` (all `since: 11`).
- Modify: `services/sources/src/service.ts` — wire the new calls to `CatalogService` via `guarded`.

**Interfaces:**

- Produces: `sources.catalogs(): CatalogView[]`, `previewCatalog({url?, document?}): CatalogPreview`, `addCatalog({name?, url?, document?}): CatalogView`, `refreshCatalog({id}): CatalogView`, `removeCatalog({id}): void`, `browseCatalog(query): CatalogBrowseResult`, `installCatalogEntry({catalogId, referenceId, upstreamId}): ProviderView`.

- [ ] Add types + calls; run `bunx tsc --noEmit` in `packages/service-contracts` (or root) to confirm shape.

### Task 2: Snapshot storage + CatalogService discovery

**Files:**

- Create: `services/sources/src/repositories/catalog.service.ts`
- Modify: `services/sources/src/db/migrations.ts` — append migration 12: `catalogs`, `catalog_references`, `catalog_entries`, `ALTER providers ADD catalog_id/catalog_reference_id/catalog_upstream_id`.
- Modify: `services/sources/src/db/store.ts` — row interfaces + `setCatalogProvenance`, `providerByCatalogEntry`.
- Modify: `services/sources/src/providers/cardigann/definition-store.ts` — add `put(source, id, yaml)` (upsert like `download`).
- Modify: `services/sources/src/repositories/repository.service.ts` — export `definitionOf` for reuse.
- Test: `services/sources/tests/catalog-service.test.ts`

**Interfaces:**

- Consumes: `parseCatalogDocument`, `decodeStatic`, `decodeApi`, `resolveReference` from `catalog.ts`; `parseSource`/`DefinitionStore.list|put|ensure`; `HttpClient.request`.
- Produces: `CatalogService({store, http, definitions, installStremio, onChange, now})` with `list`, `preview`, `add`, `refresh`, `remove`, `browse`, `refreshStale`.

- [ ] Write failing tests: add mixed catalog from pasted JSON → browse shows both types with counts; refresh failure keeps snapshot + records error on that reference only; remove catalog keeps installed provider row.
- [ ] Implement tables/store/service: reference ids `ref:<catalog>:<n>` stable per ordinal+type+url/inline-hash; entry identity `(catalog_id, reference_id, upstream_id)`; per-reference refresh serialized through a promise chain; cardigann GitHub/index folder refs list via `DefinitionStore.list` (entries `{id}`, payload records source key); other refs decode via `catalog.ts` with guarded `fetchJson` (`blockInternal`, 10s, 1MB).
- [ ] Run tests green.

### Task 3: Installation from snapshot

**Files:**

- Modify: `catalog.service.ts` — `install(catalogId, referenceId, upstreamId, signal)`.
- Test: extend `catalog-service.test.ts`.

**Interfaces:**

- Consumes: snapshot payloads; `definitionOf` for miauwatch; `DefinitionStore.put/ensure` for cardigann; injected `installStremio({url, name}, signal)` (wired to `ProviderAdmin.addStremio`); `Store.insertProvider` + `setCatalogProvenance`.
- Produces: disabled `ProviderView` with provenance set; `catalogType: 'nuvio'` → `bad_request` unavailable.

- [ ] Tests: miauwatch entry installs disabled ignoring manifest `enabled:true`, second install conflicts; inline cardigann YAML installs and survives catalog removal; stremio entry delegates (fake asserts live URL passed); nuvio install rejected unavailable.
- [ ] Implement per type; always `enabled:false`; record provenance after insert.
- [ ] Run tests green.

### Task 4: Migration + remove implicit defaults

**Files:**

- Modify: `services/sources/src/service.ts` — after repositories init, `catalogs.migrateRepositories()` best-effort (create catalog per external repository URL, idempotent by `source_url`, then refresh; failures logged, startup continues); hourly timer also calls `catalogs.refreshStale(signal)` beside `repositories.refreshStale`.
- Modify: `services/sources/src/config/schema.ts` — `CARDIGANN_DEFINITION_SOURCES` default `''` (keep `DEFAULT_SOURCES` export for existing installs/tests).
- Test: extend `catalog-service.test.ts` (migration idempotent: run twice → one catalog; providers untouched).

- [ ] Implement + tests.

### Task 5: Backend HTTP routes

**Files:**

- Modify: `backend/src/routes/sources.routes.ts` (+ `sources.types.ts` if request types live there) — `GET/POST /sources/catalogs`, `POST /sources/catalogs/preview`, `GET /sources/catalogs/browse`, `POST /sources/catalogs/:id/refresh`, `DELETE /sources/catalogs/:id`, `POST /sources/catalogs/:id/install`; all `authGuard(ADMIN)` + rate limits like repositories.
- Test: existing backend route tests if present (`backend/src/routes/sources.routes.test.ts` — extend mocks).

- [ ] Implement; typecheck backend package.

### Task 6: Frontend — API + SourceCatalogs component + both mount points

**Files:**

- Modify: `frontend/src/features/sources/api/sources.api.ts` (+ `__mocks__/sources.api.ts`).
- Create: `frontend/src/pages/settings/sources/SourceCatalogs.tsx` — add-by-URL/JSON with preview→confirm, catalog selector, search, type filter chips with counts, entry rows (name, kind/version, attribution, installed/available/update states), Add → install mutation → `onAdded(view)`.
- Modify: `frontend/src/pages/settings/sources/AdvancedSetup.tsx` (mount below/above repositories, pass `onNotice/onError`), `frontend/src/pages/settings/sources/navIds.ts` (new ids).
- Modify: `frontend/src/pages/config/components/SourcesSetup.tsx` — `catalog` kind page renders `SourceCatalogs` above `IndexerCatalog`; onboarding `onAdded` auto-enable flow reused unchanged.
- Modify: `frontend/src/shared/i18n/messages/{en,lt,it}/{sources,config,api}.ts` — new keys in all three locales.
- Modify tests: `SourcesPage.test.tsx`, `ConfigWizardPage.test.tsx` mocks + new assertions (add catalog URL → appears; install entry → onAdded).

- [ ] Implement; run targeted frontend tests + typecheck.

### Task 7: Docs + spec checkboxes + PR

- Update `docs/features/sources.md` (catalogs section, defaults change), `services/sources/README.md` if it documents repositories.
- Tick Discovery/Installation/Upgrade/UI boxes in `docs/plans/source-catalogs.md` with file pointers.
- Full gates: `bun test` in `services/sources`, backend typecheck/tests for touched routes, frontend targeted tests + typecheck.
- Push `feat/unified-source-catalogs` to `fork`, open PR to `maury91/miauwatch:main` via `gh pr create --repo maury91/miauwatch --base main --head ATLAS-DEV78423:feat/unified-source-catalogs`.
