# Remux HLS Sidecar Carriage Implementation Plan

Status: Draft for approval — no code yet. Written 2026-12-12 from parallel exploration
(media-load remux / backend tv-remux plan / frontend consumption). Builds on PR #147
(`feat/hls-subtitle-renditions`): HLS WebVTT renditions are ingested as layout sidecars
and already reach TV playback via the custom cue pipeline; this plan carries them
_into_ the TV remux output as well.

> **For agentic workers: REQUIRED SUB-SKILL:** superpowers:subagent-driven-development.
> Execution: parallel subagent waves per §Execution protocol. Ponytail (full) stays
> active: extend the existing plan/loopback/argv machinery, no new storage system.

**Goal:** When a remux is built for a source whose layout contains subtitle sidecar files
(HLS-ingested `.vtt` renditions today; torrent sidecars benefit identically), those tracks
are carried into the remux as `s<N>.vtt` outputs (normalized per-file first), so the remux
is self-contained — the prerequisite for the future original-deletion phase
(`docs/plans/tv-remux-plan.md`) and for native-rendition playback later.

**Architecture:** One optional contract discriminator on `RemuxSubtitleTrack`
(`source: {kind:'embedded'} | {kind:'file', path}`) — embedded tracks unchanged.
Backend `TvRemuxService` merges layout sidecars (from existing `discover()`) into the plan
with sequential `subtitleIndex` allocation past embedded indices. Media-load serves each
external file over its loopback by index token, pre-normalizes it with its own ffmpeg
spawn (fail-soft per file), and maps it as an extra input in `remuxArgs`. Everything
downstream (store/settle/verify/status/route serving) keyes off the sidecar map unchanged.
Completed remuxes whose external set changes are requeued.

**Tech Stack:** TypeScript, Bun test (media-load/backend), contract versioning per
`packages/service-contracts/src/media-load.ts` conventions.

**Spec:** `docs/plans/hls-subtitle-renditions-plan.md` §Out of scope (this follow-up),
`docs/plans/tv-remux-plan.md` (remux design; original-deletion pairing at its L98–99).

## Decisions locked (2026-12-12)

1. **Full carriage now**, despite no user-visible change today (frontend custom pipeline
   already serves HLS sidecars on remux sessions from the original layout). Carriage is
   preservation for original-deletion + future native rendition playback.
2. **Bad external VTTs are isolated by per-file pre-normalization** in media-load: each
   external file gets its own ffmpeg normalization spawn (the backend extraction shape);
   a failure drops only that track from the job's expected set. Never fail the whole
   remux for a subtitle file.
3. **Requeue on change:** when the external set in a new plan differs from a stored
   queued/running/complete remux row, the row is reset and rebuilt (precedent:
   MPEG-TS rebuild migration). Embedded-only plan changes keep today's upsert semantics.

## Global constraints

- Audio gate unchanged: a remux exists only when audio needs conversion
  (`remuxPlan` returns null otherwise). Subtitle carriage alone never triggers a remux.
- Embedded tracks: include-all-mappable precedent unchanged (no language/preference filtering).
- External tracks: include-all discoverable layout sidecars (`.vtt` from HLS renditions;
  `.srt/.ass/.ssa` torrent sidecars benefit identically), capped so total sidecars
  (embedded + external) stay ≤ 999 (route regex `s\d{1,3}`) — allocation stops at cap.
- Loopback inputs are addressed by index token (`sub0`, `sub1`, …), never by layout path
  (paths contain `/`, spaces, unicode; loopback splits on `/`).
- Normalization success is required per external track before the main job; the job's
  expected sidecar set = embedded plan tracks + successfully normalized externals.
  `RemuxStatus.subtitles` always reflects what was actually written.
- No frontend product changes (custom cue pipeline unchanged; remux sidecars remain
  unconsumed by the frontend in this milestone — verified by grep at Phase 5).
- Backend tests via `bun run test` (`--isolate`); media-load via its package script.

## Review Focus (edge cases the tests must pin)

1. **Timestamp alignment across inputs (spike-gated, CP0.1):** external VTT cue times vs
   TS video `start_time` (~1.4 s typical) under multi-input ffmpeg — measured, not assumed.
   Reset-style cue encoders (`X-TIMESTAMP-MAP` offsets) are the known-hard case from the
   CP3.1 spike; normalization output timestamps must be verified against video timeline.
2. **Bad external file isolation:** malformed/empty/garbage VTT → track dropped, remux
   completes, status lists only written sidecars.
