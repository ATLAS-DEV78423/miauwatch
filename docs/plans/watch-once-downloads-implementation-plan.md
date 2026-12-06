# Watch-once downloads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in per-profile mode that fully downloads a torrent in the existing container, verifies it is real media, plays it, and deletes it when playback finishes.

**Architecture:** Reuse the existing WebTorrent media-load container, `removeStorageWithResult` cleanup path, backend ffprobe service, and progress reporting. Add a profile flag, a small gate/release service, fields on the playback grant, and a completion hook in the progress service. No second container, no new dependency.

**Tech Stack:** Bun 1.4, TypeScript, Hono, TypeORM/SQLite, React + Redux Toolkit, ffprobe.

**Spec:** `docs/plans/watch-once-downloads-plan.md`

## Global Constraints

- Setting defaults to off; with it off, behavior is byte-for-byte unchanged.
- Never execute downloaded files. Treat them as media bytes only; `isVideoFile` from `backend/src/services/source/video-files.ts` is the extension gate.
- Delete only through `MediaLoadClientService.removeStorageWithResult`; never unlink files directly.
- Deletion must wait while `activeStreams > 0`; never delete a file another viewer is streaming.
- Combined episode files are never auto-deleted per episode (progress boundaries are still unresolved in this repo). Release their grant without deleting and log the skip.
- The working tree already has ~50 unrelated modified files. Do not stage, commit, edit, or discard them. Only stage files named in a task.

## Review Focus

- A `.exe` renamed to `.mp4`: must fail the extension/media probe, be deleted, and never be streamed — Task 2 test.
- Progress `completed` arriving twice (credits skip plus `ended`): must delete once — Task 4 test.
- Another viewer still streaming the same source: deletion must retry, not delete early or fail permanently — Task 2 test.
- A combined episode file finishing one episode: must not be deleted — Task 4 test.
- Setting off: no wait, no probe, no grant flag, no deletion — Task 3 test.

---

### Task 1: Persist watch-once flags

**Files:**

- Modify: `backend/src/entities/user.entity.ts`, `backend/src/entities/playback-grant.entity.ts`
- Create: `backend/src/database/schema-migrations/AddWatchOnce1795843200000.ts`
- Modify: `backend/src/database/schema-migrations/index.ts`
- Modify: `backend/src/types/user.types.ts`, `backend/src/services/auth/user-dto.util.ts`
- Modify: `backend/src/routes/profile.schema.ts`, `backend/src/routes/profile.routes.ts`, `backend/src/services/profile/profile.service.ts`
- Modify: `backend/src/repositories/playback-grant.repository.ts`
- Test: `backend/src/services/profile/profile.service.test.ts`, `backend/src/routes/profile.routes.test.ts`

**Interfaces:**

- Consumes: existing `ProfileService`, `UserDto`, `PlaybackGrantRepository`.
- Produces: `User.watchOnce: boolean`, `UserDto.watchOnce: boolean`, `PlaybackGrant.watchOnce: boolean`, `PlaybackGrant.matchKind: 'combined' | 'movie' | 'single'`, `ProfileService.updateWatchOnce(userId, watchOnce): Promise<User | null>`, `PUT /api/auth/session/watch-once` with `{ watchOnce: boolean }`, `PlaybackGrantRepository.findWatchOnceForCompletion(userId, playableKind, playableKey, now): Promise<PlaybackGrant | null>`, `PlaybackGrantRepository.deleteById(id): Promise<void>`. `create` accepts `watchOnce` and `matchKind`.

- [ ] **Step 1: Write the failing test for `updateWatchOnce`**

