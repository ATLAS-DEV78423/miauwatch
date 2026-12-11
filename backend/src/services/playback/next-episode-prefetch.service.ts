import { logger } from '@logger';
import type { SourceTransport } from '@miauwatch/service-contracts';

import type { ContentSource } from '@entities/content-source.entity';
import type { PlaybackGrant } from '@entities/playback-grant.entity';
import type { PlaybackMode } from '@entities/user.entity';
import { playableFromKey, type PlayableRef } from '@mytypes/playable.types';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import type {
  PlayablePreparationService,
  PlaybackPreferences,
} from '@services/preload/playable-preparation.service';
import type { SourceService } from '@services/source/source.service';
import { probedLanguages } from '@utils/stream-language.util';

import { type AudioHuntBudget, type AudioHuntService, audioVerdict } from './audio-hunt.service';
import type { AudioPlaybackService } from './audio-playback.service';
import type { PlaybackTarget } from './playback-target';
import type { TvRemuxService } from './tv-remux.service';

/**
 * Looking for the next episode in the viewer's language: every source, one after another, until
 * one is confirmed to have it. The hour bounds a search nobody is waiting on any more.
 */
export const NEXT_EPISODE_HUNT: AudioHuntBudget = {
  concurrency: 3,
  maxSources: Number.POSITIVE_INFINITY,
  timeoutMs: 60 * 60_000,
};

/**
 * How long media-load keeps a prefetch claim (the claim says so itself). A slot with no job
 * left is forgotten once its claims have expired.
 */
export const PREFETCH_CLAIM_TTL_MS = 24 * 60 * 60_000;

/** What the viewer's player hears once the next episode's download has its source. */
export interface NextEpisodePrefetchEvent {
  userId: string;
  sessionId?: string;
  playable: PlayableRef;
  /** `ready`: downloading on `sourceId`. `exhausted`: no source of the episode plays. */
  state: 'exhausted' | 'ready';
  sourceId?: number;
  /** The language asked for, and whether the source's file is confirmed to have it. */
  audioLanguage?: string;
  hasAudioLanguage?: boolean;
}

/** The prepared session a prefetch was asked for: who prepared it, and how. */
export interface PreparedNextEpisode {
  userId: string;
  sessionId?: string;
  playable: PlayableRef;
  preferences: PlaybackPreferences;
  /** The viewer's playback mode, retained on the prepared session. */
  playbackMode?: PlaybackMode;
}

/**
 * The predicate keeping a hunt to the effective transport: http takes http sources, torrent
 * takes the rest. No effective transport (no ceiling and the prepared session is gone) scopes
 * nothing. Built from the effective transport, not the raw mode, so a ceiling-conflicting
 * mode cannot intersect the hunt to nothing. Mirrors `modeAcceptSource` in
 * playback-session.service.ts.
 */
function modeAcceptSource(
  transport?: SourceTransport
): ((source: ContentSource) => boolean) | undefined {
  if (!transport) return undefined;
  return source => (source.transport ?? 'torrent') === transport;
}

export interface NextEpisodePrefetchDependencies {
  sessions: {
    /** The prepared (deferred) session a streaming key belongs to, while it lives. */
    preparedSession(streamingKey: string): PreparedNextEpisode | null;
    /** The source the episode is downloading on, so its session opens on it. */
    notePrefetched(userId: string, playableKey: string, sourceId: number): void;
  };
  /** The grant's own file; null when its source cannot play (a fake, or the episode isn't in it). */
  resolveGrant(grant: PlaybackGrant): Promise<PlaybackTarget | null>;
  preparation: Pick<PlayablePreparationService, 'prepare'>;
  downloads: Pick<MediaLoadClientService, 'predownload' | 'releaseClaims'>;
  audioHunt?: Pick<AudioHuntService, 'hunt'>;
  audio?: Pick<AudioPlaybackService, 'knownProbe'>;
  remux?: Pick<TvRemuxService, 'requestWhenDownloaded'>;
  /** The transport a viewer's mode effectively gets (admin ceiling applied), for hunt scoping. */
  sources?: Pick<SourceService, 'effectiveTransport'>;
  /** How long a finished prefetch keeps answering for its episode: a streaming key's lifetime. */
  ttlMs: number;
}

/**
 * The episode's download, shared by every prefetch job of it in turn: a job replacing another
 * takes its handoffs in order, so a release never races the admission it undoes.
 */
