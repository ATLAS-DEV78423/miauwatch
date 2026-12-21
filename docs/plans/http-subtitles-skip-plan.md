# HTTP Source Subtitles + Skip Times Implementation Plan

Status: Implemented. Merged as #145 into `feat/external-stream-sources` (2026-12-19), then
squash-landed on `main` via #143 (2026-12-20, `ef57b2b0`). The deferred HLS-rendition
checkpoint (§Out of scope) is implemented on the open PR #147. See `streaming-status.md`.
Originally written 2026-12-11 from parallel codebase exploration
(sources service / backend delivery / frontend player) plus the original WP6 design in
`miauwatch stream/references/` (`streaming-first-implementation-plan.md:149-161`,
`streaming-first-end-to-end-plan.md:93-102`, blocker B5).

> **For agentic workers: REQUIRED SUB-SKILL:** superpowers:subagent-driven-development.
> Execution: parallel subagent waves per §Execution protocol. Ponytail (full) stays active:
> reuse existing plumbing, no DB schema change, no new services, no frontend player changes
> for skip.

**Goal:** HTTP sources can carry provider-supplied subtitle tracks and intro/credits skip
windows. Subtitles appear in the existing subtitle menu and play through the existing
grant-gated track endpoint; skip windows land in the existing four `PlaybackDelivery`
fields and drive the existing player prompts.

**Architecture:** Contract `sources` 1.9 adds `subtitles` and `skip` to `HttpLink` (sealed
inside the existing `httpRef`, resolved at playback time via `resolveHttp` — URLs are
secrets and short-lived, never persisted raw, never sent to the client). The sources
service validates and caps both at ingestion (Stremio standard `subtitles` array plus the
private `behaviorHints.miauwatch` extension, mirroring `mirrors`/`stripPrefixUntilTsSync`).
Backend `SubtitlesService` lists external tracks as a new candidate provider and proxies
bytes through an SSRF-guarded fetch + existing `toWebVtt` conversion + disk cache (the
OpenSubtitles pattern). Skip windows merge into `chapterFields()` output with precedence
over probe chapters, validated/clamped against duration.

**Tech Stack:** TypeScript, Bun test (sources/backend), Vitest (frontend), Zod contracts.

**Spec:** `miauwatch stream/references/streaming-first-end-to-end-plan.md` §WP6 sketch
(lines 93–102), `streaming-first-implementation-plan.md` WP6 (lines 149–161), blocker
resolutions B5 (skip = second producer, code names `credits*` win over `skip.outro`).

## Decisions locked (2026-12-11)

1. **Subtitle scope:** sidecar URLs first (Stremio standard + miauwatch extension).
   HLS `#EXT-X-MEDIA TYPE=SUBTITLES` renditions are **out of scope** — deferred checkpoint
   (plan §Out of scope), needs media-load ingest layout work.
2. **Skip home:** on `HttpLink`, resolved at playback. No `SourceCandidate` field, no DB
   column/migration. Backend consumers call `resolveHttp` at subtitle-search and
   session-creation time.
3. **Formats:** WebVTT + SRT only (existing `toWebVtt`). ASS/styled external tracks dropped
   at ingestion (contract format union excludes them).

## Global constraints

- Invalid metadata is **ignored safely** (WP6 acceptance): bad tracks/windows drop
  individually; media playback never fails because of subtitles/skip. Fail-soft everywhere.
- Never persist or log raw subtitle URLs/headers; never send them to the client
  (candidate DTO has no URL field — keep it that way, assert in tests).
- Subtitle bytes require the same SSRF policy as media (`services/media-load/src/engine/download/http-request.ts` semantics): http/https only, no userinfo, public-IP resolution, manual redirects re-validated per hop, credentials stripped cross-origin, size/time caps. The backend `RequestService` has **no** SSRF guard — do not use it for provider URLs.
- `httpSourceHash` identity excludes subtitles/skip (link refresh must not fork identity).
- Sealed-ref budget: `httpRefSchema` caps at 32 000 chars. Enforce a cumulative subtitle
  budget at ingestion; if a sealed ref would overflow, drop subtitles, never the media link.
