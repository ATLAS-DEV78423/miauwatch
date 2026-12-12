import { firstSeason } from '@features/details/lib/first-season';
import { mediaApi } from '@features/media/api/media.api';
import type { MediaDto, ProgressEntry } from '@miauwatch/backend';
import type { AppDispatch, RootState } from '@store/store';
import { memo, useEffect, useMemo } from 'react';
import { useDispatch, useSelector } from 'react-redux';

import { useRestingValue } from './useRestingValue';

/** Cached details younger than this (seconds) are not fetched again on focus. */
const PREFETCH_IF_OLDER_THAN_S = 30;

/**
 * While a card is focused, fetch what its details page needs: the title, and for a show the
 * season the page will open on, so Enter shows it complete.
 */
export function useFocusPrefetch(
  focused: MediaDto | null,
  sessionId: string | null,
  progress: ProgressEntry[]
) {
  const dispatch = useDispatch<AppDispatch>();
  const mediaId = focused?.mediaId;
  const kind = focused ? (focused._type === 'movie' ? 'movie' : 'show') : null;

  useEffect(() => {
    if (!sessionId || mediaId === undefined || !kind) return;
    dispatch(
      mediaApi.util.prefetch(kind === 'movie' ? 'getMovie' : 'getShow', mediaId, {
        ifOlderThan: PREFETCH_IF_OLDER_THAN_S,
      })
    );
  }, [dispatch, kind, mediaId, sessionId]);

  const selectShow = useMemo(
    () =>
      kind === 'show' && mediaId !== undefined
        ? mediaApi.endpoints.getShow.select(mediaId)
        : undefined,
    [kind, mediaId]
  );
  const show = useSelector((state: RootState) => selectShow?.(state).data);
  const season = show ? firstSeason(show, progress) : undefined;
  const showId = show?.mediaId;
  useEffect(() => {
    if (!sessionId || showId === undefined || season === undefined) return;
    dispatch(
      mediaApi.util.prefetch(
        'getSeason',
        { showId, season },
        { ifOlderThan: PREFETCH_IF_OLDER_THAN_S }
      )
    );
  }, [dispatch, season, sessionId, showId]);
}

// Keep query responses local. A fast pass over a TV row should not fetch
// details and seasons for every intermediate card.
export const FocusPrefetch = memo(function FocusPrefetch({
  focused,
  sessionId,
  progress,
  defer,
}: {
  focused: MediaDto | null;
  sessionId: string | null;
  progress: ProgressEntry[];
  defer: boolean;
}) {
  const key =
    focused && sessionId ? JSON.stringify([sessionId, focused._type, focused.mediaId]) : '';
  const settled = useRestingValue(key, key, defer ? 300 : 0);
  useFocusPrefetch(key === settled ? focused : null, sessionId, progress);
  return null;
});