3. **Name allocation collisions:** embedded indices include dropped kinds (gaps);
   external allocation starts at max(embedded)+1 — never 0-restart (route/store overwrite).
4. **Completeness gating:** job waits (existing 60 s retry loop) until video AND each
   external sidecar `isFileComplete`; a sidecar that never completes must not hang the
   queue forever — trace the existing wait semantics and pin behavior.
5. **Rebuild churn:** external-set change on a _queued/running_ row vs _complete_ row —
   reset semantics (files deleted? status transitions?) pinned; no silent plan divergence
   between `remux` row JSON (encrypted) and `remux_file` rows.
6. **Version skew:** older media-load ignoring `source` discriminator must not corrupt
   embedded handling (absent = embedded default); contract `since` annotations updated.
7. **Normalization spawn cost/failure modes:** per-file ffmpeg spawn failure classifications
   (binary missing = infra fail of whole job? vs per-file drop) — decide in CP2.3 from
   existing spawn-failure handling precedent.
8. **Styled/image externals:** `.ass` externals have no font attachments from the layout
   (discover gives torrent tracks no fonts) — v1: carry `.vtt`/`.srt`→webvtt only; `.ass`
   externals map through existing styled path but fonts absent (document; menu path via
   original extraction remains authoritative for styled fidelity). `.ssa` same as `.ass`.

## Phase 0 — Timestamp-alignment spike (decision gate)

### CP0.1 Multi-input remux timestamp spike

**Files:** spike test in `services/media-load/tests/remux/` (fake-ffmpeg harness extended
or real-ffmpeg gated test per `remux.service.test.ts` patterns); **no production change in
this checkpoint** unless outcome (a) trivially proves current shapes safe.

- [ ] Build fixture: short TS video segment set with known `start_time` (real ffmpeg
      generated or existing remux fixtures) + external continuing-style VTT (CP3.1 fixture
      style) + reset-style VTT (segment-relative cues + `X-TIMESTAMP-MAP`).
- [ ] Run the exact proposed multi-input argv shape (`-i video -i sub.vtt … -map 1:s:0
    -c:s webvtt -f webvtt`) with the local ffmpeg; measure output cue timestamps vs video
      timeline for both styles.
- [ ] Also measure: per-file normalization spawn (standalone `ffmpeg -i sub.vtt -c:s webvtt`)
      output timestamps for both styles (does standalone extraction retime correctly?).
- [ ] **Gate decision recorded in report:** (a) multi-input alignment correct for both
      styles → CP2.2 direct map; (b) alignment off by input start_time → normalization
      spawn must also shift (measure shift amount/mechanism: `-output_ts_offset`? cue
      rewrite in `toWebVtt` style?); (c) reset-style unfixable by shift → policy-drop
      reset-style lanes at learn time (detect `X-TIMESTAMP-MAP` with LOCAL reset +
      segment-relative cues) and document. Phase 2 design freezes from this outcome.

## Phase 1 — Contract + backend plan

### CP1.1 Contract: external track discriminator

**Files:**

- Modify: `packages/service-contracts/src/media-load.ts` (`RemuxSubtitleTrack` ~L298–309)
- Test: contract compile via `bun run build:libs` + backend/media-load typecheck (shape-only checkpoint)

**Produces (frozen):**

```ts
source?: { kind: 'embedded' } | { kind: 'file'; path: string }
```

