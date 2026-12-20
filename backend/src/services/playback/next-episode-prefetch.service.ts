import { logger } from '@logger';

import type { PlayableRef } from '@mytypes/playable.types';
import {
  type SourceJourneyHandle,
  type SourceJourneyRecorder,
  withJourney,
} from '@services/diagnostics/source-journey.recorder';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import type {
  PlayablePreparationService,
  PlaybackPreferences,
} from '@services/preload/playable-preparation.service';
import type { SourceSubtitlesService } from '@services/subtitles/source-subtitles.service';
import { probedLanguages } from '@utils/stream-language.util';

import {
  type AudioHuntBudget,
  type AudioHuntService,
  audioVerdict,
  betterFallback,
  HEAD_BYTES,
  type HuntResult,
  SOURCE_TIMEOUT_MS,
} from './audio-hunt.service';
import type {
  AudioPlaybackPreferences,
  AudioPlaybackService,
  ProbeResult,
} from './audio-playback.service';
import type { AudioSourcesService } from './audio-sources.service';
import type { PlaybackTarget } from './playback-target';
import type { TvRemuxService } from './tv-remux.service';

/**
 * Looking for the next episode in the viewer's language: up to three sources at a time, until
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

/** What the viewer's stream plays with: its ranking and what the client decodes. */
export type PrefetchPreferences = AudioPlaybackPreferences & PlaybackPreferences;

/** The next episode to download for a viewer, with what their current stream plays with. */
export interface NextEpisodePrefetchRequest {
  userId: string;
  /** The client session watching, told over the realtime socket. */
  sessionId?: string;
  playable: Extract<PlayableRef, { kind: 'episode' }>;
  preferences: PrefetchPreferences;
  /** The source the viewer's prepared session of the episode was given: tried first. */
  preparedSourceId?: number;
  /** The TV plays the episode's remux once built (AVPlay). */
  remux: boolean;
}

