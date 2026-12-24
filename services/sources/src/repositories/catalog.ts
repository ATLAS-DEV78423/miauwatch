import { z } from 'zod';

import {
  type ManifestEntry,
  manifestEntrySchema,
  manifestSchema,
  sameOriginScript,
} from './manifest';

/**
 * Unified source catalogs — contract slice (see ../../../source-catalogs.md).
 *
 * Pure validation/decoding only: no storage, no HTTP client wiring, no change to
 * installation. Discovery will inject the guarded HTTP client as `fetchJson`.
 */
export const CATALOG_TYPES = ['cardigann', 'stremio', 'nuvio', 'miauwatch'] as const;
export type CatalogType = (typeof CATALOG_TYPES)[number];

export type CatalogEntry =
  | { catalogType: 'cardigann'; id: string; yaml: string }
  | {
      catalogType: 'stremio';
      id: string;
      manifestUrl: string;
      manifest?: Record<string, unknown>;
      configureUrl?: string;
      instances?: unknown[];
    }
  | {
      catalogType: 'nuvio';
      id: string;
      name: string;
      version: string;
      filename: string;
      supportedTypes: string[];
    }
  | { catalogType: 'miauwatch'; entry: ManifestEntry };

export interface CatalogReference {
  type: CatalogType;
  url?: string;
  definition?: unknown;
}

export type FetchJson = (url: string) => Promise<unknown>;

/** Bounds for one API refresh. The 500-entry cap stays on native manifests (manifestSchema). */
export const MAX_API_PAGES = 100;
export const MAX_API_ENTRIES = 10_000;

// --- JSON Pointer (RFC 6901) -------------------------------------------------

function splitPointer(pointer: string): string[] | null {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) return null;
  const parts = pointer.slice(1).split('/');
  if (parts.some(part => /~(?![01])/.test(part))) return null;
  return parts.map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
}

const isValidPointer = (value: string): boolean => splitPointer(value) !== null;

const pointerSchema = z.string().refine(isValidPointer, 'invalid JSON Pointer');

type Resolved = { found: true; value: unknown } | { found: false };

function resolvePointer(document: unknown, pointer: string): Resolved {
  const parts = splitPointer(pointer);
  if (parts === null) throw new Error(`invalid JSON Pointer ${JSON.stringify(pointer)}`);
  let current: unknown = document;
  for (const part of parts) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(part) || Number(part) >= current.length) return { found: false };
      current = current[Number(part)];
    } else if (current !== null && typeof current === 'object') {
      if (!Object.prototype.hasOwnProperty.call(current, part)) return { found: false };
      current = (current as Record<string, unknown>)[part];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

// --- Generic API definition --------------------------------------------------

const httpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
};
const httpUrlSchema = z.string().refine(httpUrl, 'must be an http(s) URL without credentials');

const scalarSchema = z.union([z.string(), z.number(), z.boolean()]);

const paginationSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('cursor'),
    parameter: z.string().trim().min(1).max(100),
    next: pointerSchema,
  }),
  z.strictObject({
    type: z.literal('page'),
    parameter: z.string().trim().min(1).max(100),
    start: z.number().int().min(0).default(1),
    hasNext: pointerSchema,
  }),
]);

export const apiDefinitionSchema = z
  .strictObject({
    version: z.literal(1),
    name: z.string().trim().min(1).max(200),
    attribution: z
      .strictObject({ name: z.string().trim().min(1).max(200), url: httpUrlSchema })
      .optional(),
    api: z.strictObject({
      url: httpUrlSchema,
      query: z.record(z.string(), z.union([scalarSchema, z.array(scalarSchema)])).optional(),
      items: pointerSchema,
      mapping: z.record(z.string(), pointerSchema),
      pagination: paginationSchema.optional(),
    }),
  })
  .superRefine((value, ctx) => {
    if (
      value.api.pagination &&
      value.api.query &&
      Object.hasOwn(value.api.query, value.api.pagination.parameter)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['api', 'query'],
        message: `query conflicts with pagination parameter ${JSON.stringify(value.api.pagination.parameter)}`,
      });
    if (
      value.api.pagination &&
      URL.parse(value.api.url)?.searchParams.has(value.api.pagination.parameter)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['api', 'url'],
        message: `url conflicts with pagination parameter ${JSON.stringify(value.api.pagination.parameter)}`,
      });
    if (Object.keys(value.api.mapping).length === 0)
      ctx.addIssue({
        code: 'custom',
        path: ['api', 'mapping'],
        message: 'mapping must not be empty',
      });
  });
