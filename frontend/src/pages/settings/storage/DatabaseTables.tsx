import { useGetDatabaseSpaceQuery } from '@features/storage/api/storage.api';
import type { StorageDatabaseTable } from '@miauwatch/backend';
import {
  ActionGroup,
  Button,
  Disclosure,
  List,
  ListItem,
  Message,
  ProgressSpinner,
  Text,
} from '@shared/design-system';
import { useT } from '@shared/i18n';
import { useState } from 'react';

import { formatBytes } from './storageInventory';
import * as styles from './storageUsage.css';

const DATABASE_TABLES_NAV = {
  disclosure: 'storage-database-tables',
  retry: 'storage-database-tables:retry',
  refresh: 'storage-database-tables:refresh',
  table: (name: string) => `storage-database-table:${name}`,
} as const;

/**
 * The server database table by table, behind a disclosure: measuring it reads every page, so it
 * is asked for only once opened (and again on Refresh), never with the page's polling.
 */
export function DatabaseTables() {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const { data, error, isLoading, isFetching, refetch } = useGetDatabaseSpaceQuery(undefined, {
    skip: !expanded,
  });
  const tables = data?.tables.filter(table => table.bytes + table.indexBytes > 0) ?? [];
  return (
    <div className={styles.databaseTables}>
      <Disclosure
        navId={DATABASE_TABLES_NAV.disclosure}
        title={t('storage.databaseTables')}
        description={t('storage.databaseTablesDescription')}
        headingLevel={4}
        expanded={expanded}
        onExpandedChange={setExpanded}
      >
        {isLoading && <ProgressSpinner label={t('storage.databaseTablesLoading')} />}
        {!isLoading && error && (
          <Message
            tone="danger"
            toneLabel={t('common.error')}
            live="assertive"
            actions={
              <ActionGroup>
                <Button navId={DATABASE_TABLES_NAV.retry} onClick={() => void refetch()}>
                  {t('common.tryAgain')}
                </Button>
              </ActionGroup>
            }
          >
            {t('storage.databaseTablesFailed')}
          </Message>
        )}
        {data && (
          <>
            <div className={styles.tablesSummary}>
              <Text variant="caption" tone="secondary">
                {t('storage.databaseFile', {
                  size: formatBytes(data.fileBytes),
                  free: formatBytes(data.freeBytes),
                })}
              </Text>
              <Button
                navId={DATABASE_TABLES_NAV.refresh}
                size="sm"
                loading={isFetching}
                onClick={() => void refetch()}
              >
                {t('storage.databaseTablesRefresh')}
              </Button>
            </div>
            <List label={t('storage.databaseTables')} divided>
              {tables.map(table => (
                <ListItem
                  key={table.name}
                  navId={DATABASE_TABLES_NAV.table(table.name)}
                  title={table.name}
                  description={<TableDetails table={table} />}
                  trailing={<Text>{formatBytes(table.bytes + table.indexBytes)}</Text>}
                />
              ))}
            </List>
          </>
        )}
      </Disclosure>
    </div>
  );
}

function TableDetails({ table }: { table: StorageDatabaseTable }) {
  const t = useT();
  const facts = [
    t('storage.tableRows', {
      count: table.rows,
      rows: table.rows.toLocaleString(t('meta.locale')),
    }),
    t('storage.tableData', { size: formatBytes(table.bytes) }),
    table.indexes.length > 0
      ? t('storage.tableIndexes', {
          count: table.indexes.length,
          size: formatBytes(table.indexBytes),
        })
      : null,
    table.unusedBytes > 0
      ? t('storage.tableUnused', { size: formatBytes(table.unusedBytes) })
      : null,
  ].filter(Boolean);
  return <span>{facts.join(' · ')}</span>;
}
