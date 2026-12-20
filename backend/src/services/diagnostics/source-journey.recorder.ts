import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { logger } from '@logger';
import { context, isSpanContextValid, trace } from '@opentelemetry/api';

import type {
  SourceJourney,
  SourceJourneyEvent,
  SourceJourneyKind,
  SourceJourneyStatus,
} from '@entities/source-journey.entity';
import type { MediaIntentRef } from '@mytypes/playable.types';
import type {
  PreparationCandidate,
  SourceJourneyRepository,
} from '@repositories/source-journey.repository';

import { providerFacts } from './provider-contribution';

/** Journeys are written in batches this often; nothing on the playback path waits on a write. */
const FLUSH_MS = 2_000;
/** A Watch this soon after the last step of the viewer's journey for the title continues it. */
const CONTINUE_MS = 10 * 60_000;
/**
 * A journey with no live session and no step for this long is finished: abandoned unless it was
 * proven. One whose sessions never ended (a crash, say) is let go after `STALE_MS`.
 */
const IDLE_MS = 30 * 60_000;
const STALE_MS = 12 * 60 * 60_000;
/** Steps one journey keeps: a runaway loop must not fill the database. */
const MAX_EVENTS = 400;
/** The details of one step are cut to this many characters. */
const MAX_DATA_CHARS = 24_000;
/** Journeys whose writes keep failing are dropped past this many waiting rows. */
const MAX_PENDING_EVENTS = 20_000;
export const SOURCE_JOURNEY_RETENTION_DAYS = 30;
/**
 * How long a preparation still counts as the one that should have readied a later Watch: a warm
 * browse preload is soon let go, a prefetched next episode waits for the evening, a watchlist
 * download for as long as the title stays on the list.
 */
export const PREPARATION_WINDOW_MS: Record<Exclude<SourceJourneyKind, 'play'>, number> = {
  next_episode: 24 * 60 * 60_000,
  preload: 60 * 60_000,
  watchlist: SOURCE_JOURNEY_RETENTION_DAYS * 24 * 60 * 60_000,
};

export type JourneyEventType =
  /** A source's download being started (warmed) for playback. */
  | 'activation'
  /** The watch-once check of a file before it is served. */
  | 'admission'
  /** A change of source or delivery made while a session was set up (conversion, HEVC). */
  | 'delivery'
  /** The played source was judged failed. */
  | 'failover'
  /** A backup source warming because the played one is weak. */
  | 'hedge'
  /** The sources a title already had, and whether a search was waited for. */
  | 'lookup'
  /** A session's lifetime on its source, summarised when it ends. */
  | 'playback'
  /** Where the next episode's prefetch stands while this one plays. */
  | 'prefetch'
  /** Which preparation should have readied a play, and whether the play used its source. */
  | 'preparation'
  /** The source played long enough uninterrupted to count as working. */
  | 'proven'
  /** The viewer was told to start a new session. */
  | 'recreate'
  /** One search of the sources service. */
  | 'search'
  /** The candidates ranked when a source was picked, and why it was. */
  | 'selection'
  /** A session created for the viewer. */
  | 'session'
  /** A preparation decided not to try, or a reason it stopped trying (no peers, no interest). */
  | 'skip'
  /** The viewer's player asked for the stream, or got its first bytes. */
  | 'stream';

export interface JourneyEventFields {
  status?: string;
  reason?: string;
  sourceId?: number | null;
  data?: Record<string, unknown>;
}

export interface JourneySpan {
  /** Add details to the step while it runs. */
  update(data: Record<string, unknown>): void;
  end(fields?: JourneyEventFields): void;
}

interface ActiveJourney {
  row: SourceJourney;
  viewerKey: string | null;
  sessionId?: string;
  provenSources: Set<number>;
  seq: number;
  events: Map<number, SourceJourneyEvent>;
  dirty: boolean;
  dirtyEvents: Set<number>;
  activated: Set<number>;
  liveSessions: Set<string>;
  /** Not written before this, unless it ends: a run that turns out routine can be discarded. */
  holdUntil: number;
  written: boolean;
}

export interface BeginOptions {
  previousPlaybackId?: string;
  sessionId?: string;
  /** Keep the journey out of the database this long (or until it ends), so it can be discarded. */
  holdMs?: number;
}

const NO_SPAN: JourneySpan = { update: () => undefined, end: () => undefined };

