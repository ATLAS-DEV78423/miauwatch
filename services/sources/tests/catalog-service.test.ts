import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'bun:test';

import { openDatabase } from '../src/db/database';
import { Store } from '../src/db/store';
import type { HttpClient } from '../src/http/http-client';
import { CatalogService } from '../src/repositories/catalog.service';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MIAUWATCH_ENTRY = {
  id: 'example-http',
  name: 'Example HTTP',
  version: '1',
  kind: 'http',
  baseUrl: 'https://example.com/feed',
  defaults: { enabled: true, priority: 100, dailyBudget: null },
};

function setup(handler: (url: string) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'catalogs-'));
  dirs.push(dir);
  const db = openDatabase(dir);
  const store = new Store(
    db,
    s => s,
    s => s
  );
  const http = {
    request: async (url: string) => {
      const body = handler(url);
      if (body instanceof Error) throw body;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  } as unknown as HttpClient;
  const storedYaml = new Map<string, string>();
  const listOpts: unknown[] = [];
  const definitions = {
    list: async (_source: unknown, _signal: unknown, opts?: unknown) => {
      listOpts.push(opts);
      return { sha: 'tree1', entries: [{ id: 'folder-indexer', sha: 'blob1' }] };
    },
    put: (_source: string, id: string, yaml: string) => storedYaml.set(id, yaml),
    row: (_source: string, id: string) =>
      storedYaml.has(id)
        ? { source: _source, id, yaml: storedYaml.get(id), sha: null, fetched_at: 0 }
        : undefined,
    download: async () => 'site: downloaded\n',
    ensure: async (_source: string, id: string) => (storedYaml.has(id) ? {} : new Error('missing')),
    source: () => undefined,
  };
  const stremioInstalls: string[] = [];
  const catalogs = new CatalogService({
    store,
    http,
    definitions: definitions as never,
    installStremio: async ({ url }) => {
      stremioInstalls.push(url);
      return { id: 'stremio-example' } as never;
    },
    viewProvider: row => ({ id: row.id, kind: row.kind, enabled: !!row.enabled }) as never,
    onChange: () => undefined,
  });
  return {
    store,
    catalogs,
    stremioInstalls,
    storedYaml,
    listOpts,
    signal: new AbortController().signal,
  };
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
  { type: 'cardigann', definition: [{ id: 'inline-indexer', yaml: 'site: example\n' }] },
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
  const { store, catalogs, signal } = setup(() => ({}));
  const view = await catalogs.add({ document: MIXED }, signal);
  const ref = view.references.find(r => r.type === 'miauwatch')!;
  const installed = await catalogs.install(view.id, ref.id, 'example-http', signal);
  expect(installed).toMatchObject({ id: 'example-http', enabled: false });
  expect(store.provider('example-http')?.enabled).toBe(0);
  await expect(catalogs.install(view.id, ref.id, 'example-http', signal)).rejects.toThrow(
    'already installed'
  );
});

it('installs inline cardigann YAML and a stremio entry through the live-addon flow; nuvio is unavailable', async () => {
  const { store, catalogs, stremioInstalls, storedYaml, signal } = setup(() => ({}));
  const view = await catalogs.add({ document: MIXED }, signal);
  const cardigann = view.references.find(r => r.type === 'cardigann')!;
  await catalogs.install(view.id, cardigann.id, 'inline-indexer', signal);
  expect(storedYaml.get('inline-indexer')).toContain('site: example');
  const row = store.providers().find(p => p.kind === 'cardigann');
  expect(row?.enabled).toBe(0);

  const stremio = view.references.find(r => r.type === 'stremio')!;
  await catalogs.install(view.id, stremio.id, 'example-addon', signal);
  expect(stremioInstalls).toEqual(['https://addon.example/manifest.json']);

  const nuvio = view.references.find(r => r.type === 'nuvio')!;
  await expect(catalogs.install(view.id, nuvio.id, 'scraper-a', signal)).rejects.toThrow(
    'not runnable'
  );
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
  const { store, catalogs, signal } = setup(() => ({}));
  const view = await catalogs.add({ document: MIXED }, signal);
  const ref = view.references.find(r => r.type === 'miauwatch')!;
  await catalogs.install(view.id, ref.id, 'example-http', signal);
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
    { type: 'cardigann', definition: [{ id: 'inline-indexer', yaml: 'site: example\n' }] },
  ];
  const refreshed = await catalogs.refresh(view.id, signal);
  expect(refreshed.references).toHaveLength(2);
  expect(refreshed.totalEntries).toBe(2);
});

it('lists cardigann folders with internal destinations blocked', async () => {
  const { catalogs, listOpts, signal } = setup(() => ({}));
  await catalogs.add(
    { document: [{ type: 'cardigann', url: 'http://127.0.0.1:8799/definitions' }] },
    signal
  );
  expect(listOpts).toEqual([{ blockInternal: true }]);
});

it('shows updates for an installed entry and applies one whose destination is unchanged', async () => {
  let version = '1';
  const { store, catalogs, signal } = setup(url =>
    url === 'https://manifests.example/providers.json' ? [{ ...MIAUWATCH_ENTRY, version }] : {}
  );
  const view = await catalogs.add(
    { document: { type: 'miauwatch', url: 'https://manifests.example/providers.json' } },
    signal
  );
  const ref = view.references[0];
  await catalogs.install(view.id, ref.id, 'example-http', signal);
  version = '2';
  await catalogs.refresh(view.id, signal);
  const browsed = await catalogs.browse({ offset: 0, limit: 10 });
  expect(browsed.entries[0].updateAvailable).toBe(true);
  expect(browsed.entries[0].installed).toBe(true);
  await catalogs.install(view.id, ref.id, 'example-http', signal);
  expect(store.provider('example-http')?.version).toBe('2');
  expect(store.providers()).toHaveLength(1);
});

it('requires retained cardigann definitions for miauwatch installs', async () => {
  const { store, catalogs, storedYaml, signal } = setup(() => ({}));
  const entry = {
    ...MIAUWATCH_ENTRY,
    id: 'example-cardigann',
    kind: 'cardigann',
    baseUrl: undefined,
    cardigann: 'sample',
    source: 'Prowlarr/Indexers@master:definitions/v11',
  };
  const view = await catalogs.add(
    { document: [{ type: 'miauwatch', definition: [entry] }] },
    signal
  );
  await expect(
    catalogs.install(view.id, view.references[0].id, 'example-cardigann', signal)
  ).rejects.toThrow('missing');
  expect(store.provider('example-cardigann')).toBeUndefined();
  storedYaml.set('sample', 'site: example\n');
  await catalogs.install(view.id, view.references[0].id, 'example-cardigann', signal);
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
