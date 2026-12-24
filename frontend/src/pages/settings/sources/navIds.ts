/** Navigation IDs the Sources page shares with its parts. */

/** Advanced setup: its toggle (Add source focuses it) and the repositories' controls. */
export const ADVANCED_NAV = {
  toggle: 'sources-advanced',
  repositoryUrl: 'repository-url',
  repositoryAdd: 'repository-add',
  refresh: (id: string) => `repository:${id}:refresh`,
  remove: (id: string) => `repository:${id}:remove`,
} as const;

/** Navigation IDs of the unified source catalogs (add, preview, browse, install). */
export const CATALOG_NAV = {
  url: 'catalog-url',
  json: 'catalog-json',
  preview: 'catalog-preview',
  confirm: 'catalog-confirm',
  catalogSelect: 'catalog-select',
  search: 'catalog-search',
  type: (type: string) => `catalog-type:${type}`,
  refresh: (id: string) => `catalog:${id}:refresh`,
  remove: (id: string) => `catalog:${id}:remove`,
  install: (key: string) => `catalog-install:${key}`,
  more: 'catalog-more',
  retry: 'catalog-retry',
} as const;

/** Navigation IDs of the indexer catalog, the Stremio form and the Torznab form. */
export const ADD_SOURCE_NAV = {
  browse: 'indexers-browse',
  search: 'indexers-search',
  source: 'indexers-source',
  filters: 'indexers-filters',
  filter: (flag: string) => `indexers-filter:${flag}`,
  check: 'indexers-check',
  results: 'indexers-results',
  add: (entry: { source: string; id: string }) => `indexer-add:${entry.source}|${entry.id}`,
  more: 'indexers-more',
  stremioUrl: 'stremio-url',
  stremioSubmit: 'stremio-submit',
  stremioBrowse: 'stremio-browse',
  torznabName: 'torznab-name',
  torznabUrl: 'torznab-url',
  torznabKey: 'torznab-key',
  torznabSubmit: 'torznab-submit',
} as const;
