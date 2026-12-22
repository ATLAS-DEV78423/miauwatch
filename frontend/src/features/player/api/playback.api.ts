import { authApi } from '@features/auth/api/auth.api';
import type {
  AudioSourcesResponse,
  CreatePlaybackSessionResponse,
  PlayableRef,
  SubtitleSearchResponse,
} from '@miauwatch/backend';
import { createApi } from '@reduxjs/toolkit/query/react';
import { authenticatedRequest } from '@shared/api/authenticated-request';
import { backendClient } from '@shared/api/backend-client';
import { builtForTizen } from '@shared/config/constants';
import { t } from '@shared/i18n';
import { selectCurrentSessionId, selectCurrentUser } from '@store/slices/auth';
import type { RootState } from '@store/store';

import { getAvplay } from '../lib/avplay-media';
import { playbackPreferences } from '../lib/playback-request';
import { prebufferKey, type TvBuffer } from '../lib/tv-prebuffer';

/** What this player decodes, so the server says which sources' tracks play here. */
const sourcePreferences = () => playbackPreferences(builtForTizen && !!getAvplay());

export type PlaybackPreferences =
  import('@miauwatch/backend').CreatePlaybackSessionRequest['preferences'];

export interface CreatePlaybackSessionRequest {
  playable: PlayableRef;
  preferences: PlaybackPreferences;
  previousPlaybackId?: string;
  deferDownload?: boolean;
  /** Sources this browser failed to play, so the backend picks another one. */
  avoidSourceIds?: number[];
  /** The source the viewer chose (one in another language). */
  sourceId?: number;
}

/** The same session handling for every playback request. */
function request<T>(
  api: { getState: () => unknown; dispatch: (action: unknown) => unknown },
  errorContext: string,
  requestFn: (headers: Record<string, string>) => Promise<Response>
) {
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
}

export const playbackApi = createApi({
  reducerPath: 'playbackApi',
  baseQuery: async () => ({ error: { status: 501, data: 'Not implemented' } }),
  endpoints: builder => ({
    /** The title's known sources, with the languages they play in. */
    getAudioSources: builder.query<AudioSourcesResponse, { playable: PlayableRef }>({
      async queryFn({ playable }, api) {
        return request<AudioSourcesResponse>(api, t('api.failedToLoadAudioSources'), headers =>
          backendClient.api.playback.sources.$post(
            { json: { playable, preferences: sourcePreferences() } },
            { headers }
          )
        );
      },
    }),
    /** Look for the title's releases in a language; the sources found replace the list above. */
    searchAudioSources: builder.mutation<
      AudioSourcesResponse,
      { playable: PlayableRef; language: string }
    >({
      async queryFn(input, api) {
        return request<AudioSourcesResponse>(api, t('api.failedToSearchAudioSources'), headers =>
          backendClient.api.playback.sources.search.$post(
            { json: { ...input, preferences: sourcePreferences() } },
            { headers }
          )
        );
      },
      async onQueryStarted({ playable }, { dispatch, queryFulfilled }) {
        try {
          const { data } = await queryFulfilled;
          dispatch(playbackApi.util.upsertQueryData('getAudioSources', { playable }, data));
        } catch {
          // The list keeps what it had; the panel says the search failed.
        }
      },
    }),
    searchSubtitles: builder.mutation<
      SubtitleSearchResponse,
      { streamingKey: string; language: string; refresh?: boolean }
    >({
      async queryFn(input, api) {
        const session = selectCurrentSessionId(api.getState() as RootState);
        const headers: Record<string, string> = session ? { 'X-Session-Id': session } : {};
        return authenticatedRequest<SubtitleSearchResponse>({
          requestFn: () =>
            backendClient.api.subtitles.search.$post(
              { json: { ...input, refresh: input.refresh ?? false } },
              { headers }
            ),
          session,
          errorContext: t('api.failedToSearchSubtitles'),
          onInvalidSession: () => {
            api.dispatch({ type: 'auth/clearAuth' });
            api.dispatch(
              authApi.endpoints.listSessions.initiate(undefined, { forceRefetch: true })
            );
          },
        });
      },
    }),
    prebuffer: builder.mutation<
      { buffer: TvBuffer | null },
      Pick<CreatePlaybackSessionRequest, 'playable' | 'preferences'>
    >({
      async queryFn(input, api) {
        return request<{ buffer: TvBuffer | null }>(api, t('api.failedToStartPlayback'), headers =>
          backendClient.api.playback.prebuffer.$post({ json: input }, { headers })
        );
      },
    }),
    createSession: builder.mutation<CreatePlaybackSessionResponse, CreatePlaybackSessionRequest>({
      async queryFn(
        { playable, preferences, previousPlaybackId, deferDownload, avoidSourceIds, sourceId },
        api
      ) {
        const state = api.getState() as Parameters<typeof selectCurrentUser>[0];
        const session = selectCurrentSessionId(state);
        const showSourceStats = selectCurrentUser(state)?.showSourceStats;
        // A server from before the setting sends no flag, and would refuse the field
        const dualSourceOffer = selectCurrentUser(state)?.dualSourceOffer;
        const key =
          session && !deferDownload && !sourceId && !avoidSourceIds?.length
            ? prebufferKey(session, playable, preferences.audioLanguage)
            : undefined;
        return request<CreatePlaybackSessionResponse>(
          api,
          t('api.failedToStartPlayback'),
          headers =>
            backendClient.api.playback.sessions.$post(
              {
                json: {
                  playable,
                  preferences,
                  ...(showSourceStats ? { showSourceStats } : {}),
                  ...(dualSourceOffer ? { dualSourceOffer } : {}),
                  ...(previousPlaybackId ? { previousPlaybackId } : {}),
                  ...(key ? { prebufferKey: key } : {}),
                  ...(deferDownload ? { deferDownload } : {}),
                  // Sources this browser failed to play, so the backend picks another one.
                  ...(avoidSourceIds?.length ? { avoidSourceIds } : {}),
                  ...(sourceId ? { sourceId } : {}),
                },
              },
              { headers }
            )
        );
      },
    }),
    /** A combined track heard out of sync, in playback `playbackId`. */
    reportOutOfSync: builder.mutation<
      { reported: boolean },
      { playbackId: string; fromSourceId: number; language: string }
    >({
      async queryFn({ playbackId, fromSourceId, language }, api) {
        return request<{ reported: boolean }>(api, t('api.failedToReportOutOfSync'), headers =>
          backendClient.api.playback.sessions[':playbackId']['out-of-sync'].$post(
            { param: { playbackId }, json: { fromSourceId, language } },
            { headers }
          )
        );
      },
    }),
  }),
});

export const {
  useReportOutOfSyncMutation,
  usePrebufferMutation,
  useCreateSessionMutation,
  useSearchSubtitlesMutation,
  useGetAudioSourcesQuery,
  useSearchAudioSourcesMutation,
} = playbackApi;
