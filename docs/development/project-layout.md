# Project layout

Miauwatch is one repository with Bun workspaces. This page shows where things live, which tools run them, and every command at the root. To get started, see [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Workspaces

```text
miauwatch/
├── backend/                        # API on Bun and Hono: auth, playback, settings; serves the built frontend
│   ├── src/
│   │   ├── routes/                 # HTTP routes
│   │   ├── services/               # Business logic, one folder per domain
│   │   ├── entities/               # TypeORM entities
│   │   ├── repositories/           # Data access
│   │   ├── database/               # Connection, migrations
│   │   └── errors/                 # Typed error classes
│   └── docs/                       # Backend reference
├── frontend/                       # React, Redux Toolkit and Vite, for browsers and Samsung TVs
│   ├── src/                        # app/, pages/, features/, shared/ (see frontend/README.md)
│   ├── e2e/                        # Playwright E2E and screenshot tests
│   └── tizen/                      # Samsung TV widget config and apps2samsung manifest
├── services/                       # Standalone Bun services the backend talks to
│   ├── media-catalog/              # TMDB and anime catalog (Drizzle, bunqueue workers)
│   ├── list-service/               # Trakt and AniList lists, playback sync
│   ├── sources/                    # Indexer definitions, Torznab, Stremio addons, source search
│   └── media-load/                 # Torrent engine, downloads, remuxing
├── packages/                       # Shared libraries
│   ├── contract/                   # Typed service clients, transports, serve()
│   ├── service-contracts/          # The catalog, list, source and media-load contracts
│   ├── service-configuration/      # Service configuration and the config store
│   ├── vpn-guard/                  # VPN detection shared by sources and media-load
│   ├── anime-mapping/              # AniList, ani.zip and TMDB episode mapping
│   ├── source-metadata-extractor/  # Release-name and torrent metadata parsing
│   └── react-native-tizen/         # React Native API for the native TV runtime (experimental)
├── backend-e2e/                    # E2E stack: mock providers, Compose files, API tests
├── tizen/                          # Native .NET Samsung TV runtime (experimental)
├── tv-pairing/                     # Hosted service that lets TVs find servers on their network
├── test-fixtures/                  # Recorded provider responses and images
├── scripts/                        # Dev, build, deploy and maintenance scripts
├── docs/                           # Documentation
└── docker-compose*.yml             # Production files, plus docker-compose.dev.yml for development
```

How the services fit together is in the [architecture overview](../architecture/system-overview.md).

## Toolchain

| Question                          | Answer                                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which package manager?            | Bun. `bun install` at the root installs every workspace. Add packages with `bun add --cwd <workspace> <package>`.                                                                                 |
| Which lockfile?                   | The root `bun.lock`, the only one for the workspaces. Never commit a `package-lock.json`. The E2E mock servers in `backend-e2e/docker/mock` are a separate Bun project with their own `bun.lock`. |
| Why do scripts say `npm run`?     | npm only runs `package.json` scripts here; `bun run` works too. Neither installs anything.                                                                                                        |
| What runs the code?               | Bun for the backend and services; the browser for the frontend; Node 22 for Vite, Vitest, Playwright and `scripts/`.                                                                              |
| Where does it run in development? | In Docker (`docker-compose.dev.yml`), with the source folders mounted for hot reload.                                                                                                             |
| What do the images use?           | `bun install --frozen-lockfile` against the root `bun.lock`.                                                                                                                                      |

Turbo runs the workspace tasks (`build`, `check:ts`, `lint`, `test`) in dependency order and caches them in `.turbo/`, so unchanged workspaces are skipped. Each shared package exports a `source` condition that points at its `src/`. The dev containers (`bun --conditions=source`), Vite and the frontend tests use it, so they need no build of the packages. Production images and `node --test` use the built `dist/`.

## Root commands

### Development

| Command                                            | What it does                                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `npm run dev`                                      | Build and start the development stack: app on <https://localhost:4173>, API on port 5000 |
| `npm run dev:logs`                                 | Follow the logs of every container; `npm run dev:logs -- backend` for one                |
| `npm run dev:stop`                                 | Stop and remove the containers; `data/` is kept                                          |
| `ALLOW_CREATE_ADMIN_ON_FIRST_RUN=true npm run dev` | Let the browser create the first administrator on an empty `data/`                       |
| `npm run dev:mock` / `dev:mock:stop`               | The E2E stack with mock providers and hot reload, for writing E2E tests                  |
| `npm run config`                                   | Terminal configuration wizard                                                            |

### Checking and testing

| Command                    | What it does                                                                                       |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| `npm run check`            | Type-check and lint every workspace, and check formatting                                          |
| `npm run fix`              | Fix what ESLint can fix, and format everything with Prettier                                       |
| `npm test`                 | Unit tests of every workspace; `npm test -w backend` for one                                       |
| `npm run test:e2e`         | Backend and browser E2E tests in Docker; `-- --backend-only`, `--frontend-only`, `--initial-setup` |
| `npm run test:visual`      | Storybook screenshot tests, in the Playwright image CI uses                                        |
| `npm run snapshots:update` | Regenerate screenshots; name lanes to limit it (`storybook`, `details`, `e2e`, `initial-setup`)    |

[Testing](testing.md) covers each of these in detail.

### Building and deploying

| Command                                                   | What it does                                                                                                                  |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `npm run build`                                           | Build every workspace                                                                                                         |
| `npm run build:backend` / `build:frontend` / `build:libs` | Build one part with what it depends on; the Dockerfiles use these                                                             |
| `npm run prod` / `prod:stop`                              | Build and run the production stack from this checkout ([Building from source](../setup/docker-setup.md#building-from-source)) |
| `npm run package:tizen` / `install:tizen`                 | Build the Samsung TV app and install it ([Samsung TV](../setup/samsung-tv.md))                                                |

### Narrower jobs

Workspaces keep their own scripts, for example `npm -w frontend run storybook`, `npm -w frontend run dev:ssr`, or the offline Playwright lanes `test:e2e:details` and `test:e2e:details-voting`. Flags pass through to the tool: `npm -w frontend run test:e2e -- --ui`.

One-off tools in `scripts/` run directly:

| Script                                                                                      | Use                                                                                     |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `node scripts/validate-provider-fixtures.mjs`                                               | Check the recorded provider fixtures ([Provider fixtures](provider-fixtures.md))        |
| `node scripts/extract-provider-fictionalization.mjs`, `apply-provider-fictionalization.mjs` | Rename real titles in fixtures                                                          |
| `node scripts/generate-icons.mjs [image]`                                                   | Regenerate the favicons from a square image                                             |
| `node scripts/generate-profile-sprites.mjs`                                                 | Rebuild the profile avatar sprite sheet                                                 |
| `node scripts/tv-debug.mjs <tv-ip>`, `node scripts/tv-bench.mjs`                            | Open the TV app's DevTools and measure frame timing ([TV benchmarks](tv-benchmarks.md)) |
