# Provider fixture workflow

TMDB and Trakt recordings live in `test-fixtures/providers`. The Docker mocks mount
these files directly, so this is the canonical store for provider recordings.

## Replay (default)

The mocks replay existing files and return a 404 for a missing fixture. The E2E
Docker network is internal by default, preventing the backend, source service and
mocks from reaching live providers or metadata caches.
Host tests reach the backend and image fixtures through the E2E gateway; only
that fixed TCP proxy joins the host-facing bridge. Application services stay
on the internal network.

```bash
node scripts/validate-provider-fixtures.mjs
npm run test:e2e -- --backend-only
```

The development stack (`npm run dev:mock`) also runs the Sources service
with hot reload, persistent provider settings, and the local indexer mock.
Both E2E runners pass their active Compose project to the encryption test so it
copies the database from the matching backend container.

## Explicit recording

Recording is opt-in for one invocation and may contact the configured provider:

```bash
E2E_PROVIDER_NETWORK_INTERNAL=false RECORD_PROVIDER_FIXTURES=true npm run dev:mock
```

For the homepage catalog cross-load lane, run the bounded desktop flow instead:

```bash
E2E_PROVIDER_NETWORK_INTERNAL=false RECORD_PROVIDER_FIXTURES=true E2E_HOME_CROSS_LOAD=true \
  npm run test:e2e -- --frontend-only home-catalog.e2e.spec.ts --project=chromium-desktop --workers=1
```

`RECORD_PROVIDER_FIXTURES=true` records, `E2E_HOME_CROSS_LOAD=true` enables the opt-in Playwright flow,
and runs one Chromium worker so the missing TV and community-list TMDB details
are recorded without multiplying provider traffic across browser projects.
`E2E_PROVIDER_NETWORK_INTERNAL=false` explicitly enables outbound network access
for this recording invocation. `env.sh` loads `.env` after reading the shell, so for
replay tests set `E2E_PROVIDER_NETWORK_INTERNAL=true` explicitly (or remove the variable
from `.env`); leaving it unset does not guarantee an isolated network.

Run only the flow that needs new responses, then stop the environment. Review the
raw diff before fictionalizing it. Raw provider content is local
working data until it has been reviewed and transformed; do not commit it.

Each recorded envelope includes an `anonymized` marker. Recording with
`RECORD_PROVIDER_FIXTURES=true` writes `false` because the provider response is
kept original; a normal mock write (when a response is stored) writes `"faker"`.
Reviewed fictionalized fixtures may use `"llm"`.

`anonymized: false` is deliberately rejected by fixture validation. Raw recordings
are only intermediate local data and must be fictionalized before the fixture gate
can pass.

To prepare the fields for fictionalization, extract them into the mapping JSON,
edit the `replacement` values, then apply that mapping:

```bash
node scripts/extract-provider-fictionalization.mjs
node scripts/apply-provider-fictionalization.mjs
```

The extractor accepts an optional output path if you want a separate work file.
It preserves reviewed replacements, creates deterministic replacements for new
records, and keys TMDB media as `movie:<id>` or `show:<id>` because those ID
namespaces overlap. It also records stable replacements for repeated people,
companies, networks, users, lists, seasons, and episodes. The
committed manifest contains replacements only; raw source text is not retained.

The apply script accepts an optional manifest path. It recursively updates TMDB
and Trakt fixtures, including community-list pages, and reapplies mappings to
previously anonymized fixtures so cross-provider relationships cannot drift.
Protocol configuration, genre taxonomy, dates, numeric IDs, fixture paths, and
image paths are preserved.

## Fictionalization guidance

Edit the changed JSON fixtures in one pass across both providers:

> Replace real TMDB and Trakt titles, descriptions, people, companies, networks,
> usernames and user-created list content with believable fictional equivalents.
> Preserve JSON structure, field types, IDs, fixture filenames, ordering,
> pagination, dates, nullability, season/episode numbers and cross-provider
> relationships. Reuse the same fictional value whenever an entity reappears.
> Do not modify OAuth schema or HTTP behavior. Do not add network calls.

After the edit:

```bash
node scripts/validate-provider-fixtures.mjs
git diff --check
```

Then run the relevant unit and E2E tests and commit only the reviewed fictional
fixtures.