- Torrent sources unchanged: no external candidates, chapter-derived skip unchanged.
- Run backend suites with `--isolate` (via `bun run test`); new tests use temp-file DBs.
- Frontend: no new delivery fields — skip reuses the existing four seconds fields, so the
  realtime Zod delivery schema needs no change. Verify this stays true.

## Review Focus (edge cases the tests must pin)

1. **Expiring signed subtitle URL** between search and track fetch → re-resolve once
   (`resolveHttp` again), retry; still failing → track 404, player shows no subtitles,
   media unaffected.
2. **SSRF:** subtitle URL pointing at loopback/private/link-local/metadata addresses, DNS
   names resolving there, redirects to them, userinfo URLs → rejected at **both** ingestion
   validation and backend fetch guard (defense in depth). Residual DNS-rebinding TOCTOU in
   the backend fetcher is documented in code (`ponytail:` comment) — media-load pins IPs,
   the backend fetch validates resolved IPs per hop but cannot pin; upgrade path noted.
3. **Malformed/oversized subtitle bodies** (garbage bytes, >2 MiB, HTML error pages) →
   conversion sanitizes; oversize aborts fetch; result is an empty/failed track, not a
   broken player.
4. **Invalid skip windows:** negative, NaN/Infinity, `end <= start`, `start >= duration`,
   intro longer than 10 min, credits end beyond duration → drop the window (per-field:
   bad intro never kills good credits), fall back to chapter-derived values.
5. **Duplicates:** same track offered via Stremio standard array and miauwatch extension,
   or repeated entries → dedupe by (language, label, URL pathname). Count capped at 10.
6. **Sealed-ref overflow:** many/long subtitle URLs → subtitles dropped, media candidate
   still returned and playable.
7. **Provider gone at resolve time** (`resolveHttp` → `not_found`): no external candidates,
   no external skip; embedded/probe paths unaffected.
8. **Restart/cache loss:** external candidates reconstruct deterministically
   (no in-memory-only state), and `fileId` is stable across resolves of refreshed signed
   URLs (derived from provider, source hash, track id/label/language, URL **pathname** —
   never the query token).

## Phase 1 — Contract + sources service (no user-visible change)

### CP1.1 Contract 1.9 types

**Files:**

- Modify: `packages/service-contracts/src/sources.ts` (`HttpLink` L31–52, contract version L306)

**Produces (exact shapes, frozen for parallel waves):**

```ts
export interface HttpSubtitle {
  /** Provider-side id when it gives one (Stremio subtitle id). */
  id?: string;
  /** ISO/BCP47 language code when known; absent renders as undetermined. */
  language?: string;
  label?: string;
  format: 'vtt' | 'srt';
  url: string;
  headers?: Record<string, string>;
}
export interface SkipWindow { start: number; end: number; } // seconds
// HttpLink additions:
subtitles?: HttpSubtitle[];
skip?: { intro?: SkipWindow; credits?: SkipWindow };
```

Steps:

- [ ] Add types + fields, bump contract to `'1.9'`, doc comments (since 1.9, resolved-at-playback, never persisted raw).
- [ ] `bun run build:libs` + sources/backend typecheck green.

### CP1.2 Ingestion validation in http-link.ts

**Files:**

- Modify: `services/sources/src/normalize/http-link.ts`
- Test: extend `services/sources/tests/http-sources.test.ts` (or new `http-link.test.ts` beside existing normalize tests — follow existing placement)

**Interfaces:** consumed by CP1.3; `httpLink(url, headers, extras)` extras gain `subtitles?`/`skip?`.

- [ ] RED tests: valid VTT+SRT tracks kept for `format:'file'` links (regression for the
      L54 early-return dropping extras); ASS/unknown-format tracks dropped; non-http(s) and
      userinfo URLs dropped; headers cleaned by existing allowlist; >10 tracks capped;
      duplicates deduped; language sanitized (invalid → undefined, track kept);
      cumulative URL budget enforced; skip: valid intro/credits kept, negative/NaN/
      unordered dropped per-window, intro >600s dropped.
- [ ] Implement parser **before** the file-format early return. Extract the existing
      header-cleaning into a shared `cleanHeaders()` used for link and per-track headers
      (ponytail: one cleaner, two callers). Explicitly copy new fields into **both** return
      shapes (the `expiresAt` dead-field bug is the cautionary tale).