/** `m:<movie>`, `e:<show>:<season>:<episode>`, or `s:<show>` for a show-wide preparation. */
export function playableJourneyKey(playable: MediaIntentRef): string {
  if (playable.kind === 'movie') return `m:${playable.mediaId}`;
  if (playable.kind === 'show') return `s:${playable.mediaId}`;
  return `e:${playable.showMediaId}:${playable.seasonNumber}:${playable.episodeNumber}`;
}

function serialize(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  try {
    const text = JSON.stringify(data);
    return text.length > MAX_DATA_CHARS
      ? JSON.stringify({ truncated: true, preview: text.slice(0, MAX_DATA_CHARS - 64) })
      : text;
  } catch {
    return JSON.stringify({ unserializable: true });
  }
}

/** One journey being recorded. Every method is safe to call after the journey has ended. */
export class SourceJourneyHandle {
  constructor(
    private readonly recorder: SourceJourneyRecorder,
    readonly id: string
  ) {}

  event(type: JourneyEventType, fields: JourneyEventFields = {}): void {
    this.recorder.addEvent(this.id, type, fields, true);
  }

  span(type: JourneyEventType, fields: JourneyEventFields = {}): JourneySpan {
    const seq = this.recorder.addEvent(this.id, type, fields, false);
    if (seq === null) return NO_SPAN;
    let data = fields.data;
    let ended = false;
    return {
      update: extra => {
        if (ended) return;
        data = { ...data, ...extra };
        this.recorder.updateEvent(this.id, seq, { data });
      },
      end: (end = {}) => {
        if (ended) return;
        ended = true;
        data = end.data ? { ...data, ...end.data } : data;
        this.recorder.updateEvent(this.id, seq, { ...end, data, ended: true });
      },
    };
  }

  /** The title as shown to people, once preparation knows it. */
  label(label: string): void {
    this.recorder.patch(this.id, journey => {
      journey.label ??= label;
    });
  }

  /** A source started downloading for this journey (counted once per source). */
  activated(sourceId: number): void {
    this.recorder.activated(this.id, sourceId);
  }

  sessionCreated(playbackId: string, sourceId: number): void {
    this.recorder.sessionCreated(this.id, playbackId, sourceId);
  }

  sessionEnded(playbackId: string): void {
    this.recorder.sessionEnded(this.id, playbackId);
  }

  streamOpened(): void {
    this.recorder.patch(this.id, journey => {
      journey.streamOpenedAt ??= new Date();
    });
  }

  firstByte(at: number): void {
    this.recorder.patch(this.id, journey => {
      journey.firstByteAt ??= new Date(at);
    });
  }

  proven(sourceId: number): void {
    this.recorder.proven(this.id, sourceId);
  }

  /** No session could be made; ends the journey unless a session of it still plays. */
  failed(reason: string): void {
    this.recorder.failed(this.id, reason);
  }

  /**
   * Ends a preparation: `ready` with the source it got ready, `skipped` when it did not try,
   * `failed` when it tried and could not, `abandoned` when it was no longer wanted.
   */
  finish(
    status: Extract<SourceJourneyStatus, 'abandoned' | 'failed' | 'ready' | 'skipped'>,
    reason: string | null,
    sourceId?: number | null
  ): void {
    this.recorder.finish(this.id, status, reason, sourceId);
  }

  /** Drop a journey nothing of was written yet (see `BeginOptions.holdMs`); false if too late. */
  discard(): boolean {
    return this.recorder.discard(this.id);
  }
}

const journeyContext = new AsyncLocalStorage<SourceJourneyHandle>();

/** The journey the current work belongs to, if any. */
export function currentJourney(): SourceJourneyHandle | undefined {
  return journeyContext.getStore();
}

/** Run `fn` as part of a journey: steps recorded beneath it (searches, selections) join it. */
export function withJourney<T>(journey: SourceJourneyHandle | undefined, fn: () => T): T {
  return journey ? journeyContext.run(journey, fn) : fn();
}

/**
 * Records source journeys (see `SourceJourney`): kept in memory while they run and written in
 * batches. Recording never throws into the caller: a lost row only costs a diagnosis.
 */
