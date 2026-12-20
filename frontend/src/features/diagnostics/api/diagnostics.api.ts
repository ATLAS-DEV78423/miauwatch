import { authApi } from '@features/auth/api/auth.api';
import type {
  ProviderSearchChartDto,
  SourceJourneyDetailDto,
  SourceJourneyKind,
  SourceJourneyStatsDto,
  SourceJourneyStatus,
  SourceJourneySummaryDto,
  SourceTransferChartDto,
  TransferChartDto,
  VpnChartDto,
} from '@miauwatch/backend';
import { createApi } from '@reduxjs/toolkit/query/react';
import { authenticatedRequest } from '@shared/api/authenticated-request';
import { backendClient } from '@shared/api/backend-client';
import { t } from '@shared/i18n';
import { selectCurrentSessionId } from '@store/slices/auth';
import type { RootState } from '@store/store';

export interface JourneyListArgs {
  kind?: SourceJourneyKind;
  status?: SourceJourneyStatus;
  /** The previous page's `nextBefore`. */
  before?: string;
}

export interface JourneyList {
  journeys: SourceJourneySummaryDto[];
  nextBefore: string | null;
}

/** Recorded source journeys, for administrators investigating playback starts. */
export const diagnosticsApi = createApi({
  reducerPath: 'diagnosticsApi',
  baseQuery: async () => ({ error: { status: 501, data: 'Not implemented' } }),
  tagTypes: ['Journeys', 'Journey', 'JourneyStats', 'Charts'],
  endpoints: builder => {
    const request = <T>(
      api: { getState: () => unknown; dispatch: (action: unknown) => unknown },
      errorContext: string,
      requestFn: (headers: Record<string, string>) => Promise<Response>
    ) => {
      const session = selectCurrentSessionId(api.getState() as RootState);
      const headers: Record<string, string> = session ? { 'X-Session-Id': session } : {};
      return authenticatedRequest<T>({
        requestFn: () => requestFn(headers),
        session,
        errorContext,
        onInvalidSession: () => {
          api.dispatch({ type: 'auth/clearAuth' });
          api.dispatch(authApi.endpoints.listSessions.initiate(undefined, { forceRefetch: true }));
        },
      });
    };
    return {
      getJourneys: builder.query<JourneyList, JourneyListArgs>({
        providesTags: ['Journeys'],
        queryFn: (args, api) =>
          request<JourneyList>(api, t('api.failedToLoadDiagnostics'), headers =>
            backendClient.api.diagnostics.journeys.$get(
              {
                query: {
                  ...(args.kind ? { kind: args.kind } : {}),
                  ...(args.status ? { status: args.status } : {}),
                  ...(args.before ? { before: args.before } : {}),
                },
              },
              { headers }
            )
          ),
      }),
      getJourney: builder.query<SourceJourneyDetailDto, string>({
        providesTags: (_result, _error, id) => [{ type: 'Journey', id }],
        queryFn: (id, api) =>
          request<SourceJourneyDetailDto>(api, t('api.failedToLoadDiagnostics'), headers =>
            backendClient.api.diagnostics.journeys[':id'].$get({ param: { id } }, { headers })
          ),
      }),
      getJourneyStats: builder.query<SourceJourneyStatsDto, number>({
        providesTags: ['JourneyStats'],
        queryFn: (days, api) =>
          request<SourceJourneyStatsDto>(api, t('api.failedToLoadDiagnostics'), headers =>
            backendClient.api.diagnostics.summary.$get(
              { query: { days: String(days) } },
              { headers }
            )
          ),
      }),
      getTransferChart: builder.query<TransferChartDto, number>({
        providesTags: ['Charts'],
        queryFn: (days, api) =>
          request<TransferChartDto>(api, t('api.failedToLoadDiagnostics'), headers =>
            backendClient.api.diagnostics.charts.transfers.$get(
              { query: { days: String(days) } },
              { headers }
            )
          ),
      }),
      getVpnChart: builder.query<VpnChartDto, number>({
        providesTags: ['Charts'],
        queryFn: (days, api) =>
          request<VpnChartDto>(api, t('api.failedToLoadDiagnostics'), headers =>
            backendClient.api.diagnostics.charts.vpn.$get(
              { query: { days: String(days) } },
              { headers }
            )
          ),
      }),
      getSearchChart: builder.query<ProviderSearchChartDto, SearchChartArgs>({
        providesTags: ['Charts'],
        queryFn: ({ days, providerId }, api) =>
          request<ProviderSearchChartDto>(api, t('api.failedToLoadDiagnostics'), headers =>
            backendClient.api.diagnostics.charts.searches.$get(
              { query: { days: String(days), ...(providerId ? { providerId } : {}) } },
              { headers }
            )
          ),
      }),
      getSourceTransferChart: builder.query<SourceTransferChartDto, SourceTransferChartArgs>({
        providesTags: ['Charts'],
        queryFn: ({ sourceId, hours }, api) =>
          request<SourceTransferChartDto>(api, t('api.failedToLoadDiagnostics'), headers =>
            backendClient.api.diagnostics.charts.sources[':sourceId'].$get(
              { param: { sourceId: String(sourceId) }, query: { hours: String(hours) } },
              { headers }
            )
          ),
      }),
    };
  },
});

export interface SearchChartArgs {
  days: number;
  /** One provider's searches; every provider's without. */
  providerId?: string;
}

export interface SourceTransferChartArgs {
  sourceId: number;
  /** Up to 24: media-load keeps a day of a source's samples. */
  hours: number;
}

export const {
  useGetJourneysQuery,
  useGetJourneyQuery,
  useGetJourneyStatsQuery,
  useGetTransferChartQuery,
  useGetVpnChartQuery,
  useGetSearchChartQuery,
  useGetSourceTransferChartQuery,
} = diagnosticsApi;
