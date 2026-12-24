export type {
  AddCatalogRequest,
  CardigannCatalog,
  CardigannCatalogQuery,
  CardigannDefinitionEntry,
  CardigannSyncStatus,
  CatalogAttribution,
  CatalogBrowseQuery,
  CatalogBrowseResult,
  CatalogEntryView,
  CatalogPreview,
  CatalogReferenceView,
  CatalogType,
  CatalogView,
  ProviderSetting,
  ProviderView,
  RepositoryView,
} from '@miauwatch/service-contracts';

export type UpdateProviderRequest = {
  enabled?: boolean;
  priority?: number;
  settings?: Record<string, boolean | string>;
};
export type ReorderProvidersRequest = { ids: string[] };
export type AddRepositoryRequest = { url: string };
export type TestProviderResponse = { success: boolean; message: string };
export type AddCardigannProviderRequest = { id: string };
export type AddTorznabProviderRequest = { name: string; baseUrl: string; apiKey?: string };
export type AddStremioProviderRequest = { url: string; name?: string };
export type InstallCatalogEntryRequest = {
  referenceId: string;
  upstreamId: string;
  revision: string;
};