export class SourceJourneyRecorder {
  private readonly active = new Map<string, ActiveJourney>();
  /** Preparations by viewer/title, plays by the last playback ID supplied on a restart. */
  private readonly byViewer = new Map<string, string>();
  private readonly byPlayback = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly repository: Pick<SourceJourneyRepository, 'latestPreparations' | 'save'>,
    /**
     * Whether new journeys are recorded (the COLLECT_DIAGNOSTICS setting), asked at each start:
     * turned off, journeys under way still finish.
     */
    private readonly enabled: () => boolean = () => true
  ) {}

  /**
   * The journey of a viewer pressing Watch: a new one, or theirs for the title when it is still
   * under way (a session recreated on another source continues the journey that needed it).
   */
  beginPlay(
    userId: string,
    playable: MediaIntentRef,
    previousPlaybackId?: string,
    sessionId?: string
  ): SourceJourneyHandle | undefined {
    return this.begin('play', playable, userId, { previousPlaybackId, sessionId });
  }

  begin(
    kind: SourceJourneyKind,
    playable: MediaIntentRef,
    userId: string | null,
    options: BeginOptions = {}
  ): SourceJourneyHandle | undefined {
    let collecting = false;
    try {
      collecting = this.enabled();
    } catch {
      // A setting that cannot be read records nothing
    }
    if (!collecting) return undefined;
    const playableKey = playableJourneyKey(playable);
    const viewerKey =
      kind === 'play'
        ? options.previousPlaybackId
          ? 'play|' + options.previousPlaybackId
          : null
        : userId
          ? `${kind}|${userId}|${playableKey}`
          : null;
    const now = Date.now();
    const existingId = viewerKey ? this.byViewer.get(viewerKey) : undefined;
    const existing = existingId ? this.active.get(existingId) : undefined;
    if (
      existing &&
      existing.row.userId === userId &&
      existing.row.playable === playableKey &&
      existing.sessionId === options.sessionId &&
      !existing.row.endedAt &&
      (existing.liveSessions.size > 0 || now - existing.row.lastActivityAt.getTime() < CONTINUE_MS)
    )
      return new SourceJourneyHandle(this, existing.row.id);
    const id = randomUUID();
    const spanContext = trace.getSpan(context.active())?.spanContext();
    const row = {
      id,
      kind,
      playable: playableKey,
      label: null,
      userId,
      status: 'running',
      outcomeReason: null,
      startedAt: new Date(now),
      lastActivityAt: new Date(now),
      sessionAt: null,
      streamOpenedAt: null,
      firstByteAt: null,
      provenAt: null,
      endedAt: null,
      sessions: 0,
      sourcesActivated: 0,
      finalSourceId: null,
      preparedById: null,
      preparation: null,
      traceId: spanContext && isSpanContextValid(spanContext) ? spanContext.traceId : null,
    } satisfies SourceJourney;
    this.active.set(id, {
      row,
      viewerKey: kind === 'play' ? null : viewerKey,
      sessionId: options.sessionId,
      provenSources: new Set(),
      seq: 0,
      events: new Map(),
      dirty: true,
      dirtyEvents: new Set(),
      activated: new Set(),
      liveSessions: new Set(),
      holdUntil: now + (options.holdMs ?? 0),
      written: false,
    });
    if (kind !== 'play' && viewerKey) this.byViewer.set(viewerKey, id);
    this.schedule();
    return new SourceJourneyHandle(this, id);
  }

  /** The journey a playback belongs to, while its session lives. */
  forPlayback(playbackId: string): SourceJourneyHandle | undefined {
    const id = this.byPlayback.get(playbackId);
    return id && this.active.has(id) ? new SourceJourneyHandle(this, id) : undefined;
  }

  /** Returns the step's number, or null when it was not recorded. */
  addEvent(
    journeyId: string,
    type: JourneyEventType,
    fields: JourneyEventFields,
    point: boolean
  ): number | null {
    const journey = this.active.get(journeyId);
    if (!journey || journey.seq >= MAX_EVENTS) return null;
    const now = new Date();
    const seq = ++journey.seq;
    journey.events.set(seq, {
      journeyId,
      seq,
      type,
      status: fields.status ?? null,
      reason: fields.reason ?? null,
      sourceId: fields.sourceId ?? null,
      startedAt: now,
      endedAt: point ? now : null,
      data: serialize(fields.data),
    });
    journey.dirtyEvents.add(seq);
    this.touch(journey);
    return seq;
  }

  updateEvent(
    journeyId: string,
    seq: number,
    fields: JourneyEventFields & { ended?: boolean }
  ): void {
    const journey = this.active.get(journeyId);
    const event = journey?.events.get(seq);
    if (!journey || !event) return;
    if (fields.status !== undefined) event.status = fields.status;
    if (fields.reason !== undefined) event.reason = fields.reason;
    if (fields.sourceId !== undefined) event.sourceId = fields.sourceId;
    if (fields.data !== undefined) event.data = serialize(fields.data);
    if (fields.ended) event.endedAt = new Date();
    journey.dirtyEvents.add(seq);
    this.touch(journey);
  }

  patch(journeyId: string, change: (row: SourceJourney) => void): void {
    const journey = this.active.get(journeyId);
    if (!journey) return;
    change(journey.row);
    this.touch(journey);
  }

  activated(journeyId: string, sourceId: number): void {
    const journey = this.active.get(journeyId);
    if (!journey || journey.activated.has(sourceId)) return;
    journey.activated.add(sourceId);
    journey.row.sourcesActivated = journey.activated.size;
    // What a preparation last started is what it is getting ready.
    if (journey.row.kind !== 'play') journey.row.finalSourceId = sourceId;
    this.touch(journey);
  }

  sessionCreated(journeyId: string, playbackId: string, sourceId: number): void {
    const journey = this.active.get(journeyId);
    if (!journey) return;
    if (journey.viewerKey) this.byViewer.delete(journey.viewerKey);
    journey.viewerKey = 'play|' + playbackId;
    this.byViewer.set(journey.viewerKey, journeyId);
    journey.liveSessions.add(playbackId);
    this.byPlayback.set(playbackId, journeyId);
    journey.row.sessions += 1;
    journey.row.sessionAt ??= new Date();
    journey.row.finalSourceId = sourceId;
    if (journey.row.status === 'running') journey.row.status = 'playing';
    // A source played from storage is activated too: it counts towards the sources it took.
    if (!journey.activated.has(sourceId)) {
      journey.activated.add(sourceId);
      journey.row.sourcesActivated = journey.activated.size;
    }
    this.touch(journey);
    if (journey.row.kind === 'play' && journey.row.sessions === 1 && journey.row.userId)
      void this.linkPreparation(journey, sourceId).catch(error =>
        logger.debug('SourceJourneyRecorder', 'Could not link a preparation', error)
      );
  }

  proven(journeyId: string, sourceId: number): void {
    const journey = this.active.get(journeyId);
    if (!journey) return;
    journey.provenSources.add(sourceId);
    journey.row.provenAt ??= new Date();
    journey.row.status = 'proven';
    journey.row.outcomeReason = null;
    this.touch(journey);
  }

  sessionEnded(journeyId: string, playbackId: string): void {
    this.byPlayback.delete(playbackId);
    const journey = this.active.get(journeyId);
    if (!journey) return;
    journey.liveSessions.delete(playbackId);
    this.touch(journey);
  }

  failed(journeyId: string, reason: string): void {
    const journey = this.active.get(journeyId);
    if (!journey) return;
    if (journey.liveSessions.size === 0 && journey.row.status !== 'proven')
      this.end(journey, 'failed', reason);
    else this.touch(journey);
  }

  finish(
    journeyId: string,
    status: SourceJourneyStatus,
    reason: string | null,
    sourceId?: number | null
  ): void {
    const journey = this.active.get(journeyId);
    if (!journey || journey.row.endedAt) return;
    if (sourceId !== undefined) journey.row.finalSourceId = sourceId;
    this.end(journey, status, reason);
    journey.row.lastActivityAt = journey.row.endedAt!;
  }

  /**
   * Find the preparation that should have readied a play's first session (the viewer's latest
   * preload or next-episode prefetch of the title, or a watchlist download of it) and record
   * whether the session played the source it got ready.
   */
  private async linkPreparation(journey: ActiveJourney, sourceId: number): Promise<void> {
    const startedAt = journey.row.startedAt.getTime();
    const userId = journey.row.userId!;
    const inWindow = (candidate: PreparationCandidate) =>
      candidate.kind !== 'play' &&
      candidate.startedAt.getTime() <= startedAt &&
      startedAt - candidate.startedAt.getTime() <= PREPARATION_WINDOW_MS[candidate.kind];
    let prepared: PreparationCandidate | null = null;
    const consider = (candidate: PreparationCandidate | null) => {
      if (
        candidate &&
        inWindow(candidate) &&
        (!prepared || candidate.startedAt > prepared.startedAt)
      )
        prepared = candidate;
    };
    for (const other of this.active.values())
      if (
        other.row.playable === journey.row.playable &&
        (other.row.kind === 'watchlist' || other.row.userId === userId)
      )
        consider(other.row);
    const stored = await this.repository.latestPreparations(
      journey.row.playable,
      userId,
      journey.row.startedAt,
      PREPARATION_WINDOW_MS
    );
    for (const candidate of stored) consider(candidate);
    const found = prepared as PreparationCandidate | null;
    const preparation = !found ? 'none' : found.finalSourceId === sourceId ? 'hit' : 'miss';
    const reason = !found
      ? 'nothing_prepared'
      : preparation === 'hit'
        ? found.status === 'ready'
          ? 'used_prepared'
          : 'joined_running'
        : found.finalSourceId === null
          ? `prepared_${found.status}`
          : 'different_source';
    this.addEvent(
      journey.row.id,
      'preparation',
      {
        status: preparation,
        reason,
        sourceId,
        data: found
          ? {
              preparedBy: found.id,
              kind: found.kind,
              preparationStatus: found.status,
              preparedSourceId: found.finalSourceId,
              aheadMs: startedAt - found.startedAt.getTime(),
            }
          : undefined,
      },
      true
    );
    this.patch(journey.row.id, row => {
      row.preparedById = found?.id ?? null;
      row.preparation = preparation;
    });
  }

  discard(journeyId: string): boolean {
    const journey = this.active.get(journeyId);
    if (!journey || journey.written) return false;
    this.forget(journeyId, journey);
    return true;
  }

  /** Write what changed now; the timer does this on its own. */
  async flush(now = Date.now()): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.write(now).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush().catch(() => undefined);
  }

  private async write(now: number): Promise<void> {
    for (const journey of this.active.values()) this.settle(journey, now);
    const journeys: SourceJourney[] = [];
    const events: SourceJourneyEvent[] = [];
    const written: Array<[ActiveJourney, Set<number>]> = [];
    for (const journey of this.active.values()) {
      if (!journey.dirty && !journey.dirtyEvents.size) continue;
      if (!journey.row.endedAt && now < journey.holdUntil) continue;
      journey.written = true;
      if (journey.dirty)
        journeys.push({
          ...journey.row,
          providerFacts: providerFacts(journey.row, journey.events.values(), journey.provenSources),
        });
      for (const seq of journey.dirtyEvents) {
        const event = journey.events.get(seq);
        if (event) events.push({ ...event });
      }
      written.push([journey, journey.dirtyEvents]);
      journey.dirty = false;
      journey.dirtyEvents = new Set();
    }
    if (journeys.length || events.length) {
      try {
        await this.repository.save(journeys, events);
      } catch (error) {
        logger.warn('SourceJourneyRecorder', 'Could not record source journeys', error);
        // Written again next time, unless too much is waiting.
        let pending = 0;
        for (const journey of this.active.values()) pending += journey.events.size;
        if (pending < MAX_PENDING_EVENTS)
          for (const [journey, seqs] of written) {
            journey.dirty = true;
            for (const seq of seqs) journey.dirtyEvents.add(seq);
          }
        return;
      }
    }
    // Finished journeys leave memory once written.
    for (const [id, journey] of this.active) {
      if (journey.dirty || journey.dirtyEvents.size) continue;
      const finished = journey.row.endedAt !== null;
      const stale = now - journey.row.lastActivityAt.getTime() > STALE_MS;
      if (!finished && !stale) continue;
      this.forget(id, journey);
    }
    if (!this.active.size && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private forget(id: string, journey: ActiveJourney): void {
    this.active.delete(id);
    if (journey.viewerKey && this.byViewer.get(journey.viewerKey) === id)
      this.byViewer.delete(journey.viewerKey);
    for (const playbackId of journey.liveSessions) this.byPlayback.delete(playbackId);
  }

  /** End a journey nobody is on any more. */
  private settle(journey: ActiveJourney, now: number): void {
    if (journey.row.endedAt) return;
    const idle = now - journey.row.lastActivityAt.getTime();
    if (idle < IDLE_MS || (journey.liveSessions.size && idle < STALE_MS)) return;
    if (journey.row.status === 'proven') this.end(journey, 'proven', null);
    else if (journey.row.kind !== 'play') this.end(journey, 'abandoned', 'unfinished');
    else this.end(journey, 'abandoned', journey.row.sessions ? 'not_proven' : 'no_session');
  }

  private end(journey: ActiveJourney, status: SourceJourneyStatus, reason: string | null): void {
    journey.row.status = status;
    journey.row.outcomeReason = reason;
    journey.row.endedAt = new Date();
    journey.dirty = true;
    this.schedule();
  }

  private touch(journey: ActiveJourney): void {
    journey.row.lastActivityAt = new Date();
    journey.dirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, FLUSH_MS);
    this.timer.unref?.();
  }
}
