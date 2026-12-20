import { logger } from '@logger';

import type { ContentSource } from '@entities/content-source.entity';
import type { PlayableRef } from '@mytypes/playable.types';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import type {
  PlayablePreparationService,
  PlaybackPreferences,
} from '@services/preload/playable-preparation.service';
import { probedLanguages, streamLanguageCode } from '@utils/stream-language.util';

import {
  AudioConversionRequiredError,
  type AudioPlaybackService,
  deliveryFromProbe,
  playsLanguage,
  type ProbeResult,
} from './audio-playback.service';
import type { PlaybackTarget } from './playback-target';
import { PROBE_SIZE_BYTES } from './source-input';

/** What a source's inspected files say about a language. */
export type AudioVerdict = 'has' | 'lacks' | 'unknown';

/**
 * Whether inspected files (their probed audio languages) have audio in `language`: `unknown` before
 * they are inspected, or when an untagged track (`und`) may hold it.
 */
export function audioVerdict(
  probed: readonly string[] | null | undefined,
  language: string
): AudioVerdict {
  const wanted = streamLanguageCode(language);
  if (probed?.includes(wanted)) return 'has';
  if (probed?.length && !probed.includes('und')) return 'lacks';
  return 'unknown';
}

export interface AudioHuntBudget {
  /** Sources inspected at once. */
  concurrency: number;
  /** Sources inspected in all. */
  maxSources: number;
  /** How long the hunt may run. */
  timeoutMs: number;
}

/** Hunting for the episode after this one: in the background, with the whole episode to finish. */
export const PRELOAD_HUNT: AudioHuntBudget = {
  concurrency: 3,
  maxSources: 10,
  timeoutMs: 3 * 60_000,
};

/** Hunting while the viewer watches another source: fewer at once, so their stream keeps its peers. */
export const PLAYING_HUNT: AudioHuntBudget = {
  concurrency: 2,
  maxSources: 8,
  timeoutMs: 5 * 60_000,
};

/** How long one source may take to be reached and inspected. */
export const SOURCE_TIMEOUT_MS = 60_000;

/** The head of the file a source is claimed for while inspected: its container header. */
export const HEAD_BYTES = 4 * PROBE_SIZE_BYTES;

export interface AudioHuntRequest {
  /** The hunt's identity (playable and language): concurrent requests for it share one hunt. */
  key: string;
  playable: PlayableRef;
  /** Its `audioLanguage` is the language hunted. */
  preferences: PlaybackPreferences & { audioLanguage: string };
  /** Sources not to inspect (the one already playing). */
  exclude?: readonly number[];
  /** Only sources this accepts may be hunted (the server's allowed transports, when set). */
  acceptSource?: (source: ContentSource) => boolean;
  /** A prepared episode gets the first probe. */
  preparedSourceId?: number;
  /** Remove storage created solely to inspect losing candidates. */
  discardRejected?: boolean;
  budget: AudioHuntBudget;
  /**
   * Checked before each source: false when this request's viewer left. A shared hunt stops once
   * no request that joined it still wants it.
   */
  wanted?: () => boolean;
}

interface AudioFallback {
  target: PlaybackTarget;
  audioRank: number;
  subtitles: boolean;
  delivery: 'convert' | 'direct' | 'unknown';
}

/** Keep the earlier candidate on ties, including across provider searches. */
export function betterFallback(current?: AudioFallback, candidate?: AudioFallback) {
  if (!candidate) return current;
  if (!current) return candidate;
  if ((current.delivery === 'unknown') !== (candidate.delivery === 'unknown'))
    return current.delivery === 'unknown' ? candidate : current;
  if (candidate.audioRank !== current.audioRank)
    return candidate.audioRank < current.audioRank ? candidate : current;
  if (candidate.subtitles !== current.subtitles) return candidate.subtitles ? candidate : current;
  return candidate.delivery === 'direct' && current.delivery !== 'direct' ? candidate : current;
}

/**
 * A file as a fallback, ranked by its languages and delivery; undefined when it has no audio, or
 * when it cannot play here at all (it needs a conversion `canConvert` rules out). Incomplete
 * stream metadata only leaves its delivery unknown.
 */