interface DownloadSlot {
  /** The file admitted for download. */
  downloading?: PlaybackTarget;
  /**
   * Sources the episode's prefetch claimed or tried to (a failed admission may have claimed
   * part), until their release is confirmed.
   */
  claimed: Set<number>;
  /** The last handoff (release, then admission); the next one waits for it. */
  handoff: Promise<void>;
  /** Handoffs queued or running. */
  pending: number;
  /**
   * When the last claim was answered: media-load set its expiry before answering, so they all
   * expire by `PREFETCH_CLAIM_TTL_MS` after this.
   */
  claimedAt: number;
}

interface PrefetchJob {
  key: string;
  userId: string;
  sessionId?: string;
  playable: PlayableRef;
  playableKey: string;
  preferences: PlaybackPreferences;
  /** The viewer's playback mode from the prepared session; absent when that session is gone. */
  playbackMode?: PlaybackMode;
  /** The TV asked for the episode's remux once downloaded. */
  remux: boolean;
  expiresAt: number;
  slot: DownloadSlot;
  /** The file this job's own handoff admitted. */
  admitted?: PlaybackTarget;
  done: Promise<void>;
}

/**
 * Downloads the episode after the one being watched, from the moment the player asks for it.
 * The server owns the choice of source: when the prepared one cannot play, or lacks the viewer's
 * audio language, it keeps looking until it finds one that does or runs out of sources, and
 * tells the player over the realtime socket. Asking again for the same episode joins the
 * download already under way.
 */
export class NextEpisodePrefetchService {
  private readonly jobs = new Map<string, PrefetchJob>();
  /**
   * Outlives its jobs (failed or expired) while it holds claims or a handoff, so the next job
   * still releases what was downloaded.
   */
  private readonly slots = new Map<string, DownloadSlot>();
  private readonly listeners = new Set<(event: NextEpisodePrefetchEvent) => void>();

  constructor(private readonly deps: NextEpisodePrefetchDependencies) {}

