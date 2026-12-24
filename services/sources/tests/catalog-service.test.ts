import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'bun:test';

import { openDatabase } from '../src/db/database';
import { Store } from '../src/db/store';
import type { HttpClient } from '../src/http/http-client';
import { ProviderAdmin } from '../src/providers/admin';
import { DefinitionStore } from '../src/providers/cardigann/definition-store';
import { Registry } from '../src/providers/registry';
import { CatalogService } from '../src/repositories/catalog.service';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MIAUWATCH_ENTRY = {
  id: 'example-http',
  name: 'Example HTTP',
  version: '1',
  kind: 'torznab',
  baseUrl: 'https://example.com/feed',
  defaults: { enabled: true, priority: 100, dailyBudget: null },
};

const yaml = (site: string) => `
id: ${site}
name: ${site}
type: public
links:
  - https://${site}.invalid/
caps:
  modes:
    search: [q]
search:
  paths:
    - path: find
  rows:
    selector: tr
  fields:
    title:
      selector: .title
    infohash:
      selector: .hash
`;
const ADDON_MANIFEST = {
  id: 'example.addon',
  name: 'Example addon',
  version: '1.0.0',
  types: ['movie'],
  resources: ['stream'],
};

/** A handler's strings are served as text, everything else as JSON; an Error fails the request. */
function setup(handler: (url: string) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'catalogs-'));
  dirs.push(dir);
  const db = openDatabase(dir);
  const store = new Store(
    db,
    s => s,
    s => s
  );
  const requests: { url: string; blockInternal?: boolean }[] = [];
  const http = {
    request: async (url: string, options: { blockInternal?: boolean } = {}) => {
      requests.push({ url, blockInternal: options.blockInternal });
      const body = await handler(url);
      if (body instanceof Error) throw body;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body));
    },
  } as unknown as HttpClient;
  const definitions = new DefinitionStore(store, http, () => []);
  const config = { number: () => 0, value: () => '' };
  const registry = new Registry(store, config as never, http, definitions);
  const admin = new ProviderAdmin(store, registry, http);
  const catalogs = new CatalogService({
    store,
    http,
    definitions,
    installStremio: (input, stop, catalog) => admin.addStremio(input, stop, catalog),
    viewProvider: row => admin.view(row),
    onChange: () => undefined,
  });
  const signal = new AbortController().signal;
  const entry = async (upstreamId: string) =>
    (await catalogs.browse({ offset: 0, limit: 100 })).entries.find(
      item => item.upstreamId === upstreamId
    )!;
  /** Installs an entry as it is listed now, as the page does. */
  const install = async (upstreamId: string) => {
    const { catalogId, referenceId, revision } = await entry(upstreamId);
    return catalogs.install(catalogId, referenceId, upstreamId, revision, signal);
  };
  return { store, admin, catalogs, definitions, requests, signal, entry, install };
}

const MIXED = [
  { type: 'miauwatch', definition: [MIAUWATCH_ENTRY] },
  {
    type: 'stremio',
    definition: [{ id: 'example-addon', manifestUrl: 'https://addon.example/manifest.json' }],
  },
  {
    type: 'nuvio',
    definition: {
      version: '2',
      scrapers: [
        { id: 'scraper-a', name: 'Scraper A', filename: 'a.js', supportedTypes: ['movie'] },
      ],
    },
  },
  { type: 'cardigann', definition: [{ id: 'inline-indexer', yaml: yaml('inline-indexer') }] },
];

it('adds a pasted mixed catalog and browses one list with per-type counts', async () => {
  const { catalogs, signal } = setup(() => ({}));
  const view = await catalogs.add({ document: MIXED }, signal);
  expect(view.entryCounts).toEqual({ miauwatch: 1, stremio: 1, nuvio: 1, cardigann: 1 });
  expect(view.totalEntries).toBe(4);

  const all = await catalogs.browse({ offset: 0, limit: 10 });
  expect(all.total).toBe(4);
  expect(all.counts).toEqual({ miauwatch: 1, stremio: 1, nuvio: 1, cardigann: 1 });
  expect(all.entries.map(e => e.upstreamId)).toContain('example-http');
  const nuvio = all.entries.find(e => e.type === 'nuvio')!;
  expect(nuvio.available).toBe(false);
  expect(nuvio.unavailableReason).toContain('not runnable');

  const searched = await catalogs.browse({ query: 'example http', offset: 0, limit: 10 });
  expect(searched.entries.map(e => e.upstreamId)).toEqual(['example-http']);
});

