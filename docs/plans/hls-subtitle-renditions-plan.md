# HLS Subtitle Renditions Implementation Plan

Status: Draft for approval — no code yet. Written 2026-12-11 from parallel exploration
(media-load ingest / backend sidecar discovery / browser test project) plus CI config.
Builds on PR #145 (`feat/http-subtitle-skip` @ `e915890a`): sidecar-URL subtitles already
ship; this plan adds HLS-native `#EXT-X-MEDIA TYPE=SUBTITLES` renditions via media-load
ingest, closes the browser-suite verification gate, and fixes the hedge-prepare follow-up.

> **For agentic workers: REQUIRED SUB-SKILL:** superpowers:subagent-driven-development.
> Execution: parallel subagent waves per §Execution protocol. Ponytail (full) stays active:
> append sidecars into the existing piece-space/layout machinery, no new storage system,
> no contract change unless a checkpoint proves one necessary.

**Goal:** An HTTP HLS source whose master playlist declares subtitle renditions plays with
those subtitles in the existing player menu — ingested by media-load as layout sidecar
files, discovered/served by the existing backend subtitle pipeline with zero frontend change.

**Architecture:** `HlsReader` learns the chosen variant's subtitle renditions fail-soft per
rendition (expiry propagates as `source_link_expired`). `HttpTorrent` becomes multi-file:
video at offset 0, WebVTT sidecars appended at cumulative offsets in the same piece space
(chunk store, claims, selection, encryption, eviction all already multi-file for torrents).
Sidecars are named `<videoStem>.<lang>[.sdh][.forced].vtt` — backend `matchingSubtitleFiles`
rules are the naming contract (extra tokens silently reject). Backend discovery, candidate
building, ffmpeg extraction, and restart reconstruction then work untouched; the only
backend change is deduping rendition sidecars against `HttpLink.subtitles` duplicates
(same track arriving via both paths).

**Tech Stack:** TypeScript, Bun test (media-load/backend), Vitest unit + storybook browser
projects (frontend), Playwright 1.56.1 pinned chromium-1194.

**Spec:** `docs/plans/http-subtitles-skip-plan.md` §Out of scope (HLS renditions deferred
checkpoint), WP6 in `miauwatch stream/references/streaming-first-implementation-plan.md`.

## Decisions locked (2026-12-11)

1. **Scope:** browser-suite gate closure + HLS renditions + hedge-threading follow-up.
   Performance measurement excluded (needs real providers).
2. **Rendition failures:** fail-soft per rendition (video never blocked by subtitles);
   link expiry (401/403/410) during learning propagates as `source_link_expired`;
   transiently-failed renditions are **not** layout-cached (retry next attach);
   policy refusals (live/encrypted/MAP/oversize) are cacheable.
3. **Pre-feature storages:** append-only layout expansion (existing files' offsets/lengths
   unchanged → expanded file list accepted), so single-file storages gain renditions on
   next attach.

## Global constraints

- Video playback must never fail because a subtitle rendition failed (except expiry,
  which already fails the whole source by design).
- Ingested sidecar paths are deterministic (derived from rendition language/tags + video
  filename stem only — never from signed URLs); candidate reconstruction depends on it.
- Sidecar `length ≤ 2 MiB` and `> 0` (backend matcher + media-load sidecar cap agree).
- Duplicate `(language, tags)` renditions: keep `DEFAULT` first, else playlist order;
  drop the rest at learn time (filename cannot represent them).
- Everything fetched via existing `guardedRequest` (SSRF pinning, per-hop revalidation,
  credential stripping) and `playlist()` helper; subtitle segments inherit link headers
  and mirror failover per segment exactly like video segments.
- No contract change expected: `layout.files[]` already surfaces sidecars. If a checkpoint
  proves one necessary, stop and re-plan that checkpoint before proceeding.
- Backend tests via `bun run test` (`--isolate`); media-load tests via its package script.
- Frontend: zero product-code changes expected (sidecars render as existing `torrent`
  provider candidates — label reads “files”; accepted for v1).

## Review Focus (edge cases the tests must pin)

1. **VTT segment format:** per-segment `WEBVTT` headers / `X-TIMESTAMP-MAP` — raw
   concatenation may mis-time cues through backend ffmpeg extraction. Spike-gated (CP3.1)
   before storage design is frozen: strip segment headers via existing per-segment `skip`
   mechanism if needed; never store a file the extractor mis-times silently.
2. **Expiry mid-learning vs mid-stream:** 401/403/410 on a subtitle playlist/segment →
   `source_link_expired` (link forgotten, backend re-resolves), never a silently
   subtitle-less cache entry.
3. **Policy refusals per rendition:** live (no ENDLIST), encrypted, `EXT-X-MAP` present,
   chunked/no-length segments, >2 MiB total → drop that rendition only.