function fallbackFor(
  target: PlaybackTarget,
  probe: ProbeResult,
  preferences: PlaybackPreferences,
  languages: ReturnType<typeof probedLanguages>,
  canConvert: boolean
): AudioFallback | undefined {
  if (!languages.audio.length) return;
  const preferred = preferences.audioLanguages ?? [];
  const index = preferred.findIndex(tag => {
    const code = streamLanguageCode(tag);
    return code !== 'und' && languages.audio.includes(code);
  });
  const subtitle = streamLanguageCode(preferences.subtitleLanguage ?? preferences.audioLanguage);
  let delivery: AudioFallback['delivery'] = 'unknown';
  try {
    // `auto` converts when the CPU has room: that may be so by the time it plays
    delivery =
      deliveryFromProbe(probe, preferences, canConvert).mode === 'direct' ? 'direct' : 'convert';
  } catch (error) {
    // Unplayable here (`VIDEO_CONVERSION=never`, a codec nothing decodes): no fallback at all
    if (error instanceof AudioConversionRequiredError) return;
    // Incomplete stream metadata cannot establish decoder compatibility.
  }
  return {
    target,
    audioRank: index < 0 ? preferred.length : index,
    subtitles: subtitle !== 'und' && languages.subtitles.includes(subtitle),
    delivery,
  };
}

export interface HuntResult {
  fallback?: AudioFallback;
  target: PlaybackTarget | null;
  incomplete: boolean;
  /** Sources whose file was judged (it has the language, or not), or ruled out. */
  settled?: number[];
  /**
   * Sources whose file could not be checked (unreachable, unresolved): not judged. Unset when the
   * hunt also stopped short of its candidates (its deadline, peers unreachable, a failed lookup,
   * no room), so more than these went unchecked.
   */
  unsettled?: number[];
  /** Every candidate was taken: the hunt ran out of sources, not out of budget or time. */
  covered?: boolean;
}

export interface AudioHuntDependencies {
  preparation: Pick<PlayablePreparationService, 'prepare'>;
  audio: Partial<Pick<AudioPlaybackService, 'canConvertHevc'>> &
    Pick<AudioPlaybackService, 'knownProbe' | 'probeFile'>;
  mediaLoad: Pick<
    MediaLoadClientService,
    'getStorageState' | 'predownload' | 'releaseClaims' | 'removeStorageWithResult'
  >;
  /** False while sources can't be reached from peers (the VPN is down). */
  canReachPeers?: () => Promise<boolean>;
}

/**
 * Looks through a playable's sources for one whose file has audio in the viewer's language. The
 * likeliest go first (as the session ranks them); each is claimed for its first megabytes, its
 * file is inspected and its languages stored (`audio_lang_probed`), so it is ranked by what it
 * has from then on. Resolves with the first source confirmed to have the language, or null.
 */
export class AudioHuntService {
  private readonly hunts = new Map<
    string,
    { result: Promise<HuntResult>; wanted: Set<() => boolean> }
  >();

  constructor(private readonly deps: AudioHuntDependencies) {}

  async hunt(request: AudioHuntRequest): Promise<ContentSource | null> {
    return (await this.huntWithStatus(request)).target?.source ?? null;
  }

  huntWithStatus(request: AudioHuntRequest): Promise<HuntResult> {
    const wanted = request.wanted ?? (() => true);
    const running = this.hunts.get(request.key);
    if (running) {
      running.wanted.add(wanted);
      return running.result;
    }
    const participants = new Set([wanted]);
    const result = this.run(request, () => [...participants].some(check => check()))
      .catch(error => {
        logger.warn('AudioHunt', `Looking for ${request.key} audio failed`, error);
        return { target: null, incomplete: true };
      })
      .finally(() => this.hunts.delete(request.key));
    this.hunts.set(request.key, { result, wanted: participants });
    return result;
  }

