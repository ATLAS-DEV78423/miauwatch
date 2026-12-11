import { logger } from '@logger';

import type { ContentSource } from '@entities/content-source.entity';
import type { PlayableRef } from '@mytypes/playable.types';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import type {
  PlayablePreparationService,
  PlaybackPreferences,
} from '@services/preload/playable-preparation.service';
import { probedLanguages, streamLanguageCode } from '@utils/stream-language.util';

import type { AudioPlaybackService } from './audio-playback.service';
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
const SOURCE_TIMEOUT_MS = 60_000;

/** The head of the file a source is claimed for while inspected: its container header. */
const HEAD_BYTES = 4 * PROBE_SIZE_BYTES;

export interface AudioHuntRequest {
  /** The hunt's identity (playable and language): concurrent requests for it share one hunt. */
  key: string;
  playable: PlayableRef;
  /** Its `audioLanguage` is the language hunted. */
  preferences: PlaybackPreferences & { audioLanguage: string };
  /** Sources not to inspect (the one already playing). */
  exclude?: readonly number[];
  /** Only sources this accepts may be hunted (the viewer's playback mode, when the hunt has one). */
  acceptSource?: (source: ContentSource) => boolean;
  budget: AudioHuntBudget;
  /**
   * Checked before each source: false when this request's viewer left. A shared hunt stops once
   * no request that joined it still wants it.
   */
  wanted?: () => boolean;
}

export interface AudioHuntDependencies {
  preparation: Pick<PlayablePreparationService, 'prepare'>;
  audio: Pick<AudioPlaybackService, 'knownProbe' | 'probeFile'>;
  mediaLoad: Pick<MediaLoadClientService, 'predownload' | 'releaseClaims'>;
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
    { result: Promise<ContentSource | null>; wanted: Set<() => boolean> }
  >();

  constructor(private readonly deps: AudioHuntDependencies) {}

  hunt(request: AudioHuntRequest): Promise<ContentSource | null> {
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
        return null;
      })
      .finally(() => this.hunts.delete(request.key));
    this.hunts.set(request.key, { result, wanted: participants });
    return result;
  }

  private async run(
    { key, playable, preferences, exclude = [], acceptSource, budget }: AudioHuntRequest,
    wanted: () => boolean
  ): Promise<ContentSource | null> {
    const language = preferences.audioLanguage;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), budget.timeoutMs);
    timer.unref?.();
    /** Sources taken by a worker, or ruled out. */
    const taken = new Set(exclude);
    let inspected = 0;
    let estimateRight = 0;
    let found = null as ContentSource | null;
    let confirm!: (source: ContentSource) => void;
    const confirmed = new Promise<ContentSource>(resolve => (confirm = resolve));
    /** Settles the hunt with `source` and aborts the probes still running (claims are released). */
    const take = (source: ContentSource) => {
      if (found) return;
      found = source;
      confirm(source);
      stop.abort();
    };
    // One lookup at a time, so two workers never take the same source.
    let lookups: Promise<unknown> = Promise.resolve();
    const next = () => {
      const lookup = lookups.then(() =>
        this.nextCandidate(playable, preferences, taken, stop.signal, acceptSource)
      );
      lookups = lookup.catch(() => undefined);
      return lookup;
    };
    const keepGoing = () => !found && !stop.signal.aborted && wanted();

    const worker = async () => {
      while (keepGoing() && inspected < budget.maxSources) {
        // Counted before any wait, so workers waiting at once stay within the budget.
        inspected++;
        if (this.deps.canReachPeers && !(await this.deps.canReachPeers())) {
          inspected--;
          return;
        }
        const candidate = await next().catch(() => null);
        if (!candidate || !keepGoing()) {
          inspected--;
          return;
        }
        const { source, target } = candidate;
        if (!target) {
          inspected--;
          continue;
        }
        // The file's own probe decides; the source's (a pack's files merged) only ranked it.
        const known = await this.deps.audio.knownProbe(target).catch(() => null);
        if (known) {
          inspected--;
          if (audioVerdict(probedLanguages(known).audio, language) === 'has' && keepGoing())
            take(source);
          continue;
        }
        // The hunt may have ended while the probe was looked up: nothing more is claimed for it.
        if (!keepGoing()) {
          inspected--;
          return;
        }
        const probed = await this.inspect(target, key, stop.signal);
        if (!probed) continue;
        const verdict = audioVerdict(probed, language);
        if (
          (verdict === 'has') ===
          (source.audioLangEstimate?.includes(streamLanguageCode(language)) ?? false)
        )
          estimateRight++;
        logger.debug(
          'AudioHunt',
          `${key}: source ${source.id} ${verdict === 'has' ? 'has' : 'lacks'} ${language} (estimated ${JSON.stringify(source.audioLangEstimate ?? [])}, probed ${JSON.stringify(probed)})`
        );
        if (verdict === 'has' && keepGoing()) take(source);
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
    await Promise.race([workers, confirmed, stopped]);
    logger.info(
      'AudioHunt',
      found
        ? `${key}: source ${found.id} has ${language} audio (${inspected} inspected, estimate right on ${estimateRight})`
        : `${key}: no source confirmed with ${language} audio (${inspected} inspected, estimate right on ${estimateRight})`
    );
    return found;
  }

  /** The likeliest source not taken yet, taken; null when none is left. */
  private async nextCandidate(
    playable: PlayableRef,
    preferences: PlaybackPreferences & { audioLanguage: string },
    taken: Set<number>,
    signal: AbortSignal,
    acceptSource?: (source: ContentSource) => boolean
  ): Promise<{ source: ContentSource; target: PlaybackTarget | null } | null> {
    const prepared = await this.deps.preparation.prepare(playable, {
      through: 'warm',
      resolveOnly: true,
      avoidSourceIds: [...taken],
      ...(acceptSource ? { acceptSource } : {}),
      preferences,
      workClass: 'background',
      signal,
    });
    if (!prepared.source) return null;
    taken.add(prepared.source.id);
    return { source: prepared.source, target: prepared.target };
  }

  /**
   * The file's probed audio languages; null when it can't be reached or inspected in time. The
   * source is claimed for its head while inspected (a read needs its storage), then released.
   */
  private async inspect(
    target: PlaybackTarget,
    key: string,
    hunt: AbortSignal
  ): Promise<string[] | null> {
    const ownerKey = `audio-hunt:${key}`;
    const signal = AbortSignal.any([hunt, AbortSignal.timeout(SOURCE_TIMEOUT_MS)]);
    try {
      // media-load calls take no signal: the hunt stops waiting for them instead.
      await untilAborted(
        this.deps.mediaLoad.predownload(target, {
          kind: 'warmup',
          ownerKey,
          rangeStart: 0,
          rangeEnd: HEAD_BYTES,
          ttlMs: 2 * SOURCE_TIMEOUT_MS,
        }),
        signal
      );
      return probedLanguages(await this.deps.audio.probeFile(target, signal)).audio;
    } catch (error) {
      if (!hunt.aborted)
        logger.debug('AudioHunt', `${key}: source ${target.source.id} not inspected`, error);
      return null;
    } finally {
      // Not waited for: the claim expires by itself (`ttlMs`) should the release not get through.
      void this.deps.mediaLoad
        .releaseClaims(target.source.id, ownerKey, 'warmup')
        .catch(() => undefined);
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