4. **Naming collisions:** two renditions mapping to same `(lang, tags)` filename → first
   (DEFAULT-preferred) wins; unknown language → `<stem>.vtt` (und) at most one.
5. **Layout-cache poisoning:** transient rendition failure must not cache a video-only
   layout for the process lifetime.
6. **Piece-boundary integrity:** piece spanning video-tail → first sidecar assembles
   byte-exactly from both sources; sidecar-only claims fetch just their pieces.
7. **Re-attach growth:** piece count grows → bitfield prefix preserved (no progress loss);
   persisted single-file layout expands append-only without split-brain (`storage_file`
   rows vs layout JSON must agree).
8. **Duplicate tracks:** same rendition also in `HttpLink.subtitles` → one candidate
   (sidecar wins); embedded TS text track + sidecar same language → both listed (existing
   no-dedup behavior, pinned).
9. **Attach budget:** subtitle segment sizing (16-concurrent probes like video) must fit
   attach timeouts; rendition count/length caps enforced at learn time.
10. **Storage reservation:** +2 boundary pieces per sidecar file in admission math —
    verify a 10-rendition source doesn't spuriously fail admission on small disks.

## Phase 0 — Browser-suite verification gate (bounded)

### CP0.1 Install correct browser + run storybook project

**Files:** none (env only) unless failures implicate branch changes.
**Commands (the trap-avoiding forms):**

- `cd frontend && npx playwright install chromium` — workspace-local Playwright 1.56.1
  (rev 1194). NEVER `bunx playwright` (pulls latest → rev 1234, which Vitest never looks up).
- `npx vitest run --project=storybook`

Steps:

- [ ] Remove partial `~/.cache/ms-playwright/chromium-1194` if present (only `icudtl.dat`);
      install via repo-local binary; verify `chrome-linux/chrome` exists.
- [ ] Run storybook project; record pass/fail per file.
- [ ] Triage failures: branch-caused (e.g. `PlayerControls.stories.tsx` fixture provider
      union lacks `'http-source'` — add a fixture track variant if a story breaks on it)
      → fix in this phase; pre-existing elsewhere → record with evidence (name the files;
      this project has never run in CI — `.github/workflows/ci.yml` only installs browsers
      for e2e/visual jobs, and every package.json test script pins `--project=unit`).
- [ ] Gate: storybook run recorded; any branch-caused failures fixed and re-run green.

## Phase 1 — media-load: parse + learn renditions

### CP1.1 Master playlist rendition capture

**Files:**

- Modify: `services/media-load/src/engine/download/hls-source.ts` (`parseHlsPlaylist`, `ParsedPlaylist`)
- Test: `services/media-load/tests/engine/hls-source.test.ts`

**Produces (frozen):** master parse result gains
`subtitles: Array<{ groupId: string; language?: string; name?: string; uri: string /* resolved absolute */; default: boolean; forced: boolean }>`
containing only renditions whose `GROUP-ID` equals the chosen variant's `SUBTITLES` attribute
(empty when absent). Existing exact-shape test expectation updated deliberately.

- [ ] RED: master with SUBTITLES group → captured (attrs + resolved URIs); variant without
      SUBTITLES attr → `[]`; multiple groups → only chosen variant's group; AUDIO-apart
      refusal unchanged.
- [ ] Implement via existing `attribute()` helper; resolve URIs against final URL like the
      variant path.
- [ ] GREEN: hls-source tests.

### CP1.2 Rendition learning (fail-soft, capped, named)

**Files:**

- Modify: `services/media-load/src/engine/download/hls-source.ts` (`HlsReader.layout`, sizing)
- Test: `services/media-load/tests/engine/hls-source.test.ts`

**Produces (frozen):** layout learning returns video segments + learned renditions:
`{ name: string /* <videoStem>.<lang>[.sdh][.forced].vtt */, language?: string, segments: HlsSegment[] , length: number }[]`.
Caller (`HttpTorrent.start`) supplies the video filename stem. `HlsReader.layout` signature
gains the stem (or a `names` param) — trace callers, keep the change local.

Rules:

- Per rendition: fetch media playlist via existing `playlist()` (guarded); require ENDLIST;
  encrypted → drop; `EXT-X-MAP` present → drop (v1; revisit only with fixture evidence);
  size segments with a VTT sizing variant (no `tsSyncOffset`; byte-range/length logic shared
  where identical); per-rendition `Promise.allSettled`-style isolation — one failure drops
  only that rendition; `LinkRefusedError` propagates (expiry), never swallowed.
- Caps: ≤10 renditions kept; total length per rendition ≤2 MiB else drop; zero-length drop.
- Naming: `<stem>.<lang>[.sdh][.forced].vtt` from LANGUAGE + NAME tags (`SDH`/`CC` in NAME →
  `sdh` token; `FORCED` attr → `forced` token); no language → `<stem>.vtt`; dedupe by
  computed name (DEFAULT-preferred, then playlist order).
