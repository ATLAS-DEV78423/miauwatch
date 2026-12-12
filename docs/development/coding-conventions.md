# Coding conventions

How code in this repository is written. The [maintainability and performance standards](maintainability-and-performance.md) add the size limits, readability, typing and performance rules, and how they are enforced. Test conventions are in [Testing](testing.md).

## Modules and imports

- Every workspace is pure ESM (`"type": "module"`).
- Use path aliases instead of deep relative imports:

  ```typescript
  import { MovieRepository } from '@repositories/movie.repository'; // not '../../../repositories/…'
  ```

- Backend aliases, from `backend/tsconfig.json`: `@entities/*`, `@services/*`, `@repositories/*`, `@routes/*`, `@middleware/*`, `@utils/*`, `@database`, `@database/*`, `@mytypes/*` (`src/types`), `@errors/*`, `@dto/*`, `@logger`, `@constants` and `@__test-utils__/*`.
- Frontend aliases (`@app`, `@features`, `@pages`, `@shared`, `@store`, `@types`, `@utils`, and `@` for `src`) are defined in both `frontend/tsconfig.json` and `frontend/vite.config.ts`, which Vitest also reads. Add a new alias to both. See the [frontend README](../../frontend/README.md#path-aliases).

## Naming

- Files: entities `*.entity.ts`, services `*.service.ts`, repositories `*.repository.ts`, a service's settings `*.configuration.ts`, tests `*.test.ts` beside the code.
- camelCase for variables and functions, UPPER_CASE for constants.

## Configuration

Backend settings are declared in each service's `*.configuration.ts` with `serviceConfiguration()` and `variable()`, and read through the configuration service (`configurationService.get('NAME')`, or `getOrThrow`). Don't read `process.env` directly: declared variables get validation, defaults, the setup screens and the terminal wizard for free. See [Configuration](../../backend/docs/configuration.md).

## Errors

All backend errors extend `AppError` (`@errors/base.error`) and carry a `type` (the domain) and a `code` (the condition):

```typescript
import { RepositoryError } from '@errors/repository.errors';

throw new RepositoryError('Movie not found', 'not_found');
// error.type === 'repository', error.code === 'not_found'
```

Domain error classes live in `backend/src/errors/`. Never throw `new Error(...)` in services or repositories; use the matching typed class. The full catalogue is in [Errors](../../backend/docs/errors.md).

## Authentication in the frontend

The browser and the TV app authenticate differently:

- **Browser:** `X-Session-Id` selects the session. The access token is in an HttpOnly cookie; the refresh token is in a separate HttpOnly cookie scoped to `/api/auth/`.
- **Installed TV app:** `X-Auth-Transport: token` asks for tokens in the response. API calls send `Authorization: Bearer` and `X-Session-Id`; refresh and logout send `X-Refresh-Token`.
- **Streaming:** separate grants authorize media at `/api/stream/:token`.

Reuse the [shared API client](../../frontend/src/shared/api/backend-client.ts), the [authenticated request helper](../../frontend/src/shared/api/authenticated-request.ts) and the [backend transport](../../backend/src/utils/auth-transport.util.ts). Don't add another token store or another refresh path. Details are in [Authentication](../../backend/docs/authentication.md).

## Going back in the UI

The back rail (the design system's `NavRail` with a back item, as in `pages/settings/SettingsLayout`) is how inner pages such as search, details, settings and the profile editor offer "go back". Don't add separate Back or Done buttons that only return to the previous screen. A form's Cancel, which discards changes, is a form action and can stay. Also handle the remote's Back key (Escape, Backspace, GoBack, 10009), for example with `shared/hooks/usePageBack`. The rail registers with the page's `NavigationProvider` like any other control. Leave it out when there is nothing to go back to, such as Who's watching at startup.
