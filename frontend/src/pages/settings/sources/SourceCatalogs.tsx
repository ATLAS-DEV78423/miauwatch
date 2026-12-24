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
import { useCallback, useEffect, useRef, useState } from 'react';

import { errorMessage } from './errors';
import { CATALOG_NAV } from './navIds';
import * as styles from './sources.css';

import RefreshIcon from '~icons/mdi/refresh';
import RemoveIcon from '~icons/mdi/trash-can-outline';

const TYPES: CatalogType[] = ['cardigann', 'stremio', 'nuvio', 'miauwatch'];
const PAGE_SIZE = 40;
const SEARCH_DEBOUNCE_MS = 250;

interface SourceCatalogsProps {
  /** The level under the page's own heading. */
  headingLevel?: 2 | 3;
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
export function SourceCatalogs({
  headingLevel = 3,
  onAdded,
  onNotice,
  onError,
}: SourceCatalogsProps) {
  const t = useT();
  const catalogs = useGetCatalogsQuery();
  const [catalogId, setCatalogId] = useState('');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [type, setType] = useState<CatalogType | null>(null);
  const [entries, setEntries] = useState<CatalogEntryView[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<Partial<Record<CatalogType, number>>>({});
  const [reloadKey, setReloadKey] = useState(0);
  const [installingKey, setInstallingKey] = useState<string | null>(null);
  const [browseFailed, setBrowseFailed] = useState(false);
  const [browseCatalog] = useBrowseCatalogMutation();
  // Counts selections, so an answer to an earlier one is dropped.
  const selection = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const loadPage = useCallback(
    async (offset: number, append: boolean) => {
      if (!append) selection.current++;
      const requested = selection.current;
      try {
        const page = await browseCatalog({
          ...(catalogId ? { catalogId } : {}),
          ...(debouncedSearch.trim() ? { query: debouncedSearch.trim() } : {}),
          ...(type ? { type } : {}),
          offset,
          limit: PAGE_SIZE,
        }).unwrap();
        if (requested !== selection.current) return;
        setBrowseFailed(false);
        setCounts(page.counts);
        setTotal(page.total);
        setEntries(current => {
          if (!append) return page.entries;
          const seen = new Set(
            current.map(entry => `${entry.catalogId}|${entry.referenceId}|${entry.upstreamId}`)
          );
          return [
            ...current,
            ...page.entries.filter(
              entry => !seen.has(`${entry.catalogId}|${entry.referenceId}|${entry.upstreamId}`)
            ),
          ];
        });
      } catch {
        // Keep the entries already shown, and say they may not match the selection.
        if (requested === selection.current) setBrowseFailed(true);
      }
    },
    [browseCatalog, catalogId, debouncedSearch, type]
  );

  useEffect(() => {
    void loadPage(0, false);
  }, [loadPage, reloadKey]);

  const [refreshCatalog] = useRefreshCatalogMutation();
  const [removeCatalog] = useRemoveCatalogMutation();
  const [installEntry] = useInstallCatalogEntryMutation();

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
    const key = `${entry.catalogId}|${entry.referenceId}|${entry.upstreamId}`;
    setInstallingKey(key);
    try {
      const view = await installEntry({
        catalogId: entry.catalogId,
        referenceId: entry.referenceId,
        upstreamId: entry.upstreamId,
        revision: entry.revision,
      }).unwrap();
      if (onAdded) onAdded(view);
      else onNotice(t('sources.installedEntry', { name: entry.name }));
      setReloadKey(key => key + 1);
    } catch (error) {
      onError(errorMessage(error, t('sources.installFailed', { name: entry.name })));
    } finally {
      setInstallingKey(null);
    }
  };

  return (
    <Section
      title={t('sources.catalogs')}
      headingLevel={headingLevel}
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
                    onClick={() => {
                      if (catalogId === catalog.id) setCatalogId('');
                      return void run(
                        () => removeCatalog(catalog.id).unwrap(),
                        t('sources.catalogRemoved'),
                        t('sources.catalogRemoveFailed')
                      );
                    }}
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
                {`${t(`sources.type.${item}`)} (${counts[item] ?? 0})`}
              </FilterChip>
            ))}
          </div>
        </FocusGroup>

        {browseFailed && (
          <Message
            tone="danger"
            toneLabel={t('common.error')}
            live="polite"
            actions={
              <Button navId={CATALOG_NAV.retry} onClick={() => void loadPage(0, false)}>
                {t('common.retry')}
              </Button>
            }
          >
            {t('sources.browseFailed')}
          </Message>
        )}
        <List label={t('sources.browseSources')} divided>
          {entries.map(entry => (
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
                  {entry.destination && <span>{entry.destination}</span>}
                  {entry.configureUrl && <span>{entry.configureUrl}</span>}
                  {entry.instanceCount > 0 && (
                    <span>{t('sources.entries', { count: entry.instanceCount })}</span>
                  )}
                  {entry.attribution && <span>{entry.attribution.name}</span>}
                  {entry.snapshotAt && (
                    <span>
                      {t('sources.updatedAt', {
                        date: new Date(entry.snapshotAt).toLocaleString(),
                      })}
                    </span>
                  )}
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
                  disabled={
                    (entry.installed && !entry.updateAvailable) ||
                    !entry.available ||
                    installingKey === `${entry.catalogId}|${entry.referenceId}|${entry.upstreamId}`
                  }
                  loading={
                    installingKey === `${entry.catalogId}|${entry.referenceId}|${entry.upstreamId}`
                  }
                  onClick={() => void install(entry)}
                >
                  {t('sources.install')}
                </Button>
              }
            />
          ))}
        </List>
        {entries.length === 0 && !browseFailed && (
          <Text tone="secondary">{t('sources.noEntries')}</Text>
        )}
        {entries.length < total && (
          <Button navId={CATALOG_NAV.more} onClick={() => void loadPage(entries.length, true)}>
            {t('sources.showMore')}
          </Button>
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

  // Counts edits, so a preview of what was typed before one is dropped.
  const edits = useRef(0);
  const edited = () => {
    edits.current++;
    setPreview(null);
  };

  const input = (): AddCatalogRequest | null => {
    if (json.trim()) return { document: json };
    if (url.trim()) return { url: url.trim() };
    return null;
  };

  const showPreview = async () => {
    const value = input();
    if (!value || previewing) return;
    const requested = edits.current;
    try {
      const result = await previewCatalog(value).unwrap();
      if (requested === edits.current) setPreview(result);
    } catch (error) {
      if (requested !== edits.current) return;
      onError(errorMessage(error, t('sources.catalogPreviewFailed')));
    }
  };

  const confirm = async () => {
    const value = input();
    if (!value || !preview || adding) return;
    try {
      await addCatalog({ ...value, expectedHash: preview.hash }).unwrap();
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
            onChange={event => {
              setUrl(event.target.value);
              edited();
            }}
          />
          <TextArea
            navId={CATALOG_NAV.json}
            id="catalog-json"
            label={t('sources.catalogJson')}
            rows={4}
            value={json}
            onChange={event => {
              setJson(event.target.value);
              edited();
            }}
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
