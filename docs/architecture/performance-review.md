# Miauwatch architecture and performance review

December 12, 2026 · Proposed changes based on a static code review. Performance gains have yet to be measured.

Start with playback health sampling and repeated watchlist preparation. Both paths do work that grows with retained sessions or page size. Preserve the existing service boundaries and measure each change against the same workload before expanding its scope.

## Implementation order

| When                                                      | Change                                                                      | Evidence to collect                                                         |
| --------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| First                                                     | Share playback health observations within each sampling cycle               | Requests per cycle, cycle duration, skipped cycles and failover latency     |
| First                                                     | Reuse watchlist preparation results and verify retry coverage               | Catalog calls and job submissions per repeated read, recovery after failure |
| Independently                                             | Consolidate catalog batching and separate TV layout from paint              | Catalog calls per page, layout calls and frame times                        |
| With [TV source support](../../ToDo.md#tv-source-support) | Separate active monitoring from grant lifetime and model episode boundaries | Idle requests, resume accuracy and shared-pack playback tests               |
| With [quality selection](../../ToDo.md#sources)           | Separate source ranking from session creation                               | Selected quality, highest available quality and playback startup time       |
| With [recommendations](../../ToDo.md#details-page)        | Skip unchanged catalog projections and batch internal reads                 | Database writes and p50/p95 latency for cold and warm pages                 |

## Playback health and session ownership

[PlaybackSessionService](../../backend/src/services/playback/playback-session.service.ts#L810) samples retained sessions sequentially every second. It asks media-load for health before deciding whether a session is being watched. Deferred sessions enter the same registry. The [default grant lifetime](../../backend/src/services/auth/auth.configuration.ts#L16) is six hours, and a slow cycle causes subsequent ticks to be skipped.

1. Group requests by source ID and file path for one cycle. Preserve the distinction between an unknown path and a resolved file. Fetch independent groups with bounded concurrency and isolate failures.
2. Apply each result to the sessions that still exist. Keep startup windows, starvation history, hedging and delivery decisions per viewer. A VPN outage should suspend source judgments.
3. Check session identity and expiry after asynchronous work, including [remux readiness](../../backend/src/services/playback/playback-session.service.ts#L1494), before publishing updates.
4. Once stream activity can reliably reactivate monitoring, stop polling inactive grants. Preserve startup monitoring, pause and resume, deferred playback and prefetch claims. Grant expiry remains an authorization decision.

Extract health sampling and assessment first. Keep one session registry. Consider moving audio and remux transitions together only if that makes their cancellation and cleanup easier to verify. Defer replacing polling with events until measurements show a remaining bottleneck.

### Combined episodes and quality selection

Follow the [episode playback plan](tv-source-support.md) and [file claim rules](source-identity-and-file-claims.md). Sharing a file does not imply sharing a viewer's playback position.

| Scope            | Responsibility                                           |
| ---------------- | -------------------------------------------------------- |
| Source           | Peer and torrent observations                            |
| File             | Downloaded ranges, probes and available tracks           |
| Episode segment  | Verified boundaries and subtitle offsets                 |
| Session          | Grant, selected source, device capabilities and delivery |
| User and episode | Resume position and completion                           |

Convert episode-relative progress to file time when seeking, warming or checking remux readiness. Do not divide a combined file into equal durations. Keep credits detection relative to the episode and evaluate it on offline fixtures before enabling transitions.

Keep the highest available quality, the viewer's requested quality and the selected source distinct. Reuse the preparation layer for ranking and capability checks. In [session creation](../../backend/src/services/playback/playback-session.service.ts#L387), run independent watch-once and resume lookups concurrently while preserving the deferred path.

## Watchlist preparation

[Reading a local watchlist](../../backend/src/services/media/list.service.ts#L530) starts preparation for every item alongside the page batch. For 20 successful items this can add 20 English detail calls and 20 backdrop focus calls before job deduplication. These are method calls, not measured network requests.

Schedule preparation on addition and reuse the [recurring acquisition jobs](tv-source-support.md#watchlist-acquisition) for recovery. Verify movie, TV, artwork and failed queue submission coverage before removing read-time retries. Keep owner count, recency and viewing progress in acquisition priority. Reconsider storage admission failures when capacity returns.

## Catalog reads and projection

[List hydration](../../backend/src/services/media/list.service.ts#L880) invokes bulk upserts and downstream scheduling. Localized reads can also fetch an English batch for the mirror. The [catalog batch handler](../../services/media-catalog/src/catalog/catalog.service.ts#L273) resolves each item independently.

- Consolidate repeated chunking in the catalog client. Preserve ordering, duplicates, artwork priority and each caller's partial failure policy.
- Measure existing hydration cache hits and database operations. If per-item reads dominate, bulk-load known records and bound concurrent refreshes for missing or stale titles.
- Use a reliable freshness signal to skip unchanged mirror writes. Resolve missing local IDs synchronously where relationships require them. Keep English mirror data independent of localized presentation and preserve priority promotion even when metadata is unchanged.

## Native TV rendering

[ShadowTree](../../tizen/Miauwatch.Native/ShadowTree.cs#L92) marks the entire tree dirty for each animated value assignment, requests layout after every props update and traverses the tree on each animation tick.

1. Coalesce repeated full invalidations within a commit. Request layout only for structural, layout or text measurement changes.
2. Measure the remaining traversal cost using the [TV benchmark](../../tizen/README.md). If significant, track animated dependencies and skip clean branches. Propagate ancestor transforms and opacity, and preserve measurement and stacking order.
3. Track bytes added to the [image cache](../../tizen/Miauwatch.Tv/ImageCache.cs#L27) and trim incrementally during long sessions. Preserve shared downloads and protect files in use.

Compare identical navigation and image-fade sequences on the same TV. Record nodes visited, view updates, layout passes and p95 frame time against the 16.7 ms budget at 60 Hz.

## Other roadmap constraints

- **Storage privacy.** Follow the [external database plan](../features/storage-privacy.md#planned-external-database). Avoid persistent plaintext caches, cross-service database joins and sensitive identifiers in metrics. Account for locked boot.
- **Progress.** Reuse the existing identity comparison in [progressForPlayable](../../frontend/src/features/progress/api/progress.api.ts#L89). Keep episode matching distinct from show-level card aggregation.
- **Subtitles.** Preserve original tracks and derive translated variants asynchronously. Apply segment timing and user preferences independently.
- **Trailers and Smart Hub Preview.** Keep trailer playback independent of torrent acquisition where possible. Make catalog reads usable without mounting Home.

## Regression checks

- [ ] Two viewers sharing one file receive independent progress, subtitles and delivery decisions with one raw health lookup per cycle.
- [ ] A slow health lookup or expired session cannot trigger a stale delivery update. VPN downtime does not cause source failover.
- [ ] Deferred sessions remain idle until needed. Paused playback resumes under a valid grant after monitoring stops.
- [ ] Shared-pack prefetch and late reattachment preserve other viewers' file claims.
- [ ] Changing quality preserves episode-relative position, including when switching between combined and single-episode files.
- [ ] Repeated watchlist reads avoid redundant preparation. Queue outages and storage exhaustion recover without reopening the watchlist.
- [ ] Repeated English and localized pages preserve ordering, local IDs and artwork priorities while avoiding unchanged writes.
- [ ] TV focus animations, image fades and nested transforms preserve geometry and stacking while unrelated branches remain idle.
