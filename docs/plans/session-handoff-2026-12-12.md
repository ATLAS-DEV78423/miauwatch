# Session Handoff — Miauwatch Streaming Stack (2026-12-12)

> **Historical snapshot.** The merge instructions below are obsolete. #144, #145 and
> #147 have merged. Review and merge #148 on its own against `main`.

**Purpose:** Complete state of the streaming-mode work across three stacked PRs, every
important decision and why, environment/toolchain recipes (including traps already hit),
test results, and everything deferred. A fresh session should be able to continue from
this document alone plus the linked plan/ledger files.

**Status:** All implementation complete and verified. Three PRs open against
`maury91/miauwatch`, all MERGEABLE, awaiting maintainer review. Nothing is half-built.

---

## 1. TL;DR

- **PR #144** — server transport setting + transport-aware source search on
  `feat/external-stream-sources`. Head `0bb3ef10`.
- **PR #145** — HTTP source subtitles + skip times, stacked on #144.
  Head `e915890a`.
- **PR #148** — HLS subtitle rendition ingest + TV remux carriage, stacked on #145.
  Head `a0748053`.
- Merge order is **#144 → #145 → #148**. Each PR's diff shrinks automatically once its
  base merges upstream. All three are based on upstream `feat/external-stream-sources`
  @ `dc832307` (the transport branch this stack builds on; itself an open branch upstream).
- The per-user playback preference from the original design **no longer exists** —
  replaced by the server-only setting after maintainer feedback (see §6).

## 2. Repo / branch / PR map (verified 2026-12-12)

Canonical working copy: **`/home/stanley/hyperflix/miauwatch-streaming`** (btrfs, Linux).
This is the only checkout to build/commit in.

| Local branch              | Fork branch (PR head)                    | Point                                                               |
| ------------------------- | ---------------------------------------- | ------------------------------------------------------------------- |
| `fix/pr144-mode-findings` | `feat/external-stream-sources` → PR #144 | `0bb3ef10`                                                          |
| `feat/http-subtitle-skip` | `feat/http-subtitle-skip` → PR #145      | local `89b43e42` (1 docs commit ahead of fork `e915890a`; harmless) |
| `feat/remux-hls-sidecars` | `feat/remux-hls-sidecars` → PR #148      | `a0748053`                                                          |

Remote heads (verified via `ls-remote` + `gh pr view`): #144 `0bb3ef10`,
#145 `e915890a`, #148 `a0748053` — all OPEN, MERGEABLE, CLEAN.

⚠️ **Stale local pointer:** local `feat/external-stream-sources` sits at `f8317402`
(the obsolete per-user-mode commit). Do not use it. PR #144's working branch locally is
`fix/pr144-mode-findings`; push with `git push fork HEAD:feat/external-stream-sources`.
`origin` = `github.com/maury91/miauwatch` (push denied 403 for our account — always push
to `fork` = `github.com/ATLAS-DEV78423/miauwatch`, PRs open fork→upstream).

Other checkouts — **do not build/commit in these:**

- `/run/media/stanley/STANLEY/hyperflix/miauwatch` (exFAT stick): stale
  `feat/watch-once` tree, no `playbackMode`, 3,223 mode-only diffs, filenames sanitized
  (`?`→`_`, `:`→`_`). Read-only reference only. The previous handoff
  (`miauwatch stream/session-handoff/2026-12-11-streaming-mode-handoff.md`, sibling dir)
  describes the Windows-side history; §13 below summarizes what still matters from it.
- Windows `C:/Users/Stanley/hyperflix/miauwatch` (NTFS, not accessible from Linux):
  original uncommitted CP0–CP4 streaming work + `stash@{0}` ("transport-mode-wip") still
  sit there, superseded by the Linux rebuild in PR #144. **Left untouched at user's
  direction.** If booted later: diff against PR #144 before discarding; do not merge blindly.
  Windows cannot write the git index for this branch tree (§2.3 of the old handoff:
  NTFS-illegal `:`/`?` paths) — never commit/stash/checkout from Windows.

