import { expect, it } from 'bun:test';

import {
  decodeApi,
  decodeStatic,
  type FetchJson,
  parseCatalogDocument,
  resolveReference,
} from '../src/repositories/catalog';

const fetchFrom =
  (handler: (url: URL) => unknown): FetchJson =>
  async (rawUrl: string) =>
    handler(new URL(rawUrl));

it('accepts a single reference as shorthand and mixed arrays as-is', () => {
  expect(parseCatalogDocument({ type: 'stremio', url: 'https://a.example/list.json' })).toEqual([
    { type: 'stremio', url: 'https://a.example/list.json' },
  ]);
  const mixed = parseCatalogDocument([
    { type: 'cardigann', url: 'https://github.com/example/indexers/tree/main/definitions' },
    {
      type: 'stremio',
      definition: [{ id: 'archive', manifestUrl: 'https://archive.example/manifest.json' }],
    },
  ]);
  expect(mixed.map(reference => reference.type)).toEqual(['cardigann', 'stremio']);
});

it('rejects references with both or neither of url/definition, unknown types and credentialed URLs', () => {
  expect(() =>
    parseCatalogDocument({ type: 'stremio', url: 'https://a.example/x.json', definition: [] })
  ).toThrow('exactly one of url or definition');
  expect(() => parseCatalogDocument({ type: 'stremio' })).toThrow(
    'exactly one of url or definition'
  );
  expect(() => parseCatalogDocument({ type: 'plex', url: 'https://a.example/x.json' })).toThrow();
  expect(() =>
    parseCatalogDocument({ type: 'stremio', url: 'https://user:pass@a.example/x.json' })
  ).toThrow();
  expect(() => parseCatalogDocument({ type: 'stremio', url: '' })).toThrow();
  expect(() => parseCatalogDocument([])).toThrow('empty');
});

it('decodes the same cardigann and stremio entries from static and API documents', async () => {
  const cardigannStatic = decodeStatic('cardigann', [{ id: 'example', yaml: 'site: example\n' }]);
  const cardigannApi = await decodeApi(
    'cardigann',
    {
      version: 1,
      name: 'Example',
      api: {
        url: 'https://api.example/cardigann',
        items: '/data/items',
        mapping: { id: '/slug', yaml: '/definition' },
      },
    },
    fetchFrom(() => ({ data: { items: [{ slug: 'example', definition: 'site: example\n' }] } }))
  );
  expect(cardigannApi).toEqual(cardigannStatic);

  const stremioApi = await decodeApi(
    'stremio',
    {
      version: 1,
      name: 'Addons',
      api: {
        url: 'https://api.example/addons',
        items: '',
        mapping: { id: '/uuid', manifestUrl: '/manifestUrl' },
      },
    },
    fetchFrom(() => [{ uuid: 'one', manifestUrl: 'https://one.example/manifest.json' }])
  );
  expect(stremioApi).toEqual([
    { catalogType: 'stremio', id: 'one', manifestUrl: 'https://one.example/manifest.json' },
  ]);
  expect(
    decodeStatic('stremio', [{ id: 'one', manifestUrl: 'https://one.example/manifest.json' }])
  ).toEqual(stremioApi);
});

it('follows cursor pagination, encoding query values and omitting the first cursor', async () => {
  const requested: URL[] = [];
  const definition = {
    version: 1,
    name: 'Stremio Addons',
    attribution: { name: 'Stremio Addons', url: 'https://stremio-addons.net' },
    api: {
      url: 'https://stremio-addons.net/api/v0/addons',
      query: { limit: 100, sort_by: 'createdAt', order: 'asc' },
      items: '/addons',
      pagination: { type: 'cursor', parameter: 'cursor', next: '/pagination/nextCursor' },
      mapping: { id: '/uuid', manifestUrl: '/manifestUrl' },
    },
  };
  expect(parseCatalogDocument({ type: 'stremio', definition })).toHaveLength(1);

  const entries = await decodeApi(
    'stremio',
    definition,
    fetchFrom(url => {
      requested.push(url);
      const cursor = url.searchParams.get('cursor');
      return cursor === null
        ? {
            addons: [{ uuid: 'a', manifestUrl: 'https://a.example/manifest.json' }],
            pagination: { nextCursor: 'next-1' },
          }
        : {
            addons: [{ uuid: 'b', manifestUrl: 'https://b.example/manifest.json' }],
            pagination: { nextCursor: null },
          };
    })
  );
  expect(entries.flatMap(entry => (entry.catalogType === 'stremio' ? [entry.id] : []))).toEqual([
    'a',
    'b',
  ]);
  expect(requested).toHaveLength(2);
  expect(requested[0].searchParams.get('limit')).toBe('100');
  expect(requested[0].searchParams.has('cursor')).toBe(false);
  expect(requested[1].searchParams.get('cursor')).toBe('next-1');
});

