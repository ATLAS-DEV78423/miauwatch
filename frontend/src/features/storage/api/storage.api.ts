import { authApi } from '@features/auth/api/auth.api';
import type { StorageDatabaseSpace, StorageInventoryResponse } from '@miauwatch/backend';
import { createApi } from '@reduxjs/toolkit/query/react';
import { authenticatedRequest } from '@shared/api/authenticated-request';
import { backendClient } from '@shared/api/backend-client';
import { t } from '@shared/i18n';
import { selectCurrentSessionId } from '@store/slices/auth';
import type { RootState } from '@store/store';

export const storageApi = createApi({
  reducerPath: 'storageApi',
  baseQuery: async () => ({ error: { status: 501, data: 'Not implemented' } }),
  tagTypes: ['Storage', 'StorageDatabase'],
  endpoints: builder => ({
    getStorageInventory: builder.query<StorageInventoryResponse, void>({
      providesTags: ['Storage'],
      async queryFn(_arg, api) {
        const session = selectCurrentSessionId(api.getState() as RootState);
        const headers: Record<string, string> = session ? { 'X-Session-Id': session } : {};
        return authenticatedRequest<StorageInventoryResponse>({
          requestFn: () => backendClient.api.storage.$get({}, { headers }),
          session,
          errorContext: t('api.failedToLoadStorage'),
          onInvalidSession: () => {
            api.dispatch({ type: 'auth/clearAuth' });
            api.dispatch(
              authApi.endpoints.listSessions.initiate(undefined, { forceRefetch: true })
            );
          },
        });
      },
    }),
    /** The server database table by table: reads every page, so asked for, not polled. */
    getDatabaseSpace: builder.query<StorageDatabaseSpace, void>({
      providesTags: ['StorageDatabase'],
      async queryFn(_arg, api) {
        const session = selectCurrentSessionId(api.getState() as RootState);
        const headers: Record<string, string> = session ? { 'X-Session-Id': session } : {};
        return authenticatedRequest<StorageDatabaseSpace>({
          requestFn: () => backendClient.api.storage.database.$get({}, { headers }),
          session,
          errorContext: t('api.failedToLoadDatabaseSpace'),
          onInvalidSession: () => {
            api.dispatch({ type: 'auth/clearAuth' });
            api.dispatch(
              authApi.endpoints.listSessions.initiate(undefined, { forceRefetch: true })
            );
          },
        });
      },
    }),
    removeStorage: builder.mutation<{ success: true }, number>({
      invalidatesTags: ['Storage'],
      async queryFn(sourceId, api) {
        const session = selectCurrentSessionId(api.getState() as RootState);
        const headers: Record<string, string> = session ? { 'X-Session-Id': session } : {};
        return authenticatedRequest<{ success: true }>({
          requestFn: () =>
            backendClient.api.storage[':sourceId'].$delete(
              { param: { sourceId: String(sourceId) } },
              { headers }
            ),
          session,
          errorContext: t('api.failedToFreeStorage'),
          onInvalidSession: () => {
            api.dispatch({ type: 'auth/clearAuth' });
            api.dispatch(
              authApi.endpoints.listSessions.initiate(undefined, { forceRefetch: true })
            );
          },
        });
      },
    }),
    removeBackups: builder.mutation<{ success: true; files: number; bytes: number }, void>({
      invalidatesTags: ['Storage'],
      async queryFn(_arg, api) {
        const session = selectCurrentSessionId(api.getState() as RootState);
        const headers: Record<string, string> = session ? { 'X-Session-Id': session } : {};
        return authenticatedRequest<{ success: true; files: number; bytes: number }>({
          requestFn: () => backendClient.api.storage.backups.$delete({}, { headers }),
          session,
          errorContext: t('api.failedToDeleteBackups'),
          onInvalidSession: () => {
            api.dispatch({ type: 'auth/clearAuth' });
            api.dispatch(
              authApi.endpoints.listSessions.initiate(undefined, { forceRefetch: true })
            );
          },
        });
      },
    }),
  }),
});

export const {
  useGetDatabaseSpaceQuery,
  useGetStorageInventoryQuery,
  useRemoveStorageMutation,
  useRemoveBackupsMutation,
} = storageApi;