it('installs a miauwatch entry disabled, ignoring remote enablement, and conflicts on reinstall', async () => {
  const { store, catalogs, signal, install } = setup(() => ({}));
  await catalogs.add({ document: MIXED }, signal);
  const installed = await install('example-http');
  expect(installed).toMatchObject({ id: 'example-http', enabled: false });
  expect(store.provider('example-http')?.enabled).toBe(0);
  await expect(install('example-http')).rejects.toThrow('already installed');
});

it('installs inline cardigann YAML and a stremio entry through the live-addon flow; nuvio is unavailable', async () => {
  const { store, catalogs, signal, install } = setup(() => ADDON_MANIFEST);
  await catalogs.add({ document: MIXED }, signal);
  await install('inline-indexer');
  const row = store.providers().find(p => p.kind === 'cardigann');
  expect(row?.enabled).toBe(0);

  await install('example-addon');
  expect(store.providers().find(p => p.kind === 'stremio')?.catalog_upstream_id).toBe(
    'example-addon'
  );

  await expect(install('scraper-a')).rejects.toThrow('not runnable');
});

it('keeps the last snapshot when a refresh fails and records the error on that reference only', async () => {
  let failing = false;
  const { catalogs, signal } = setup(url => {
    if (failing && url === 'https://manifests.example/providers.json')
      return new Error('upstream down');
    if (url === 'https://catalog.example/x.json')
      return { type: 'miauwatch', url: 'https://manifests.example/providers.json' };
    if (url === 'https://manifests.example/providers.json') return [MIAUWATCH_ENTRY];
    return {};
  });
  const view = await catalogs.add({ url: 'https://catalog.example/x.json' }, signal);
  expect(view.totalEntries).toBe(1);
  failing = true;
  const refreshed = await catalogs.refresh(view.id, signal);
  expect(refreshed.totalEntries).toBe(1);
  expect(refreshed.references[0].lastError).toContain('upstream down');
  expect((await catalogs.browse({ offset: 0, limit: 10 })).total).toBe(1);
});

it('removing a catalog removes discovery only; installed providers survive', async () => {
  const { store, catalogs, signal, install } = setup(() => ({}));
  const view = await catalogs.add({ document: MIXED }, signal);
  await install('example-http');
  catalogs.remove(view.id);
  expect(store.provider('example-http')).toBeDefined();
  expect((await catalogs.browse({ offset: 0, limit: 10 })).total).toBe(0);
});

it('previews origins and static counts without saving', async () => {
  const { catalogs, signal } = setup(() => ({}));
  const preview = await catalogs.preview({ document: MIXED }, signal);
  expect(preview.origins).toContain('https://addon.example');
  expect(preview.references.find(r => r.type === 'miauwatch')?.staticCount).toBe(1);
  expect((await catalogs.list()).length).toBe(0);
});

it('migrates existing repositories to catalogs idempotently without touching providers', async () => {
  const { store, catalogs, signal } = setup(url =>
    url === 'https://repo.example/providers.json' ? [MIAUWATCH_ENTRY] : {}
  );
  store.insertRepository('repo:abc', 'https://repo.example/providers.json', 'repo.example');
  expect(await catalogs.migrateRepositories(signal)).toBe(1);
  expect(await catalogs.migrateRepositories(signal)).toBe(0);
  const all = catalogs.list();
  expect(all).toHaveLength(1);
  expect(all[0].sourceUrl).toBe('https://repo.example/providers.json');
  expect(all[0].entryCounts).toEqual({ miauwatch: 1 });
  expect(store.providers()).toHaveLength(0);
});

it('browses with a catalog selector and a type filter', async () => {
  const { catalogs, signal } = setup(() => ({}));
  const view = await catalogs.add({ document: MIXED }, signal);
  const byType = await catalogs.browse({
    catalogId: view.id,
    type: 'stremio',
    offset: 0,
    limit: 10,
  });
  expect(byType.entries.map(e => e.upstreamId)).toEqual(['example-addon']);
  expect(byType.total).toBe(1);
  expect(byType.counts).toEqual({ miauwatch: 1, stremio: 1, nuvio: 1, cardigann: 1 });
});

it('binds adding to the previewed document hash', async () => {
  const { catalogs, signal } = setup(() => ({}));
  const preview = await catalogs.preview({ document: MIXED }, signal);
  await expect(catalogs.add({ document: MIXED, expectedHash: 'deadbeef' }, signal)).rejects.toThrow(
    'changed since it was previewed'
  );
  const view = await catalogs.add({ document: MIXED, expectedHash: preview.hash }, signal);
  expect(view.totalEntries).toBe(4);
});