  onChange(listener: (event: NextEpisodePrefetchEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Start downloading the episode a prepared session's grant is for. Idempotent: the same
   * viewer's episode in the same language joins the prefetch already started; another language
   * replaces it.
   */
  start(grant: PlaybackGrant, streamingKey: string, options: { remux?: boolean } = {}): void {
    const now = Date.now();
    for (const [key, job] of this.jobs) if (job.expiresAt <= now) this.jobs.delete(key);
    // Retired only while idle (no job, no handoff queued), so no handoff can claim meanwhile.
    for (const [key, slot] of this.slots)
      if (
        !this.jobs.has(key) &&
        !slot.pending &&
        (!slot.claimed.size || now - slot.claimedAt >= PREFETCH_CLAIM_TTL_MS)
      )
        this.slots.delete(key);
    const prepared = this.deps.sessions.preparedSession(streamingKey);
    const preferences: PlaybackPreferences = prepared?.preferences ?? {
      // The prepared session is gone (a restart): what any client plays, in no particular language.
      quality: 'auto',
      allowHevc: false,
    };
    const key = `${grant.userId}:${grant.playableKey}`;
    const running = this.jobs.get(key);
    // A prepared session gone since (a source judged fake fails it over) says nothing about the
    // language: the prefetch under way stands. Another mode replaces it, as another language does.
    if (
      running &&
      (!prepared ||
        (running.preferences.audioLanguage === preferences.audioLanguage &&
          prepared.playbackMode === running.playbackMode))
    ) {
      if (options.remux && !running.remux) {
        running.remux = true;
        // Not yet admitted (or replaced since by another job's): its handoff asks once it is.
        if (running.admitted && running.admitted === running.slot.downloading)
          this.deps.remux?.requestWhenDownloaded(running.admitted);
      }
      return;
    }
    const playable = prepared?.playable ?? playableFromKey(grant.playableKey);
    if (playable?.kind !== 'episode') return;
    // The replaced prefetch's download is handed over, released once another source is chosen.
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { claimed: new Set(), handoff: Promise.resolve(), pending: 0, claimedAt: now };
      this.slots.set(key, slot);
    }
    const job: PrefetchJob = {
      key,
      userId: grant.userId,
      ...(prepared?.sessionId ? { sessionId: prepared.sessionId } : {}),
      playable,
      playableKey: grant.playableKey,
      preferences,
      ...(prepared?.playbackMode ? { playbackMode: prepared.playbackMode } : {}),
      remux: options.remux === true,
      expiresAt: now + this.deps.ttlMs,
      slot,
      done: Promise.resolve(),
    };
    this.jobs.set(key, job);
    job.done = this.run(job, grant).catch(error => {
      // A failed prefetch does not answer for the episode: asking again retries it.
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      logger.warn('NextEpisodePrefetch', `Prefetching ${grant.playableKey} failed`, error);
    });
  }

  /**
   * The transport a viewer's mode effectively gets, ceiling included. Unwired (tests), the
   * raw mode mapping stands, as before the ceiling existed.
   */
  private effectiveTransport(playbackMode?: PlaybackMode): SourceTransport | undefined {
    if (this.deps.sources) return this.deps.sources.effectiveTransport(playbackMode);
    return playbackMode === 'streaming'
      ? 'http'
      : playbackMode === 'torrent'
        ? 'torrent'
        : undefined;
  }

  private current(job: PrefetchJob): boolean {
    return this.jobs.get(job.key) === job && Date.now() < job.expiresAt;
  }

  private async run(job: PrefetchJob, grant: PlaybackGrant): Promise<void> {
    const language = job.preferences.audioLanguage;
    // The prepared source only had its file list checked now; download it while it plays. Null
    // rules it out; an error (it could not be checked now) fails the job, so asking again retries.
    let target = await this.deps.resolveGrant(grant);
    if (!target) target = await this.firstPlayable(job, [grant.sourceId]);
    if (!this.current(job)) return;
    if (!target) {
      this.emit(job, { state: 'exhausted' });
      // Not kept: a search still running may find a source, checked when asked again.
      if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
      return;
    }
    if (!(await this.download(job, target))) return;
    if (!language) {
      this.emit(job, { state: 'ready', sourceId: target.source.id });
      return;
    }
    // The file's own probe decides: a season pack's languages merge every episode's.
    const known = await this.deps.audio?.knownProbe(target).catch(() => null);
    if (!this.current(job)) return;
    if (known && audioVerdict(probedLanguages(known).audio, language) === 'has') {
      this.emit(job, { state: 'ready', sourceId: target.source.id, hasAudioLanguage: true });
      return;
    }
    // The download under way stays whatever the search for the language comes to: a search,
    // check or admission that fails keeps it, reported without the language confirmed.
    let found: { id: number } | null = null;
    try {
      const acceptSource = modeAcceptSource(this.effectiveTransport(job.playbackMode));
      found = this.deps.audioHunt
        ? await this.deps.audioHunt.hunt({
            key: `next:${job.key}:${language}:${job.preferences.allowHevc ? 'hevc' : 'avc'}${job.playbackMode ? `:${job.playbackMode}` : ''}`,
            playable: job.playable,
            preferences: { ...job.preferences, audioLanguage: language },
            ...(acceptSource ? { acceptSource } : {}),
            budget: NEXT_EPISODE_HUNT,
            wanted: () => this.current(job),
          })
        : null;
      if (!this.current(job)) return;
      if (found && found.id !== target.source.id) {
        const prepared = await this.deps.preparation.prepare(job.playable, {
          through: 'warm',
          resolveOnly: true,
          sourceId: found.id,
          ...(job.playbackMode ? { playbackMode: job.playbackMode } : {}),
          preferences: job.preferences,
          workClass: 'background',
        });
        if (!this.current(job)) return;
        if (prepared.target?.source.id === found.id) {
          logger.info(
            'NextEpisodePrefetch',
            `${job.playableKey}: source ${found.id} has ${language} audio; downloading it instead of ${target.source.id}`
          );
          if (!(await this.download(job, prepared.target))) return;
          target = prepared.target;
        }
      }
    } catch (error) {
      logger.warn(
        'NextEpisodePrefetch',
        `${job.playableKey}: looking for ${language} audio failed; keeping ${target.source.id}`,
        error
      );
      if (!this.current(job)) return;
    }
    this.emit(job, {
      state: 'ready',
      sourceId: target.source.id,
      hasAudioLanguage: found?.id === target.source.id,
    });
  }

  /**
   * The best source that plays, after `avoid`; null once every source was ruled out. Throws when
   * none played but one could not be checked now, so asking again checks it again.
   */
  private async firstPlayable(job: PrefetchJob, avoid: number[]): Promise<PlaybackTarget | null> {
    let unresolved = false;
    while (this.current(job)) {
      const prepared = await this.deps.preparation.prepare(job.playable, {
        through: 'warm',
        resolveOnly: true,
        avoidSourceIds: avoid,
        ...(job.playbackMode ? { playbackMode: job.playbackMode } : {}),
        preferences: job.preferences,
        workClass: 'background',
      });
      if (prepared.target) return prepared.target;
      // Storage may be freed: a later request checks again instead of hearing nothing plays.
      if (prepared.noRoom) throw new Error('No room to store a playable source');
      // Each round rules one more source out, so the search ends.
      if (!prepared.source || prepared.exhausted || avoid.includes(prepared.source.id)) break;
      unresolved ||= prepared.unresolved === true;
      logger.info(
        'NextEpisodePrefetch',
        `${job.playableKey}: source ${prepared.source.id} ${prepared.unresolved ? 'could not be checked' : 'cannot play'}; trying the next one`
      );
      avoid.push(prepared.source.id);
    }
    if (unresolved && this.current(job))
      throw new Error('No source plays, but some could not be checked');
    return null;
  }

  /**
   * Download `target` for the episode, then release the sources claimed before it: they stay
   * until it is admitted, so a failed switch keeps what was downloading. False once the job was
   * replaced; throws when the download cannot start.
   */
  private download(job: PrefetchJob, target: PlaybackTarget): Promise<boolean> {
    const ownerKey = `next:${job.userId}:${job.playableKey}`;
    const { slot } = job;
    const release = async (sourceId: number) => {
      try {
        await this.deps.downloads.releaseClaims(sourceId, ownerKey, 'prefetch');
        slot.claimed.delete(sourceId);
      } catch (error) {
        // Kept in `claimed`: the next handoff tries the release again.
        logger.debug('NextEpisodePrefetch', `Releasing source ${sourceId}`, error);
      }
    };
    slot.pending++;
    const handoff = slot.handoff.then(async () => {
      if (!this.current(job)) return false;
      slot.claimed.add(target.source.id);
      let started: boolean;
      try {
        started = await this.deps.downloads.predownload(target, {
          kind: 'prefetch',
          ownerKey,
          ttlMs: PREFETCH_CLAIM_TTL_MS,
        });
      } catch (error) {
        slot.claimedAt = Date.now();
        // A failed admission may have claimed part of the file: undo it.
        if (slot.downloading?.source.id !== target.source.id) await release(target.source.id);
        throw error;
      }
      slot.claimedAt = Date.now();
      if (!started) {
        // Claimed while the network is fenced off: nothing downloads it. The file before stays.
        if (slot.downloading?.source.id !== target.source.id) await release(target.source.id);
        throw new Error(`Source ${target.source.id} cannot download while the network is fenced`);
      }
      slot.downloading = target;
      job.admitted = target;
      // The episode's session opens on what is downloading, whichever job admitted it.
      this.deps.sessions.notePrefetched(job.userId, job.playableKey, target.source.id);
      for (const sourceId of [...slot.claimed])
        if (sourceId !== target.source.id) await release(sourceId);
      if (!this.current(job)) return false;
      if (job.remux) this.deps.remux?.requestWhenDownloaded(target);
      return true;
    });
    slot.handoff = handoff.then(
      () => undefined,
      () => undefined
    );
    void slot.handoff.then(() => slot.pending--);
    return handoff;
  }

  private emit(
    job: PrefetchJob,
    outcome: Pick<NextEpisodePrefetchEvent, 'hasAudioLanguage' | 'sourceId' | 'state'>
  ): void {
    const language = job.preferences.audioLanguage;
    const event: NextEpisodePrefetchEvent = {
      userId: job.userId,
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
      playable: job.playable,
      ...outcome,
      ...(language ? { audioLanguage: language } : {}),
    };
    logger.info(
      'NextEpisodePrefetch',
      outcome.state === 'exhausted'
        ? `${job.playableKey}: no source plays`
        : `${job.playableKey}: downloading source ${outcome.sourceId}${language ? ` (${language} ${outcome.hasAudioLanguage ? 'confirmed' : 'not confirmed'})` : ''}`
    );
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        logger.warn('NextEpisodePrefetch', 'Listener failed', error);
      }
    }
  }
}
