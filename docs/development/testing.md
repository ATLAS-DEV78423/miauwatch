# Testing

Tests never reach the network. Unit tests replay recorded HTTP responses, and the E2E stack runs mock TMDB, Trakt, AniList and indexer servers fed from `test-fixtures/`.

| Command                    | Runs                                                                       | Needs   |
| -------------------------- | -------------------------------------------------------------------------- | ------- |
| `npm test`                 | Unit tests of the backend, frontend, packages and services                 | Nothing |
| `npm run test:e2e`         | The E2E stack, then the backend API tests and the browser tests against it | Docker  |
| `npm run test:visual`      | Storybook screenshot tests                                                 | Docker  |
| `npm run snapshots:update` | Regenerates committed screenshots                                          | Docker  |

## Unit tests

Each workspace keeps the runner its tests were written for. `npm test` runs them all through Turbo; `npm test -w <workspace>` runs one.

| Workspace                                                                  | Runner                           | Write new tests with                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend`                                                                  | `bun test --isolate`             | The Jest API (`jest.fn`, `jest.mock`, `jest.useFakeTimers`) as globals. [`bun-jest.preload.ts`](../../backend/src/__test-utils__/bun-jest.preload.ts) gives Bun Jest's mocking and hoisting; see [Bun compatibility](bun-compatibility.md#tests). Don't mix in `mock.module` from `bun:test`. |
| `services/*`, `tv-pairing`                                                 | `bun test`                       | Imports from `bun:test` (`describe`, `expect`, `mock`, `spyOn`; its `jest` export for fake timers). No preload.                                                                                                                                                                               |
| `frontend`, `packages/react-native-tizen`                                  | Vitest                           | Vitest's `vi` API, tests beside their source.                                                                                                                                                                                                                                                 |
| `packages/contract`, `service-configuration`, `vpn-guard`, `anime-mapping` | `node --test` on the built files | `node:test` and `node:assert`, so the packages stay runtime-neutral (`contract` also runs them under Bun).                                                                                                                                                                                    |
| `packages/source-metadata-extractor`, `backend-e2e`                        | Jest                             | Jest.                                                                                                                                                                                                                                                                                         |

The backend's Jest-style tests are deliberate: they predate the move to Bun, and the preload keeps them running unchanged. Without `--isolate` the preload can't apply each file's mocks.

### Backend test patterns

Build each test's subject in a setup function rather than sharing state between tests:

```typescript
const setupTest = () => {
  const repository = new MovieRepository({} as never) as jest.Mocked<MovieRepository>;
  const service = new MovieService(repository);
  return { service, repository };
};
```

- Put `jest.mock()` calls at the top of the file, before the imports they replace, never inside `describe`.
- Call `configureFakerSeed()` (from `@__test-utils__/utils`) in `beforeAll` so generated data is the same on every run.
- Restore real timers in `afterEach` when a test uses fake ones.
- Code that calls an outside API replays recorded responses through the [HTTP VCR](http-vcr.md). CI runs it with `HTTP_VCR_MODE=replay`, so a missing recording fails instead of reaching the network.

## E2E tests

`npm run test:e2e` runs [`backend-e2e/scripts/env.sh test`](../../backend-e2e/README.md): it builds the backend client, starts the E2E Compose project (`miauwatch-tests`) on a free port with the mock providers, and waits until the backend is healthy. Then it runs:

1. the backend API tests in `backend-e2e/src/tests` (Jest);
2. the browser tests in `frontend/e2e/*.e2e.spec.ts` against that stack (`playwright.config.e2e.ts`);
3. the Lighthouse lane.

It tears the stack down when it finishes. Narrow it with flags and file names after `--`:

```bash
npm run test:e2e -- --backend-only                    # only the API tests
npm run test:e2e -- --backend-only src/tests/auth.test.ts
npm run test:e2e -- --frontend-only login.e2e.spec.ts # only browser tests
npm run test:e2e -- --initial-setup                   # the first-run setup flow, on an empty server
```

To iterate on E2E tests, keep the stack running instead. `dev:mock` picks a free port and prints it:

```bash
npm run dev:mock -- -d               # start the E2E stack with hot reload, in the background
npm -w backend-e2e run test:only     # run the API tests against it
BACKEND_URL=http://localhost:<port> npm -w frontend run test:e2e -- --ui  # or the browser tests, in Playwright's UI
npm run dev:mock:stop
```

### Offline browser lanes

Some browser tests intercept every API request and need no Docker at all. They are faster and catch a new, unmocked request immediately:

```bash
npm -w frontend run test:e2e:details          # details page preparation
npm -w frontend run test:e2e:details-voting   # offline voting, on desktop, mobile and high-DPI
```

Run them one after the other: both serve on port 4174. A request the harness doesn't know fails with `Unexpected ... E2E request`. Treat that as a missing handler, not a reason to loosen the catch-all: add the handler to every harness that shows the screen, match the method and path, and return the shape the frontend expects.

### Provider fixtures

The mock providers replay `test-fixtures/providers`. A missing recording is an error, never a reason to turn recording on in CI. To record new responses or rename real titles in them, see [Provider fixtures](provider-fixtures.md).

## Screenshots

Committed baselines are Linux Chromium renders. A screenshot from macOS can differ in font rasterization and still look right, so never update a baseline from a host run. `npm run snapshots:update` renders in the same pinned Playwright image as CI (`mcr.microsoft.com/playwright:v1.56.1-jammy`):

```bash
npm run snapshots:update                    # every lane
npm run snapshots:update -- storybook       # Storybook stories (what test:visual checks)
npm run snapshots:update -- details         # the offline details and voting lanes
npm run snapshots:update -- e2e             # the Docker E2E lane (home hero, login)
npm run snapshots:update -- initial-setup   # the first-run setup flow
```

The initial-setup lane starts its own empty server with no TMDB token and no Trakt credentials, matching CI, so its steps are TMDB, Trakt and Optional services. `backend-e2e/scripts/update-initial-user-snapshots.sh --check` runs the same flow without updating.

Before committing new baselines:

1. Run the lane without updating and keep the failure output.
2. Compare the actual and expected images. A platform difference is not a UI change.
3. Update only the lanes the change affects.
4. Check `git status`: commit only the expected snapshots, never reports, traces or `test-results/`.
5. Run the lane again without updating. Writing files proves nothing; the second run proves they match.

The home-hero lane hides source preparation with `home-hero.screenshot.css` and fixes its height during capture, because a badge hidden with `visibility` alone still shifts the layout. Keep such normalization in the capture stylesheet instead of raising the pixel tolerance. Home stories need the `artwork` reducer in their Redux provider, and card artwork is checked through image elements, so wait for those images to load.

## CI

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs on pull requests and pushes to `main`, and on `v*` tags:

| Job            | What it runs                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `test`         | `npm run build`, `npm run check`, `npm test` (with `HTTP_VCR_MODE=replay`), the mock servers' own tests, the TV pairing service                 |
| `e2e-tests`    | In order: `npm run test:e2e`, the list-priority test with background workers, the initial-setup flow, then the offline details and voting lanes |
| `visual-tests` | `npm run test:visual`                                                                                                                           |
| `tizen-tv`     | The native Samsung TV runtime's tests and its `.tpk` build                                                                                      |
| `publish-*`    | Docker images, on pushes and manual runs (not pull requests)                                                                                    |

The `e2e-tests` steps stop at the first failure, so a later lane that didn't run hasn't passed. When a job fails:

1. Find the first failing step.
2. Download its artifacts: `e2e-test-logs` (container logs and the extracted admin credentials), `playwright-report-e2e`, or `visual-test-failures`. Look at the actual image, the diff and the trace.
3. For an unexpected request, add the mock handler and rerun that offline lane.
4. For a screenshot mismatch, work out whether the platform, browser, font or the UI changed before touching a baseline.
5. Rerun the lane locally without updates, then the lane before it, since order matters.

For a browser or screenshot change, this is the local equivalent before pushing:

```bash
npm run check
npm test
npm -w frontend run test:e2e:details
npm -w frontend run test:e2e:details-voting
npm run test:e2e   # when the change touches startup, auth, routing, backend APIs or the E2E harness
```