it('re-fetches the top-level catalog document on refresh and stages reference changes', async () => {
  let doc: unknown = { type: 'miauwatch', url: 'https://manifests.example/providers.json' };
  const { catalogs, signal } = setup(url => {
    if (url === 'https://catalog.example/list.json') return doc;
    if (url === 'https://manifests.example/providers.json') return [MIAUWATCH_ENTRY];
    return {};
  });
  const view = await catalogs.add({ url: 'https://catalog.example/list.json' }, signal);
  expect(view.totalEntries).toBe(1);
  doc = [
    { type: 'miauwatch', url: 'https://manifests.example/providers.json' },
    { type: 'cardigann', definition: [{ id: 'inline-indexer', yaml: yaml('inline-indexer') }] },
  ];
  const refreshed = await catalogs.refresh(view.id, signal);
  expect(refreshed.references).toHaveLength(2);
  expect(refreshed.totalEntries).toBe(2);
});

it('lists cardigann folders with internal destinations blocked', async () => {
  const { catalogs, requests, signal } = setup(() => []);
  await catalogs.add(
    { document: [{ type: 'cardigann', url: 'http://127.0.0.1:8799/definitions' }] },
    signal
  );
  expect(requests).toEqual([
    { url: 'http://127.0.0.1:8799/definitions/index.json', blockInternal: true },
  ]);
});

it('shows updates for an installed entry and applies one whose destination is unchanged', async () => {
  let version = '1';
  const { store, catalogs, signal, install } = setup(url =>
    url === 'https://manifests.example/providers.json' ? [{ ...MIAUWATCH_ENTRY, version }] : {}
  );
  const view = await catalogs.add(
    { document: { type: 'miauwatch', url: 'https://manifests.example/providers.json' } },
    signal
  );
  await install('example-http');
  version = '2';
  await catalogs.refresh(view.id, signal);
  const browsed = await catalogs.browse({ offset: 0, limit: 10 });
  expect(browsed.entries[0].updateAvailable).toBe(true);
  expect(browsed.entries[0].installed).toBe(true);
  await install('example-http');
  expect(store.provider('example-http')?.version).toBe('2');
  expect(store.providers()).toHaveLength(1);
});

it('requires retained cardigann definitions for miauwatch installs', async () => {
  let served: unknown = new Error('missing');
  const { store, catalogs, definitions, signal, install } = setup(() => served);
  const entry = {
    ...MIAUWATCH_ENTRY,
    id: 'example-cardigann',
    kind: 'cardigann',
    baseUrl: undefined,
    cardigann: 'sample',
    source: 'Prowlarr/Indexers@master:definitions/v11',
  };
  await catalogs.add({ document: [{ type: 'miauwatch', definition: [entry] }] }, signal);
  await expect(install('example-cardigann')).rejects.toThrow('missing');
  expect(store.provider('example-cardigann')).toBeUndefined();
  served = yaml('sample');
  definitions.put(entry.source, 'sample', yaml('sample'), null);
  await install('example-cardigann');
  expect(store.provider('example-cardigann')).toBeDefined();
});

it('migration skips a colliding manual catalog, continues with the rest, and a removal sticks', async () => {
  const { store, catalogs, signal } = setup(url => (url.includes('repo') ? [MIAUWATCH_ENTRY] : {}));
  store.insertRepository('repo:one', 'https://one.example/providers.json', 'one');
  store.insertRepository('repo:two', 'https://two.example/providers.json', 'two');
  await catalogs.add(
    { document: { type: 'miauwatch', url: 'https://one.example/providers.json' } },
    signal
  );
  expect(await catalogs.migrateRepositories(signal)).toBe(1);
  const migrated = catalogs.list().find(c => c.sourceUrl === 'https://two.example/providers.json')!;
  catalogs.remove(migrated.id);
  expect(await catalogs.migrateRepositories(signal)).toBe(0);
  expect(catalogs.list().some(c => c.sourceUrl === 'https://two.example/providers.json')).toBe(
    false
  );
});