export interface NextEpisodePrefetchDependencies {
  sessions: {
    /**
     * The source the episode is downloading on, so its session opens on it; `settledFor`, the
     * preferences it was found to play with as it is (or with nothing better to switch to).
     */
    notePrefetched(
      userId: string,
      playableKey: string,
      sourceId: number,
      audioLanguage?: string,
      settledFor?: PrefetchPreferences
    ): void;
    /**
     * The source a session would play instead of converting `target`; null when it stays,
     * `incomplete` when the search could not finish (looked for again later).
     */
    conversionFreeAhead?(
      playable: PlayableRef,
      target: PlaybackTarget,
      preferences: PrefetchPreferences
    ): Promise<{ incomplete: true } | { sourceId: number } | null>;
  };
  preparation: Pick<PlayablePreparationService, 'prepare'>;
  downloads: Pick<MediaLoadClientService, 'predownload' | 'releaseClaims'>;
  audioHunt?: Pick<AudioHuntService, 'huntWithStatus'>;
  /**
   * Asks the providers for the episode's releases in a language, as the Audio menu does: used
   * when none of the sources already known has it.
   */
  languageSearch?: Pick<AudioSourcesService, 'search'>;
  audio?: Partial<Pick<AudioPlaybackService, 'knownProbe'>> &
    Pick<AudioPlaybackService, 'probeFile'>;
  subtitles?: Pick<SourceSubtitlesService, 'discover'>;
  remux?: Pick<TvRemuxService, 'requestAhead'>;
  /** How long a finished prefetch keeps answering for its episode: a streaming key's lifetime. */
  ttlMs: number;
  /** Records each prefetch as a `next_episode` journey, for the episode's Watch to link to. */
  journeys?: Pick<SourceJourneyRecorder, 'begin'>;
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

/**
 * What looking for a source that plays without conversion came to: `kept` the file (it plays as
 * it is, or nothing does better), `switched` to another, or `incomplete` when looking or switching
 * failed, so the session or a later prefetch looks again.
 */
type ConversionOutcome =
  | { state: 'incomplete' }
  | { state: 'kept' }
  | { state: 'switched'; target: PlaybackTarget };

interface PrefetchJob {
  key: string;
  userId: string;
  sessionId?: string;
  playable: PlayableRef;
  playableKey: string;
  preferences: PrefetchPreferences;
  preparedSourceId?: number;
  /** The TV asked for the episode's remux once downloaded. */
  remux: boolean;
  expiresAt: number;
  slot: DownloadSlot;
  /** The first request for the remux of what this job admitted, when the TV asked for one. */
  remuxAsked?: Promise<void>;
  /** The file this job's own handoff admitted. */
  admitted?: PlaybackTarget;
  /** The journey recording it; a job replacing another for a new language continues it. */
  journey?: SourceJourneyHandle;
  done: Promise<void>;
}

/**
 * Downloads the episode after the one being watched, once `NextEpisodeTrigger` asks for it.
 * Prefer verified audio, ranking fallback files by their probes after a complete search.
 * Asking again for the same episode joins the search or download already under way.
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
   * Start downloading a viewer's next episode. Idempotent: the same viewer's episode in the same
   * language joins the prefetch already started; another language replaces it.
   */
  start(request: NextEpisodePrefetchRequest): void {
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
    const { playable, preferences } = request;
    const playableKey = `e:${playable.showMediaId}:${playable.seasonNumber}:${playable.episodeNumber}`;
    const key = `${request.userId}:${playableKey}`;
    const running = this.jobs.get(key);
    if (running && running.preferences.audioLanguage === preferences.audioLanguage) {
      if (request.remux && !running.remux) {
        running.remux = true;
        // Not yet admitted (or replaced since by another job's): its handoff asks once it is.
        if (running.admitted && running.admitted === running.slot.downloading)
          running.remuxAsked = this.deps.remux?.requestAhead(running.admitted);
      }
      return;
    }
    // The replaced prefetch's download is handed over, released once another source is chosen.
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { claimed: new Set(), handoff: Promise.resolve(), pending: 0, claimedAt: now };
      this.slots.set(key, slot);
    }
    const job: PrefetchJob = {
      key,
      userId: request.userId,
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      playable,
      playableKey,
      preferences,
      ...(request.preparedSourceId !== undefined
        ? { preparedSourceId: request.preparedSourceId }
        : {}),
      remux: request.remux,
      expiresAt: now + this.deps.ttlMs,
      slot,
      done: Promise.resolve(),
    };
    const journey = this.deps.journeys?.begin('next_episode', playable, request.userId);
    if (journey) job.journey = journey;
    journey?.event('lookup', {
      status: 'next_episode',
      reason: running ? 'language_changed' : 'trigger',
      data: {
        audioLanguage: preferences.audioLanguage ?? null,
        allowHevc: preferences.allowHevc ?? null,
        remux: request.remux,
        preparedSourceId: request.preparedSourceId ?? null,
      },
    });
    this.jobs.set(key, job);
    job.done = withJourney(journey, () => this.run(job)).catch(error => {
      // A failed prefetch does not answer for the episode: asking again retries it.
      if (this.jobs.get(key) === job) {
        this.jobs.delete(key);
        job.journey?.finish('failed', prefetchFailure(error));
      }
      logger.warn('NextEpisodePrefetch', `Prefetching ${playableKey} failed`, error);
    });
  }

  /**
   * End the journey of a job that stopped before its outcome: let go (expired), replaced by one
   * for another language (which continues the journey), or dropped to be asked for again.
   */
  private stopped(job: PrefetchJob): void {
    const journey = job.journey;
    if (!journey) return;
    const replacing = this.jobs.get(job.key);
    if (replacing && replacing !== job) {
      if (replacing.journey?.id !== journey.id) journey.finish('abandoned', 'replaced');
    } else if (Date.now() >= job.expiresAt) journey.finish('abandoned', 'expired');
    else if (!replacing) journey.finish('failed', 'unsettled');
  }

  private current(job: PrefetchJob): boolean {
    return this.jobs.get(job.key) === job && Date.now() < job.expiresAt;
  }

  private async run(job: PrefetchJob): Promise<void> {
    const language = job.preferences.audioLanguage;
    const selection = language ? await this.findLanguage(job, language) : undefined;
    if (!this.current(job)) return this.stopped(job);
    if (selection)
      job.journey?.event('selection', {
        status: 'language',
        reason: !selection.target
          ? 'no_language_match'
          : selection.matched
            ? 'language_confirmed'
            : 'language_fallback',
        sourceId: selection.target?.source.id ?? null,
        data: { audioLanguage: language },
      });
    let target = selection
      ? selection.target
      : await this.firstPlayable(job, [], job.preparedSourceId);
    if (!this.current(job)) return this.stopped(job);
    if (!target) {
      this.emit(job, { state: 'exhausted' });
      job.journey?.finish('failed', 'exhausted');
      if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
      return;
    }
    if (!(await this.download(job, target))) return this.stopped(job);
    // Everything the session started on it would wait for is done now, while it downloads:
    // probed while peers are around (ffprobe reads the container index, often at the end of the
    // file), its subtitles listed, and the choice between converting it and another source made.
    const known = await this.prepareFile(job, target);
    if (!this.current(job)) return this.stopped(job);
    const conversion =
      known && selection?.matched !== false ? await this.avoidConversion(job, target) : null;
    if (!this.current(job)) return this.stopped(job);
    job.journey?.event('delivery', {
      status: 'prefetch',
      reason: conversion?.state ?? (known ? 'language_fallback' : 'not_probed'),
      sourceId: target.source.id,
      data: {
        probed: known !== null,
        ...(conversion?.state === 'switched' ? { switchedTo: conversion.target.source.id } : {}),
      },
    });
    if (conversion?.state === 'switched') {
      target = conversion.target;
      await this.prepareFile(job, target);
      if (!this.current(job)) return this.stopped(job);
    }
    // Only a file kept as it is was settled: a stand-in's own delivery is checked by the session
    // that plays it (it may not play as it is either), and an incomplete search is made again.
    if (conversion?.state === 'kept')
      this.deps.sessions.notePrefetched(
        job.userId,
        job.playableKey,
        target.source.id,
        job.preferences.audioLanguage,
        job.preferences
      );
    this.emit(job, {
      state: 'ready',
      sourceId: target.source.id,
      ...(selection ? { hasAudioLanguage: selection.matched } : {}),
    });
    job.journey?.finish(
      'ready',
      selection?.matched === false
        ? 'language_fallback'
        : conversion?.state === 'kept'
          ? 'settled'
          : 'downloading',
      target.source.id
    );
    // Not kept either: asking again for the episode finishes the search (the download stays).
    if (conversion?.state === 'incomplete' && this.jobs.get(job.key) === job)
      this.jobs.delete(job.key);
  }

  private async findLanguage(job: PrefetchJob, language: string) {
    /**
     * Whether a complete later hunt answers for what an earlier one could not check: it ran out of
     * candidates, or judged every source the earlier one could not (which must be known).
     */
    const covers = (later: HuntResult, earlier: HuntResult) =>
      later.covered === true ||
      (!!earlier.unsettled?.length &&
        earlier.unsettled.every(id => later.settled?.includes(id) ?? false));
    const hunt = this.deps.audioHunt;
    if (!hunt) throw new Error('Audio inspection unavailable');
    const inspect = () =>
      hunt.huntWithStatus({
        key: `next:${job.key}:${language}:${job.preferences.allowHevc ? 'hevc' : 'avc'}`,
        playable: job.playable,
        preferences: { ...job.preferences, audioLanguage: language },
        preparedSourceId: job.preparedSourceId,
        discardRejected: true,
        budget: NEXT_EPISODE_HUNT,
        wanted: () => this.current(job),
      });
    const first = await inspect();
    if (first.target || !this.current(job)) return { target: first.target, matched: true };
    let fallback = first.fallback;
    let incomplete = first.incomplete;
    if (this.deps.languageSearch) {
      await this.deps.languageSearch.search(job.playable, language);
      if (!this.current(job)) return { target: null, matched: false };
      const second = await inspect();
      if (second.target) return { target: second.target, matched: true };
      fallback = betterFallback(fallback, second.fallback);
      incomplete = second.incomplete || (incomplete && !covers(second, first));
    }
    // A failed inspection is retried by the next trigger. Only an exhausted search falls back.
    if (incomplete && this.current(job)) this.jobs.delete(job.key);
    if (fallback && this.current(job))
      logger.info(
        'NextEpisodePrefetch',
        `${job.playableKey}: fallback ${fallback.target.source.id}, audio preference index ${fallback.audioRank}, matching subtitles ${fallback.subtitles}, delivery ${fallback.delivery}`
      );
    return { target: fallback?.target ?? null, matched: false };
  }

  /**
   * Look for the source the viewer's session would play instead of converting `target`, and
   * download it instead; see `ConversionOutcome`.
   */
  private async avoidConversion(
    job: PrefetchJob,
    target: PlaybackTarget
  ): Promise<ConversionOutcome> {
    try {
      // A TV version being built keeps the file: it is recorded once asked for.
      await job.remuxAsked;
      const standIn = await this.deps.sessions.conversionFreeAhead?.(
        job.playable,
        target,
        job.preferences
      );
      if (!standIn) return { state: 'kept' };
      // Not settled: the download stays, and the session (or a later prefetch) looks again.
      if ('incomplete' in standIn) return { state: 'incomplete' };
      if (!this.current(job)) return { state: 'incomplete' };
      const switched = await this.switchTo(job, standIn.sourceId);
      if (!switched) {
        logger.info(
          'NextEpisodePrefetch',
          `${job.playableKey}: source ${standIn.sourceId} plays without conversion but could not be downloaded; keeping ${target.source.id} for now`
        );
        return { state: 'incomplete' };
      }
      logger.info(
        'NextEpisodePrefetch',
        `${job.playableKey}: source ${target.source.id} needs conversion; downloading ${standIn.sourceId} instead`
      );
      return { state: 'switched', target: switched };
    } catch (error) {
      logger.warn(
        'NextEpisodePrefetch',
        `${job.playableKey}: looking for a source that plays as it is failed; keeping ${target.source.id} for now`,
        error
      );
      return { state: 'incomplete' };
    }
  }

  /** Download `sourceId` instead of the file under way; null when it cannot be (that one stays). */
  private async switchTo(job: PrefetchJob, sourceId: number): Promise<PlaybackTarget | null> {
    const prepared = await this.deps.preparation.prepare(job.playable, {
      through: 'warm',
      resolveOnly: true,
      sourceId,
      preferences: job.preferences,
      workClass: 'background',
    });
    if (!this.current(job) || prepared.target?.source.id !== sourceId) return null;
    const language = job.preferences.audioLanguage;
    if (language) {
      const probe = await this.standInProbe(job, prepared.target);
      if (
        !probe ||
        !this.current(job) ||
        audioVerdict(probedLanguages(probe).audio, language) !== 'has'
      )
        return null;
    }
    return (await this.download(job, prepared.target)) ? prepared.target : null;
  }

  /**
   * A stand-in's streams, before it replaces the download: a known probe as it is, else probed
   * under a short claim on the file's head (its data needs storage to be read), released once
   * done, failed or abandoned. Null when they could not be read now, or the job was replaced.
   */
  private async standInProbe(
    job: PrefetchJob,
    target: PlaybackTarget
  ): Promise<ProbeResult | null> {
    const audio = this.deps.audio;
    if (!audio) return null;
    const known = await audio.knownProbe?.(target).catch(() => null);
    if (known) return known;
    if (!this.current(job)) return null;
    const ownerKey = `next-probe:${job.userId}:${job.playableKey}`;
    const admission = this.deps.downloads.predownload(target, {
      kind: 'warmup',
      ownerKey,
      rangeStart: 0,
      rangeEnd: HEAD_BYTES,
      // Bounded: a claim this release misses (media-load unreachable) lapses on its own
      ttlMs: 2 * SOURCE_TIMEOUT_MS,
    });
    try {
      if (!(await admission) || !this.current(job)) return null;
      return await audio.probeFile(target, AbortSignal.timeout(SOURCE_TIMEOUT_MS));
    } catch (error) {
      logger.debug(
        'NextEpisodePrefetch',
        `${job.playableKey}: probing stand-in ${target.source.id} failed`,
        error
      );
      return null;
    } finally {
      // After its admission settles, so the release can't race the claim it undoes
      void admission
        .catch(() => undefined)
        .then(() => this.deps.downloads.releaseClaims(target.source.id, ownerKey, 'warmup'))
        .catch(error =>
          logger.debug(
            'NextEpisodePrefetch',
            `${job.playableKey}: releasing the probe claim on ${target.source.id} failed`,
            error
          )
        );
    }
  }

  /** Probe the file and list its subtitles; its streams, null when they could not be read now. */
  private async prepareFile(job: PrefetchJob, target: PlaybackTarget): Promise<ProbeResult | null> {
    const [probe] = await Promise.all([
      this.probe(job, target),
      this.deps.subtitles?.discover(target, true).catch(error => {
        logger.debug(
          'NextEpisodePrefetch',
          `${job.playableKey}: listing subtitles of ${target.source.id} failed`,
          error
        );
      }),
    ]);
    return probe;
  }

  /** The file's streams, probed unless known; null when they could not be read now. */
  private async probe(job: PrefetchJob, target: PlaybackTarget): Promise<ProbeResult | null> {
    if (!this.deps.audio) return null;
    try {
      return await this.deps.audio.probeFile(target);
    } catch (error) {
      logger.debug(
        'NextEpisodePrefetch',
        `${job.playableKey}: probing ${target.source.id} failed`,
        error
      );
      return null;
    }
  }

  /**
   * The best source that plays, after `avoid`; null once every source was ruled out. Throws when
   * none played but one could not be checked now, so asking again checks it again.
   */
  private async firstPlayable(
    job: PrefetchJob,
    avoid: number[],
    sourceId?: number
  ): Promise<PlaybackTarget | null> {
    let unresolved = false;
    while (this.current(job)) {
      const prepared = await this.deps.preparation.prepare(job.playable, {
        through: 'warm',
        resolveOnly: true,
        avoidSourceIds: avoid,
        // Only the first round: once ruled out, it is avoided.
        ...(sourceId !== undefined && !avoid.length ? { sourceId } : {}),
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
      job.journey?.activated(target.source.id);
      job.journey?.event('activation', {
        status: 'prefetch',
        reason: 'admitted',
        sourceId: target.source.id,
      });
      // The episode's session opens on what is downloading, whichever job admitted it.
      this.deps.sessions.notePrefetched(
        job.userId,
        job.playableKey,
        target.source.id,
        job.preferences.audioLanguage
      );
      for (const sourceId of [...slot.claimed])
        if (sourceId !== target.source.id) await release(sourceId);
      if (!this.current(job)) return false;
      if (job.remux) job.remuxAsked = this.deps.remux?.requestAhead(target);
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

/** The reason code of a prefetch that threw. */
function prefetchFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/no room/i.test(message)) return 'insufficient_storage';
  if (/could not be checked/i.test(message)) return 'file_unresolved';
  if (/fenced/i.test(message)) return 'network_fenced';
  if (/audio inspection unavailable/i.test(message)) return 'no_audio_inspection';
  return 'error';
}