- Cache: layout cache stores video-only results ONLY when every dropped rendition was a
  policy refusal; transient fetch failures → do not cache (retry next attach).

- [ ] RED: rendition learn happy path (2 renditions → named segment lists, offsets);
      encrypted/live/MAP renditions dropped individually; dead rendition host → others kept;
      401 on rendition playlist → `LinkRefusedError` propagates; oversize rendition dropped;
      duplicate (lang,tags) → DEFAULT wins; cache not poisoned by transient failure
      (second layout() call retries).
- [ ] GREEN: hls-source tests. **Phase 1 gate: media-load targeted suites green (`hls-source.test.ts`).**

## Phase 2 — media-load: multi-file store + fetch

### CP2.1 HttpTorrent multi-file layout

**Files:**

- Modify: `services/media-load/src/engine/download/http-torrent.ts`, `services/media-load/src/engine/download/torrent-attacher.ts` (openStore site), `services/media-load/src/engine/download/layout.ts` only if prefix-piece helper placement requires
- Test: `services/media-load/tests/engine/http-torrent.test.ts`, `hls-source.test.ts` (single-file expectations updated deliberately)

Rules:

- Files: video at offset 0 (length = video segments total), sidecars appended at cumulative
  offsets. `length` (piece space) = sum. Provider `options.size` compared against **video
  length only**; plain-file (non-HLS) path untouched.
- `select()` per file selects only its overlapping piece range (`prefixPieces` pattern);
  video file selection behavior for existing claims unchanged.
- `PieceBitfield`: copy overlapping prefix of existing bitfield when lengths differ.
- Attacher `openStore` passes full file list + summed length (single site).

- [ ] RED: multi-file start (offsets/lengths, piece count), size-mismatch on video-only
      still `source_changed`, sidecar-mismatch does not trip it, bitfield prefix preserved
      on grown piece count, 10-rendition reservation does not spuriously fail admission
      (boundary pieces per file, capped at pack size).
- [ ] GREEN: http-torrent + hls-source tests.

### CP2.2 Range dispatch across file boundaries

**Files:**

- Modify: `services/media-load/src/engine/download/http-torrent.ts` (`fetchRun`), `services/media-load/src/engine/download/hls-source.ts` (generalize segment read to an arbitrary segment list)
- Test: `services/media-load/tests/engine/http-torrent.test.ts`

Rules:

- `fetchRun` splits requested ranges at file boundaries; video spans read via existing
  `hlsReader.read`, subtitle spans via the rendition's segment list read through the same
  segment-walk/`segmentRequest` logic (mirrors/headers identical). Piece assembly unchanged.
- Subtitle segment runtime failure flows through existing retry/`fail()` machinery (v1:
  same as torrent sidecars — a persistently dead subtitle segment can fail the download;
  pinned by test, revisit only with evidence).

- [ ] RED: boundary piece spanning video→first sidecar byte-exact; sidecar-only claim
      fetches just its pieces; expired subtitle segment → `source_link_expired`.
- [ ] GREEN: http-torrent tests.

### CP2.3 Persistence: append-only layout expansion

**Files:**

- Modify: `services/media-load/src/storage/storage.service.ts` (`updateEncryptedLayout` guard)
- Test: `services/media-load/tests/storage/storage.service.test.ts`

Rules: when a layout update appends files (existing files identical path/offset/length,
new files strictly appended), accept the expanded list, persist, and emit `layoutKnown`
again; any other mutation keeps today's guard (first layout wins, salts-only update).
`recordFiles` upserts must never diverge from persisted layout after this change.

- [ ] RED: pre-feature single-file layout + expanded update → accepted, files persisted,
      readers see sidecars; mutated-offset update → still rejected/ignored as today.
- [ ] GREEN: storage tests. **Phase 2 gate: full media-load suite (`bun run test` in services/media-load per its package.json).**

## Phase 3 — VTT normalization spike + backend verification

### CP3.1 Normalization spike (decision checkpoint, test-first)

**Files:** test fixtures + spike test in media-load and/or backend subtitles tests (placement per existing harness);
production change only if spike dictates (segment `skip` header-strip at learn time in `hls-source.ts`).

- [ ] Fixture: realistic encoder segment set (per-segment `WEBVTT` header + `X-TIMESTAMP-MAP`,
      cues with timestamps) → concatenate raw → run backend extraction
      (`SourceSubtitlesService.getTrack` whole-file path over a layout sidecar fixture) →
      assert cue texts **and timestamps** land correctly in served VTT.