Absent = embedded (persisted plans stay valid). `subtitleIndex` semantics unchanged
(position among the file's subtitle streams for embedded; allocator-assigned for externals).
Contract version/`since` annotations updated per file conventions (check how `requestRemux`
since:2 / contract 1.4 evolved; follow it).

- [ ] Add field + docs (external = layout sidecar file, path is a layout path, never a URL).
- [ ] GREEN: build:libs + typecheck all consumers.

### CP1.2 Backend plan merge (TvRemuxService)

**Files:**

- Modify: `backend/src/services/playback/tv-remux.service.ts` (`remuxPlan` + callers),
  `backend/src/services/subtitles/source-subtitles.service.ts` (surface `forced` on `SourceSubtitle` if trace shows token currently discarded — extend type + mapping, minimal)
- Test: `backend/src/services/playback/tv-remux.service.test.ts`

**Interfaces:** `remuxPlan(probe, sidecars?)` — optional second param (embedded-only callers
unchanged). Sidecar input shape = discover()'s torrent-provider tracks
(`{path, language, hearingImpaired, styled, release}` + new `forced`).

Rules:

- Inject `SourceSubtitlesService` (narrow `Pick<…,'discover'>`) into TvRemuxService;
  callers (`existing/request/requestWhenDownloaded`) resolve sidecars via `discover(target)`
  filtered to `provider === 'torrent'`, non-speculative (prepares/downloads sidecar bytes —
  the completeness mechanism CP2.3 relies on).
- Allocation: externals get `subtitleIndex` starting at `max(embedded indices)+1`
  (0 when none), sequential in discover order; total tracks capped at 999 (drop extras,
  log nothing — existing silent-drop precedents for unmapped kinds).
- Mapping: `.vtt`→`{kind:'text', codec:'webvtt'}`, `.srt`→`{kind:'text', codec:'subrip'}`,
  `.ass/.ssa`→`{kind:'styled', codec:'ass'}`; language via existing `languageKey`;
  `title` = release; `isDefault: false`; `forced` from token; `hearingImpaired` as-is.
- Audio gate untouched: sidecars never cause a remux by themselves (plan still null when
  audio needs no conversion) — pin with test.

- [ ] RED: probe with embedded subs + discover sidecars → merged plan (indices continue,
      kinds mapped, forced/HI flags); no-conversion-needed probe + sidecars → still null;
      cap behavior at 999 total.
- [ ] GREEN: tv-remux tests + backend typecheck.

## Phase 2 — media-load execution

### CP2.1 Loopback multi-input serving

**Files:**

- Modify: `services/media-load/src/remux/remux.service.ts` (`handle()` GET branch)
- Test: `services/media-load/tests/remux/remux.service.test.ts`

Rules: GET/HEAD `sub<N>` (index token only, regex-bounded) → `readSource(sourceId, planExternalPath, range)`
via existing `file-streamer` path; validate the path is in the plan's external set for this
job (never serve arbitrary layout paths by token alone — token maps through the job record);
Range forwarding inherited.

- [ ] RED: token serves correct file bytes+range; unknown token → 404-class error;
      path traversal tokens rejected.
- [ ] GREEN: remux.service tests.

### CP2.2 remuxArgs multi-input + name allocation

**Files:**

- Modify: `services/media-load/src/remux/remux.service.ts` (job sidecar map construction),
  `services/media-load/src/remux/remux-command.ts` (`remuxArgs`, `sidecarFor`)
- Test: `services/media-load/tests/remux/remux-command.test.ts`, `remux.service.test.ts`

Rules: inputs `-i` main then `-i` per external (loopback sub<N> URLs); externals map
`<inputIdx>:s:0` → webvtt output `s<subtitleIndex>.vtt` (allocator from plan);
embedded mapping untouched. Fake-ffmpeg harness extended to fetch external inputs
(its current single-input fetch would need the second `-i` served — extend fake or gate
real-ffmpeg test per spike outcome).

- [ ] RED: argv shape with 2 externals (indices/names exact); embedded-only argv unchanged
      (existing exact-string tests); fake-ffmpeg end-to-end job with external produces
      `s2.vtt` in status.
- [ ] GREEN: remux suites.

### CP2.3 Normalization pre-pass + completeness gating

**Files:**

- Modify: `services/media-load/src/remux/remux.service.ts` (job run path: normalize → expected set → verify)
- Test: `services/media-load/tests/remux/remux.service.test.ts`

Rules (freeze from CP0.1 outcome):

- Before main spawn, for each external: normalization spawn (standalone ffmpeg webvtt→webvtt
  via loopback `sub<N>` input, output via loopback PUT to a staging name or temp buffer —
  trace existing loopback PUT mechanics and reuse). Failure → drop track (remove from
  expected set + plan sidecar map), continue job. Infra failures (ffmpeg binary missing)
  follow existing spawn-failure precedent — trace and pin.
- Job start gate: `isFileComplete` for video AND each external path (existing 60 s retry
  loop absorbs not-yet-complete; pin the wait behavior + eventual run).
- `verify()` expected set = embedded sidecars + normalized externals; `status().subtitles`
  reflects written files (existing mechanics).
- Apply CP0.1 outcome (b) shift inside normalization if spike dictates.

- [ ] RED: bad-VTT external → dropped, job completes with embedded-only sidecars;
      incomplete external → job waits then runs when complete; normalization timestamp
      assertions from spike fixture.
- [ ] GREEN: remux suites. **Phase 2 gate: full media-load suite green.**

### CP2.4 Rebuild invalidation on external-set change

**Files:**

- Modify: `services/media-load/src/remux/remux.service.ts` (`request()` upsert path) and/or `remux.repository.ts`
- Test: `services/media-load/tests/remux/remux.service.test.ts`

Rules: compare incoming plan's external set (paths+indices) with stored plan JSON;
difference on a queued/running/complete row → reset row to queued with new plan and
discard existing sidecar files via existing `discard()` mechanics; identical set → today's
upsert semantics untouched. Embedded-only changes keep current behavior (pinned).

- [ ] RED: complete remux + new external in plan → requeued, old sidecars gone, rebuilt
      status includes new `s<N>.vtt`; identical plan → no reset (existing tests).
- [ ] GREEN: remux suites.

## Phase 3 — Backend integration verification

### CP3.1 End-to-end plan→status→read test

**Files:** tests only (`backend/src/services/playback/tv-remux.service.test.ts`,
`backend/src/routes/stream.audio.test.ts` extensions as needed).

- [ ] RED/GREEN: requestRemux with external sidecar (mocked media-load client capturing plan)
      → status subtitles include allocated `s<N>.vtt` → `readRemux` bytes served →
      stream route serves it by name (existing regex) with correct content type.
- [ ] Regression: embedded-only plans byte-identical to today; audio-gate nulls unchanged.

## Phase 4 — Hardening minors (batch, parallel-safe with Phase 2)

### CP4.1 Small fixes from final-review ledger

**Files:** `services/media-load/src/engine/download/http-torrent.ts`, `hls-source.ts` (+ tests)

- [ ] `start()` idempotency with renditions: keep provider-reported size in its own field;
      second `start()` must not compare video length against summed total. Test: double-start
      with renditions does not raise `source_changed`.
- [ ] Learn-time language validation: `und-US`/invalid primaries that the backend matcher
      rejects → treat as no-language at naming (validate Intl primary subtag at learn).
- [ ] Early-exit VTT sizing once cumulative >2 MiB (stop probing further segments of that
      rendition; drop it) — bounds pathological attach cost.

## Phase 5 — Full gates + PR

### CP5.1 Verification + stacked PR

- [ ] Media-load full, backend full, sources full (untouched regression), frontend unit
      full + storybook spot re-run (`PlayerControls` stories), root `check:ts` forced,
      prettier clean on touched files.
- [ ] Security spot-check: loopback tokens cannot traverse (`sub<N>` regex + plan-set
      membership), no new unguarded fetch paths (normalization spawns read only via
      loopback/file-streamer), caps enforced (999 sidecars, 2 MiB, ≤10 renditions by ingest).
- [ ] Stacked PR: branch `feat/remux-hls-sidecars` from `feat/hls-subtitle-renditions` tip,
      base upstream `feat/external-stream-sources` (same stacking pattern as #145/#147).

## Execution protocol (locked by request 2026-12-12)

- **Subagent-driven, parallel where file-disjoint:** Phase 0 spike first (alone — it gates
  Phase 2 design). Wave 1: CP1.1 ∥ CP1.2 (contract shape frozen above) ∥ Phase 4 minors
  in hls-source/http-torrent naming+start (disjoint from contract/backend files; sequence
  CP4.1's http-torrent start() fix BEFORE CP2.1 touches http-torrent.ts if both land in
  the same wave — same agent or ordered commits).
  Wave 2: CP2.1+CP2.2 (remux.service/command), then CP2.3 (same files, sequential),
  then CP2.4. Wave 3: CP3.1. Phase 5 in-session.
- One implementer per task; controller re-runs every gate; **any red stops the wave** —
  fix in owning task, re-run targeted + affected suites, only then advance.
  Implementers do not commit (controller commits per checkpoint, explicit paths).
- **Ponytail full:** no new storage, no route changes, no frontend changes; normalization
  reuses the proven standalone-extraction shape; deliberate v1 ceilings (MAP-adjacent
  reset-style renditions policy-dropped at learn if spike outcome (c); styled externals
  without fonts) get `ponytail:` comments naming upgrade paths.

## Out of scope

- Native AVPlay `TEXT` rendition consumption (needs on-device Tizen verification; custom
  cue pipeline remains the TV subtitle path — follow-up when a device/test rig exists).
- Declaring `#EXT-X-MEDIA TYPE=SUBTITLES` in remux output playlists (master-playlist
  rework; only needed for native consumption above).
- Serving remux sidecars to the frontend (menu keeps reading the original until the
  original-deletion phase; then this carriage becomes the load-bearing copy).
- ASS font attachment carriage for external styled tracks (fonts remain embedded-only).
- Live/encrypted/MAP-init HLS renditions (inherit video refusals).