export type ApiDefinition = z.infer<typeof apiDefinitionSchema>;

// --- Per-type item schemas (the decoder input both static and API paths yield) ---

const cardigannItemSchema = z.strictObject({
  id: z.string().trim().min(1).max(200),
  yaml: z.string().min(1),
});
const stremioItemSchema = z.strictObject({
  id: z.string().trim().min(1).max(200),
  manifestUrl: httpUrlSchema,
  manifest: z.record(z.string(), z.unknown()).optional(),
  configureUrl: httpUrlSchema.optional(),
  instances: z.array(z.unknown()).optional(),
});
const nuvioItemSchema = z.strictObject({
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200),
  version: z.string().min(1).max(50),
  filename: z.string().trim().min(1).max(500),
  supportedTypes: z.array(z.string()),
});
const nuvioStaticSchema = z.strictObject({
  version: z.string().min(1).max(50).optional(),
  scrapers: z.array(nuvioItemSchema.partial({ version: true })),
});

const ALLOWED_FIELDS: Record<CatalogType, readonly string[]> = {
  cardigann: ['id', 'yaml'],
  stremio: ['id', 'manifestUrl', 'manifest', 'configureUrl', 'instances'],
  nuvio: ['id', 'name', 'version', 'filename', 'supportedTypes'],
  miauwatch: [
    'id',
    'name',
    'version',
    'kind',
    'targetLanguages',
    'cardigann',
    'source',
    'baseUrl',
    'defaults',
    'settings',
  ],
};

function fail(context: string, error: unknown): never {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const field = issue?.path.join('.');
    throw new Error(`${context}: ${field ? `${field} ` : ''}${issue?.message ?? 'invalid'}`);
  }
  throw error instanceof Error ? error : new Error(context);
}

function withIds(type: CatalogType, entries: CatalogEntry[], context: string): CatalogEntry[] {
  const keyOf = (entry: CatalogEntry): string =>
    entry.catalogType === 'miauwatch' ? entry.entry.id : entry.id;
  const seen = new Set<string>();
  for (const entry of entries) {
    const id = keyOf(entry);
    if (seen.has(id)) throw new Error(`${context}: duplicate ${type} id ${JSON.stringify(id)}`);
    seen.add(id);
  }
  return entries;
}

function decodeItem(type: CatalogType, mapped: unknown, context: string): CatalogEntry {
  try {
    switch (type) {
      case 'cardigann': {
        const item = cardigannItemSchema.parse(mapped);
        return { catalogType: type, id: item.id, yaml: item.yaml };
      }
      case 'stremio': {
        const item = stremioItemSchema.parse(mapped);
        return { catalogType: type, ...item };
      }
      case 'nuvio': {
        const item = nuvioItemSchema.parse(mapped);
        return { catalogType: type, ...item };
      }
      case 'miauwatch': {
        const raw = mapped as Record<string, unknown>;
        if (raw.kind === 'cardigann' && !raw.source)
          throw new Error(`${context}: source is required for cardigann entries`);
        const entry = manifestEntrySchema.parse(mapped);
        return { catalogType: type, entry };
      }
    }
  } catch (error) {
    fail(context, error);
  }
}

export interface StaticDecodeOptions {
  /** Where the document came from: its scripts must be files of this origin. Absent when inline. */
  documentUrl?: string;
  /** Repositories predating catalogs may leave out a Cardigann `source`; it defaults to Prowlarr. */
  legacySource?: boolean;
}