- [ ] Outcomes: (a) raw concat correct → no change, pin with test; (b) headers break timing →
      implement header strip via per-segment `skip` (skip to first cue/`REGION`/`NOTE` line
      end) at learn time + retimestamp test; (c) `X-TIMESTAMP-MAP` offset must be applied →
      store offset-adjusted cue times is out of segment-model reach → stop, re-plan this
      checkpoint with options (normalize at backend extraction instead).
- [ ] Gate: served VTT timestamps verified against fixture input times. **No Phase-2
      storage work is wasted by any outcome** (skip is per-segment metadata already modeled).

### CP3.2 Backend integration + duplicate handling

**Files:**

- Modify: `backend/src/services/subtitles/subtitles.service.ts` (dedupe only)
- Test: `backend/src/services/subtitles/subtitles.service.test.ts`, `source-subtitles.service.test.ts`

- [ ] RED: HLS layout fixture (video `.ts` + `<stem>.en.vtt` + `<stem>.en.sdh.vtt`) →
      discover returns both sidecar candidates with languages/HI from filenames; getTrack
      serves cues; reconstruction after cache clear returns same candidate ids.
      Same-language track in both sidecar and `HttpLink.subtitles` → single candidate
      (sidecar wins); embedded TS text track + same-language sidecar → both listed (pinned
      existing no-dedup behavior).
- [ ] Implement dedupe in `search()` merge: drop `http-source` candidates whose
      (normalized language, hearingImpaired) matches a sidecar candidate. Nothing else.
- [ ] GREEN: backend subtitles suites. **Phase 3 gate: backend subtitles + playback targeted suites green.**

## Phase 4 — Hedge/stand-in prepare threading (parallel track, PR144 follow-up)

### CP4.1 Thread effective transport into hedge + stand-in prepares

**Files:**

- Modify: `backend/src/services/playback/playback-session.service.ts` (`startHedge`, `conversionFreeCandidate` prepare sites)
- Test: `backend/src/services/playback/playback-session.service.test.ts`

Rules: both prepare sites receive the same mode scoping hunts already use
(`modeAcceptSource(effectiveTransport())` and/or preparation `playbackMode` if the
subtitles-branch threading is present at execution time — trace current shape first;
this branch's base already threads `playbackMode` through prepare). Alternative-source
identity matching (`source.id` equality downstream) unchanged.

- [ ] RED: hedge preparation under streaming-effective transport rejects a torrent
      candidate in its acceptSource; conversion-free candidate likewise.
- [ ] GREEN: playback-session suites. (Parallel-safe with Phases 1–3: disjoint files.)

## Phase 5 — Full gates + PR

### CP5.1 Full verification

- [ ] Media-load full suite; backend full suite; sources full suite (untouched regression);
      frontend unit full; storybook project re-run (Phase 0 env); root `check:ts` forced;
      prettier clean on touched files.
- [ ] Security spot-check list: subtitle playlist/segment fetches all via `guardedRequest`;
      no new unguarded fetch paths; caps enforced (count/size); expired-link propagation
      tested; no URLs in logs.
- [ ] Stacked PR from `feat/http-subtitle-skip` head: new branch
      `feat/hls-subtitle-renditions`, base `feat/external-stream-sources` upstream
      (same stacking pattern as #145; diff shrinks as #144/#145 merge).

## Execution protocol (locked by request 2026-12-11)

- **Subagent-driven, parallel where file-disjoint:** Phase 0 in-session first.
  Wave 1: Phase 1 (media-load hls-source) ∥ Phase 4 (playback-session).
  Wave 2: Phase 2 (media-load http-torrent/storage) ∥ CP3.1 spike (after CP1.2 shapes
  freeze). Wave 3: CP3.2. Phase 5 in-session.
  One implementer per task; controller re-runs every gate before advancing;
  **any red stops the wave** — fix in the owning task, re-run targeted + affected suites,
  only then proceed. No commit by implementers (controller commits per checkpoint,
  explicit paths); task review (spec + quality) after each checkpoint.
- **Ponytail full:** no new storage system (append into piece space), no contract change
  expected, no frontend product changes, no backend changes beyond CP3.2 dedupe.
  Deliberate simplifications get `ponytail:` ceiling comments (MAP-rendition drop,
  runtime subtitle-failure kills download like torrent sidecars).

## Out of scope

- HLS subtitle renditions with `EXT-X-MAP` init segments (v1 drops them; revisit with fixture).
- Live/encrypted HLS (already refused for video; renditions inherit refusals).
- ASS/styled renditions (WebVTT only from HLS; ASS remains sidecar-URL/torrent only).
- TV remux carriage of HLS sidecars (remux plan is embedded-track based; separate follow-up).
- Performance measurement (needs real providers; fixture harness alone would mislead).
- Changing the `torrent` provider label for sidecars (“files”) — accepted v1 cosmetics.