  private async run(
    {
      key,
      playable,
      preferences,
      exclude = [],
      acceptSource,
      budget,
      preparedSourceId,
      discardRejected,
    }: AudioHuntRequest,
    wanted: () => boolean
  ): Promise<HuntResult> {
    let incomplete = false;
    /** Stopped short of its candidates: not only the sources in `unsettled` went unchecked. */
    let stoppedShort = false;
    const language = preferences.audioLanguage;
    const stop = new AbortController();
    const timer = setTimeout(() => {
      incomplete = true;
      stoppedShort = true;
      stop.abort();
    }, budget.timeoutMs);
    timer.unref?.();
    /** Sources taken by a worker, or ruled out. */
    const taken = new Set(exclude);
    // A previous hunt may still be releasing claims as a provider search starts another.
    const ownerKey = discardRejected ? `audio-hunt:${crypto.randomUUID()}` : `audio-hunt:${key}`;
    let inspected = 0;
    let estimateRight = 0;
    let found = null as PlaybackTarget | null;
    const settled = new Set<number>();
    const unsettled = new Set<number>();
    let covered = false;
    const take = (target: PlaybackTarget) => {
      if (found) return;
      found = target;
      stop.abort();
    };
    // One lookup at a time, so two workers never take the same source.
    // Keep only the best file. Parallel probe completion order must not decide ties.
    let fallback: AudioFallback | undefined;
    let fallbackOrder = Infinity;
    const evaluate = (target: PlaybackTarget, probe: ProbeResult, order: number) => {
      const languages = probedLanguages(probe);
      const canConvert = this.deps.audio.canConvertHevc?.() ?? true;
      const verdict = audioVerdict(languages.audio, language);
      // A file with the language that can't play here (a conversion this server can't make) is no
      // find: offering it would only fail when the viewer switches to it.
      // Incomplete metadata can't tell: it counts, and the session decides later
      const usable =
        verdict === 'has' && playsLanguage(probe, preferences, language, canConvert) !== false;
      if (verdict === 'has' && !usable)
        logger.info(
          'AudioHunt',
          `${key}: source ${target.source.id} has ${language} audio but can't play here`
        );
      if (discardRejected && !usable) {
        const candidate = fallbackFor(target, probe, preferences, languages, canConvert);
        if (candidate) {
          const best =
            order < fallbackOrder
              ? betterFallback(candidate, fallback)
              : betterFallback(fallback, candidate);
          if (best === candidate) {
            fallback = candidate;
            fallbackOrder = order;
          }
        }
      }
      return { verdict, usable, audio: languages.audio };
    };
    let lookups: Promise<unknown> = Promise.resolve();
    const next = () => {
      const lookup = lookups.then(async () => {
        const candidate = await this.nextCandidate(
          playable,
          preferences,
          taken,
          stop.signal,
          preparedSourceId,
          acceptSource
        );
        return candidate && { ...candidate, order: taken.size - 1 };
      });
      lookups = lookup.catch(() => undefined);
      return lookup;
    };
    const keepGoing = () => !found && !stop.signal.aborted && wanted();

    const worker = async () => {
      while (keepGoing() && inspected < budget.maxSources) {
        // Counted before any wait, so workers waiting at once stay within the budget.
        inspected++;
        if (this.deps.canReachPeers && !(await this.deps.canReachPeers())) {
          incomplete = stoppedShort = true;
          inspected--;
          return;
        }
        const candidate = await next().catch(() => {
          incomplete = stoppedShort = true;
          return null;
        });
        // No room to store a source: a hunt that could not finish, not one that found nothing
        if (candidate && 'noRoom' in candidate) incomplete = stoppedShort = true;
        if (candidate === null) covered = true;
        if (!candidate || 'noRoom' in candidate || !keepGoing()) {
          inspected--;
          return;
        }
        const { source, target } = candidate;
        if (!target) {
          incomplete ||= candidate.unresolved;
          (candidate.unresolved ? unsettled : settled).add(source.id);
          inspected--;
          continue;
        }
        // The file's own probe decides; the source's (a pack's files merged) only ranked it.
        const known = await this.deps.audio.knownProbe(target).catch(() => null);
        if (known) {
          settled.add(source.id);
          inspected--;
          if (evaluate(target, known, candidate.order).usable && keepGoing()) take(target);
          continue;
        }
        // The hunt may have ended while the probe was looked up: nothing more is claimed for it.
        if (!keepGoing()) {
          inspected--;
          return;
        }
        const fresh =
          discardRejected &&
          (await this.deps.mediaLoad.getStorageState(source.id).catch(() => undefined)) === null;
        if (!keepGoing()) return;
        const admission = this.deps.mediaLoad.predownload(target, {
          kind: 'warmup',
          ownerKey,
          rangeStart: 0,
          rangeEnd: HEAD_BYTES,
          ttlMs: 2 * SOURCE_TIMEOUT_MS,
        });
        try {
          const probe = await this.inspect(target, admission, stop.signal);
          if (!probe) {
            incomplete = true;
            unsettled.add(source.id);
            continue;
          }
          settled.add(source.id);
          const { verdict, usable, audio: probed } = evaluate(target, probe, candidate.order);
          if (
            (verdict === 'has') ===
            (source.audioLangEstimate?.includes(streamLanguageCode(language)) ?? false)
          )
            estimateRight++;
          logger.debug(
            'AudioHunt',
            `${key}: source ${source.id} ${verdict === 'has' ? 'has' : 'lacks'} ${language} (estimated ${JSON.stringify(source.audioLangEstimate ?? [])}, probed ${JSON.stringify(probed)})`
          );
          if (usable && keepGoing()) take(target);
        } finally {
          // The storage service rechecks live claims and active streams under its admission lock.
          // A cancelled prefetch admission can complete after the winning probe returns.
          const admitted = discardRejected ? admission.catch(() => undefined) : Promise.resolve();
          void admitted
            .then(() => this.deps.mediaLoad.releaseClaims(source.id, ownerKey, 'warmup'))
            .then(async () => {
              if (!fresh || found === target) return;
              const removal = await this.deps.mediaLoad.removeStorageWithResult(source.id, {
                allowClaims: [],
              });
              // Claimed or playing since: someone else's now, kept. A failed cleanup keeps its
              // record, so eviction can free it later; not retried here, where it may have been
              // claimed meanwhile.
              if (removal.status === 'cleanup_failed')
                logger.warn(
                  'AudioHunt',
                  `Removing the probe data of source ${source.id} failed; its storage stays until evicted`
                );
            })
            .catch(error =>
              logger.warn('AudioHunt', `Cleaning up probe of source ${source.id} failed`, error)
            );
        }
      }
    };

    const workers = Promise.all(Array.from({ length: budget.concurrency }, worker)).finally(() => {
      clearTimeout(timer);
      stop.abort();
    });
    // A confirmed source settles the hunt at once, and so does its deadline: a worker may still be
    // waiting for a source lookup, which takes no signal. What is left finishes in the background,
    // each probe releasing its claim.
    workers.catch(() => undefined);
    const stopped = new Promise<void>(resolve => {
      if (stop.signal.aborted) resolve();
      else stop.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    await Promise.race([workers, stopped]);
    logger.info(
      'AudioHunt',
      found
        ? `${key}: source ${found.source.id} has ${language} audio (${inspected} inspected, estimate right on ${estimateRight})`
        : `${key}: no source confirmed with ${language} audio (${inspected} inspected, estimate right on ${estimateRight}, incomplete: ${incomplete})`
    );
    return {
      target: found,
      incomplete: !found && incomplete,
      settled: [...settled],
      ...(stoppedShort ? {} : { unsettled: [...unsettled].filter(id => !settled.has(id)) }),
      covered,
      ...(fallback && !found ? { fallback } : {}),
    };
  }

  /**
   * The likeliest source not taken yet, taken; null when none is left, `noRoom` when there are
   * some but none fits in storage now (storage may be freed later).
   */
  private async nextCandidate(
    playable: PlayableRef,
    preferences: PlaybackPreferences & { audioLanguage: string },
    taken: Set<number>,
    signal: AbortSignal,
    preparedSourceId?: number,
    acceptSource?: (source: ContentSource) => boolean
  ): Promise<
    | { noRoom: true }
    | { source: ContentSource; target: PlaybackTarget | null; unresolved: boolean }
    | null
  > {
    const prepared = await this.deps.preparation.prepare(playable, {
      through: 'warm',
      resolveOnly: true,
      avoidSourceIds: [...taken],
      ...(acceptSource ? { acceptSource } : {}),
      ...(preparedSourceId !== undefined && !taken.size ? { sourceId: preparedSourceId } : {}),
      preferences,
      workClass: 'background',
      signal,
    });
    if (!prepared.source) return prepared.noRoom ? { noRoom: true } : null;
    taken.add(prepared.source.id);
    return { source: prepared.source, target: prepared.target, unresolved: !!prepared.unresolved };
  }

  /**
   * The file's probe; null when it can't be reached or inspected in time. The
   * source is claimed for its head while inspected (a read needs its storage), then released.
   */
  private async inspect(
    target: PlaybackTarget,
    admission: Promise<boolean>,
    hunt: AbortSignal
  ): Promise<ProbeResult | null> {
    const signal = AbortSignal.any([hunt, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]);
    try {
      // media-load calls take no signal: the hunt stops waiting for them instead.
      if (!(await untilAborted(admission, signal))) return null;
      return await this.deps.audio.probeFile(target, signal);
    } catch (error) {
      if (!hunt.aborted)
        logger.debug('AudioHunt', `Source ${target.source.id} not inspected`, error);
      return null;
    }
  }
}

/** `promise`, or a rejection once `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // Not waited for, but observed: its later rejection is not left unhandled.
    promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
