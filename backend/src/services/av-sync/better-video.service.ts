import { logger } from '@logger';

import type { ContentSource } from '@entities/content-source.entity';
import type { PlayableRef } from '@mytypes/playable.types';
import type { MediaLoadClientService } from '@services/media-load/media-load-client.service';
import { HEAD_BYTES, SOURCE_TIMEOUT_MS } from '@services/playback/audio-hunt.service';
import type { AudioPlaybackService, ProbeResult } from '@services/playback/audio-playback.service';
import type { PlaybackTarget } from '@services/playback/playback-target';
import { fitsBitrate, maxQualityRank } from '@services/playback/source-filters';
import type {
  PlayablePreparationService,
  PlaybackPreferences,
} from '@services/preload/playable-preparation.service';
import { likelyHasAudio } from '@utils/release-language.util';
import { streamLanguageCode } from '@utils/stream-language.util';

import { pictureRank } from './picture';
import {
  betterPicture,
  choosePair,
  type ProbedFile,
  probedFile,
  qualityRank,
  type SyncPairingService,
  trackIn,
} from './sync-pairing.service';

/** Candidates with a taller picture checked in all (timed and measured). */
export const MAX_CANDIDATES = 6;
/** Candidates probed in all: a label can promise more than the picture has. */
export const MAX_PROBES = 12;
/** Release speed-ups a dub may carry (PAL 25 fps from 23.976 or 24): lengths compare through them. */
const SPEED_RATIOS = [1, 25 / 24, 24 / 23.976, 25 / 23.976];
/** How far two lengths may differ, after a speed-up, and still be the same edition. */
export const LENGTH_TOLERANCE_SECONDS = 60;
/** Delivery must beat the file's average rate by this much (as the swarm health check asks). */
export const STREAM_FACTOR = 1.2;
/** How long a candidate's download speed is watched, and how often. */
export const SPEED_WATCH_MS = 30_000;
export const SPEED_SAMPLE_MS = 2_000;
/** Samples this early only measure the swarm being found. */
const SPEED_SETTLE_MS = 6_000;
/** How long the found source stays warm at the viewer's position for the switch to start on. */
export const KEEP_WARM_MS = 2 * 60_000;
/** How much of the found source must be downloaded past the viewer's position before switching. */
export const AHEAD_SECONDS = 60;
/** How often that is checked, and how long it may take before the source counts as too slow. */
export const AHEAD_CHECK_MS = 5_000;
export const AHEAD_TIMEOUT_MS = 5 * 60_000;
/** media-load starts a resume window this far before the position (its `RESUME_LEAD_BYTES`). */
const RESUME_LEAD_BYTES = 16 * 1024 * 1024;
/** The viewer moved this far since the window was claimed: claim it again from there. */
const AHEAD_MOVE_SECONDS = 20;

export interface BetterVideoRequest {
  /** The playing file and language, as the logs name the search. */
  key: string;
  /**
   * Who watches. Their concurrent requests with the same key and preferences share one search;
   * another viewer's position and limits are their own.
   */
  viewer: string;
  playable: PlayableRef;
  /** The playing file (B), whose audio is kept. */
  b: PlaybackTarget;
  /** The playing audio's language. */
  language: string;
  /** The viewer's playback preferences: candidates must play on their client. */
  preferences: PlaybackPreferences;
  /**
   * Where the viewer is (0–1 of the file): their last progress report, which a new session
   * resumes from. A candidate is timed there, and switched to once it has a minute past it.
   */
  position: () => Promise<number>;
  /** False once the viewer left: the search stops before its next step. */
  wanted: () => boolean;
}

