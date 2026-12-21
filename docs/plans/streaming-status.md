# Streaming status

Status: Current as of 2026-12-21 (`main` @ `797fa677`). This is the single home for
"what streaming work is done, what is merely coded on a branch, and what is not
started". Individual plan docs below are historical records; where they disagree
with this file or with the code, this file and the code win.

## TL;DR

The core streaming product — direct HTTP file and HLS sources playing through the
existing session/player pipeline, gated by a server transport setting, with
provider subtitles and skip times — is **merged on `main`**. The remaining
streaming development is, in order: landing the last two implemented PRs (HLS
subtitle renditions, remux sidecar carriage), the remux original-deletion phase,
deploying the media-load read-path plan's last steps, and measuring real-world
performance. No new subsystem is required for any of it.

Two design pivots happened along the way; do not rebuild the originals:

- **No per-user playback mode.** The original plan (`streaming-mode-plan.md`
  CP1–CP4) added a `users.playbackMode` column and a Preferences selector.
  Maintainer feedback made the setting server-only instead: `SOURCE_ALLOWED_TRANSPORTS`
  (`all` | `http-only` | `torrent-only`) is the sole authority (#144). The per-user
  design was implemented once on Windows, lost, rebuilt on Linux, then netted out
  by the pivot — it exists nowhere in `main` or in any open PR.
- **HLS is ingested server-side, not played directly in the client.** Media-load
  concatenates HLS segments into one virtual file in the existing encrypted piece
  store (blocker B5). There is no client-direct HLS path and no playlist proxy.

## Shipped on `main` (roadmap phases 0–6)

| Phase                          | State                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0 — Spike / decisions          | Done (adapted). Decisions in `miauwatch stream/references/blocker-resolutions.md` and the 2026-12-12 handoff; the pivots above supersede parts of the roadmap text.                                                                                                                                                                                                            |
| 1 — Contract & mode foundation | Done, pivoted form. Contract `sources` 1.9 (`SourceTransport`, `request.transport`), providers declare `transports`, planner filters before outbound requests, sealed-size budgets at ingestion and at the seal site. Mode enforcement is the server setting read via `effectiveTransport()` at every offer, search, audio hunt, prefetch, background search, and stream gate. |
| 2 — First direct HTTP source   | Done. `HttpTorrent` (direct file as a 2 MiB-piece virtual torrent), sealed `httpRef` resolved per playback (`resolveHttp`), SSRF-guarded fetch (per-hop revalidation, credential stripping, IP pinning in media-load), dedupe identity (`httpSourceHash`) excluding query, subtitles, and skip.                                                                                |
| 3 — HLS playback               | Done for video. `HlsSource` concatenates `.ts` segments (maintainer fixes 2026-12-19: clearance, engine config, torrent→download renames), mirror failover, link expiry as `source_link_expired`. Multi-audio HLS joining (up to 8 languages as audio tracks) landed with #155. Subtitle renditions are #147, below.                                                           |
| 4 — Subtitles, skip, UX        | Done for provider sidecars (#145): Stremio standard `subtitles[]` + `miauwatch` skip extension, SSRF-guarded byte fetch with cache, dedupe (sidecar wins over `http-source`), skip merged over probe chapters into the existing four delivery fields. HLS-native renditions pending #147; remux carriage pending #148.                                                         |
| 5 — Adapter ecosystem          | Mostly done. Stremio addons (torrent + direct links, `docs/features/sources.md`), and since #155 (2026-12-20) **Nuvio script plugins**: sandboxed QuickJS worker in the sources service (`services/sources/src/providers/script/`), parent owns network/budget/wall-clock. Remaining is polish/docs (see backlog).                                                             |
| 6 — Performance & rollout      | Not done. Diagnostics graphs (#154) provide journey/provider measurement, but no real-provider benchmark, tuning pass, canary, or rollback criteria exist yet. All latency numbers so far are fixture-based.                                                                                                                                                                   |

## Branch & PR inventory (2026-12-21)

This repo squash-merges to `main`, so `git branch --merged` is meaningless here:
a merged PR's branch still shows as "not merged" because its commits were never
ancestors of `main`. Judge by PR state and tree content, not ancestry.

### Streaming-relevant, merged

- #143 `feat: external stream sources initial` — the squash that landed
  `dc832307` + #144 + #145 + maintainer HLS/HTTP fixes on `main` (2026-12-20).
  Content-verified on main: contract 1.9 subtitles/skip, `external-subtitle-fetch.ts`.
- #144 server transport setting (merged into `feat/external-stream-sources`).
- #145 HTTP source subtitles + skip times (merged into `feat/external-stream-sources`).
- #155 foreign-audio improvements + Nuvio script plugin support (to `main`).

### Open, awaiting maintainer merge

- **#147 HLS subtitle rendition ingest** — `MERGEABLE/CLEAN`, base retargeted to
  `main`, head `21f6e022` (merged main in rather than rebasing). Net diff vs main:
  15 files. This is the next streaming PR to land; no action needed from us unless
  review comments arrive. After it squash-lands, #148 needs the same treatment again.
- **#148 TV remux HLS sidecar carriage** — head already contains the updated #147
  (`970e6d78`), but base is still the dead `feat/external-stream-sources` branch and
  the PR is `CONFLICTING`. Remaining step: retarget base to `main` (exactly as #147
  was done), resolve any fallout, re-run suites. Code is complete and was green on
  its old base (media-load 661, backend 1685 per the PR body).

### Open, conflicting, needs a maintainer decision (rebase or close)

- #139 security hardening (`security/hardening`) — CONFLICTING. Still the only
  branch carrying the SSRF/rate-limit/CSP/secrets work; not superseded by #143–#155.
- #137 deps update + `bun.lock` resync — CONFLICTING; likely just needs a rebase
  onto current `bun.lock`, or closing if the pinned-bun bump is no longer wanted.
- #134 watch-once ClamAV/multi-user, #129 watch-once downloads — both CONFLICTING
  and largely superseded by #138 (watch-once merged to main). Triage: salvage any
  still-missing pieces onto main, then close.
- #151 storybook subpixel tolerance — MERGEABLE. Tiny, unblocks a clean local
  storybook gate; unrelated to streaming.

### Dead branches (content already in main via squash; safe to delete when convenient)

`origin/feat/external-stream-sources`, `fork/feat/http-subtitle-skip`,
`fork/feat/external-stream-sources` (stale per-user-mode pointer — do not use),
`fork/feat/watch-once`, `origin/fix/minor-bugs`,
`origin/feat/improve-playback-when-vpn-has-outages`, `origin/playback-preview` +
`fork/playback-preview`, `fork/remove-source-pre-selection`,
`origin/feat/anime-sources-improvements`, `fork/main` (stale at #127).

`origin/feat/react-native-design-system-2` (2026-12-15) has no PR; #135 merged
"part1" from a different branch. Either open a PR or delete.

## Remaining development work, in priority order

1. **Land #147, then retarget/rebase #148 onto main and land it.** HLS subtitle
   renditions then play in the existing menu; remuxes become self-contained.
   (Integration work, not new development — both are implemented and tested.)
2. **Remux original-deletion phase** (`tv-remux-plan.md` Phase 1 "not done yet"):
   delete/evict the original once its remux is complete and verified, switch
   `SourceSubtitlesService` to read remux sidecars, watchlist-triggered remuxes,
   pause-on-low-space and seek-to-last-finished-segment fallback, and the
   full-episode TV check. #148 is the prerequisite for the first two items.
3. **Finish `media-load-streaming-plan.md`**: step 1 is deploy-only; step 4's
   remaining half is moving `admitPlayback` off the stream-open path to the
   playback session (contract change: `read` takes the claim's owner key).
   Steps 2, 3, 5, 6 are implemented, not yet deployed.
4. **Phase 6 measurement**: run both transports with real addons in `http-only`
   and `all`, use the diagnostics page (#154) to record provider-to-first-playable
   latency, failure rates, CPU/memory/bandwidth; then tune budgets, retry/cooldown,
   and concurrency from data. Include "the 2 direct HTTP sources" the maintainer
   verified working — turn that anecdote into recorded numbers.
5. **Phase 5 remainder**: user/admin docs for Nuvio script plugins (install,
   trust, limits in `providers/script/protocol.ts`), and an example plugin.
   Script execution needs no further threat review — the worker is already
   sandboxed with parent-owned network/budget/clock; don't widen that boundary
   without a fresh review.
6. **Device-gated**: native AVPlay `TEXT` rendition consumption. Needs a physical
   Samsung TV; the custom cue pipeline is what ships. Do not build blind.

## Deferred minors (documented, fixture- or measurement-gated)

From the 2026-12-12 handoff ledger — none block landing #147/#148:

- Reset-style VTT segment encoders mis-time silently (continuing-timestamp
  encoders — ffmpeg's own muxer — are correct). Needs per-segment retiming;
  re-plan only when a real fixture appears.
- Remux normalization spawns have no timeout (pre-existing pattern); a wedged
  ffmpeg blocks the single-job queue.
- `start()` non-idempotency edge for HLS-with-renditions (unreachable in the
  current single-attach lifecycle).
- Learn-time language tokens the backend matcher rejects (`und-US`, invalid
  primaries) — exotic residues only.
- Segment-probe worst case (32 renditions × 20k segments); cumulative-size
  early exit already landed for >2 MiB.
- `discover()` on the remux read path prepares sidecar downloads as a side
  effect; status-first lookup is the follow-up optimization.
- Hunt/prefetch `modeAcceptSource` duplication (two copies, cross-commented).

## Pointers

- Historical plans: `streaming-mode-plan.md` (CP0 shipped; CP1–CP4 superseded —
  see pivot note above), `http-subtitles-skip-plan.md` (implemented, #145),
  `hls-subtitle-renditions-plan.md` and `remux-hls-sidecar-carriage-plan.md`
  (live on the #147/#148 branches until they merge), `tv-remux-plan.md`,
  `media-load-streaming-plan.md`.
- User-facing behaviour: `docs/features/sources.md` (Stremio addons, direct links),
  `docs/features/watching.md`.
- Session handoffs (local, not in git):
  `miauwatch stream/session-handoff/2026-12-12-full-stack-handoff.md`.
