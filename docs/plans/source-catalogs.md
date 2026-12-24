# Unified source catalogs

Draft for discussion. This plan covers discovery, installation and migration. It makes no changes to running servers.

## Goal

An administrator adds a catalog once, searches a single list of compatible sources and chooses which ones to install. A fresh server starts with no catalog addresses and makes no discovery requests until configured. Direct Stremio and Torznab setup still works.

**Refreshing a catalog must never install a provider, run a script or change where an installed provider sends credentials.**

## What changes today

- [RepositoryService](../../services/sources/src/repositories/repository.service.ts) currently fetches a manifest and applies its entries to provider rows. Split those operations. Sync owns discovery records. Only an explicit install or update invokes provider management.
- [Manifest parsing](../../services/sources/src/repositories/manifest.ts) already handles native arrays and Nuvio manifests. Reuse its entry validation and normalization, including the distinction between native and Nuvio scripts.
- [Cardigann sources](../../services/sources/src/providers/cardigann/sources.ts) currently default to Prowlarr and Miauwatch folders. Reuse the [definition index](../../services/sources/src/providers/cardigann/definition-index.ts) for YAML inspection, caching and Git change detection. Remove implicit repositories for new setups.
- Replace the [external Stremio directory link](../../frontend/src/pages/settings/sources/addons.ts) and separate indexer search with the shared browser. Keep the existing provider engines.

## Proposed v1 contract

A **catalog** is one administrator-managed collection with a local ID and display name. Its document is an array of references. Accept a single reference as shorthand for a one-element array. A mixed catalog is an array, never a fifth type. An administrator may paste the document or link to a remote JSON document. Do not recursively load collections from references.

```ts
type CatalogType = 'cardigann' | 'stremio' | 'nuvio' | 'miauwatch';

type Reference<T extends CatalogType> = { type: T } & (
  | { url: string; definition?: never }
  | { definition: NativeDocument[T] | ApiDefinition; url?: never }
);

type CatalogReference = {
  [T in CatalogType]: Reference<T>;
}[CatalogType];
```

These types describe the wire format. Validate untrusted JSON at runtime. Reject both fields, neither field, empty URLs, unknown types and unsupported definition versions. Keep inline JSON structured. The UI parses pasted text once.

- **type** selects the decoder for the resulting data. Use the spelling `stremio`. The `miauwatch` type selects the existing native format, including its own script calling convention.
- **url** locates a native document, a versioned API definition, or a supported Git location. For v1 accept existing Cardigann GitHub folders and HTTP indexes, and raw JSON file URLs for other formats. A branch tracks changes. A pinned revision stays pinned. Do not guess a manifest path from an arbitrary repository root.
- **definition** embeds the same structured content. Inline static data has no refresh target. An inline API definition still fetches its endpoint. A remote definition and its endpoint have independent freshness.
- Use the existing native formats without adding a wrapper to old manifests. Reserve `version: 1` plus `api` for the generic API format. Validate the selected type instead of falling back to another parser on failure.

### Native documents and API output

| Type      | Static document                                                                              | One mapped API item                                                      |
| --------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| cardigann | Proposed inline array of objects with id and YAML text, or existing remote definition folder | `{ id, yaml }` passed through the existing YAML inspector                |
| stremio   | Proposed array of addon descriptors                                                          | `{ id, manifestUrl, manifest?, configureUrl?, instances? }`              |
| nuvio     | Existing manifest with version and scrapers                                                  | One scraper with explicit version, id, name, filename and supportedTypes |
| miauwatch | Existing native manifest array                                                               | One native manifest entry, including kind and version                    |

For Nuvio, keep the static manifest's version fallback. For API items require a mapped version. For Miauwatch, retain existing supported kinds, flag unimplemented kinds as unavailable, and require an explicit source for new Cardigann references instead of inheriting the old Prowlarr default. Do not allow metadata to select a different script calling convention.

### Mixed collection example

```json
[
  {
    "type": "cardigann",
    "url": "https://github.com/example/indexers/tree/main/definitions"
  },
  {
    "type": "stremio",
    "definition": [
      {
        "id": "archive",
        "manifestUrl": "https://archive.example/manifest.json"
      }
    ]
  }
]
```

## Generic API definition

One read-only JSON client serves all four types. Its entire job is to fetch pages, select an array and project each item into the target decoder's input. It has no provider-specific branches.

```ts
type Pointer = string; // JSON Pointer, including "" for the root
type Scalar = string | number | boolean;

interface ApiDefinition {
  version: 1;
  name: string;
  attribution?: { name: string; url: string };
  api: {
    url: string;
    query?: Record<string, Scalar | Scalar[]>;
    items: Pointer;
    mapping: Record<string, Pointer>;
    pagination?:
      | { type: 'cursor'; parameter: string; next: Pointer }
      | { type: 'page'; parameter: string; start?: number; hasNext: Pointer };
  };
}
```

