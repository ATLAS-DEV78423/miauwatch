import { logger } from '@logger';

import type { PlayableRef } from '@mytypes/playable.types';
import type { ProgressUpdateRequest } from '@mytypes/progress.types';
import type { ContentSourceRepository } from '@repositories/content-source.repository';
import type { MediaService } from '@services/media/media.service';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';

import type { NextEpisodePrefetchService } from './next-episode-prefetch.service';
import type { LiveStream, PlaybackSessionService } from './playback-session.service';

type EpisodeRef = Extract<PlayableRef, { kind: 'episode' }>;

/** The next episode starts downloading once the viewer is this far into the current one... */
export const PREFETCH_AT_FRACTION = 0.4;
/** ...and the current one's file is this much downloaded, so the two don't share the swarm time. */
export const PREFETCH_WHEN_DOWNLOADED = 0.95;
/** A stream that doesn't qualify yet is looked at again at most this often. */
export const TRIGGER_CHECK_MS = 30_000;
/**
 * Once asked for, the prefetch is asked for again after this long: it joins the one under way,
 * or retries one that failed or found no source.
 */
export const TRIGGER_RETRY_MS = 5 * 60_000;
/** A stream whose episode had no next one looks again after this long: it may have aired since. */
export const NEXT_EPISODE_RECHECK_MS = 30 * 60_000;
/** Streams not heard from for this long are forgotten. */
const STREAM_IDLE_MS = 6 * 60 * 60_000;

export interface NextEpisodeTriggerDependencies {
  sessions: Pick<PlaybackSessionService, 'liveStream' | 'preparedSourceFor'>;
  media: Pick<MediaService, 'getSeason' | 'getTVShowByMediaId'>;
  sources: Pick<ContentSourceRepository, 'findById'>;
  downloads: Pick<
    MediaLoadClientService,
    'getMediaFiles' | 'getRangeProgress' | 'getStorageState' | 'isFileComplete'
  >;
  prefetch: Pick<NextEpisodePrefetchService, 'start'>;
  now?: () => number;
}

interface StreamState {
  seenAt: number;
  checkedAt: number;
  askedAt?: number;
  /** The audio language the prefetch was asked for in. */
  askedLanguage?: string;
  /** The audio language of the latest update: a check started for another one is outdated. */
  latestLanguage?: string;
  /** The episode after this one; null when there was none at `nextCheckedAt`, looked up again later. */
  next?: EpisodeRef | null;
  nextCheckedAt?: number;
  /** Counts the checks that got past the throttle: only the latest may ask for the prefetch. */
  generation: number;
  /** The played file's pieces, once its layout was read. */
  pieces?: { first: number; last: number };
  /** What the viewer's journey last heard of the prefetch, so each state is recorded once. */
  noted?: string;
}

const episodeKey = (episode: EpisodeRef) =>
  `e:${episode.showMediaId}:${episode.seasonNumber}:${episode.episodeNumber}`;

const isUpcoming = (airDate: string | null | undefined, now: number) => {
  if (!airDate) return false;
  const time = Date.parse(airDate);
  return Number.isFinite(time) && time > now;
};

/**
 * Tell the viewer's journey of the episode playing where its next episode's prefetch stands:
 * waiting for this file, no next episode, or asked for. Each state once per stream.
 */
function note(
  stream: LiveStream,
  state: StreamState,
  reason: string,
  data?: Record<string, unknown>
): void {
  if (state.noted === reason) return;
  state.noted = reason;
  stream.journey?.event('prefetch', {
    status: 'next_episode',
    reason: reason.startsWith('asked:') ? 'asked' : reason,
    ...(data ? { data } : {}),
  });
}

/**
 * Starts the next episode's download from the server, as the viewer's progress comes in: once
 * they are `PREFETCH_AT_FRACTION` into an episode whose own file is `PREFETCH_WHEN_DOWNLOADED`
 * downloaded. The prefetch plays with the current stream's preferences (language, codecs, TV).
 */
export class NextEpisodeTrigger {
  private readonly streams = new Map<string, StreamState>();
  private readonly now: () => number;

