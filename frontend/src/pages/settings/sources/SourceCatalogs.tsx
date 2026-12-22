import {
  useAddCatalogMutation,
  useBrowseCatalogMutation,
  useGetCatalogsQuery,
  useInstallCatalogEntryMutation,
  usePreviewCatalogMutation,
  useRefreshCatalogMutation,
  useRemoveCatalogMutation,
} from '@features/sources/api/sources.api';
import type {
  AddCatalogRequest,
  CatalogBrowseResult,
  CatalogEntryView,
  CatalogPreview,
  CatalogType,
  ProviderView,
} from '@miauwatch/backend';
import {
  Badge,
  Button,
  FilterChip,
  FormSection,
  IconButton,
  List,
  ListItem,
  Message,
  Section,
  Select,
  Stack,
  Text,
  TextArea,
  TextField,
} from '@shared/design-system';
import { useT } from '@shared/i18n';
import { FocusGroup } from '@shared/navigation';
import { useCallback, useEffect, useState } from 'react';

import { errorMessage } from './errors';
import { CATALOG_NAV } from './navIds';
import * as styles from './sources.css';

import RefreshIcon from '~icons/mdi/refresh';
import RemoveIcon from '~icons/mdi/trash-can-outline';

const TYPES: CatalogType[] = ['cardigann', 'stremio', 'nuvio', 'miauwatch'];
const PAGE_SIZE = 40;
const SEARCH_DEBOUNCE_MS = 250;

interface SourceCatalogsProps {
  /** Called with each source once it is installed (switched off, as direct adds are). */
  onAdded?: (view: ProviderView) => void;
  onNotice: (message: string) => void;
  onError: (message: string) => void;
}

/**
 * Unified source catalogs: add one by URL or pasted JSON (previewed first, so the admin sees
 * where it will fetch from), then browse its snapshot entries — search, type filters with
 * counts, attribution — and install the ones chosen. Refreshing never installs anything.
 */