/** Decode a static (native) document for one reference type. No parser fallback across types. */
export function decodeStatic(
  type: CatalogType,
  document: unknown,
  context = `${type} document`,
  options: StaticDecodeOptions = {}
): CatalogEntry[] {
  try {
    switch (type) {
      case 'cardigann':
        return withIds(
          type,
          z
            .array(cardigannItemSchema)
            .parse(document)
            .map(item => ({
              catalogType: type,
              id: item.id,
              yaml: item.yaml,
            })),
          context
        );
      case 'stremio':
        return withIds(
          type,
          z
            .array(stremioItemSchema)
            .parse(document)
            .map(item => ({
              catalogType: type,
              ...item,
            })),
          context
        );
      case 'nuvio': {
        const manifest = nuvioStaticSchema.parse(document);
        const versionFromManifest = manifest.version;
        return withIds(
          type,
          manifest.scrapers.map((item, index) => {
            const version = item.version ?? versionFromManifest;
            if (!version) throw new Error(`${context}: scrapers.${index}.version is required`);
            return decodeItem(type, { ...item, version }, `${context}: scrapers.${index}`);
          }),
          context
        );
      }
      case 'miauwatch': {
        const entries = manifestSchema.parse(document);
        const rawItems = Array.isArray(document) ? document : [];
        return withIds(
          type,
          entries.map((entry, index) => {
            const raw = rawItems[index] as Record<string, unknown> | undefined;
            if (entry.kind === 'cardigann' && !raw?.source && !options.legacySource)
              throw new Error(
                `${context}: entry ${index} source is required for cardigann entries`
              );
            if (entry.kind === 'script') {
              const script =
                options.documentUrl && sameOriginScript(entry.scriptUrl!, options.documentUrl);
              if (!script)
                throw new Error(
                  `${context}: entry ${index} script must be a same-origin HTTPS JavaScript file of a catalog URL`
                );
              return { catalogType: type, entry: { ...entry, scriptUrl: script } };
            }
            return { catalogType: type, entry };
          }),
          context
        );
      }
    }
  } catch (error) {
    fail(context, error);
  }
}

export const isApiDefinition = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && 'api' in value;

function mapItem(
  type: CatalogType,
  item: unknown,
  mapping: Record<string, string>,
  context: string
): unknown {
  if (item === null || typeof item !== 'object' || Array.isArray(item))
    throw new Error(`${context}: item is not an object`);
  const mapped: Record<string, unknown> = {};
  for (const [destination, pointer] of Object.entries(mapping)) {
    if (!ALLOWED_FIELDS[type].includes(destination))
      throw new Error(
        `${context}: mapping destination ${JSON.stringify(destination)} is not a ${type} field`
      );
    const resolved = resolvePointer(item, pointer);
    if (resolved.found) mapped[destination] = resolved.value;
  }
  return mapped;
}

