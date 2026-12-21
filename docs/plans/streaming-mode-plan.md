# Streaming Mode Plan

Status: **Superseded in the shipped form — see `streaming-status.md` (2026-12-21).**
CP0 shipped as written. CP1–CP4 (per-user `playbackMode` column, route, Preferences
selector) were implemented on Linux, then **removed before merge** after maintainer
feedback: the mode authority is the server-only `SOURCE_ALLOWED_TRANSPORTS` setting
(`all` | `http-only` | `torrent-only`, #144), read via `effectiveTransport()` at every
source offer. There is no `playbackMode` anywhere in `main`; do not re-add CP1–CP4
from this document. The checkpoints below are kept as the historical record of the
original design and the two defects found while building it (filter-before-early-return,
audio-sources bypass), both of which still matter in the shipped enforcement points.

**Goal (original, superseded):** Per-user selectable playback mode — `'torrent'` (default)
or `'streaming'`. Streaming viewers are offered only HTTP sources; no fallback to torrents.
**Shipped goal:** one server-wide transport ceiling; users are never exposed to a
torrent/HTTP choice.

**Architecture:** Branch already has transport plumbing (`content_source.transport`,
contract `sources` 1.7, `HttpLink`/`resolveHttp`). This work adds the mode preference,
transport exclusivity in the sources service, enforcement at every viewer-facing source
offer, and a Preferences selector. Background searches stay unfiltered (shared pool,
no user); mode is enforced at selection.

## Global constraints (from handoff §9)

- `playbackMode?: PlaybackMode` on source-service methods — **no `'torrent'` literal default**
  (would strip HTTP from background callers). Routes supply the `'torrent'` fallback.
- API route mounts at `/auth/session/playback-mode`.
- `UserDto.playbackMode` optional (`?? 'torrent'` in DTO util) — required breaks frontend fixture.
- Names: source `transport` (`'http'|'torrent'`) ≠ viewer mode (`'streaming'|'torrent'`).
  "Capabilities" already means search params; do not reuse it for transport.
- Only `kind === 'torrent'` sources may reach WebTorrent/media-load.
- New tests use real temp-file DBs, not `:memory:` (TypeORM Windows bug; harmless on Linux).
- Run backend tests via `bun run test` (`--isolate` included); never bare `bun test` for suites.

## Checkpoints

### CP0 — Sources-service transport exclusivity

- `packages/service-contracts/src/sources.ts`: `sources` → 1.8, `SourceTransport`, `request.transport`
- `services/sources/src/providers/types.ts`: `Provider.transports`
- cardigann/torznab engines: `transports = ['torrent']`; stremio: `['torrent','http']`
- `planner/planner.ts`: filter providers by transport before outbound requests
- `normalize/candidate.ts`: transport exclusivity (http candidate ⇒ http transport)
- `service.ts`: zod `transport` field on search request
- Test: `services/sources/tests/transport-mode.test.ts` (3 pass)

### CP1 — `users.playbackMode` + migration

- `backend/src/entities/user.entity.ts`: `PlaybackMode`, column (varchar 16, default `'torrent'`, watchOnce shape)
- `backend/src/database/schema-migrations/AddPlaybackMode1796947200000.ts` (hand-written, additive)
- `schema-migrations/index.ts`: append; `__mocks__/@database/database.ts`: default
- Tests: `add-playback-mode.test.ts`, `schema-upgrade.test.ts` (9 pass)

### CP2 — Repository / service / route / DTO

- `user.repository.ts`: `findPlaybackModeById`; `profile.service.ts`: `updatePlaybackMode`
- `profile.schema.ts`: `playbackModeSchema`; `profile.routes.ts`: `PUT /auth/session/playback-mode`
- `user.types.ts` + `user-dto.util.ts`: optional DTO field, `?? 'torrent'`
- `auth.middleware.ts` session projection + `auth.service.ts` `ActiveSession.playbackMode`
- Tests: `profile.routes.test.ts` (34), auth/profile collateral

### CP3 — Enforcement at source selection (incl. two defect fixes)

- `source.service.ts`: `offeredTo`/`transportFor`; **filter before both early returns**
  (defect 1: streaming viewer on torrent-only title must still trigger search)
- `sources-client.service.ts`: optional `transport`, no hardcoded `acceptHttp`
- `movie.routes.ts`, `playback.routes.ts`: pass viewer's mode to list AND search
- `audio-sources.service.ts`: single `allowed()` gate in `list()` (defect 2)
- Tests: `playback-mode-filter.test.ts` (3), audio-sources list-filter cases

### CP4 — Preferences selector + i18n

- `profiles.api.ts`: `updatePlaybackMode` mutation
- `PreferencesPage.tsx`: RadioGroup selector + NAV entry
- i18n `messages/{en,it,lt}/preferences.ts`: 4 keys per locale
- Tests: `PreferencesPage.test.tsx` (+2)

## Known limitations (accepted)

- 5s session cache: mode change may lag up to 5s. Fix = invalidate cache on change (deferred).
- Mode is per user, not per profile (no profile entity).
- In-flight search key excludes mode (~1.2s shared-search window; retry recovers).

## Corrections found during execution (original session)

1. Early-return defect in both on-demand source methods (see CP3).
2. `AudioSourcesService.list()` bypassed mode entirely (see CP3).
3. (Linux rebuild) Playback selection itself bypassed mode: `PlaybackSessionService.create`
   → `PlayablePreparationService.prepare` picked fallbacks from both transports. Threaded
   `playbackMode` through `PreparationOptions` (route supplies the session-projection mode);
   prefetch/background prepares pass none and are unchanged.
4. Route is `/auth/session/playback-mode`, not `/profile/...`.
5. Literal `'torrent'` default on service methods breaks background HTTP collection.
6. `UserDto.playbackMode` must be optional.

## Verification gates

- `bun run build:libs`, `bun run check:ts` (19/19)
- CP0 `bun test tests/transport-mode.test.ts` · CP1 migration + schema-upgrade ·
  CP2 `profile.routes.test.ts` · CP3 `--isolate src/services/source/` (147) ·
  CP4 `vitest run PreferencesPage.test.tsx`
- Full backend/frontend/sources suites on Linux (Windows-only failures in handoff §6.3 should vanish)

## Linux rebuild notes

- Clone on a POSIX filesystem (btrfs/ext4): exFAT/NTFS cannot hold workspace links or the
  `?`/`:` fixture paths. The exFAT checkout at `hyperflix/miauwatch` is a stale `feat/watch-once`
  tree with neither this branch nor this feature — do not build or commit there.
- After `bun install --ignore-scripts --frozen-lockfile`, fetch sqlite3's native binding
  (`npm run install` inside `node_modules/sqlite3`) or DB tests fail with
  `DriverPackageNotInstalledError`.
- Results on Linux: backend 1588 pass / 0 fail, sources 213 / 0, `check:ts` 19/19. The frontend
  full run shows load-sensitive timing failures (8 files, none touched here) that pass in isolation.