1. GET the fixed endpoint. Encode arrays as repeated parameters. Reject conflicting pagination parameters. No arbitrary request headers, cookies, executable expressions or URL templates.
2. Resolve `items` against the response using [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901). Require an array. Resolve each mapping value against one item. Copy JSON values intact, including objects and arrays. Only allow destination fields declared by the decoder. Never merge arbitrary keys into application objects.
3. Omit missing optional fields. Validate nullability in the decoder. A missing required field, invalid path syntax or duplicate ID fails the refresh with the page, item index and field. A valid but unsupported provider can be marked unavailable.
4. Without pagination fetch once. For cursor mode omit the cursor initially, then pass the returned opaque string until explicit null. For page mode start at 1 unless specified, increment while the referenced boolean is true. Preserve filters and ordering. Fail on missing pagination metadata, repeated cursors, or exhausted limits.
5. Validate every page before publishing the new snapshot. Never treat a partial response as a complete catalog.

### Stremio Addons example

Illustrative administrator-supplied definition based on the [directory API](https://docs.stremio-addons.net/developers/api). Do not ship it as a preset. Display linked attribution anywhere its data appears, including mixed results. Review [usage terms](https://docs.stremio-addons.net/legal/terms-of-use) and obtain permission for substitute use before distribution. Attribution alone does not grant that permission.

```json
{
  "type": "stremio",
  "definition": {
    "version": 1,
    "name": "Stremio Addons",
    "attribution": {
      "name": "Stremio Addons",
      "url": "https://stremio-addons.net"
    },
    "api": {
      "url": "https://stremio-addons.net/api/v0/addons",
      "query": { "limit": 100, "sort_by": "createdAt", "order": "asc" },
      "items": "/addons",
      "pagination": {
        "type": "cursor",
        "parameter": "cursor",
        "next": "/pagination/nextCursor"
      },
      "mapping": {
        "id": "/uuid",
        "manifestUrl": "/manifestUrl",
        "manifest": "/manifest",
        "configureUrl": "/configureUrl",
        "instances": "/instances"
      }
    }
  }
}
```

Use the indexed manifest for display and compatibility checks. Keep instances under their parent and let the administrator choose one. Recheck the selected live manifest before installation. If configuration is required, use the existing configured-link flow. A listing without a manifest can show its ID until inspected. Never fetch every addon during sync.

### Same client, native Miauwatch API

```json
{
  "type": "miauwatch",
  "definition": {
    "version": 1,
    "name": "Example indexers",
    "api": {
      "url": "https://sources.example/releases",
      "items": "/results",
      "mapping": {
        "id": "/slug",
        "name": "/title",
        "version": "/release/version",
        "kind": "/kind",
        "baseUrl": "/endpoint"
      }
    }
  }
}
```

The example assumes each item supplies `kind: "torznab"` and its endpoint. Scripts can only be listed by a manifest document served from a URL, so that their files can be held to its origin; the mapping has no `scriptUrl` or `sha256` destination. V1 only projects existing fields. If a directory requires arbitrary transformations, its publisher can provide a compatible JSON feed.

## Sync, storage and trust

- Keep catalog configuration, discovery entries and installed providers separate. Assign each reference a persistent local ID. Identify entries by reference ID and upstream ID. Never use array position or display name as identity. Match refreshed references by type and URL or canonical inline content. Treat unmatched replacements as new references.
- Refresh per reference. Serialize concurrent refreshes, respect HTTP cache headers and retry failed requests with backoff. A failed refresh retains the last complete snapshot and displays its age and error. Other references continue working. Stage remote collection changes before removing any old references.
- Reuse the service's guarded HTTP client. Validate URLs and redirects, block internal destinations and credentials, bound response sizes, time, pages and total entries. Retain the existing 500-entry native manifest limit. Never log configured addon links, tokens or response bodies.
- Script files must remain same-origin HTTPS relative to the supplying manifest or API endpoint. An inline script listing with no trusted origin must be rejected. Show the effective origin for approval. A changed origin requires fresh approval. Preserve native SHA-256 verification, Nuvio pinning, QuickJS isolation and administrator host grants. See [script rules](../../services/sources/README.md#external-scripts).
- Install from a reviewed snapshot. Reject stale selections if executable content or endpoints changed. Ignore remote enablement defaults. Preserve existing provider ID conflict checks. Never transfer credentials or grants between providers. Scripts always start disabled.
- Retain the installed definition independently, especially Cardigann YAML. Removing a catalog or losing an upstream entry removes discovery only. Show available updates separately and require explicit acceptance for executable or destination changes.

## User flow

1. **Add your sources** offers Add a source catalog, Stremio addon and Jackett or Prowlarr. Keep Set up later. Existing repositories remain manageable in Settings.
2. **Add catalog** accepts a URL or pasted JSON. Ask for the format only when ambiguous. Preview the publisher, origins, source counts and unsupported entries. Confirm before saving or contacting newly declared API hosts.
3. **Browse sources** replaces Add a source catalog after setup. Show a catalog selector, local search, type filters with counts, source kind, compatibility, attribution and added state. Keep Add another catalog accessible from the selector.
4. **Add** opens the existing configuration flow for the chosen kind. Return to the same selection and filters. A connected catalog alone does not count as a working source.

## Delivery and migration

- [x] **Contract first.** Add runtime schemas and fixtures beside the existing repository parser. Validate all four formats through static and API paths. Keep current installation behavior unchanged during this step. Implemented in `miauwatch/services/sources/src/repositories/catalog.ts` with `miauwatch/services/sources/tests/catalog.test.ts` (9 tests); pure functions only, `fetchJson` injected. Note: no Nuvio code existed in the repo, so its decoder is new; Cardigann GitHub-folder URLs resolve in the Discovery step via the definition index, not as JSON documents.
- [x] **Discovery.** Separate fetching from applying entries. Add snapshot storage and generic pagination. Reuse Cardigann inspection and expose one admin-only browse endpoint through the existing sources client. Implemented in `services/sources/src/repositories/catalog.service.ts`: snapshot tables (migration 12), per-reference serialized refresh keeping the last complete snapshot on failure, generic pagination from `catalog.ts`, Cardigann folders via `DefinitionStore.list`, one admin-only browse call (`browseCatalog`, contract 1.11) exposed through backend routes and the frontend sources client.
- [x] **Installation.** Persist provenance and approved definitions. Prove installed sources survive catalog removal before changing defaults. Implemented in `CatalogService.install`: provenance columns on `providers`, approved definitions retained in `cardigann_definitions` (inline YAML via `DefinitionStore.put`), catalog removal deletes discovery rows only — covered by `services/sources/tests/catalog-service.test.ts` ("removing a catalog… installed providers survive"), proven before defaults changed.
- [x] **Upgrade.** Migrate explicit repositories and administrator-configured folders idempotently. Keep provider IDs, settings, credentials, pins and grants. Preserve explicit preload configuration. For implicit or ambiguous old defaults, retain cached data needed by installed providers and request opt-in before further discovery sync. If a required definition is missing, surface it before retiring the legacy path. Implemented in `CatalogService.migrateRepositories` (idempotent by repository URL, kept apart from the catalog document URL so refreshes read it as a provider manifest; runs at startup; providers, settings, credentials, pins and preload config untouched) plus: `CARDIGANN_DEFINITION_SOURCES` now defaults to empty (no discovery sync on fresh or upgraded servers until configured), while already-stored provider source keys (Jackett/Prowlarr/Miauwatch) still resolve for definition fetches (`KNOWN_SOURCE_URLS`), and cached definitions are retained. Opt-in is adding a catalog or configuring sources in Settings.
- [x] **UI and rollout.** Switch onboarding and Settings together, remove default discovery URLs and update documentation. Keep old records intact through rollout. Test rollback against a pre-upgrade backup before deleting legacy storage. Implemented in `frontend/src/pages/settings/sources/SourceCatalogs.tsx`, mounted in Settings → Advanced setup and on the onboarding catalog page (installs flow through the existing auto-enable wrapper); repositories remain manageable in Settings. Default discovery URLs removed from config defaults (see Upgrade). Legacy repository rows are kept intact (migration only adds catalogs). Rollback: catalog tables are additive (migration 12); but the older service refuses a database with a newer schema, so reverting the release also requires restoring a pre-upgrade backup of the sources data. That returns providers, settings and credentials to their state at the backup; anything changed since is lost.

## Acceptance checks

- Fresh setup makes zero catalog requests. Manual installs and skipping setup still work.
- One mixed collection displays Stremio and Cardigann together. Search and counts remain correct across duplicate names, pagination and offline refresh.
- Fixture tests cover root arrays, nested fields, escaped pointers, optional nulls, cursor and page termination, repeated cursors, malformed final pages and duplicate IDs.
- All four adapters receive equivalent data from static and API fixtures. Native and Nuvio scripts retain distinct signatures and trust requirements.
- Malicious redirects, private addresses, cross-origin scripts, changed digests and unapproved origins cannot bypass existing protections.
- Refresh, removal, migration reruns and rollback preserve installed providers. Test an upgraded server with only implicit defaults and another with explicitly configured repositories.
- Verify keyboard, TV remote and mobile navigation, visible attribution, empty results, failed sync recovery and focus restoration after installation.
