# Watch-once ClamAV scanning plan

Status: Implemented.

## Goal

Add optional antivirus scanning to watch-once downloads only. Before playback, stream the completed, decrypted file through ClamAV in Docker. A detected threat removes the file and falls back to another source; a scanner outage fails closed without deleting the file.

## Terms

- **Scan gate** — the ClamAV step that runs after the existing extension + ffprobe gate and before any bytes are served.
- **Rejection** — ClamAV reported `FOUND` or a scan-derived verdict that the file is unsafe. The file is deleted through `removeStorageWithResult` and the source is avoided.
- **Infrastructure failure** — scanner unreachable, protocol error, or timeout. Playback fails closed; the source is avoided for this session; the file is not deleted.
- **INSTREAM** — the clamd TCP protocol that accepts a length-prefixed byte stream and returns `OK`, `FOUND`, or `ERROR`.

## Decisions made with the user

1. Scope: watch-once downloads only; all other behavior unchanged.
2. Scanner failure: fail closed and try another source.
3. Deployment: a ClamAV service in the opt-in `docker-compose.av.yml` overlay, added through `COMPOSE_FILE`; without it, watch-once relies on its extension and ffprobe checks.
4. Rejections delete the file and fall back; infrastructure failures do not delete.
5. No new npm dependency — a small service using `node:net` and the existing decrypted loopback stream.

## Design

```mermaid
flowchart TD
    A[Watch-once session] --> B[Full file claimed + complete]
    B --> C[Extension + ffprobe pass]
    C --> D[Backend opens decrypted loopback stream]
    D --> E[clamd INSTREAM over TCP]
    E --> F{clamd result}
    F -- OK --> G[Play]
    F -- FOUND --> H[Delete file, avoid source, try next]
    F -- ERROR / unreachable / timeout --> I[Fail closed, avoid source, retry, keep file]
```

### Components

- `docker-compose.av.yml`: a `clamav` service exposing clamd on the internal network, which points the backend's `CLAMAV_HOST` at it. Enable it with `COMPOSE_FILE=docker-compose.yml:docker-compose.av.yml` in `.env`.
- Backend config: `CLAMAV_HOST` (default `clamav`), `CLAMAV_PORT` (default `3310`), `CLAMAV_SCAN_TIMEOUT_MS` (default `120000`) following the existing configuration service pattern.
- `ClamAvService`: opens `openSourceInput(mediaLoad, target, true)` and streams the returned loopback URL into a TCP `zINSTREAM\0` session, chunked with 4-byte big-endian lengths, terminated by a zero-length chunk. Response is read to a NUL byte. No plaintext file is written to disk and no new dependency is added.
- `WatchOnceService`: run the scan after the ffprobe check in `verify`. `FOUND` throws `WatchOnceRejectedError`; outage or timeout throws a distinct infrastructure error.
- `PlaybackSessionService.admit`: on the infrastructure error, fail closed, add the source to `avoidSourceIds`, and re-prepare without calling `release`. On `WatchOnceRejectedError`, keep the existing release-and-retry behavior.

## Error handling

- `OK` — continue to playback.
- `FOUND: ...` — delete the source through the existing release path and try the next source.
- `ERROR`, malformed reply, socket failure, or timeout — fail closed, avoid the source for this session, do not delete the file, and surface a clear playback error.
- Scan timeout includes both the TCP deadline and an abort of the loopback stream; the capability server is always closed in `finally`.

## Testing

- Unit tests for the INSTREAM client with a fake TCP server: OK, FOUND, ERROR, truncated reply, connection refused, and timeout.
- Tests that the existing decrypted loopback URL is used and closed, and that no plaintext file is written.
- WatchOnceService tests: FOUND rejects, infrastructure error does not reject.
- PlaybackSessionService tests: infrastructure error avoids the source without releasing; FOUND releases and retries.
- Integration check that the `docker-compose.av.yml` overlay starts the scanner and the backend reaches it; document the command for manual verification.

## Out of scope

- Windows Defender or any host-side scanner.
- Scanning non-watch-once downloads or already-playing files.
- Scanning the encrypted on-disk directory (it contains ciphertext).
- Changing behavior when watch-once is off.
- Signature update scheduling beyond the ClamAV image defaults.
