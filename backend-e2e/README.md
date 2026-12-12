# Backend E2E

The E2E stack and the backend's API tests. It runs the real backend and services in Docker against mock providers, so tests never reach the network. How to run the tests, and the browser lanes that share this stack, is in [Testing](../docs/development/testing.md#e2e-tests).

```bash
npm run test:e2e -- --backend-only          # from the repository root: start, test, tear down
npm run dev:mock -- -d                      # or keep the stack running in the background
npm -w backend-e2e run test:only            # and test against it
npm run dev:mock:stop
```

## Layout

| Path                              | What it is                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `src/tests/`                      | Jest tests against the running backend: health, auth, cookies, sessions, profiles, movies, lists, sources, encryption          |
| `src/utils/`                      | Test helpers: HTTP client, user pool, failed-request collection                                                                |
| `docker/docker-compose.test.yml`  | The `miauwatch-tests` project that `env.sh test` starts and removes (`docker-compose.test.ci.yml` adds CI's image build cache) |
| `docker/docker-compose.dev.yml`   | The `miauwatch-dev` project behind `npm run dev:mock`, with hot reload                                                         |
| `docker/mock/`                    | The generic mock server, a separate Bun project with its own `bun.lock` and tests (`bun test ./backend-e2e/docker/mock`)       |
| `docker/indexer/`                 | Fictional release data and the test indexer definitions the sources service loads                                              |
| `scripts/env.sh`                  | Starts either project, runs the tests and cleans up (`env.sh dev` or `env.sh test [flags] [files]`)                            |
| `scripts/test-only.sh`, `stop.sh` | Test against, or stop, a running `dev:mock` stack                                                                              |
| `../test-fixtures/providers/`     | The recorded provider responses the mocks replay                                                                               |

## Mock providers

- **TMDB** replays recorded catalog responses and serves images.
- **Trakt** handles the device OAuth flow, watchlists and ratings.
- **Indexer** serves fictional releases from `docker/indexer/data` by IMDb id, and the test definitions in `docker/indexer/definitions` at `/definitions/`. The sources service loads them through `CARDIGANN_DEFINITION_SOURCES` and `SOURCES_PRELOAD_PROVIDERS`. It knows nothing about any real indexer.
- **Tracker** stands in for BitTorrent trackers.
- **AniList, ani.zip and anime-lists** replay `test-fixtures/providers/{anilist,anizip,anime-lists}`. `KEY_POST_BY_BODY=true` names each POST fixture by a hash of its body, with AniList's season variables replaced, so different GraphQL queries to one URL get their own fixtures that don't go stale each season.

A missing recording is an error. Recording is opt-in for one run; see [Provider fixtures](../docs/development/provider-fixtures.md).

## Admin credentials

On a fresh database the backend creates an administrator and prints its credentials. `scripts/extract-credentials.sh` watches the backend's log for that line and writes `admin-credentials.json`, which the tests read:

```json
{ "adminEmail": "admin@example.local", "adminPassword": "…" }
```

Both `env.sh dev` and `env.sh test` do this. If auth tests fail for missing credentials, check that the file exists and that the backend log has the `Created initial admin user` line. The test stack sets `RATE_LIMIT_TEST_MODE=true` so the tests aren't rate limited.

## Logs

Each run writes `logs/<date>_<time>.log`, and only the 10 newest are kept (`scripts/cleanup-logs.sh`). After a backend run, `env.sh` prints the server-side traces of failed requests. Container logs:

```bash
docker compose -p miauwatch-tests -f backend-e2e/docker/docker-compose.test.yml logs backend
docker compose -p miauwatch-dev -f backend-e2e/docker/docker-compose.dev.yml logs tmdb-mock
```

In CI, a failed run uploads `e2e-test-logs` with the container logs and `admin-credentials.json`.