it('follows page pagination through nested pointers and escaped keys', async () => {
  const requested: URL[] = [];
  const entries = await decodeApi(
    'miauwatch',
    {
      version: 1,
      name: 'Example scripts',
      api: {
        url: 'https://sources.example/releases',
        items: '/results',
        pagination: { type: 'page', parameter: 'page', hasNext: '/meta~1hasNext' },
        mapping: {
          id: '/slug',
          name: '/title',
          version: '/release/version',
          kind: '/kind',
          baseUrl: '/release/file',
        },
      },
    },
    fetchFrom(url => {
      requested.push(url);
      const page = url.searchParams.get('page');
      return page === '1'
        ? {
            results: [
              {
                slug: 'one',
                title: 'One',
                release: { version: '1', file: 'https://x.example/one' },
                kind: 'http',
              },
            ],
            'meta/hasNext': true,
          }
        : {
            results: [
              {
                slug: 'two',
                title: 'Two',
                release: { version: '2', file: 'https://x.example/two' },
                kind: 'http',
              },
            ],
            'meta/hasNext': false,
          };
    })
  );
  expect(entries).toHaveLength(2);
  expect(entries[1]).toMatchObject({
    entry: { id: 'two', version: '2', baseUrl: 'https://x.example/two' },
  });
  expect(requested.map(url => url.searchParams.get('page'))).toEqual(['1', '2']);
});

it('keeps the Nuvio version fallback for static manifests but requires it from the API', async () => {
  expect(
    decodeStatic('nuvio', {
      version: '3',
      scrapers: [{ id: 'a', name: 'A', filename: 'a.js', supportedTypes: ['movie'] }],
    })
  ).toEqual([
    {
      catalogType: 'nuvio',
      id: 'a',
      name: 'A',
      version: '3',
      filename: 'a.js',
      supportedTypes: ['movie'],
    },
  ]);
  expect(() =>
    decodeStatic('nuvio', {
      scrapers: [{ id: 'a', name: 'A', filename: 'a.js', supportedTypes: [] }],
    })
  ).toThrow('scrapers.0.version is required');

  await expect(
    decodeApi(
      'nuvio',
      {
        version: 1,
        name: 'N',
        api: {
          url: 'https://api.example/scrapers',
          items: '',
          mapping: {
            id: '/id',
            name: '/name',
            filename: '/filename',
            supportedTypes: '/supportedTypes',
          },
        },
      },
      fetchFrom(() => [{ id: 'a', name: 'A', filename: 'a.js', supportedTypes: [] }])
    )
  ).rejects.toThrow('page 1: item 0: version');
});