  constructor(private readonly deps: NextEpisodeTriggerDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** Hear a progress update; never throws. Resolves once it was looked at (for tests). */
  noteProgress(userId: string, update: ProgressUpdateRequest): Promise<void> {
    return this.check(userId, update).catch(error =>
      logger.debug('NextEpisodeTrigger', 'Could not check the next episode', error)
    );
  }

  private async check(userId: string, update: ProgressUpdateRequest): Promise<void> {
    const { playable, streamingKey } = update;
    if (playable.kind !== 'episode' || !streamingKey) return;
    if (update.positionSeconds / update.durationSeconds < PREFETCH_AT_FRACTION) return;
    const stream = this.deps.sessions.liveStream(streamingKey);
    if (
      !stream ||
      stream.userId !== userId ||
      stream.playable.kind !== 'episode' ||
      episodeKey(stream.playable) !== episodeKey(playable)
    )
      return;
    const now = this.now();
    for (const [id, state] of this.streams)
      if (now - state.seenAt > STREAM_IDLE_MS) this.streams.delete(id);
    // The language chosen comes first among the ones the delivery picks its track by, as the
    // player's own session requests list it.
    const preferences = update.audioLanguage
      ? {
          ...stream.preferences,
          audioLanguage: update.audioLanguage,
          audioLanguages: [
            update.audioLanguage,
            ...(stream.preferences.audioLanguages ?? []).filter(
              language => language !== update.audioLanguage
            ),
          ].slice(0, 20),
        }
      : stream.preferences;
    const state = this.streams.get(stream.playbackId) ?? {
      seenAt: now,
      checkedAt: 0,
      generation: 0,
      latestLanguage: preferences.audioLanguage,
    };
    state.seenAt = now;
    this.streams.set(stream.playbackId, state);
    // A check under way for another language is outdated, even when this update asks for nothing
    // (the viewer went back to the language already asked for).
    if (state.latestLanguage !== preferences.audioLanguage) {
      state.latestLanguage = preferences.audioLanguage;
      state.generation++;
    }
    // A language chosen since the prefetch was asked for asks again at once (it replaces the job).
    const languageChanged =
      state.askedAt !== undefined && state.askedLanguage !== preferences.audioLanguage;
    if (!languageChanged && state.askedAt !== undefined && now - state.askedAt < TRIGGER_RETRY_MS)
      return;
    if (!languageChanged && now - state.checkedAt < TRIGGER_CHECK_MS) return;
    // Set before anything is awaited: updates arriving meanwhile wait for the next window, unless
    // they change the language; then this check is outdated, and asks for nothing once done.
    state.checkedAt = now;
    const generation = ++state.generation;
    const downloaded = await this.downloadedFraction(stream, state);
    if (downloaded < PREFETCH_WHEN_DOWNLOADED) {
      note(stream, state, 'waiting_download', { downloaded: Math.round(downloaded * 1000) / 1000 });
      return;
    }
    if (
      state.next === undefined ||
      (state.next === null && now - (state.nextCheckedAt ?? 0) >= NEXT_EPISODE_RECHECK_MS)
    ) {
      const next = await this.nextEpisode(playable);
      // A newer lookup may have settled it meanwhile.
      if (state.generation === generation) {
        state.next = next;
        state.nextCheckedAt = now;
      }
    }
    const next = state.next;
    if (state.generation !== generation) return;
    if (!next) {
      note(stream, state, 'no_next_episode');
      return;
    }
    state.askedAt = now;
    state.askedLanguage = preferences.audioLanguage;
    const preparedSourceId = this.deps.sessions.preparedSourceFor(userId, next);
    note(stream, state, `asked:${preferences.audioLanguage ?? ''}`, {
      episode: episodeKey(next),
      audioLanguage: preferences.audioLanguage ?? null,
      preparedSourceId: preparedSourceId ?? null,
    });
    this.deps.prefetch.start({
      userId,
      ...(stream.sessionId ? { sessionId: stream.sessionId } : {}),
      playable: next,
      // The same show: the audio language chosen for it (else the stream's own) carries over.
      preferences,
      ...(preparedSourceId !== undefined ? { preparedSourceId } : {}),
      remux: stream.preferences.playsRemux === true,
    });
  }

  /** How much (0–1) of the played file is downloaded and verified. */
  private async downloadedFraction(stream: LiveStream, state: StreamState): Promise<number> {
    const { downloads } = this.deps;
    const { sourceId, filePath } = stream;
    // Its file not resolved yet: the source as a whole.
    if (filePath === undefined) {
      const storage = await downloads.getStorageState(sourceId);
      return (storage?.downloaded ?? 0) / 10_000;
    }
    if (await downloads.isFileComplete(sourceId, filePath)) return 1;
    if (!state.pieces) {
      const source = await this.deps.sources.findById(sourceId);
      if (!source) return 0;
      const layout = await downloads.getMediaFiles({ source, filePath, matchKind: 'single' });
      const file = layout.files.find(candidate => candidate.path === filePath);
      if (!file || !file.length || !layout.pieceLength) return 0;
      state.pieces = {
        first: Math.floor(file.offset / layout.pieceLength),
        last: Math.floor((file.offset + file.length - 1) / layout.pieceLength),
      };
    }
    const progress = await downloads.getRangeProgress(
      sourceId,
      filePath,
      state.pieces.first,
      state.pieces.last
    );
    return progress.targetBytes > 0 ? progress.verifiedBytes / progress.targetBytes : 0;
  }

  /**
   * The episode after `current`, as the player offers it: the next aired one in its season, else
   * the first aired one of the next regular season (specials are never next).
   */
  private async nextEpisode(current: EpisodeRef): Promise<EpisodeRef | null> {
    const now = this.now();
    const after = (
      episodes: ReadonlyArray<{ episodeNumber: number; airDate: string | null }> | undefined,
      episodeNumber: number
    ) =>
      (episodes ?? [])
        .filter(
          episode => episode.episodeNumber > episodeNumber && !isUpcoming(episode.airDate, now)
        )
        .sort((left, right) => left.episodeNumber - right.episodeNumber)[0];
    const season = await this.deps.media.getSeason(current.showMediaId, current.seasonNumber);
    if (!season) return null;
    const inSeason = after(season.episodes, current.episodeNumber);
    if (inSeason) return { ...current, episodeNumber: inSeason.episodeNumber };
    const show = await this.deps.media.getTVShowByMediaId(current.showMediaId);
    const nextSeasonNumber = (show?.detail.seasons ?? [])
      .filter(item => item.seasonNumber > current.seasonNumber && item.seasonNumber > 0)
      .sort((left, right) => left.seasonNumber - right.seasonNumber)[0]?.seasonNumber;
    if (nextSeasonNumber === undefined) return null;
    const nextSeason = await this.deps.media.getSeason(current.showMediaId, nextSeasonNumber);
    const first = after(nextSeason?.episodes, 0);
    return first
      ? { ...current, seasonNumber: nextSeasonNumber, episodeNumber: first.episodeNumber }
      : null;
  }
}
