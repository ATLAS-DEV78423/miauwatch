# Watch-once ClamAV scanning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Before watch-once playback, scan the completed decrypted file through ClamAV in Docker; delete and fall back on `FOUND`, fail closed without deleting on scanner failure.

**Architecture:** Reuse the existing decrypted loopback stream from `openSourceInput`, feed it to clamd's `INSTREAM` TCP protocol with `node:net`, and run the scan inside `WatchOnceService.verify` after the extension + fresh-ffprobe gate. A new `clamav` container sits behind an opt-in `av` Compose profile.

**Tech Stack:** Bun/TypeScript, Hono backend, `node:net`, `node:stream`, Docker Compose, `clamav/clamav`.

**Spec:** `docs/plans/watch-once-clamav-plan.md`

## Global Constraints

- Watch-once downloads only; with the setting off, no scan and no config lookup side effects.
- No new npm dependency; use `node:net`, `node:http` and the existing loopback source reader.
- No plaintext file is written to disk for scanning; stream bytes only.
- `FOUND` → delete via `removeStorageWithResult` and avoid the source (existing rejection path).
- `ERROR`, malformed reply, unreachable scanner or timeout → fail closed, avoid the source, **do not delete** the file.
- Scanner is opt-in via the `av` Compose profile; watch-once requires it to be running.
- No Windows Defender or host-side scanner; no scanning of the encrypted download directory.
- Do not stage or commit any file outside the task's named file list; the working tree has ~66 pre-existing modified files.

## Review Focus

- A `.exe` renamed to `.mp4`: extension + ffprobe already reject it; ClamAV verdict must never override that gate — Task 3 test.
- ClamAV reports `FOUND`: file deleted, source avoided, next source tried — Task 3 test.
- Scanner unreachable or timeout: playback fails closed and the file stays — Task 2 and Task 3 tests.
- Truncated/malformed clamd reply: treated as infrastructure failure, not as `OK` — Task 2 test.
- The loopback capability server must be closed on every outcome, including errors — Task 2 test.

---

### Task 1: ClamAV configuration

**Files:**

- Modify: `backend/src/services/configuration/configuration.configuration.ts`
- Modify: `backend/src/services/configuration/configuration.service.test.ts`
- Modify: `docs/setup/environment-variables.md`, `.env.example`
- Test: `backend/src/services/configuration/configuration.service.test.ts`

**Interfaces:**

- Consumes: `variable`, `transforms` from `@utils/config`.
- Produces: `CLAMAV_HOST` (default `clamav`), `CLAMAV_PORT` (default `3310`, integer 1–65535), `CLAMAV_SCAN_TIMEOUT_MS` (default `120000`, integer ≥ 1000) readable via `ConfigService.get`.

- [ ] **Step 1: Write failing tests for the three defaults**

In `configuration.service.test.ts`, assert `new ConfigurationService().get('CLAMAV_HOST') === 'clamav'`, `get('CLAMAV_PORT') === 3310`, and `get('CLAMAV_SCAN_TIMEOUT_MS') === 120000`.

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd .../miauwatch/backend && bun test src/services/configuration/configuration.service.test.ts`
Expected: FAIL — keys are unknown.

- [ ] **Step 3: Add the variables**

Add the three `variable({...})` entries to `serverConfigurationDefinition` following the existing `PORT` pattern (`defaultValue`, `example`, `transform: transforms.number(...)` for the numeric ones), and document them in `docs/setup/environment-variables.md` and `.env.example` as optional, needed only for watch-once with ClamAV.

- [ ] **Step 4: Run the tests and type check**

Run: `cd .../miauwatch/backend && bun test src/services/configuration/configuration.service.test.ts && bun run check:ts`
Expected: PASS.

- [ ] **Step 5: Commit only the named files**

```bash
git add backend/src/services/configuration/configuration.configuration.ts backend/src/services/configuration/configuration.service.test.ts docs/setup/environment-variables.md .env.example
git commit -m "feat: add ClamAV scanner configuration"
```

---

### Task 2: ClamAV INSTREAM client

**Files:**

- Create: `backend/src/services/playback/clamav.service.ts`
- Create: `backend/src/services/playback/clamav.service.test.ts`

**Interfaces:**

- Consumes: `openSourceInput` (`backend/src/services/playback/source-input.ts`), `MediaLoadClientService`, `PlaybackTarget`.
- Produces: `ClamAvVerdict = 'ok' | 'found'`, `class ClamAvUnavailableError extends Error`, `class ClamAvService` with `scan(target: PlaybackTarget): Promise<ClamAvVerdict>`. Constructor takes `{ host, port, timeoutMs, mediaLoad, connect?, fetchFn? }`; `connect` and `fetchFn` are injectable fakes so tests need no real scanner.

- [ ] **Step 1: Write failing tests with a fake TCP server**

Add tests asserting: `OK` returns `'ok'`; `FOUND: ...` returns `'found'`; `ERROR` and a truncated reply (no NUL terminator) throw `ClamAvUnavailableError`; connection refusal throws `ClamAvUnavailableError`; a timeout throws `ClamAvUnavailableError`; the loopback `close()` callback runs for every outcome; and no plaintext file is written (the stream body is fed straight into the socket).

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd .../miauwatch/backend && bun test src/services/playback/clamav.service.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the client**

Open the decrypted loopback with `openSourceInput(mediaLoad, target, true)`, `fetch` its URL, and write the response body to `zINSTREAM\0` over `node:net` as 4-byte big-endian length-prefixed chunks plus a zero-length terminator. Read the reply to a NUL byte and map `OK` → `'ok'`, any `FOUND` → `'found'`, everything else → `ClamAvUnavailableError`. Apply `timeoutMs` to socket connect, write and reply; always call `close()` and destroy the socket in `finally`.

- [ ] **Step 4: Run the tests and type check**

Run: `cd .../miauwatch/backend && bun test src/services/playback/clamav.service.test.ts && bun run check:ts`
Expected: PASS.

- [ ] **Step 5: Commit only the named files**

```bash
git add backend/src/services/playback/clamav.service.ts backend/src/services/playback/clamav.service.test.ts
git commit -m "feat: add ClamAV INSTREAM scan client"
```

---

### Task 3: Put the scan in the watch-once gate

**Files:**

- Modify: `backend/src/services/playback/watch-once.service.ts`, `backend/src/services/playback/watch-once.service.test.ts`
- Modify: `backend/src/services/playback/playback-session.service.ts`, `backend/src/services/playback/playback-session.service.test.ts`
- Modify: `backend/src/app.ts`

**Interfaces:**

- Consumes: `ClamAvService.scan`, `ClamAvUnavailableError` (Task 2); existing `WatchOnceRejectedError`.
- Produces: `WatchOnceServiceOptions.clamAv: Pick<ClamAvService, 'scan'>`; `verify` runs the scan after `probeFresh`; `admit` treats `ClamAvUnavailableError` as an infrastructure error (avoid the source, re-prepare, never call `release`) and throws `PlaybackUnavailableError('not_found')` with a `logger.warn` naming the scanner failure after the retry cap.

- [ ] **Step 1: Write failing tests**

In `watch-once.service.test.ts`: `verify` rejects with `WatchOnceRejectedError` when `scan` returns `'found'`; `verify` resolves when `'ok'`; a `ClamAvUnavailableError` propagates unchanged. In `playback-session.service.test.ts`: an unavailable scanner adds the source to `avoidSourceIds` and re-prepares, and `release` is never called; after the cap, `create` throws `PlaybackUnavailableError('not_found')`.

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd .../miauwatch/backend && bun test src/services/playback/watch-once.service.test.ts src/services/playback/playback-session.service.test.ts`
Expected: FAIL — `clamAv` option is ignored.