it('fails a refresh on missing fields, nulls, duplicate ids, repeated cursors and disallowed mapping destinations', async () => {
  const stremioDefinition = (mapping: Record<string, string>) => ({
    version: 1,
    name: 'A',
    api: { url: 'https://api.example/addons', items: '/addons', mapping },
  });
  await expect(
    decodeApi(
      'stremio',
      stremioDefinition({ id: '/uuid' }),
      fetchFrom(() => ({ addons: [{ uuid: 'a' }] }))
    )
  ).rejects.toThrow('page 1: item 0: manifestUrl');
  await expect(
    decodeApi(
      'stremio',
      stremioDefinition({ id: '/uuid', manifestUrl: '/manifestUrl' }),
      fetchFrom(() => ({ addons: [{ uuid: 'a', manifestUrl: null }] }))
    )
  ).rejects.toThrow('page 1: item 0: manifestUrl');
  await expect(
    decodeApi(
      'stremio',
      stremioDefinition({ id: '/uuid', manifestUrl: '/manifestUrl', evil: '/x' }),
      fetchFrom(() => ({
        addons: [{ uuid: 'a', manifestUrl: 'https://a.example/manifest.json', x: 1 }],
      }))
    )
  ).rejects.toThrow('not a stremio field');
  expect(() =>
    decodeStatic('stremio', [
      { id: 'a', manifestUrl: 'https://a.example/manifest.json' },
      { id: 'a', manifestUrl: 'https://b.example/manifest.json' },
    ])
  ).toThrow('duplicate stremio id "a"');

  const cursorDefinition = {
    version: 1,
    name: 'A',
    api: {
      url: 'https://api.example/addons',
      items: '/addons',
      pagination: { type: 'cursor', parameter: 'cursor', next: '/next' },
      mapping: { id: '/uuid', manifestUrl: '/manifestUrl' },
    },
  };
  await expect(
    decodeApi(
      'stremio',
      cursorDefinition,
      fetchFrom(url => ({
        addons: [
          {
            uuid: url.searchParams.has('cursor') ? 'b' : 'a',
            manifestUrl: 'https://a.example/manifest.json',
          },
        ],
        next: 'again',
      }))
    )
  ).rejects.toThrow('repeated cursor');
  await expect(
    decodeApi(
      'stremio',
      cursorDefinition,
      fetchFrom(() => ({
        addons: [{ uuid: 'a', manifestUrl: 'https://a.example/manifest.json' }],
      }))
    )
  ).rejects.toThrow('pagination pointer "/next" not found');
});

it('rejects invalid pointers and conflicting pagination query parameters', async () => {
  await expect(
    decodeApi(
      'stremio',
      {
        version: 1,
        name: 'A',
        api: {
          url: 'https://api.example/addons',
          items: 'addons',
          mapping: { id: '/uuid', manifestUrl: '/u' },
        },
      },
      fetchFrom(() => ({}))
    )
  ).rejects.toThrow('invalid API definition');
  expect(() =>
    parseCatalogDocument({
      type: 'stremio',
      definition: {
        version: 1,
        name: 'A',
        api: {
          url: 'https://api.example/addons',
          query: { cursor: 'fixed' },
          items: '',
          mapping: { id: '/uuid' },
          pagination: { type: 'cursor', parameter: 'cursor', next: '/next' },
        },
      },
    })
  ).toThrow('conflicts with pagination parameter');
});

it('resolves url references serving either a native document or an API definition', async () => {
  const definition = {
    version: 1,
    name: 'A',
    api: {
      url: 'https://api.example/addons',
      items: '',
      mapping: { id: '/uuid', manifestUrl: '/manifestUrl' },
    },
  };
  const viaApiDefinition = await resolveReference(
    { type: 'stremio', url: 'https://catalog.example/stremio.json' },
    fetchFrom(url =>
      url.hostname === 'catalog.example'
        ? definition
        : [{ uuid: 'a', manifestUrl: 'https://a.example/manifest.json' }]
    )
  );
  expect(viaApiDefinition).toEqual([
    { catalogType: 'stremio', id: 'a', manifestUrl: 'https://a.example/manifest.json' },
  ]);

  const viaNative = await resolveReference(
    { type: 'cardigann', url: 'https://catalog.example/cardigann.json' },
    fetchFrom(() => [{ id: 'example', yaml: 'site: example\n' }])
  );
  expect(viaNative).toEqual([{ catalogType: 'cardigann', id: 'example', yaml: 'site: example\n' }]);
});

it('requires an explicit source for new miauwatch cardigann references', () => {
  const entry = {
    id: 'idx',
    name: 'Idx',
    version: '1',
    kind: 'cardigann',
    cardigann: 'sample',
  };
  expect(() => decodeStatic('miauwatch', [entry])).toThrow('source is required');
  expect(
    decodeStatic('miauwatch', [{ ...entry, source: 'Prowlarr/Indexers@master:definitions/v11' }])
  ).toHaveLength(1);
});

it('rejects an endpoint URL that already carries the pagination parameter', () => {
  const definition = (url: string) => ({
    version: 1,
    name: 'A',
    api: {
      url,
      items: '',
      pagination: { type: 'page', parameter: 'page', hasNext: '/more' },
      mapping: { id: '/id', manifestUrl: '/url' },
    },
  });
  expect(() =>
    parseCatalogDocument({ type: 'stremio', definition: definition('https://a.example/x?page=1') })
  ).toThrow('pagination parameter');
  expect(
    parseCatalogDocument({ type: 'stremio', definition: definition('https://a.example/x?lang=en') })
  ).toHaveLength(1);
});
