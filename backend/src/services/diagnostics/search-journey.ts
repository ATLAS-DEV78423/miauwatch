import type { SourceSearchItem, SourceSearchRequest } from '@miauwatch/service-contracts';

import { currentJourney } from './source-journey.recorder';

interface ProviderTally {
  candidates: number;
  /** Milliseconds from the search's start to the provider's first release. */
  firstMs: number;
}

/**
 * Pass a sources-service search through, recording it in the current journey (if any): when each
 * provider answered and with how many releases, and the service's summary of who was asked.
 */
export async function* recordSearch(
  request: SourceSearchRequest,
  items: AsyncIterable<SourceSearchItem>
): AsyncGenerator<SourceSearchItem> {
  const journey = currentJourney();
  if (!journey) {
    yield* items;
    return;
  }
  const startedAt = Date.now();
  const providers = new Map<string, ProviderTally>();
  let candidates = 0;
  let summary: Extract<SourceSearchItem, { type: 'summary' }> | null = null;
  const span = journey.span('search', {
    status: 'running',
    data: {
      purpose: request.purpose,
      kind: request.media.kind,
      ...(request.season !== undefined ? { season: request.season, episode: request.episode } : {}),
      ...(request.audioLanguage ? { audioLanguage: request.audioLanguage } : {}),
      ...(request.supplemental ? { supplemental: true } : {}),
      ...(request.preferHttp ? { preferHttp: true } : {}),
      ...(request.language ? { language: request.language } : {}),
      ...(request.exhaustive ? { exhaustive: true } : {}),
      ...(request.preferProviders?.length ? { preferProviders: request.preferProviders } : {}),
      ...(request.skipProviders?.length ? { skipProviders: request.skipProviders } : {}),
    },
  });
  const details = () => ({
    candidates,
    firstCandidateMs:
      providers.size > 0 ? Math.min(...[...providers.values()].map(tally => tally.firstMs)) : null,
    providers: Object.fromEntries(providers),
    ...(summary
      ? {
          providersSearched: summary.providersSearched,
          providersFailed: summary.providersFailed,
          providersSkipped: summary.providersSkipped,
          complete: summary.complete,
          ...(summary.category ? { category: summary.category } : {}),
          // Each provider's outcome and timing, from a sources service of contract 1.10 or later
          ...(summary.providers ? { providerTimings: summary.providers } : {}),
        }
      : {}),
  });
  let finished = false;
  try {
    for await (const item of items) {
      if (item.type === 'candidate') {
        candidates++;
        const elapsed = Date.now() - startedAt;
        for (const providerId of item.candidate.providers?.length
          ? item.candidate.providers
          : [item.candidate.provider]) {
          const tally = providers.get(providerId);
          if (tally) tally.candidates++;
          else providers.set(providerId, { candidates: 1, firstMs: elapsed });
        }
      } else summary = item;
      yield item;
    }
    finished = true;
    span.end({
      status: 'complete',
      reason: summary ? (summary.complete ? 'complete' : 'partial') : 'no_summary',
      data: details(),
    });
  } catch (error) {
    finished = true;
    span.end({
      status: 'failed',
      reason: error instanceof Error && error.name === 'AbortError' ? 'aborted' : 'error',
      data: { ...details(), error: error instanceof Error ? error.message : String(error) },
    });
    throw error;
  } finally {
    // The consumer stopped reading early (it had enough)
    if (!finished) span.end({ status: 'complete', reason: 'stopped_early', data: details() });
  }
}