In `profile.service.test.ts`, add a test that calls `service.updateWatchOnce('user-1', true)` and expects the saved user to have `watchOnce: true`; add a test for `toUserDto` defaulting `watchOnce` to `false` when the entity field is undefined.

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/backend && bun test src/services/profile/profile.service.test.ts`
Expected: FAIL — `updateWatchOnce` is not a function.

- [ ] **Step 3: Implement the persistence change**

Add the entity columns (`@Column({ default: false })` for both booleans, `@Column({ length: 16, default: 'single' })` for `matchKind`). Write the migration with `ALTER TABLE "users" ADD COLUMN "watchOnce" boolean NOT NULL DEFAULT (0)`, the two `playback_grant` columns, and the reverse statements in `down`. Append the migration class to `schemaMigrations`. Add `watchOnce` to `UserDto` and default it in `toUserDto`. Add the Zod route, service method, and grant repository methods described in Interfaces.

- [ ] **Step 4: Run the tests and type check**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/backend && bun test src/services/profile/profile.service.test.ts src/routes/profile.routes.test.ts && bun run check:ts`
Expected: PASS.

- [ ] **Step 5: Commit only the named files**

```bash
git add backend/src/entities/user.entity.ts backend/src/entities/playback-grant.entity.ts backend/src/database/schema-migrations/AddWatchOnce1795843200000.ts backend/src/database/schema-migrations/index.ts backend/src/types/user.types.ts backend/src/services/auth/user-dto.util.ts backend/src/routes/profile.schema.ts backend/src/routes/profile.routes.ts backend/src/services/profile/profile.service.ts backend/src/repositories/playback-grant.repository.ts backend/src/services/profile/profile.service.test.ts backend/src/routes/profile.routes.test.ts
git commit -m "feat: persist watch-once preference and playback grant flags"
```

Run the `git add` from the repository root (`/home/stanley/Downloads/hyperflix/miauwatch`).

---

### Task 2: WatchOnce gate and release service

**Files:**

- Create: `backend/src/services/playback/watch-once.service.ts`
- Test: `backend/src/services/playback/watch-once.service.test.ts`

**Interfaces:**

- Consumes: `MediaLoadClientService.isFileComplete`, `MediaLoadClientService.removeStorageWithResult`, `AudioPlaybackService.probeFile`, `isVideoFile`.
- Produces: `WatchOnceRejectedError`, `WatchOnceService.verify(target: PlaybackTarget): Promise<void>`, `WatchOnceService.release(sourceId: number): Promise<StorageRemovalResult>`. Constructor takes `{ mediaLoad, audio, sleep?, now?, timeoutMs?, intervalMs?, maxReleaseRetries? }`; defaults `timeoutMs = 600_000`, `intervalMs = 1_000`, `maxReleaseRetries = 30`, with injectable `sleep` and `now` so tests need no real timers.

- [ ] **Step 1: Write failing tests**

In `watch-once.service.test.ts`, with fake `mediaLoad`, `audio`, `sleep`, and `now`:

- `verify` rejects and calls nothing else when `target.filePath` is `movie.exe`.
- `verify` rejects when `isFileComplete` stays false past `timeoutMs`.
- `verify` resolves when `isFileComplete` is true and `probeFile` returns a stream with `codec_type: 'video'`.
- `verify` rejects when `probeFile` returns streams with no video.
- `release` retries while `removeStorageWithResult` returns `{ status: 'active_playback' }` and resolves on `{ status: 'removed' }`.
- `release` gives up after `maxReleaseRetries` and returns the last result.

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/backend && bun test src/services/playback/watch-once.service.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `WatchOnceService`**

`verify`: check `isVideoFile(target.filePath)`, then poll `isFileComplete(target.source.id, target.filePath)` using injected `now`/`sleep` until true or timeout, then call `audio.probeFile(target)` and require `result.streams?.some(stream => stream.codec_type === 'video')`. Throw `WatchOnceRejectedError` on every failure path. `release`: call `removeStorageWithResult(sourceId)` at most `maxReleaseRetries + 1` times; on `active_playback`, `await sleep(intervalMs)` and retry; return the final result. Add one `ponytail:` comment on the retry loop naming the bounded-wait ceiling.