export function SourceCatalogs({ onAdded, onNotice, onError }: SourceCatalogsProps) {
  const t = useT();
  const catalogs = useGetCatalogsQuery();
  const [catalogId, setCatalogId] = useState('');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [type, setType] = useState<CatalogType | null>(null);
  const [result, setResult] = useState<CatalogBrowseResult | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [browseCatalog] = useBrowseCatalogMutation();

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(async () => {
    try {
      const page = await browseCatalog({
        ...(catalogId ? { catalogId } : {}),
        ...(debouncedSearch.trim() ? { query: debouncedSearch.trim() } : {}),
        ...(type ? { type } : {}),
        offset: 0,
        limit: PAGE_SIZE,
      }).unwrap();
      setResult(page);
    } catch {
      setResult(current => current ?? { entries: [], total: 0, counts: {} });
    }
  }, [browseCatalog, catalogId, debouncedSearch, type]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  const [refreshCatalog] = useRefreshCatalogMutation();
  const [removeCatalog] = useRemoveCatalogMutation();
  const [installEntry, { isLoading: installing }] = useInstallCatalogEntryMutation();

  const run = async (task: () => Promise<unknown>, success: string, failure: string) => {
    try {
      await task();
      onNotice(success);
      setReloadKey(key => key + 1);
    } catch (error) {
      onError(errorMessage(error, failure));
    }
  };

  const install = async (entry: CatalogEntryView) => {
    try {
      const view = await installEntry({
        catalogId: entry.catalogId,
        referenceId: entry.referenceId,
        upstreamId: entry.upstreamId,
      }).unwrap();
      if (onAdded) onAdded(view);
      else onNotice(t('sources.installedEntry', { name: entry.name }));
      setReloadKey(key => key + 1);
    } catch (error) {
      onError(errorMessage(error, t('sources.installFailed', { name: entry.name })));
    }
  };

  return (
    <Section
      title={t('sources.catalogs')}
      headingLevel={3}
      description={t('sources.catalogsDescription')}
    >
      <Stack gap="md">
        <AddCatalogForm
          onAdded={() => {
            setReloadKey(key => key + 1);
            onNotice(t('sources.catalogAdded'));
          }}
          onError={onError}
        />
        {catalogs.error && !catalogs.data && (
          <Message tone="danger" toneLabel={t('common.error')} live="assertive">
            {t('sources.catalogsFailed')}
          </Message>
        )}
        {(catalogs.data ?? []).map(catalog => {
          const name = catalog.name;
          const problem = catalog.references.find(reference => reference.lastError)?.lastError;
          return (
            <ListItem
              key={catalog.id}
              navId={`catalog:${catalog.id}`}
              title={name}
              description={
                <span className={styles.facts}>
                  <span>{t('sources.entries', { count: catalog.totalEntries })}</span>
                  {catalog.sourceUrl && <span>{catalog.sourceUrl}</span>}
                  {problem && <span>{t('sources.problem', { error: problem })}</span>}
                </span>
              }
              trailing={
                <>
                  <IconButton
                    navId={CATALOG_NAV.refresh(catalog.id)}
                    label={t('sources.refreshName', { name })}
                    tooltip={t('sources.refresh')}
                    icon={<RefreshIcon />}
                    onClick={() =>
                      void run(
                        () => refreshCatalog(catalog.id).unwrap(),
                        t('sources.catalogRefreshed'),
                        t('sources.catalogRefreshFailed')
                      )
                    }
                  />
                  <IconButton
                    navId={CATALOG_NAV.remove(catalog.id)}
                    label={t('sources.removeName', { name })}
                    tooltip={t('sources.remove')}
                    icon={<RemoveIcon />}
                    onClick={() =>
                      void run(
                        () => removeCatalog(catalog.id).unwrap(),
                        t('sources.catalogRemoved'),
                        t('sources.catalogRemoveFailed')
                      )
                    }
                  />
                </>
              }
            />
          );
        })}

        <div className={styles.setupFields}>
          <TextField
            navId={CATALOG_NAV.search}
            id="catalog-search"
            label={t('sources.catalogSearch')}
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
          <Select
            navId={CATALOG_NAV.catalogSelect}
            id="catalog-select"
            label={t('sources.catalogs')}
            fullWidth
            value={catalogId}
            onChange={setCatalogId}
            items={[
              { value: '', label: t('sources.allCatalogs') },
              ...(catalogs.data ?? []).map(catalog => ({
                value: catalog.id,
                label: catalog.name,
              })),
            ]}
          />
        </div>
        <FocusGroup layout="horizontal">
          <div className={styles.filters} role="group" aria-label={t('sources.browseSources')}>
            <FilterChip
              navId={CATALOG_NAV.type('all')}
              selected={type === null}
              onSelectedChange={() => setType(null)}
            >
              {t('sources.type.all')}
            </FilterChip>
            {TYPES.map(item => (
              <FilterChip
                key={item}
                navId={CATALOG_NAV.type(item)}
                selected={type === item}
                onSelectedChange={() => setType(type === item ? null : item)}
              >
                {`${t(`sources.type.${item}`)} (${result?.counts[item] ?? 0})`}
              </FilterChip>
            ))}
          </div>
        </FocusGroup>

        <List label={t('sources.browseSources')} divided>
          {(result?.entries ?? []).map(entry => (
            <ListItem
              key={`${entry.catalogId}|${entry.referenceId}|${entry.upstreamId}`}
              title={entry.name}
              metadata={
                <>
                  {entry.installed && <Badge>{t('sources.installed')}</Badge>}
                  {entry.updateAvailable && (
                    <Badge tone="warning">{t('sources.updateAvailable')}</Badge>
                  )}
                  <Badge>{t(`sources.type.${entry.type}`)}</Badge>
                  {entry.kind && <Badge>{entry.kind}</Badge>}
                  {entry.version && <Badge>{entry.version}</Badge>}
                </>
              }
              description={
                <span className={styles.facts}>
                  {entry.attribution && <span>{entry.attribution.name}</span>}
                  {!entry.available && entry.unavailableReason && (
                    <span>{t('sources.notAvailable', { reason: entry.unavailableReason })}</span>
                  )}
                </span>
              }
              trailing={
                <Button
                  navId={CATALOG_NAV.install(
                    `${entry.catalogId}|${entry.referenceId}|${entry.upstreamId}`
                  )}
                  disabled={entry.installed || !entry.available || installing}
                  loading={installing}
                  onClick={() => void install(entry)}
                >
                  {t('sources.install')}
                </Button>
              }
            />
          ))}
        </List>
        {result && result.entries.length === 0 && (
          <Text tone="secondary">{t('sources.noEntries')}</Text>
        )}
      </Stack>
    </Section>
  );
}

/** Add a catalog by URL or pasted JSON: preview where it will fetch from, then confirm. */
function AddCatalogForm({
  onAdded,
  onError,
}: {
  onAdded: () => void;
  onError: (message: string) => void;
}) {
  const t = useT();
  const [url, setUrl] = useState('');
  const [json, setJson] = useState('');
  const [preview, setPreview] = useState<CatalogPreview | null>(null);
  const [previewCatalog, { isLoading: previewing }] = usePreviewCatalogMutation();
  const [addCatalog, { isLoading: adding }] = useAddCatalogMutation();

  const input = (): AddCatalogRequest | null => {
    if (json.trim()) return { document: json };
    if (url.trim()) return { url: url.trim() };
    return null;
  };

  const showPreview = async () => {
    const value = input();
    if (!value || previewing) return;
    try {
      setPreview(await previewCatalog(value).unwrap());
    } catch (error) {
      onError(errorMessage(error, t('sources.catalogPreviewFailed')));
    }
  };

  const confirm = async () => {
    const value = input();
    if (!value || adding) return;
    try {
      await addCatalog(value).unwrap();
      setUrl('');
      setJson('');
      setPreview(null);
      onAdded();
    } catch (error) {
      onError(errorMessage(error, t('sources.catalogAddFailed')));
    }
  };

  return (
    <Stack gap="sm">
      <FormSection
        title={t('sources.addCatalog')}
        titleHidden
        headingLevel={3}
        onSubmit={() => void showPreview()}
        busy={previewing}
        actions={
          <Button
            type="submit"
            navId={CATALOG_NAV.preview}
            loading={previewing}
            disabled={!url.trim() && !json.trim()}
          >
            {t('sources.catalogPreview')}
          </Button>
        }
      >
        <div className={styles.setupFields}>
          <TextField
            navId={CATALOG_NAV.url}
            id="catalog-url"
            label={t('sources.catalogUrl')}
            type="url"
            placeholder="https://example.com/catalog.json"
            value={url}
            onChange={event => setUrl(event.target.value)}
          />
          <TextArea
            navId={CATALOG_NAV.json}
            id="catalog-json"
            label={t('sources.catalogJson')}
            rows={4}
            value={json}
            onChange={event => setJson(event.target.value)}
          />
        </div>
      </FormSection>
      {preview && (
        <Stack gap="sm">
          <Text>
            {preview.name} · {preview.origins.join(', ')}
          </Text>
          <List label={preview.name} divided>
            {preview.references.map((reference, index) => (
              <ListItem
                key={index}
                title={t(`sources.type.${reference.type}`)}
                description={
                  <span className={styles.facts}>
                    {reference.url && <span>{reference.url}</span>}
                    {reference.staticCount !== null && (
                      <span>{t('sources.entries', { count: reference.staticCount })}</span>
                    )}
                    {reference.attribution && <span>{reference.attribution.name}</span>}
                  </span>
                }
              />
            ))}
          </List>
          <Button
            navId={CATALOG_NAV.confirm}
            loading={adding}
            disabled={adding}
            onClick={() => void confirm()}
          >
            {t('sources.catalogConfirm')}
          </Button>
        </Stack>
      )}
    </Stack>
  );
}
