import { t } from '@shared/i18n';

interface EpisodeNumber {
  seasonNumber: number;
  episodeNumber: number;
}

/** An episode's number and name ("S1 E3 · Name"); the number alone while its name is unknown. */
export function getEpisodeLabel(episode: EpisodeNumber, name?: string | null): string {
  const numbers = { season: episode.seasonNumber, episode: episode.episodeNumber };
  const trimmed = name?.trim();
  return trimmed
    ? t('player.episodeLabel', { ...numbers, name: trimmed })
    : t('player.episodeLabelUnnamed', numbers);
}

/**
 * The player's title: the show with the episode's number and name for an episode ("Show S1 E3 ·
 * Name"), the title alone for a movie. Every status message and the header quote it.
 */
export function getPlayerTitle(
  title: string,
  episode: EpisodeNumber | null,
  episodeName?: string | null
): string {
  if (!episode) return title;
  const numbers = { show: title, season: episode.seasonNumber, episode: episode.episodeNumber };
  const trimmed = episodeName?.trim();
  return trimmed
    ? t('player.episodeTitle', { ...numbers, name: trimmed })
    : t('player.episodeTitleUnnamed', numbers);
}
export type PlaybackStatus =
  | 'checking'
  | 'preparing'
  | 'ready'
  | 'unavailable'
  | 'exhausted'
  | 'error';

interface PlaybackFailure {
  status?: number;
  data?: unknown;
}

function getFailureDetails(reason: unknown): PlaybackFailure {
  if (typeof reason !== 'object' || reason === null) return {};
  return reason as PlaybackFailure;
}

export function isUnavailablePlaybackFailure(reason: unknown): boolean {
  return getFailureDetails(reason).status === 404;
}

/** Shown while the player works through the candidates. */
export function getSourceAttemptMessage(
  attempt: { position: number; total: number },
  title: string
): string {
  return t('player.trying', { position: attempt.position, total: attempt.total, title });
}

/** Shown while a playing session's converted stream restarts, after a seek or a track switch. */
export function getStreamStageMessage(stage: 'downloading' | 'converting', title: string): string {
  return stage === 'downloading'
    ? t('player.downloadingPart', { title })
    : t('player.converting', { title });
}

/** Every source was tried (or none exists): offer to notify once one is out. */
export function getNoSourceMessage(title: string): string {
  return t('player.noSource', { title });
}

/** Sources exist, but none fits in storage, even after freeing what can be freed. */
export function isNoRoomPlaybackFailure(reason: unknown): boolean {
  return getFailureDetails(reason).status === 507;
}

export function getNoRoomMessage(kind: 'episode' | 'movie'): string {
  return t(kind === 'episode' ? 'player.noRoomEpisode' : 'player.noRoomMovie');
}

export function describePlaybackFailure(
  reason: unknown,
  title: string,
  kind: 'episode' | 'movie' = 'movie'
): string {
  const { status, data } = getFailureDetails(reason);
  if (isNoRoomPlaybackFailure(reason)) return getNoRoomMessage(kind);

  if (isUnavailablePlaybackFailure(reason)) {
    return t('player.failure.unavailable', { title });
  }
  if (status === 401 || status === 403) {
    return t('player.failure.session', { title });
  }
  if (status === 429) {
    return t('player.failure.rateLimited', { title });
  }
  if (status === 422 && typeof data === 'string' && data.trim()) {
    return t('player.failure.detail', { title, detail: data });
  }
  if (status === 0) {
    return t('player.failure.offline', { title });
  }
  if (status !== undefined && status >= 500) {
    return t('player.failure.server', { title });
  }
  return t('player.failure.generic', { title });
}

export function getPlaybackStatusMessage(status: PlaybackStatus, title: string): string {
  switch (status) {
    case 'checking':
      return t('player.status.checking', { title });
    case 'preparing':
      return t('player.status.preparing', { title });
    case 'ready':
      return t('player.status.ready', { title });
    case 'unavailable':
      return t('player.status.unavailable', { title });
    case 'exhausted':
      return getNoSourceMessage(title);
    case 'error':
      return t('player.status.error', { title });
  }
}