- [ ] **Step 3: Wire the scan**

Add `clamAv` to `WatchOnceServiceOptions` and call `await this.clamAv.scan(target)` after the video-stream check in `verify`; map `'found'` to `WatchOnceRejectedError`. In `admit`, catch `ClamAvUnavailableError` before the generic rethrow: avoid the source, re-prepare (up to 3 attempts), and never call `release`. Construct the `ClamAvService` in `app.ts` from the Task 1 config values and pass it to `WatchOnceService`.

- [ ] **Step 4: Run the tests and type check**

Run: `cd .../miauwatch/backend && bun test src/services/playback/watch-once.service.test.ts src/services/playback/playback-session.service.test.ts && bun run check:ts`
Expected: PASS.

- [ ] **Step 5: Commit only the named files**

```bash
git add backend/src/services/playback/watch-once.service.ts backend/src/services/playback/watch-once.service.test.ts backend/src/services/playback/playback-session.service.ts backend/src/services/playback/playback-session.service.test.ts backend/src/app.ts
git commit -m "feat: gate watch-once playback on ClamAV verdict"
```

---

### Task 4: Docker service and documentation

**Files:**

- Modify: `docker-compose.yml`, `docs/setup/docker-setup.md`, `docs/features/watching.md`, `docs/plans/watch-once-clamav-plan.md`

- [ ] **Step 1: Add the scanner container**

In `docker-compose.yml`, add a `clamav` service using `clamav/clamav:stable` with `profiles: [av]`, a named volume for `/var/lib/clamav`, `restart: unless-stopped`, and membership in the `internal` network. Pass `CLAMAV_HOST=clamav`, `CLAMAV_PORT=3310` and `CLAMAV_SCAN_TIMEOUT_MS` into the `miauwatch` backend environment with the Task 1 defaults.

- [ ] **Step 2: Verify the Compose configuration**

Run: `cd .../miauwatch && COMPOSE_PROFILES=av docker compose config --quiet`
Expected: exit 0, and `docker compose --profile av config | grep -A3 'clamav:'` shows the service.

- [ ] **Step 3: Document the opt-in**

In `docs/setup/docker-setup.md`, add a short "Antivirus scanning (watch-once)" section: put `COMPOSE_PROFILES=av` in `.env`, restart the stack, wait for the first signature update, and note that watch-once playback fails closed without the scanner. Mark `docs/features/watching.md` with the scan step and its failure behavior. Mark `docs/plans/watch-once-clamav-plan.md` as implemented.

- [ ] **Step 4: Commit only the named files**

```bash
git add docker-compose.yml docs/setup/docker-setup.md docs/features/watching.md docs/plans/watch-once-clamav-plan.md
git commit -m "feat: add opt-in ClamAV container and docs"
```

---

### Task 5: Verify the whole feature

- [ ] **Step 1: Run the full verification set**

Run from `/home/stanley/Downloads/hyperflix/miauwatch`:

```bash
bun run check:ts
bun run lint
npm run test --workspace backend
npm run test --workspace frontend
```

Expected: no new failures. Record any pre-existing failures with counts and do not fix unrelated code.

- [ ] **Step 2: Report honestly**

State what was tested, the Compose check result, and what could not be verified here (no real clamd container signatures and no live torrent playback). Confirm the pre-existing uncommitted files were left untouched.