it('keeps a migrated repository refreshable, with legacy indexers that name no source', async () => {
  let version = '1';
  const url = 'https://repo.example/providers.json';
  const { store, catalogs, signal, entry } = setup(() => [
    { ...MIAUWATCH_ENTRY, version },
    { id: 'legacy', name: 'Legacy', version: '1', kind: 'cardigann', cardigann: 'legacy' },
  ]);
  store.insertRepository('repo:abc', url, 'repo.example');
  await catalogs.migrateRepositories(signal);
  const [migrated] = catalogs.list();
  expect(migrated).toMatchObject({ sourceUrl: url, totalEntries: 2 });
  version = '2';
  const refreshed = await catalogs.refresh(migrated.id, signal);
  expect(refreshed.references[0].lastError).toBeNull();
  expect((await entry('example-http')).version).toBe('2');
});

it('lists HTTP providers as unavailable and refuses to install them', async () => {
  const { catalogs, signal, entry, install } = setup(() => ({}));
  await catalogs.add(
    { document: { type: 'miauwatch', definition: [{ ...MIAUWATCH_ENTRY, kind: 'http' }] } },
    signal
  );
  expect((await entry('example-http')).available).toBe(false);
  await expect(install('example-http')).rejects.toThrow('not runnable');
});

it('never offers an update for an addon, which serves its own current manifest', async () => {
  const { catalogs, signal, entry, install } = setup(() => ADDON_MANIFEST);
  const manifestUrl = 'https://addon.example/manifest.json';
  await catalogs.add(
    {
      document: {
        type: 'stremio',
        definition: [{ id: 'a', manifestUrl, manifest: ADDON_MANIFEST }],
      },
    },
    signal
  );
  await install('a');
  expect(await entry('a')).toMatchObject({ installed: true, updateAvailable: false });
});

it('offers Cardigann updates by content and keeps the working definition when one is invalid', async () => {
  const url = 'https://manifests.example/indexers.json';
  let served = yaml('first');
  const { catalogs, definitions, signal, entry, install } = setup(() => [
    { id: 'a', yaml: served },
  ]);
  const view = await catalogs.add({ document: { type: 'cardigann', url } }, signal);
  await install('a');
  expect((await entry('a')).updateAvailable).toBe(false);
  const source = `catalog:${view.id}:r0`;

  served = 'not: a definition';
  await catalogs.refresh(view.id, signal);
  expect((await entry('a')).updateAvailable).toBe(true);
  await expect(install('a')).rejects.toThrow();
  expect(definitions.row(source, 'a')?.yaml).toBe(yaml('first'));

  served = yaml('second');
  await catalogs.refresh(view.id, signal);
  await install('a');
  expect(definitions.row(source, 'a')?.yaml).toBe(yaml('second'));
  expect((await entry('a')).updateAvailable).toBe(false);
});

it('follows a definition folder by revision, also when reinstalling after a removal', async () => {
  let revision = 1;
  const { catalogs, admin, definitions, signal, entry, install } = setup(url =>
    url.endsWith('index.json') ? [{ id: 'a', sha: `sha${revision}` }] : yaml(`site-${revision}`)
  );
  const folder = 'https://public.example/defs';
  const view = await catalogs.add({ document: { type: 'cardigann', url: folder } }, signal);
  const installed = await install('a');
  expect((await entry('a')).updateAvailable).toBe(false);

  revision = 2;
  await catalogs.refresh(view.id, signal);
  expect((await entry('a')).updateAvailable).toBe(true);
  await install('a');
  expect(definitions.row(folder, 'a')?.yaml).toBe(yaml('site-2'));

  admin.remove(installed.id);
  revision = 3;
  await catalogs.refresh(view.id, signal);
  await install('a');
  expect(definitions.row(folder, 'a')).toMatchObject({ yaml: yaml('site-3'), sha: 'sha3' });
});

it('installs a Miauwatch indexer from an index folder nobody configured, never a local one', async () => {
  const { catalogs, store, requests, signal, install } = setup(() => yaml('sample'));
  const source = 'https://public.example/defs/';
  const definition = [
    {
      id: 'indexer',
      name: 'Indexer',
      version: '1',
      kind: 'cardigann',
      cardigann: 'sample',
      source,
    },
  ];
  await catalogs.add({ document: { type: 'miauwatch', definition } }, signal);
  await install('indexer');
  expect(store.provider('indexer')).toBeDefined();
  expect(requests).toEqual([
    { url: 'https://public.example/defs/sample.yml', blockInternal: true },
  ]);
});

const SCRIPT = {
  id: 'example-script',
  name: 'Script',
  version: '1',
  kind: 'script',
  scriptUrl: 'bundle.js',
  sha256: 'a'.repeat(64),
};

