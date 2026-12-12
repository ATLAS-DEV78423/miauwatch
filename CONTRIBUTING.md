# Contributing to Miauwatch

Contributions are welcome. This page gets you from a fresh clone to a running stack and a pull request. Everything else about development is linked at the end.

## What you need

- **Docker** with Compose. The development stack runs only in Docker.
- **[Bun](https://bun.sh/) 1.4** (the version in `packageManager`). It installs the workspaces on your machine for tests, type checks, linting and your editor.
- **Node.js 22** (`.nvmrc`). The frontend's Vitest and Playwright tools and the scripts in `scripts/` run on it.

## First run

```bash
git clone https://github.com/maury91/miauwatch.git && cd miauwatch
bun install
./scripts/setup-dev-certificate.sh   # macOS, once: lets the browser trust https://localhost:4173
npm run dev
```

`npm run dev` builds and starts the stack in the background: the backend, the frontend, bunqueue, and the catalog, list, sources and media-load services. Open <https://localhost:4173>, or <http://localhost:4173> without the certificate (on Linux, for now).

On an empty `data/` folder the backend creates an administrator and prints its email and password in its log (`npm run dev:logs -- backend`). To pick them yourself in the browser instead, start with `ALLOW_CREATE_ADMIN_ON_FIRST_RUN=true npm run dev`. The setup screens then ask for a TMDB token and the optional services; that is how the development stack is configured, and it keeps the settings in `data/`. `npm run config` configures the production stack instead, whose data lives in Docker volumes.

The certificate goes to `.certs/`; set `MIAUWATCH_DEV_CERT_DIR` for both the script and `npm run dev` to keep it elsewhere. The stack keeps its data in `data/`, created private to your user. If an existing `data/` folder isn't readable and writable by you, `npm run dev` names the path and stops without touching it.

Source folders are mounted into the containers, so code changes reload on their own, including changes under `packages/`. All containers share one image with just the dependencies, tagged with a hash of the manifests: run `npm run dev` again after changing dependencies, a `package.json` or a `tsconfig.json`, and it rebuilds the image only then.

## Everyday commands

| Command                    | What it does                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| `npm run dev`              | Build and start the stack (app on <https://localhost:4173>, API on port 5000)                  |
| `npm run dev:logs`         | Follow the logs; add `-- backend` (or another service) for one container                       |
| `npm run dev:stop`         | Stop the stack; `data/` is kept                                                                |
| `npm run check`            | Type-check, lint and check formatting, like CI                                                 |
| `npm run fix`              | Fix what ESLint can fix and format everything with Prettier                                    |
| `npm test`                 | Unit tests of every workspace. One workspace: `npm run build:libs`, then `npm test -w backend` |
| `npm run test:e2e`         | Backend and browser E2E tests in Docker                                                        |
| `npm run test:visual`      | Storybook screenshot tests in the Linux image CI uses                                          |
| `npm run snapshots:update` | Regenerate committed screenshots                                                               |
| `npm run config`           | Terminal configuration wizard for the production stack (`npm run prod`)                        |

The rest (`build`, `prod`, `dev:mock`, the Samsung TV packaging) is in [Project layout](docs/development/project-layout.md#root-commands).

Add dependencies with Bun so the root `bun.lock` stays the only lockfile: `bun add --cwd backend <package>`. `npm install` would write a `package-lock.json`; don't commit one.

To turn on debug logging, set `DEBUG` in `.env` (`DEBUG=*`, or `DEBUG=miauwatch:auth` for one module) and restart the container: `docker compose -f docker-compose.dev.yml restart backend`.

## Making a change

1. Branch from `main` (`feat/…`, `fix/…`, `docs/…`).
2. Follow the [coding conventions](docs/development/coding-conventions.md) and the [maintainability and performance standards](docs/development/maintainability-and-performance.md).
3. Add or update tests beside the code. Tests never reach the network; see [Testing](docs/development/testing.md).
4. Add a line to [CHANGELOG.md](CHANGELOG.md) under Unreleased for anything users notice, and the details to [DETAILED_CHANGELOG.md](DETAILED_CHANGELOG.md).
5. Commit with a [conventional commit](https://www.conventionalcommits.org/) message (`feat: …`, `fix: …`).
6. Open a pull request with a clear description.

Git hooks check your work before it leaves your machine:

- **pre-commit** formats the staged files with Prettier, runs ESLint on staged backend and service TypeScript, and type-checks every workspace (Turbo skips unchanged ones).
- **pre-push** runs `npm test`.

CI runs `npm run build`, `npm run check` and `npm test`, then the E2E, visual and Samsung TV jobs. [Testing](docs/development/testing.md#ci) explains each job and what to do when one fails.

## Further reading

- [Project layout](docs/development/project-layout.md): the workspaces, toolchain and every root command
- [Testing](docs/development/testing.md): test runners, E2E, screenshots and CI
- [Coding conventions](docs/development/coding-conventions.md) and [maintainability and performance](docs/development/maintainability-and-performance.md)
- [Architecture](docs/architecture/README.md) and the [backend documentation](backend/README.md)

## License

New contributions are offered under the repository's [PolyForm Noncommercial License 1.0.0](LICENSE). Keep third-party copyright and license notices intact.