- [ ] **Step 4: Run the tests and type check**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/backend && bun test src/services/playback/watch-once.service.test.ts && bun run check:ts`
Expected: PASS.

- [ ] **Step 5: Commit only the named files**

```bash
git add backend/src/services/playback/watch-once.service.ts backend/src/services/playback/watch-once.service.test.ts
git commit -m "feat: add watch-once media gate and deferred release"
```

---

### Task 3: Use the gate when creating a playback session

**Files:**

- Modify: `backend/src/services/playback/playback-session.service.ts`, `backend/src/app.ts`
- Test: `backend/src/services/playback/playback-session.service.test.ts`

**Interfaces:**

- Consumes: `WatchOnceService.verify` / `release` (Task 2), `User.watchOnce` (Task 1), `prepared.target.matchKind`.
- Produces: `PlaybackSessionServiceOptions.watchOnce?: WatchOnceService` and `users?: Pick<UserRepository, 'findById'>`. When enabled, `create` does not return a session until the gate passes, and the created grant carries `watchOnce: true` and the target's `matchKind`.

- [ ] **Step 1: Write failing tests**

In `playback-session.service.test.ts` add:

- A test where `users.findById` returns `{ watchOnce: true }`: `verify` is called before `create` resolves, and `grants.create` receives `watchOnce: true` and `matchKind`.
- A test where `verify` throws `WatchOnceRejectedError` for the first source: `release` is called with that source id, `prepare` is retried with the source in `avoidSourceIds`, and a second good source produces a session.
- A test where every source is rejected: `create` throws `PlaybackUnavailableError` with reason `not_found`.
- A test where the user has `watchOnce: false`: neither `verify` nor `release` is called and `grants.create` receives `watchOnce: false`.

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/backend && bun test src/services/playback/playback-session.service.test.ts`
Expected: FAIL — options `watchOnce`/`users` are ignored.

- [ ] **Step 3: Wire the gate into `create`**

Add the two optional options and store them as fields. In `create`, after resolving the user (`await this.users?.findById(userId)`), run the existing preparation loop with an `avoid` list that starts from `options.avoidSourceIds`. When watch-once is on and a `target` is chosen, call `watchOnce.verify(target)`; on `WatchOnceRejectedError`, `await watchOnce.release(source.id)`, add `source.id` to `avoid`, and call `prepare` again (up to 3 preparation attempts total), then throw `PlaybackUnavailableError('not_found')` if none pass. Pass `watchOnce` and `matchKind: prepared.target?.matchKind ?? 'single'` to `grants.create`. Wire `watchOnce` and the user repository into the service in `app.ts`.

- [ ] **Step 4: Run the tests and type check**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/backend && bun test src/services/playback/playback-session.service.test.ts && bun run check:ts`
Expected: PASS.

- [ ] **Step 5: Commit only the named files**

```bash
git add backend/src/services/playback/playback-session.service.ts backend/src/services/playback/playback-session.service.test.ts backend/src/app.ts
git commit -m "feat: gate watch-once playback on a complete verified file"
```

---

### Task 4: Delete the file when playback finishes

**Files:**

- Modify: `backend/src/services/progress/progress.service.ts`, `backend/src/app.ts`
- Test: `backend/src/services/progress/progress.service.test.ts`

**Interfaces:**

- Consumes: `PlaybackGrantRepository.findWatchOnceForCompletion` / `deleteById` (Task 1), `WatchOnceService.release` (Task 2), `playableKey` (already imported in `progress.service.ts`).
- Produces: `ProgressService` constructor accepts optional `grants` and `watchOnce` after `numbering`. Completion is consumed once per grant.

- [ ] **Step 1: Write failing tests**

In `progress.service.test.ts` add:

- `state: 'completed'` with a matching watch-once grant: `release` is called with `grant.sourceId` and `deleteById` with the grant id.
- Two consecutive `completed` updates: `release` is called once.
- Grant with `matchKind: 'combined'`: grant is consumed, `release` is not called.
- `state: 'paused'`: neither `release` nor grant lookup happens.
- No matching grant: no `release` call and update still succeeds.

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/backend && bun test src/services/progress/progress.service.test.ts`
Expected: FAIL — constructor ignores the new deps.

- [ ] **Step 3: Add the completion hook**

After `progressRepository.upsert`, if `update.state === 'completed'`, compute the key with `playableKey(update.playable)`, look up the grant with `findWatchOnceForCompletion(userId, update.playable.kind, key, new Date())`, consume it with `deleteById`, and — only when `grant.matchKind !== 'combined'` — `await watchOnce.release(grant.sourceId)`. Log and swallow release errors so progress saving never fails because cleanup failed. Wire the deps in `app.ts`.

