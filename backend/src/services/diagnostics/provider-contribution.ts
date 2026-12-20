import type { SourceJourneyEvent } from '@entities/source-journey.entity';
import type {
  Percentiles,
  ProviderContributionDto,
  ProviderFacts,
} from '@mytypes/diagnostics.types';
import type { SourceJourneyStats } from '@repositories/source-journey.repository';

interface SearchData {
  providers?: Record<string, { candidates?: number; firstMs?: number }>;
  providersSearched?: string[];
  providersFailed?: string[];
  providersSkipped?: string[];
  providerTimings?: Record<string, { outcome?: string; durationMs?: number; releases?: number }>;
}

interface SelectionData {
  pickedProvider?: string;
  candidates?: Array<{ id?: number; provider?: string }>;
}

type Tally = Omit<ProviderFacts, 'provider'>;

const tally = (): Tally => ({
  searches: 0,
  searched: 0,
  failed: 0,
  skipped: 0,
  notNeeded: 0,
  answered: 0,
  releases: 0,
  durations: [],
  firstReleases: [],
  picked: 0,
  played: 0,
  proven: 0,
  failedOver: 0,
});

const parse = <T>(data: string | null): T | null => {
  if (!data) return null;
  try {
    return JSON.parse(data) as T;
  } catch {
    return null;
  }
};

/**
 * What each provider brought to the journeys: how often it was asked and answered (and how fast),
 * how often its release was the one picked, and how the sources picked from it fared once played.
 * A source's provider is the one its selection step recorded.
 */
export function providerFacts(
  journey: Pick<SourceJourneyStats, 'finalSourceId' | 'kind' | 'sessions'>,
  steps: Iterable<SourceJourneyEvent>,
  provenSources: ReadonlySet<number>
): ProviderFacts[] {
  const byProvider = new Map<string, Tally>();
  const of = (provider: string) => {
    let entry = byProvider.get(provider);
    if (!entry) byProvider.set(provider, (entry = tally()));
    return entry;
  };
  const sourceProvider = new Map<number, string>();
  const failovers: number[] = [];

  for (const step of steps) {
    if (step.type === 'search') {
      const data = parse<SearchData>(step.data);
      if (!data) continue;
      const releases = data.providers ?? {};
      const timings = data.providerTimings;
      const asked = new Set([
        ...Object.keys(releases),
        ...(data.providersSearched ?? []),
        ...(data.providersFailed ?? []),
        ...(data.providersSkipped ?? []),
        ...Object.keys(timings ?? {}),
      ]);
      for (const provider of asked) {
        const entry = of(provider);
        const timing = timings?.[provider];
        if (timing?.outcome === 'not_needed') {
          entry.notNeeded++;
          continue;
        }
        entry.searches++;
        if (data.providersFailed?.includes(provider) || timing?.outcome === 'failed')
          entry.failed++;
        else if (data.providersSkipped?.includes(provider) || timing?.outcome === 'skipped')
          entry.skipped++;
        else if (data.providersSearched?.includes(provider) || timing?.outcome === 'searched')
          entry.searched++;
        const found = releases[provider];
        if (found?.candidates) {
          entry.answered++;
          entry.releases += found.candidates;
          if (typeof found.firstMs === 'number') entry.firstReleases.push(found.firstMs);
        }
        if (timing?.outcome === 'searched' && typeof timing.durationMs === 'number')
          entry.durations.push(timing.durationMs);
      }
    } else if (step.type === 'selection') {
      const data = parse<SelectionData>(step.data);
      // Earlier timelines only included the top 30 candidates.
      const provider =
        data?.pickedProvider ??
        data?.candidates?.find(candidate => candidate.id === step.sourceId)?.provider;
      if (!provider || step.sourceId === null) continue;
      of(provider).picked++;
      sourceProvider.set(step.sourceId, provider);
    } else if (step.type === 'failover' && step.sourceId !== null) failovers.push(step.sourceId);
  }
  for (const id of failovers) {
    const provider = sourceProvider.get(id);
    if (provider) of(provider).failedOver++;
  }
  if (journey.kind === 'play' && journey.finalSourceId !== null && journey.sessions) {
    const provider = sourceProvider.get(journey.finalSourceId);
    if (provider) {
      of(provider).played++;
      if (provenSources.has(journey.finalSourceId)) of(provider).proven++;
    }
  }
  return [...byProvider].map(([provider, counts]) => ({ provider, ...counts }));
}

/** Merge the compact per-journey facts over the same period as the dashboard. */
export function providerContribution(
  journeys: SourceJourneyStats[],
  percentiles: (values: number[]) => Percentiles
): ProviderContributionDto[] {
  const byProvider = new Map<string, Tally>();
  for (const journey of journeys) {
    for (const fact of journey.providerFacts ?? []) {
      const total = byProvider.get(fact.provider) ?? tally();
      for (const key of [
        'searches',
        'searched',
        'failed',
        'skipped',
        'notNeeded',
        'answered',
        'releases',
        'picked',
        'played',
        'proven',
        'failedOver',
      ] as const)
        total[key] += fact[key];
      total.durations.push(...fact.durations);
      total.firstReleases.push(...fact.firstReleases);
      byProvider.set(fact.provider, total);
    }
  }
  return [...byProvider.entries()]
    .map(([provider, entry]) => ({
      provider,
      searches: entry.searches,
      searched: entry.searched,
      failed: entry.failed,
      skipped: entry.skipped,
      notNeeded: entry.notNeeded,
      answered: entry.answered,
      releases: entry.releases,
      durationMs: percentiles(entry.durations),
      firstReleaseMs: percentiles(entry.firstReleases),
      picked: entry.picked,
      played: entry.played,
      proven: entry.proven,
      failedOver: entry.failedOver,
    }))
    .sort(
      (left, right) =>
        right.picked - left.picked ||
        right.searches - left.searches ||
        left.provider.localeCompare(right.provider)
    );
}