/** Fetch every page through the generic read-only client and decode through one type's decoder. */
export async function decodeApi(
  type: CatalogType,
  rawDefinition: unknown,
  fetchJson: FetchJson,
  context = `${type} api`
): Promise<CatalogEntry[]> {
  let definition: ApiDefinition;
  try {
    definition = apiDefinitionSchema.parse(rawDefinition);
  } catch (error) {
    fail(`${context}: invalid API definition`, error);
  }
  const { api } = definition;
  const entries: CatalogEntry[] = [];
  const seenIds = new Set<string>();
  const keyOf = (entry: CatalogEntry): string =>
    entry.catalogType === 'miauwatch' ? entry.entry.id : entry.id;

  const pageUrl = (paginationValue?: string): string => {
    const url = new URL(api.url);
    for (const [name, value] of Object.entries(api.query ?? {}))
      for (const single of Array.isArray(value) ? value : [value])
        url.searchParams.append(name, String(single));
    if (api.pagination && paginationValue !== undefined)
      url.searchParams.append(api.pagination.parameter, paginationValue);
    return url.href;
  };

  let paginationValue: string | undefined =
    api.pagination?.type === 'page' ? String(api.pagination.start) : undefined;
  const seenCursors = new Set<string>();
  for (let page = 0; page < MAX_API_PAGES; page++) {
    const pageContext = `${context}: page ${page + 1}`;
    const document = await fetchJson(pageUrl(paginationValue));

    const items = resolvePointer(document, api.items);
    if (!items.found)
      throw new Error(`${pageContext}: items pointer ${JSON.stringify(api.items)} not found`);
    if (!Array.isArray(items.value)) throw new Error(`${pageContext}: items is not an array`);

    for (const [index, item] of items.value.entries()) {
      const itemContext = `${pageContext}: item ${index}`;
      const entry = decodeItem(type, mapItem(type, item, api.mapping, itemContext), itemContext);
      const id = keyOf(entry);
      if (seenIds.has(id))
        throw new Error(`${itemContext}: duplicate ${type} id ${JSON.stringify(id)}`);
      seenIds.add(id);
      entries.push(entry);
      if (entries.length > MAX_API_ENTRIES)
        throw new Error(`${context}: more than ${MAX_API_ENTRIES} entries`);
    }

    if (!api.pagination) return entries;

    if (api.pagination.type === 'cursor') {
      const next = resolvePointer(document, api.pagination.next);
      if (!next.found)
        throw new Error(
          `${pageContext}: pagination pointer ${JSON.stringify(api.pagination.next)} not found`
        );
      if (next.value === null) return entries;
      if (typeof next.value !== 'string' || !next.value)
        throw new Error(`${pageContext}: cursor is not a non-empty string`);
      if (seenCursors.has(next.value)) throw new Error(`${pageContext}: repeated cursor`);
      seenCursors.add(next.value);
      paginationValue = next.value;
    } else {
      const hasNext = resolvePointer(document, api.pagination.hasNext);
      if (!hasNext.found)
        throw new Error(
          `${pageContext}: pagination pointer ${JSON.stringify(api.pagination.hasNext)} not found`
        );
      if (typeof hasNext.value !== 'boolean')
        throw new Error(`${pageContext}: hasNext is not a boolean`);
      if (!hasNext.value) return entries;
      paginationValue = String(api.pagination.start + page + 1);
    }
  }
  throw new Error(`${context}: more than ${MAX_API_PAGES} pages`);
}

// --- Catalog documents --------------------------------------------------------

const referenceSchema = z
  .strictObject({
    type: z.enum(CATALOG_TYPES),
    url: httpUrlSchema.optional(),
    definition: z.unknown().optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.url === undefined) === (value.definition === undefined))
      ctx.addIssue({
        code: 'custom',
        message: 'a reference needs exactly one of url or definition',
      });
  });

/**
 * Validate a catalog document: a single reference or a (mixed) array of them.
 * Inline definitions are fully decoded once here so a bad document fails before anything is saved.
 * `url` references are only shape-checked; their documents resolve at refresh (Discovery step).
 */
export function parseCatalogDocument(document: unknown): CatalogReference[] {
  const list = Array.isArray(document) ? document : [document];
  if (list.length === 0) throw new Error('catalog document is empty');
  let references: CatalogReference[];
  try {
    references = referenceSchema.array().parse(list);
  } catch (error) {
    fail('invalid catalog document', error);
  }
  for (const [index, reference] of references.entries()) {
    if (reference.definition === undefined) continue;
    const context = `catalog reference ${index} (${reference.type})`;
    if (isApiDefinition(reference.definition)) {
      try {
        apiDefinitionSchema.parse(reference.definition);
      } catch (error) {
        fail(`${context}: invalid API definition`, error);
      }
    } else {
      decodeStatic(reference.type, reference.definition, context);
    }
  }
  return references;
}

/** Resolve one reference to discovery entries. A `url` may serve a native document or an API definition. */
export async function resolveReference(
  reference: CatalogReference,
  fetchJson: FetchJson
): Promise<CatalogEntry[]> {
  // ponytail: a Cardigann GitHub-folder URL is not a JSON document; folder listing is
  // reimplemented via definition-index in the Discovery step, not guessed here.
  const document =
    reference.url !== undefined ? await fetchJson(reference.url) : reference.definition;
  if (document === undefined)
    throw new Error(`${reference.type} reference has neither url nor definition`);
  if (isApiDefinition(document)) return decodeApi(reference.type, document, fetchJson);
  return decodeStatic(reference.type, document, undefined, { documentUrl: reference.url });
}