- [ ] **Step 4: Run the tests and type check**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/backend && bun test src/services/progress/progress.service.test.ts && bun run check:ts`
Expected: PASS.

- [ ] **Step 5: Commit only the named files**

```bash
git add backend/src/services/progress/progress.service.ts backend/src/services/progress/progress.service.test.ts backend/src/app.ts
git commit -m "feat: release watch-once storage when playback completes"
```

---

### Task 5: Add the profile toggle

**Files:**

- Modify: `frontend/src/features/profiles/api/profiles.api.ts`, `frontend/src/pages/preferences/PreferencesPage.tsx`
- Modify: `frontend/src/shared/i18n/messages/en/preferences.ts`, `frontend/src/shared/i18n/messages/it/preferences.ts`, `frontend/src/shared/i18n/messages/lt/preferences.ts`
- Test: `frontend/src/pages/preferences/PreferencesPage.test.tsx` (create if absent, following the nearest page test)

**Interfaces:**

- Consumes: `PUT /api/auth/session/watch-once` (Task 1), `UserDto.watchOnce`, `Switch` from `@shared/design-system`, `SettingRow`, `profileUpdated`.
- Produces: `useUpdateWatchOnceMutation` and a preference row whose checked value is `user?.watchOnce ?? false`.

- [ ] **Step 1: Write the failing test**

Render `PreferencesPage` with a user whose `watchOnce` is false; fire a click on the watch-once switch; assert the mutation was called with `{ session, watchOnce: true }`.

- [ ] **Step 2: Run the test to see it fail**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/frontend && npm run test -- preferences/PreferencesPage`
Expected: FAIL — switch is absent.

- [ ] **Step 3: Implement the toggle**

Add `updateWatchOnce` to `profilesApi` using the same `authenticatedRequest` + `profileUpdated` pattern as `updateLanguagePreferences`, export `useUpdateWatchOnceMutation`. Add a `SettingRow` with a `Switch` to `PreferencesPage`, using new keys `preferences.watchOnce` and `preferences.watchOnceDescription` in all three locale files (English, Italian, Lithuanian).

- [ ] **Step 4: Run the test, type check, and format check**

Run: `cd /home/stanley/Downloads/hyperflix/miauwatch/frontend && npm run test -- preferences/PreferencesPage && npm run check:ts`
Expected: PASS.

- [ ] **Step 5: Commit only the named files**

```bash
git add frontend/src/features/profiles/api/profiles.api.ts frontend/src/pages/preferences/PreferencesPage.tsx frontend/src/pages/preferences/PreferencesPage.test.tsx frontend/src/shared/i18n/messages/en/preferences.ts frontend/src/shared/i18n/messages/it/preferences.ts frontend/src/shared/i18n/messages/lt/preferences.ts
git commit -m "feat: add watch-once preference toggle"
```

---

### Task 6: Document and verify the whole feature

**Files:**

- Modify: `docs/features/watching.md`, `docs/plans/watch-once-downloads-plan.md`

- [ ] **Step 1: Document the behavior and its limits**

In `docs/features/watching.md`, describe: opt-in per profile, full download before playback, media verification, deletion on completion, deferred deletion while another viewer streams, no deletion for combined files, no rewatch after deletion, and abandoned files still following normal storage rules. Mark the plan in `docs/plans/watch-once-downloads-plan.md` as implemented.

- [ ] **Step 2: Run the full verification set**

Run from `/home/stanley/Downloads/hyperflix/miauwatch`:

```bash
bun run check:ts
bun run lint
npm run test --workspace backend
npm run test --workspace frontend
```

Expected: all PASS. If an existing test was already failing before this work, report it instead of fixing unrelated code.

- [ ] **Step 3: Commit the docs**

```bash
git add docs/features/watching.md docs/plans/watch-once-downloads-plan.md
git commit -m "docs: describe watch-once downloads"
```

- [ ] **Step 4: Report honestly**

State what was tested, what was not (no real torrent swarm or Docker stack was exercised here), and that the pre-existing uncommitted files were left untouched.