SDD ledgers (git-ignored, local-only scratch — the durable record is this file plus the
three plan docs in `docs/plans/`): `.superpowers/sdd/http-subtitles-skip-plan/progress.md`,
`.superpowers/sdd/remux-hls-sidecar-carriage-plan/progress.md`.

## 3. Environment & toolchain recipes (all verified working)

| Item                        | State                                                                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OS/fs                       | Linux, btrfs `/home` (310G free at last check)                                                                                                                                                      |
| bun                         | 1.4.3 (`~/.bun/bin/bun`) — repo `packageManager` says 1.4.0, fine                                                                                                                                   |
| node                        | 26.7.0 via mise (repo `.nvmrc` older; works)                                                                                                                                                        |
| Install                     | `bun install --ignore-scripts --frozen-lockfile` at repo root                                                                                                                                       |
| **sqlite3 native**          | `--ignore-scripts` skips its `prebuild-install`; backend DB tests die with `DriverPackageNotInstalledError` until you run `npm run install` inside `node_modules/sqlite3` (prebuild download, ~30s) |
| **node_datachannel native** | media-load `runtime.test.ts` needs it: `npm run install` inside `node_modules/node-datachannel` (prebuild)                                                                                          |
| mpv                         | present at `/usr/bin/mpv` (seek-thumbnail tests pass)                                                                                                                                               |

### Test commands (the only forms that are green)

| Suite                        | Command                                                                              | Notes                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Backend                      | `cd backend && bun run test` (`bun test --isolate`)                                  | **Never bare `bun test`** — cross-file contamination (100+ phantom failures)                              |
| Sources service              | `cd services/sources && bun test`                                                    | Bare is correct here                                                                                      |
| Media-load                   | `cd services/media-load && bun run test` (`bun test --isolate --pass-with-no-tests`) | Bare `bun test` also contaminates                                                                         |
| Frontend unit                | `cd frontend && bunx vitest run --project=unit`                                      | `package.json` test script already pins `--project=unit`                                                  |
| Frontend storybook (browser) | `cd frontend && npx vitest run --project=storybook`                                  | See Playwright trap below. Never run from repo root (no `unit` project there)                             |
| Typecheck                    | root `bunx turbo run check:ts --force`                                               | 19/19. Turbo cache is content-addressed; `--force` for gate records                                       |
| Libs/client                  | root `bun run build:libs`; backend client `cd backend && bun run build:client`       | Frontend typecheck needs a fresh backend client dist after route changes (turbo graph usually handles it) |

### Playwright trap (bit us three times)

- Repo pins Playwright **1.56.1** → Chromium rev **1194**. `bunx playwright` fetches the
  _latest_ Playwright (rev 1234) which Vitest will never look up. Always use the
  repo-local binary from `frontend/`: `npx playwright install chromium`.
- Playwright's own zip extractor **stalls in this environment** (download hits 100%,
  then writes ~676K and hangs). Workaround that worked twice: let the download finish
  (zip lands in `/tmp/playwright-download-*/`), kill the stuck installer, then
  `unzip -q <zip> -d ~/.cache/ms-playwright/chromium-1194/` + `touch …/INSTALLATION_COMPLETE`.
  Manual `unzip` is instant. Same trick for `chromium_headless_shell-1194`.
- The 74 storybook-project files are **never run in CI** (local-only opt-in; every
  package.json test script pins `--project=unit`; CI installs browsers only for
  Playwright e2e/visual jobs via `npx -w frontend playwright install --with-deps chromium`).
- Browser-mode runs are crash-flaky here (connection drops mid-run); retries in smaller
  batches pass. Results: 72/74 files pass; `Inline`/`Stack` story failures are
  pre-existing exact-pixel assertions (7.9957 vs 8) in files untouched by this stack.

### Git rules for this stack

- **Never `git commit` from Windows** (index corruption, NTFS-illegal paths).
- Stage explicit paths, never `git add -A` (standing rule from the 2026-12-11 handoff;
  bogus staged deletions bit us there — this clone never had them, keep the discipline).
- Push only to `fork`. Origin (`maury91`) returns 403 for our account by design.