- [ ] GREEN: `bun test tests/http-sources.test.ts` (name per placement) + sources typecheck.

### CP1.3 Stremio ingestion

**Files:**

- Modify: `services/sources/src/providers/stremio/stremio.ts` (`streamSchema`, `urlStreamToResult`)
- Test: `services/sources/tests/stremio.test.ts`

- [ ] RED tests: addon stream with standard `subtitles: [{id:'en', url:'…/en.srt'}]` →
      candidate's resolved link carries the track (format sniffed from extension, language
      from slug-shaped id); `behaviorHints.miauwatch.subtitles`/`skip` pass through;
      standard+extension duplicates deduped; torrent streams unchanged (subtitles ignored
      this milestone).
- [ ] Implement: declare `subtitles` in the stream schema; merge standard + extension
      tracks into extras for `httpLink`.
- [ ] GREEN: stremio tests + transport-mode tests.

### CP1.4 Sealing + resolve round-trip

**Files:**

- Modify: `services/sources/src/service.ts` (`sealedLinkSchema` L66–76)
- Test: `services/sources/tests/http-sources.test.ts` (extend the resolveHttp test) +
  `services/sources/tests/transport-mode.test.ts` (candidate survives search)

- [ ] RED tests: candidate → `resolveHttp` returns subtitles + skip intact (proves the
      sealed schema doesn't strip them); oversized subtitle set → candidate still returned,
      `resolveHttp` succeeds without subtitles, media fields intact.
- [ ] Implement: `subtitles: z.unknown().optional()`, `skip: z.unknown().optional()` in
      sealedLinkSchema; size guard in `toCandidate` (if `httpRef` would exceed budget,
      re-seal link without subtitles — media never sacrificed for subtitles).
- [ ] GREEN + **Phase 1 gate: full sources suite `bun test` green, `bun run build:libs`, root `check:ts`.**

## Phase 2 — Backend (subtitles list/bytes + skip merge)

Runs after Phase 1. CP2.1 and CP2.3 and Phase 3 are file-disjoint → parallel wave.
CP2.2 follows CP2.1 (same file). Contract shapes from CP1.1 are the frozen interface.

### CP2.1 External subtitle candidates (list)

**Files:**

- Modify: `backend/src/routes/subtitles.types.ts` (provider union += `'http-source'`),
  `backend/src/services/subtitles/subtitles.service.ts` (internal union, `search()`, candidate record/reconstruction)
- Test: `backend/src/services/subtitles/subtitles.service.test.ts`

**Interfaces produced:** candidate `provider: 'http-source'`, stable `fileId` =
`sha1(source.hash + (track.id ?? language+label) + url pathname)` (hex), `language`
(track.language ?? `'und'`), `release` = track label ?? filename-ish, `hearingImpaired`
from label containing `[sdh]`/`sdh` (case-insensitive), `styled: false`, `trusted: false`,
`match: 'file'`.

- [ ] RED tests: http source with resolved subtitles → candidates listed with stable
      fileIds (two resolves of changed signed URLs → same fileId); torrent source → none;
      `resolveHttp` failure → no external candidates, local ones still listed;
      reconstruction: fresh service instance (cache cleared) still authorizes the track via
      deterministic rebuild branch in `authorizedCandidate()`.
- [ ] Implement: in `search()`, after local discovery, when target source is http,
      `resolveHttp(source.url)` → map tracks to candidates. Deterministic-id branch in
      `authorizedCandidate()` mirroring the local-rediscovery branch (load source, resolve,
      find track by fileId).
- [ ] GREEN: subtitles service tests.

### CP2.2 Guarded fetch, conversion, cache (bytes)

**Files:**

- Create: `backend/src/services/subtitles/external-subtitle-fetch.ts` (guarded fetch, unit-testable without HTTP server)
- Modify: `backend/src/services/subtitles/subtitles.service.ts` (`getTrack()` branch, disk cache like OpenSubtitles `loadStoredTrack`)
- Test: `backend/src/services/subtitles/external-subtitle-fetch.test.ts`, `subtitles.service.test.ts`

- [ ] RED tests (fetch guard): private/loopback/link-local IP literal rejected; hostname
      resolving to private IP rejected (injectable resolver); redirect to private rejected; >3 redirects rejected; userinfo URL rejected; non-http(s) rejected; cross-origin
      redirect strips `cookie`/`authorization`/`referer`; body >2 MiB aborted; timeout abort.
      (Track-level): SRT body → served VTT via existing `toWebVtt`; garbage body → empty
      track not crash; expired URL (403) → fresh `resolveHttp` + retry once → success;
      second 403 → 404; non-ASCII cue text (Unicode) survives conversion intact.
- [ ] Implement guarded fetch (dns lookup-all → every address must be public; manual
      redirects ≤3 re-validated per hop; per-track headers through the same allowlist
      strip-cross-origin rules; `ponytail:` comment naming the rebinding residual and the
      media-load pinning upgrade path). Cache converted VTT on disk keyed by fileId
      (`DATA_DIR/subtitles/http-sources/`), mirroring OpenSubtitles cache.
- [ ] GREEN: fetch + subtitles tests. **Security self-check:** grep that no raw URL is
      logged or returned in candidate DTOs.

### CP2.3 Skip merge into PlaybackDelivery

**Files:**

- Modify: `backend/src/services/playback/audio-playback.service.ts` (`chapterFields()` L242–256, `deliveryFromProbe()`),
  `backend/src/services/playback/playback-session.service.ts` (resolve skip per selected source; pass into delivery builders — trace exact call chain first: `knownDelivery` / `deliverWhenProbed`)
- Test: `backend/src/services/playback/audio-playback.service.test.ts`, playback-session tests

**Interface:** `externalSkip?: { introStartSeconds?; introEndSeconds?; creditsStartSeconds?; creditsEndSeconds? }` derived from `HttpLink.skip` (intro→intro*, credits→credits*).

- [ ] First trace the exact delivery call chain (`knownDelivery`/`deliverWhenProbed` →
      `deliveryFromProbe`) and record where the per-source skip is threaded; no guessing.
- [ ] RED tests: external intro beats chapter intro; external credits beats chapter
      credits; each pair independent (external intro + chapter credits coexist); invalid
      windows dropped per-field with chapter fallback (negative, NaN, end≤start,
      start≥duration, intro >600s); credits end clamped to duration; credits start-only →
      only `creditsStartSeconds` set (next-episode semantics preserved); torrent source →
      no external values; `resolveHttp` failure → chapter values only.
- [ ] Implement: pure `mergeExternalSkip(chapterFields, external, durationSeconds)`
      helper in audio-playback.service (unit-testable); session service resolves skip for
      the **selected** source (per-attempt, cached per sourceId in the create closure —
      alternatives/retries re-resolve for their source), passes to both initial and
      pending-delivery paths.
- [ ] GREEN: audio-playback + playback-session tests.

**Phase 2 gate:** `bun run test` in backend targeted areas
(`subtitles/`, `audio-playback`, `playback-session`, `source/`) green → then full backend suite.

## Phase 3 — Frontend (menu classification + labels)

File-disjoint from Phase 2 → same parallel wave, after CP1.1 interface freeze.

### CP3.1 Provider kind in menu + classification

**Files:**

- Modify: `frontend/src/features/player/ui/SubtitleMenu.tsx` (`isLocal` L96, source label L123–128),
  `frontend/src/features/player/hooks/useSubtitles.ts` (`isLocal` L41),
  `frontend/src/shared/i18n/messages/{en,it,lt}/subtitles.ts` (new key)
- Test: `frontend/src/features/player/ui/SubtitleMenu.test.tsx`, `useSubtitles.test.tsx`

**Decision:** `'http-source'` is **non-local** (server-fetched like online): affects the
“nothing found online” note and `replaceLanguageCandidates`. Label: “From this source” /
IT “Da questa fonte” / LT “Iš šio šaltinio”.

- [ ] RED tests: menu shows source label for http-source candidate; external candidate is
      auto-selected when it matches the persisted language choice (stable fileId restore);
      embedded still preferred over external for same language (existing ordering);
      “nothing online” note semantics with only-external candidates (pin whichever behavior
      the classification produces, explicitly).
- [ ] Implement: provider label branch + i18n keys ×3 locales; classification in both
      `isLocal` copies (check for a shared helper first — reuse if one exists).
- [ ] GREEN: menu + useSubtitles tests + frontend typecheck for touched files.
      **No changes** to `usePlaybackPrompts`, realtime delivery schema, or PlayerView
      (verify by grep/diff — skip flows through existing fields).

**Phase 3 gate:** targeted frontend tests green.

## Phase 4 — Integration, hardening, full verification

### CP4.1 End-to-end fixture test (backend level)

- [ ] Test: fake sources-client `resolveHttp` returning subtitles+skip → subtitle search
      lists external candidate → track GET returns converted VTT → session delivery carries
      external skip overriding chapters. Covers Review Focus #1/#7/#8 in one flow.
- [ ] Torrent regression: same flow with torrent source → no external candidate, chapter
      skip intact (explicit assertions).
- [ ] Seek-sync spot check: external track cues land on the existing TextTrack path
      (whole-file fetch, no windowing) — covered by useSubtitles/PlayerView tests in CP3.1;
      no new seek code paths.

### CP4.2 Security pass

- [ ] Checklist re-verified against code: search requires session + grant-user match;
      track GET grant-only with per-request revalidation; `private, no-store` + `nosniff`
      headers intact; no raw URLs in logs/DTOs/responses (grep + test assertions);
      SSRF guard cases from CP2.2 all present; provider headers never forwarded to client.

### CP4.3 Full gates (all must be green before PR)

- [ ] Backend `bun run test` (full), frontend `bunx vitest run` (full — known load-flaky
      files re-run in isolation if they fail under parallelism, recorded honestly),
      sources `bun test` (full), media-load untouched regression spot-check,
      root `bun run check:ts` 19/19, `bun run build:libs`, prettier clean on touched files.
- [ ] Commit per checkpoint (explicit paths, never `git add -A`); PR from fork branch to
      `feat/external-stream-sources` with checkpoint inventory + test results.

## Execution protocol (locked by request 2026-12-11)

- **Subagent-driven, parallel where file-disjoint:** Phase 1 sequential-internal
  (CP1.1 → CP1.2 ∥ CP1.3 → CP1.4); Wave 2 parallel: CP2.1 (frontend-independent),
  CP2.3, CP3.1 concurrently; CP2.2 after CP2.1; Phase 4 sequential in-session.
  One implementer per task, exact interfaces above — no interface invention mid-flight.
- **Ponytail full:** reuse `toWebVtt`, candidate store/cache, `chapterFields`, prompt UI;
  no schema migration; no media-load changes; deliberate simplifications get `ponytail:`
  ceiling comments (backend fetch IP-pinning residual).
- **Checkpoint gates are hard:** RED test → implement → targeted GREEN re-run by the main
  agent (never trust an agent's green report unverified). **Any red stops the wave**:
  fix in the owning task, re-run targeted + affected suites, only then advance.
  Phase gates run the fuller suites listed above.
- **Sequencing with the in-flight PR:** this work builds on `f8317402`; execute after
  PR #144 merges, or branch from the fork branch if asked to start sooner (note the base
  in the eventual PR).

## Out of scope (explicit, with upgrade paths)

- **HLS subtitle renditions** (`#EXT-X-MEDIA TYPE=SUBTITLES`): future checkpoint — teach
  media-load `HlsReader` to learn renditions and ingest VTT segments as layout sidecars;
  backend sidecar discovery then works untouched. Standalone subtitle URLs inside HLS
  segments (bitmap DVB/PGS) remain excluded by the existing text-codec set.
- **ASS/styled external subtitles** and font attachments for them.
- **Torrent stream subtitles/skip** (would need `RawResult` fields + candidate carriage —
  the CP2.3 merge helper accepts external values from any source, so this is additive later).
- **Cardigann/Torznab subtitle ingress** (needs definition/parser fields).
- **Admin "capability" display** for subtitle/skip support (handoff §5.2.4, separate task).
- **Server-side skip detection** (AniSkip-style fingerprinting) — provider-supplied only.