it('resolves catalog scripts against their document and refuses other origins', async () => {
  const url = 'https://scripts.example/list/providers.json';
  let scriptUrl = 'bundle.js';
  const { catalogs, admin, store, signal, entry, install } = setup(() => [
    { ...SCRIPT, scriptUrl },
  ]);
  const view = await catalogs.add({ document: { type: 'miauwatch', url } }, signal);
  const resolved = 'https://scripts.example/list/bundle.js';
  expect((await entry('example-script')).destination).toBe(resolved);
  await install('example-script');
  expect(JSON.parse(store.provider('example-script')!.definition).script.url).toBe(resolved);
  expect(admin.list().map(provider => provider.id)).toContain('example-script');

  scriptUrl = 'https://elsewhere.example/bundle.js';
  const refreshed = await catalogs.refresh(view.id, signal);
  expect(refreshed.references[0].lastError).toContain('same-origin');
  // A pasted list has no origin to hold its scripts to.
  await expect(
    catalogs.add({ document: { type: 'miauwatch', definition: [SCRIPT] } }, signal)
  ).rejects.toThrow('same-origin');
});

it('replaces an updated script: switched off, unapproved and without the old code', async () => {
  let version = '1';
  const { catalogs, store, signal, entry, install } = setup(() => [{ ...SCRIPT, version }]);
  const view = await catalogs.add(
    { document: { type: 'miauwatch', url: 'https://scripts.example/providers.json' } },
    signal
  );
  await install('example-script');
  store.db.query('INSERT INTO provider_scripts VALUES (?,?,?)').run('example-script', 'old', 'old');
  store.setSettings('example-script', { hosts: 'old.example' });
  store.setEnabled('example-script', true);
  version = '2';
  await catalogs.refresh(view.id, signal);
  await install('example-script');
  const row = store.provider('example-script')!;
  expect(row).toMatchObject({ version: '2', enabled: 0, catalog_id: view.id });
  expect(store.settings(row)).toEqual({});
  expect(store.db.query('SELECT 1 FROM provider_scripts').get()).toBeNull();
  expect((await entry('example-script')).updateAvailable).toBe(false);
});

it('refuses an entry that was refreshed after it was listed', async () => {
  let baseUrl = 'https://reviewed.example/feed';
  const { catalogs, store, signal, entry } = setup(() => [{ ...MIAUWATCH_ENTRY, baseUrl }]);
  const view = await catalogs.add(
    { document: { type: 'miauwatch', url: 'https://manifests.example/providers.json' } },
    signal
  );
  const listed = await entry('example-http');
  baseUrl = 'https://swapped.example/feed';
  await catalogs.refresh(view.id, signal);
  await expect(
    catalogs.install(view.id, listed.referenceId, listed.upstreamId, listed.revision, signal)
  ).rejects.toThrow('changed since it was listed');
  expect(store.providers()).toHaveLength(0);
});

it('rechecks an embedded API definition before installing', async () => {
  let feed = 'https://reviewed.example/feed';
  const { catalogs, signal, install } = setup(() => [
    { id: 'api-entry', name: 'Entry', version: '1', kind: 'torznab', baseUrl: feed },
  ]);
  const mapping = {
    id: '/id',
    name: '/name',
    version: '/version',
    kind: '/kind',
    baseUrl: '/baseUrl',
  };
  const definition = {
    version: 1,
    name: 'API',
    api: { url: 'https://api.example/list', items: '', mapping },
  };
  await catalogs.add({ document: { type: 'miauwatch', definition } }, signal);
  feed = 'https://swapped.example/feed';
  await expect(install('api-entry')).rejects.toThrow('changed since the catalog was reviewed');
});

it('writes nothing when the catalog is removed during its refresh', async () => {
  let onFetch: (() => void) | undefined;
  const { catalogs, store, signal } = setup(url => {
    onFetch?.();
    return url === 'https://catalog.example/list.json'
      ? { type: 'miauwatch', url: 'https://manifests.example/providers.json' }
      : [MIAUWATCH_ENTRY];
  });
  const rows = () =>
    ['catalog_entries', 'catalog_references'].map(
      table => store.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n
    );
  // Removed while the catalog document is fetched, then while a reference is.
  for (const document of [
    { url: 'https://catalog.example/list.json' },
    { document: { type: 'miauwatch', url: 'https://manifests.example/providers.json' } },
  ]) {
    const view = await catalogs.add(document, signal);
    onFetch = () => {
      onFetch = undefined;
      catalogs.remove(view.id);
    };
    await expect(catalogs.refresh(view.id, signal)).rejects.toThrow();
    expect(rows()).toEqual([0, 0]);
  }
});
