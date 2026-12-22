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
  const definitions = {
    list: async () => ({ sha: 'tree1', entries: [{ id: 'folder-indexer', sha: null }] }),
    put: (_source: string, id: string, yaml: string) => storedYaml.set(id, yaml),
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
  return { store, catalogs, stremioInstalls, storedYaml, signal: new AbortController().signal };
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