export interface BetterVideoDeps {
  preparation: Pick<PlayablePreparationService, 'prepare'>;
  audio: Pick<AudioPlaybackService, 'probeFile'>;
  mediaLoad: Pick<
    MediaLoadClientService,
    | 'getPlaybackHealth'
    | 'getRangeProgress'
    | 'getStorageState'
    | 'getWarmupTargetBytes'
    | 'isFileComplete'
    | 'predownload'
    | 'releaseClaims'
    | 'removeStorageWithResult'
    | 'warmSource'
  >;
  pairing: Pick<SyncPairingService, 'measure'>;
  /** The movie's known sources, to be tried best picture first. */
  sources(playable: PlayableRef): Promise<ContentSource[]>;
  /** Sources whose playback failed here: never switched to again. */
  hasFailed?(sourceId: number): boolean;
  /** The title's original language (TMDB's code), or null when unknown. */
  originalLanguage(playable: PlayableRef): Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Whether two runtimes are one edition's, allowing for a release's speed-up. */
export function sameLength(a: number | null, b: number | null): boolean {
  if (!a || !b) return true;
  return SPEED_RATIOS.some(
    ratio =>
      Math.abs(a - b * ratio) <= LENGTH_TOLERANCE_SECONDS ||
      Math.abs(b - a * ratio) <= LENGTH_TOLERANCE_SECONDS
  );
}

const durationOf = (probe: ProbeResult): number | null => {
  const seconds = Number(probe.format?.duration);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
};

/**
 * A better picture found: `native` when it has the viewer's language itself (played with its own
 * track), else it has the original language and plays the viewer's audio synced onto it.
 */
export interface BetterVideoFind {
  target: PlaybackTarget;
  native: boolean;
}

type CheckOutcome = 'native' | 'rejected' | 'skipped' | 'synced';

/**
 * Looks, while a viewer watches a movie in a language other than its original one, for a source
 * with a better picture they can hear in their language: one that has it itself, or one with the
 * original audio whose sync map onto the playing file is good enough to play. Sources are tried
 * one after the other, best first. One is taken when it streams (its download keeps ahead of
 * playback) and is the same edition (its length matches). Resolves with it, or null.
 */
export class BetterVideoService {
  private readonly searches = new Map<
    string,
    { result: Promise<BetterVideoFind | null>; wanted: Set<() => boolean> }
  >();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: BetterVideoDeps) {
    this.sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  search(request: BetterVideoRequest): Promise<BetterVideoFind | null> {
    const id = JSON.stringify([request.key, request.viewer, request.preferences]);
    const running = this.searches.get(id);
    if (running) {
      running.wanted.add(request.wanted);
      return running.result;
    }
    const wanted = new Set([request.wanted]);
    const result = this.run({ ...request, wanted: () => [...wanted].some(check => check()) })
      .catch(error => {
        logger.warn('BetterVideo', `Looking for a better picture for ${request.key} failed`, error);
        return null;
      })
      .finally(() => this.searches.delete(id));
    this.searches.set(id, { result, wanted });
    return result;
  }

  private async run(request: BetterVideoRequest): Promise<BetterVideoFind | null> {
    const { key, playable, b, wanted } = request;
    if (playable.kind !== 'movie' || b.matchKind !== 'movie') return null;
    const language = streamLanguageCode(request.language);
    const original = streamLanguageCode(
      (await this.deps.originalLanguage(playable).catch(() => null)) ?? undefined
    );
    if (language === 'und' || original === 'und' || language === original) return null;
    const bProbe = await this.deps.audio.probeFile(b).catch(() => null);
    const bFile = bProbe && probedFile(bProbe);
    if (!bProbe || !bFile || trackIn(bFile, language) < 0) return null;
    logger.info(
      'BetterVideo',
      `${key}: looking for a better picture with ${original} audio than source ${b.source.id}`
    );
    // B's class: its label, else its probed picture
    const bRank = qualityRank(b.source) >= 0 ? qualityRank(b.source) : pictureRank(bFile);
    const { maxBitrateKbps, maxVideoQuality } = request.preferences;
    const maxRank = maxVideoQuality ? maxQualityRank(maxVideoQuality) : Infinity;
    if (bRank >= maxRank) {
      logger.info('BetterVideo', `${key}: source ${b.source.id} is already ${maxVideoQuality}`);
      return null;
    }
    const runtime = durationOf(bProbe);
    const candidates = (await this.deps.sources(playable).catch(() => []))
      .filter(
        source =>
          source.id !== b.source.id &&
          this.looksBetter(source, bRank) &&
          // Within the viewer's limits, as far as the label and size tell
          qualityRank(source) <= maxRank &&
          (!maxBitrateKbps || !runtime || fitsBitrate(source, maxBitrateKbps, runtime)) &&
          !this.deps.hasFailed?.(source.id) &&
          // A torrent nobody seeds can't keep ahead of playback
          !(source.transport !== 'http' && source.broadcasters === 0)
      )
      .sort(
        (x, y) =>
          qualityRank(y) - qualityRank(x) ||
          // Within a class: likely in the viewer's language (nothing to sync), then the original,
          // then the best swarm
          Number(likelyHasAudio(y, language)) - Number(likelyHasAudio(x, language)) ||
          Number(likelyHasAudio(y, original)) - Number(likelyHasAudio(x, original)) ||
          (y.broadcasters ?? 0) - (x.broadcasters ?? 0) ||
          y.streamingScore - x.streamingScore
      );
    let checked = 0;
    let probed = 0;
    for (const candidate of candidates) {
      if (!wanted() || checked >= MAX_CANDIDATES || probed >= MAX_PROBES) break;
      // Pinned through preparation: its codec, bitrate and health rules decide what plays here.
      const prepared = await this.deps.preparation
        .prepare(playable, {
          through: 'warm',
          resolveOnly: true,
          sourceId: candidate.id,
          preferences: { ...request.preferences, audioLanguage: original },
          workClass: 'background',
        })
        .catch(() => null);
      if (prepared?.source?.id !== candidate.id || !prepared.target) {
        logger.info(
          'BetterVideo',
          `${key}: source ${candidate.id} (${candidate.quality ?? 'no label'}) skipped: ${
            prepared?.source?.id !== candidate.id ? "it can't play here" : 'its file is unknown'
          }`
        );
        continue;
      }
      if (!wanted()) break;
      probed++;
      const outcome = await this.check(request, prepared.target, bProbe, bFile, original);
      // Only a better picture the viewer could hear counts: not one that turned out no better,
      // couldn't be inspected, or has neither language.
      if (outcome === 'skipped') continue;
      checked++;
      if (outcome !== 'rejected') {
        logger.info(
          'BetterVideo',
          `${key}: source ${candidate.id} plays ${outcome === 'native' ? `with its own ${language} audio` : 'with synced audio'}`
        );
        return { target: prepared.target, native: outcome === 'native' };
      }
    }
    logger.info(
      'BetterVideo',
      `${key}: no better picture found (${probed} probed, ${checked} taller checked)`
    );
    return null;
  }

  /**
   * Before probing: a source labelled at or below the playing file's class is left out, and so is
   * one known to hold no video. An unlabelled one is kept (it goes last): only its probe can tell.
   */
  private looksBetter(a: ContentSource, bRank: number): boolean {
    if (a.hasVideo === false) return false;
    const rankA = qualityRank(a);
    return rankA < 0 || bRank < 0 || rankA > bRank;
  }

  /** The candidate checks, cheapest first; its claims are dropped unless it is the one. */
  private async check(
    request: BetterVideoRequest,
    target: PlaybackTarget,
    bProbe: ProbeResult,
    bFile: ProbedFile,
    original: string
  ): Promise<CheckOutcome> {
    const { key, b, wanted } = request;
    const id = target.source.id;
    const ownerKey = `better-video:${crypto.randomUUID()}`;
    const fresh = (await this.deps.mediaLoad.getStorageState(id).catch(() => undefined)) === null;
    let taken = false;
    const reject = (reason: string, outcome: 'rejected' | 'skipped' = 'rejected') => {
      logger.info('BetterVideo', `${key}: source ${id} ${reason}`);
      return outcome;
    };
    try {
      const probe = await this.probe(target, ownerKey);
      if (!probe) return reject('could not be inspected', 'skipped');
      const aFile = probedFile(probe);
      if (!aFile) return reject('could not be inspected', 'skipped');
      if (!betterPicture({ source: target.source, file: aFile }, { source: b.source, file: bFile }))
        return reject(`looks no better (${aFile.width}×${aFile.height})`, 'skipped');
      const { maxBitrateKbps, maxVideoQuality } = request.preferences;
      if (maxVideoQuality && pictureRank(aFile) > maxQualityRank(maxVideoQuality))
        return reject(`is above ${maxVideoQuality} (${aFile.width}×${aFile.height})`, 'skipped');
      const kbps = await this.bitrateKbps(target, probe);
      if (maxBitrateKbps && kbps !== null && kbps > maxBitrateKbps)
        return reject(`plays ${Math.round(kbps)} kbit/s, over ${maxBitrateKbps}`, 'skipped');
      const language = streamLanguageCode(request.language);
      const native = trackIn(aFile, language) >= 0;
      if (!native && trackIn(aFile, original) < 0)
        return reject(`has neither ${language} nor ${original} audio`, 'skipped');
      if (!sameLength(durationOf(probe), durationOf(bProbe)))
        return reject(
          `is another edition (${Math.round(durationOf(probe) ?? 0)} s against ${Math.round(durationOf(bProbe) ?? 0)} s)`
        );
      if (!wanted()) return 'rejected';
      const streams = await this.streams(target, probe, ownerKey, await request.position(), wanted);
      if (!streams) return reject('downloads slower than it plays');
      // Its own track in the viewer's language: nothing to sync
      if (native) {
        if (!(await this.ahead(request, target, probe, ownerKey)))
          return reject(`did not get ${AHEAD_SECONDS} s ahead of the viewer in time`);
        taken = true;
        return 'native';
      }
      const sync = choosePair(
        { source: b.source, filePath: b.filePath, file: bFile },
        [{ source: target.source, filePath: target.filePath, file: aFile }],
        request.language
      );
      if (!sync) return reject("can't be paired");
      if (!wanted()) return 'rejected';
      const outcome = await this.deps.pairing.measure(
        target.source,
        b.source,
        sync,
        request.language
      );
      if (outcome !== 'playable') return reject(`can't be synced (${outcome})`);
      if (!(await this.ahead(request, target, probe, ownerKey)))
        return reject(`did not get ${AHEAD_SECONDS} s ahead of the viewer in time`);
      taken = true;
      return 'synced';
    } finally {
      // The one taken stays warm where the viewer is, so the switch starts on its data.
      void this.sleep(taken ? KEEP_WARM_MS : 0)
        .then(() => this.deps.mediaLoad.releaseClaims(id, ownerKey, 'warmup'))
        .then(async () => {
          if (!fresh || taken) return;
          await this.deps.mediaLoad.removeStorageWithResult(id, { allowClaims: [] });
        })
        .catch(error => logger.warn('BetterVideo', `Releasing source ${id} failed`, error));
    }
  }

  private async probe(target: PlaybackTarget, ownerKey: string): Promise<ProbeResult | null> {
    const signal = AbortSignal.timeout(SOURCE_TIMEOUT_MS);
    try {
      const admitted = await this.deps.mediaLoad.predownload(target, {
        kind: 'warmup',
        ownerKey,
        rangeStart: 0,
        rangeEnd: HEAD_BYTES,
        ttlMs: 2 * SOURCE_TIMEOUT_MS,
      });
      if (!admitted) return null;
      return await this.deps.audio.probeFile(target, signal);
    } catch (error) {
      logger.debug('BetterVideo', `Source ${target.source.id} not inspected`, error);
      return null;
    }
  }

  /** The file's average bitrate in kbit/s, from its length and runtime; null when either is unknown. */
  private async bitrateKbps(target: PlaybackTarget, probe: ProbeResult): Promise<number | null> {
    const duration = durationOf(probe);
    const health = await this.deps.mediaLoad
      .getPlaybackHealth(target.source.id, target.filePath)
      .catch(() => null);
    const length = health?.fileLength ?? target.source.size;
    return duration && length ? (length * 8) / duration / 1000 : null;
  }

  /**
   * Whether the source downloads faster than it plays: warmed where the viewer is, its speed is
   * watched for the whole window, and its average after the swarm is found must beat the file's
   * average rate with a margin. One fast moment is not enough: a burst from a few peers is not a
   * swarm that keeps up.
   */
  private async streams(
    target: PlaybackTarget,
    probe: ProbeResult,
    ownerKey: string,
    position: number,
    wanted: () => boolean
  ): Promise<boolean> {
    const { mediaLoad } = this.deps;
    if (await mediaLoad.isFileComplete(target.source.id, target.filePath).catch(() => false))
      return true;
    await mediaLoad.warmSource(target, mediaLoad.getWarmupTargetBytes(), ownerKey, position);
    const started = this.now();
    const speeds: number[] = [];
    let length: number | null = null;
    while (wanted() && this.now() - started < SPEED_WATCH_MS) {
      await this.sleep(SPEED_SAMPLE_MS);
      const health = await mediaLoad
        .getPlaybackHealth(target.source.id, target.filePath)
        .catch(() => null);
      if (!health) continue;
      length = health.fileLength ?? length;
      if (this.now() - started >= SPEED_SETTLE_MS) speeds.push(health.downloadSpeed);
    }
    const duration = durationOf(probe);
    length ??= target.source.size;
    if (!wanted() || !speeds.length) return false;
    if (!duration || !length) return true;
    const average = speeds.reduce((sum, speed) => sum + speed, 0) / speeds.length;
    return average >= (length / duration) * STREAM_FACTOR;
  }

  /**
   * Whether the source has a minute past the viewer's position downloaded: claimed from their last
   * progress report (again when they move on), and checked until it is verified or time runs out.
   */
  private async ahead(
    request: BetterVideoRequest,
    target: PlaybackTarget,
    probe: ProbeResult,
    ownerKey: string
  ): Promise<boolean> {
    const { mediaLoad } = this.deps;
    const { source, filePath } = target;
    if (await mediaLoad.isFileComplete(source.id, filePath).catch(() => false)) return true;
    const duration = durationOf(probe);
    const health = await mediaLoad.getPlaybackHealth(source.id, filePath).catch(() => null);
    const length = health?.fileLength ?? source.size;
    if (!duration || !length) return true;
    // The window: a minute of video at the file's average rate, a little more for its variation
    const bytes =
      Math.ceil((length / duration) * AHEAD_SECONDS * STREAM_FACTOR) + RESUME_LEAD_BYTES;
    const started = this.now();
    let claimedAt: number | null = null;
    let range: { firstPiece: number; lastPiece: number } | null = null;
    while (request.wanted() && this.now() - started < AHEAD_TIMEOUT_MS) {
      const position = await request.position();
      if (claimedAt === null || Math.abs(position - claimedAt) * duration > AHEAD_MOVE_SECONDS) {
        range = await mediaLoad.warmSource(target, bytes, ownerKey, position).catch(() => null);
        claimedAt = position;
      }
      if (range) {
        const progress = await mediaLoad
          .getRangeProgress(source.id, filePath, range.firstPiece, range.lastPiece)
          .catch(() => null);
        if (progress?.isComplete) return true;
      }
      await this.sleep(AHEAD_CHECK_MS);
    }
    return false;
  }
}