## 4. Architecture as shipped (per layer)

### Sources service (`services/sources`) + contract (`packages/service-contracts`)

- Contract `sources` **1.9**: `SourceTransport` (`'torrent'|'http'`), `request.transport`,
  `HttpLink.subtitles?: HttpSubtitle[]`, `HttpLink.skip?: {intro?, credits?}`.
- Providers declare `transports` (Cardigann/Torznab `['torrent']`, Stremio both).
  Planner filters providers by transport **before** outbound requests; search memory
  (`memoryKey`) is per-transport (Codex P1 fix). Query cache is transport-safe because
  raw pages re-filter in `toCandidate` per request.
- Candidates: HTTP via sealed `httpRef` (`{kind:'http', provider, ...link}` spread —
  new `HttpLink` fields seal automatically; `sealedLinkSchema` must whitelist them or
  `resolveHttp` strips them). Torrent `fileRef` sealed separately.
- **Sealed-size invariant** (systematic-debug fix, PR #144): ingestion budgets —
  headers ≤8000 escaped bytes cumulative, mirrors ≤512B/origin + ≤4000 cumulative escaped,
  URL cap measured on stored href bytes — plus a measured seal-site guard in
  `candidate.ts` (drop longest headers until sealed ≤31,000; torrent `fileRef` omitted
  if sealed >15,000). Worst-case media seal measured 27,634 < 32,000 cap.
  Root cause was per-field caps multiplying (20×4096 headers sealed to 120,047 chars)
  amplified by JSON escaping (quotes→2B, C0→6B) and percent-expansion.
- Ingestion (PR #145): Stremio standard `subtitles[]` (fail-soft `z.unknown()` entries —
  malformed subtitle metadata must never drop the media stream) + `behaviorHints.miauwatch`
  extension (subtitles/skip). Validation fail-soft per track/window. Sealing drops tracks
  iteratively from the end on overflow (earlier tracks survive; media never sacrificed).

### Backend

- **Server transport setting is the only mode authority:**
  `SOURCE_ALLOWED_TRANSPORTS` (`all` default | `streaming-only` | `torrent-only`) in the
  SOURCE config group (admin UI renders it generically; per-call config read, live flip).
  `SourceService.effectiveTransport()` is the single read site.
- Enforcement points: movie/episode on-demand + language searches (`request.transport`),
  stored-source offers (`offers/offeredTo`), episode release cache key, audio hunts +
  next-episode prefetch (`modeAcceptSource(effectiveTransport())` + sharing keys),
  background searches ceiled identically.
- `PlaybackDelivery` carries the four skip fields; provider skip (resolved via
  `resolveHttp` at session creation, 2s race, fail-soft) merges over probe chapters
  per-field-pair with validation/clamping (`mergeExternalSkip`).
- Subtitles: candidates from embedded probe + layout sidecars + `http-source` (sealed-ref
  tracks, stable `fileId` = sha1(source.hash + id/lang+label + pathname), query-excluded).
  Bytes via SSRF-guarded fetch (DNS validated per hop, ≤3 redirects, 2MiB/10s caps,
  credential stripping; `ponytail:`-documented rebinding residual — media-load pins IPs,
  backend fetch cannot) → `toWebVtt` → disk cache. Dedupe: sidecar wins over duplicate
  `http-source` by normalized (language, HI); embedded never deduped. Grant-gated track
  serving unchanged.

### Media-load

- HTTP file = virtual torrent (2MiB pieces). HLS = concatenated `.ts` virtual file;
  subtitle renditions appended as sidecar files in the same piece space
  (`<videoStem>.<lang>[.sdh][.forced].vtt`, ≤10 kept, ≤2MiB each, DEFAULT-first dedupe).
- Rendition learning: fail-soft per rendition (encrypted/live/MAP/oversize drop only that
  track); **typed** `RenditionRefusedError` classification (substring matching on error
  text was unsafe both directions — DNS errors containing “live” cache-poisoned);
  `LinkRefusedError` always propagates (expiry); ≤32 examined sequentially;
  transient failures never layout-cached.
- Persistence: append-only layout expansion for pre-feature single-file storages
  (prefix-identical + contiguous unique appends validated; violations fall through to
  first-wins). `PieceBitfield` prefix-copies on grown piece count.
- Remux (PR #148): multi-input ffmpeg (video + external `.vtt` inputs via loopback
  `sub<N>` tokens — position among file tracks, never `subtitleIndex`, never raw paths);
  per-file normalization pre-pass with failure isolation + cue-presence requirement;
  completeness gating per file; rebuild invalidation when the external set changes
  (complete → requeue, queued → adopt, running → untouched).

### Frontend

- No product changes for skip (existing four delivery fields, existing prompts).
  Subtitle menu gained the `http-source` label (“From this source”) and non-local
  classification. No HLS-native rendition consumption; AVPlay still uses custom cues.
- Preferences page has **no playback-mode selector** (removed in the pivot).

## 5. PR stack & merge sequence

1. **#144** → upstream `feat/external-stream-sources`. Commits: `f8317402`, `9ea88282`,
   `e2683105`, `2a9f40da`, `44413bc9`, `a2cab64b`, `aede1f00`, `c6cb727b`, `0bb3ef10`.
   Net diff vs `dc832307`: 47 files, +889/−55 — note the per-user mode commit is
   **netted out** by the pivot commit (column added then removed in-stack).
2. **#145** → includes #144's stack. 75 files net vs `f8317402`.
3. **#148** → includes #145's stack. 19 files net vs #145 tip.

Merge in order. After #144 merges, #145's diff shrinks automatically; same for #148.
No rebase should be needed unless upstream moves.

## 6. Decisions log (what and why, chronological)

1. **(2026-12-11, original plan)** Per-user `playbackMode` (`torrent` default | `streaming`),
   B6 resolution: no profile entity exists, so per-user. Implemented on Windows, lost to
   filesystem constraints, rebuilt on Linux in PR #144.
2. **(2026-12-11) CP3 enforcement defects found by reading code:** early returns filtering
   after the check (streaming viewer on torrent-only title never searched) and
   `AudioSourcesService.list()` bypassing mode entirely. Both fixed.
3. **(2026-12-11) Maintainer feedback #1 (duplicate storage):** cross-mode viewers can
   store two copies (torrent hash ≠ HTTP derived hash). Response evolved: admin ceiling
   added (`SOURCE_ALLOWED_TRANSPORTS`), per-user pref kept initially.
4. **(2026-12-11) Codex review P1/P2/P2:** transport-blind skip memory (12h silent
   failure), episode cache key omitting mode, unscoped audio hunts. All fixed; the
   humbling pattern: every “transient, retry recovers” assumption was wrong somewhere.
5. **(2026-12-11) Maintainer feedback #2 (friend scenario):** preference must be
   server-side; users never exposed to torrent choice. **Pivot:** per-user pref removed
   entirely; server setting is the sole authority (server wins → then sole). Default
   `all` preserves prior behavior; `streaming-only` = server never peers.
6. **(2026-12-11) Sealed-overflow debugging (systematic):** root cause = per-field caps
   × count with no cumulative budget, amplified by JSON escaping and percent-expansion.
   Fixed at ingestion (cumulative escaped budgets) + measured seal-site guard.
   Three review rounds: plain budgets → escape-aware → mirrors escape-aware.
7. **(2026-12-11) Subtitle budget relax:** cumulative 8192-char pre-cap silently dropped
   valid signed-URL tracks; replaced with iterative track-drop at seal (measured length
   is ground truth; oversized fixture keeps 3/10).
8. **(2026-12-11, subtitles plan decisions):** sidecar URLs first (HLS renditions
   deferred then), skip on `HttpLink` (no schema change), VTT+SRT only.
9. **(2026-12-12, remux plan decisions):** full carriage now despite zero user-visible
   change (preservation for original-deletion); bad VTTs isolated by per-file
   normalization; completed remuxes requeue on external-set change.
10. **(2026-12-12) Timestamp spike:** continuing-style aligns exactly (no shift);
    reset-style collapses and no constant shift fixes it → policy-drop at normalization
    (detection: LOCAL regression coupled with cue regression, whole-file in media-load).
11. **(2026-12-12) Final-review fix:** cue-presence requirement — ffmpeg's lenient
    demuxer passes garbage VTT as bare `WEBVTT\n` exit 0.

## 7. Test results (final HEADs, controller re-run)

| Suite                                                       | Result                                             |
| ----------------------------------------------------------- | -------------------------------------------------- |
| Backend full (PR #148 head)                                 | 1685 pass / 0 fail                                 |
| Backend full (PR #144 head, pre-pivot-removal tests differ) | 1597 pass / 0 fail at pivot commit                 |
| Media-load full                                             | 661 pass / 0 fail                                  |
| Sources full                                                | 233 pass / 0 fail                                  |
| Frontend unit                                               | 1521 pass / 1521                                   |
| Frontend storybook (browser)                                | 72/74 files pass; 2 pre-existing subpixel failures |
| Root `check:ts`                                             | 19/19 (forced uncached)                            |

Checkpoint-level gates (all re-run by controller, never trusted from agent reports):
CP1.1–CP4.3 per plan docs; every task also passed an independent review (spec + quality)
with fix rounds where noted in ledgers.

## 8. Known limitations & deferred minors (in priority order)

1. **Reset-style VTT encoders mis-time silently everywhere** (menu extraction and remux
   carriage). Continuing-timestamp (ffmpeg's own muxer output) is correct. Fix requires
   per-segment retiming — re-plan when a real fixture appears. Note: CP3.2 dedupe prefers
   the sidecar, so a reset-style rendition would shadow a good `HttpLink.subtitles` track.
2. **Native AVPlay `TEXT` rendition consumption untested** — needs a physical Tizen device;
   the custom cue pipeline is what ships today.
3. **Original-deletion phase** (`docs/plans/tv-remux-plan.md`): once remux sidecars are
   authoritative, originals can be evicted — remux carriage (PR #148) is its prerequisite.
4. **Normalization spawns have no timeout** (pre-existing remodel pattern); a wedged
   ffmpeg blocks the single-job queue. Bounded by subprocess reality, not code.
5. **`start()` non-idempotency edge** (fixed for provider-size; stale subtitles on
   hls→plain re-start remain — unreachable single-attach lifecycle).
6. **Learn-time language tokens** the backend matcher rejects (`und-US`, invalid primaries)
   — mostly handled (und/no-token); exotic residues documented in ledger.
7. **Segment-probe worst case** 32 renditions × 20k segments (finite; byte-range VTT
   short-circuits fetches). Early-exit sizing landed for cumulative >2MiB.
8. **Hunt/prefetch `modeAcceptSource` duplication** (two copies, cross-commented) and
   raw-mode hunt keys (finer partition than effective — correct, occasionally duplicate hunts).
9. **`existing()` discover cost**: non-speculative `discover()` on remux lookups prepares
   sidecar downloads as a read-path side effect (brief-mandated; status-first optimization
   is a follow-up).
10. **Browser subpixel assertions** (`Inline`/`Stack` stories): exact-pixel equality is
    environment-sensitive; relax to tolerance when someone touches design-system layout.
11. **Performance** of the whole streaming stack remains **unmeasured** with real providers
    (fixture measurements only). The original plan's latency claims are still hypotheses.
12. Windows checkout (§2) still holds the superseded original implementation + stash.

## 9. Hazards & things to remember

- **Never trust an agent's “tests pass”** — re-run gates in controller session. (Three
  separate occasions this stack: agents reported green suites that had cwd/isolate caveats.)
- **Backend/media-load tests need `--isolate`** (their scripts include it; bare `bun test`
  contaminates). Sources service is the exception (bare works).
- **`bunx playwright` is the trap** — always repo-local binary from `frontend/`.
- **Playwright's extractor stalls here**; manual unzip of the CDN zip works instantly.
- **Branch pointers:** local `feat/external-stream-sources` is stale (`f8317402`) — PR #144
  work happens on `fix/pr144-mode-findings`, pushed as `HEAD:feat/external-stream-sources`.
- **Stacked PRs:** force-push to update is expected after rebases (`--force-with-lease`).
  Merge strictly in order #144 → #145 → #148.
- **Sealed-size invariant:** any new field added to a sealed payload (`HttpLink` spread,
  `fileRef`) must be budgeted/charged or measured at the seal site. JSON escaping and
  percent-expansion are the multipliers that bit us twice.
- **Naming is an API** for layout sidecars: backend `matchingSubtitleFiles` token rules
  silently reject unknown tokens. Language/HI/forced must be filename-encodable.
- **Allocator indices:** external subtitle indices start past _all_ probe subtitle streams
  (dropped kinds included); route names cap at `s\d{1,3}` (dual count+index guard).
- **HTTP identity:** `httpSourceHash` excludes query (token refresh = same source) and
  excludes subtitles/skip (refresh must not fork identity).
- **Rebased history:** local `feat/http-subtitle-skip` (`89b43e42`) is 1 docs commit ahead
  of fork `e915890a` — harmless, but push before relying on it as a base.

## 10. Suggested next steps

1. Maintainer merges #144 → #145 → #148 (in order). No action needed from us unless
   review comments arrive.
2. After merges: delete local stale pointers, rebase any follow-up work on upstream
   `feat/external-stream-sources`, drop the Windows stash (user's call, untouched so far).
3. Next feature candidates (each merits its own plan-first cycle):
   - Original-deletion phase for remux (now unblocked by carriage).
   - Reset-style VTT handling **if** a real fixture appears.
   - Native AVPlay TEXT renditions (needs device).
   - Performance measurement with real configured providers.
   - Browser subpixel assertion tolerance fix (tiny, unblocks storybook gate cleanliness).

## 11. Key files

| Area                    | Files                                                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts               | `packages/service-contracts/src/sources.ts` (1.9), `media-load.ts` (1.5)                                                                                    |
| Sources service         | `services/sources/src/normalize/http-link.ts`, `candidate.ts`, `planner/planner.ts`, `providers/stremio/stremio.ts`, `service.ts`                           |
| Backend mode            | `backend/src/services/source/source.service.ts` (`effectiveTransport`), `source.configuration.ts` (`SOURCE_ALLOWED_TRANSPORTS`)                             |
| Backend subtitles       | `backend/src/services/subtitles/{subtitles,source-subtitles}.service.ts`, `external-subtitle-fetch.ts`, `backend/src/routes/subtitles.*`                    |
| Backend playback        | `playback-session.service.ts`, `audio-playback.service.ts` (skip merge), `audio-hunt.service.ts`, `next-episode-prefetch.service.ts`, `tv-remux.service.ts` |
| Media-load ingest       | `services/media-load/src/engine/download/{hls-source,http-torrent,http-request,torrent-attacher,layout}.ts`                                                 |
| Media-load remux        | `services/media-load/src/remux/{remux-command,remux.service,remux.repository}.ts`                                                                           |
| Frontend                | `frontend/src/features/player/{hooks/useSubtitles,ui/SubtitleMenu}.tsx`, i18n `messages/*/subtitles.ts`                                                     |
| Plans (durable record)  | `docs/plans/streaming-mode-plan.md`, `http-subtitles-skip-plan.md`, `hls-subtitle-renditions-plan.md`, `remux-hls-sidecar-carriage-plan.md`                 |
| Ledgers (local scratch) | `.superpowers/sdd/*/progress.md` (not in git)                                                                                                               |

## 12. Previous handoff (2026-12-11) — what still matters

Superseded in full by this document and PRs #144/#145/#148. Still-true warnings from it:
Windows cannot write this branch tree's git index (NTFS-illegal paths); the five bogus
staged deletions it warned about were Windows-index artifacts (`bun.lock`,
`services/sources/tsconfig.json`, `setup-git.sh`, `tsconfig.json`, `turbo.json`) — verify
with `git diff --cached --name-status` before any commit made on Windows. ExFAT copy is
never a build tree. Everything else (CP0–CP4 implementation, defect fixes) shipped via
the Linux rebuild described above.
