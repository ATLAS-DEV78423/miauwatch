# Media-load streaming plan

Status: Steps 2, 3, 5 and 6 implemented (not deployed); step 4 partly (claims run in the background, the contract change is not done); step 1 waits for a deploy.

## Why

A viewer's stream should depend on WebTorrent only for the pieces that are not on disk yet. Today it depends on WebTorrent, the storage database and the source lock before it serves its first byte, on every range request.

Two incidents on 2026-12-03 and 2026-12-04 showed the cost:

- **VPN outages.** While gluetun was down, every read of a partly downloaded file failed with `vpn_required`, including pieces already on disk, because opening a stream tried to attach the torrent. [Fix 2](../../DETAILED_CHANGELOG.md) added `useFencedFile` for that one case. The coupling stays for every other way an attach can fail.
- **A stall at a missing piece.** Firefly Wedding S1 E8 stopped for about 40 seconds at 2:58. At least one of its 419 pieces was still missing, though the seek bar looked full. The file was recorded complete at 17:13:48.8 UTC, just as the TV started moving again. Only one peer was connected right after a VPN restart. Nothing had fetched the missing pieces ahead of the playhead.

## How a stream works today

Every range request runs the whole setup. AVPlay sends several a minute, and the server logged six `Starting download for source 1934076` lines per minute during that playback.

```
backend /api/stream ─► media-load read ─► DownloadLifecycle.startDownload (source lock)
                                            ├ admitStorage
                                            ├ claimFile                   (database write)
                                            ├ file fully stored? ─yes─► useStoredFile   (no torrent)
                                            ├ network fenced?    ─yes─► useFencedFile   (attached torrent, if any)
                                            └ otherwise ─────────────► attachForClaim  (add torrent, layout, reserve)
                                            └ followAttachedTorrent       (progress, layout, allocation writes)
                                         ─► FileStreamer.admitPlayback (source lock, pause speculative downloads)
                                         ─► per piece (FileStreamer.pump / readVerifiedPiece):
                                              stored? ─yes─► EncryptedFileReader.readPiece (disk)
                                              └no────► select + critical, wait for 'verified'
```

What already works: stored pieces are read and decrypted from disk piece by piece (`EncryptedFileReader`). WebTorrent never serves bytes to a viewer.

What doesn't:

1. **Setup on every range request.** Each one attaches or re-checks the torrent, writes to the storage database and takes the source lock twice. That adds latency, waits behind piece-verification writes, and turns any setup failure into a playback error.
2. **The stored-piece list is a snapshot.** Without an attached torrent, a read checks `storage.downloadedPieces` as it was when the stream opened.
3. **A missing piece behaves differently depending on why there's no torrent.** With the network fenced and a torrent attached, the read waits. With no torrent attached, it fails at once with `local_media_incomplete`, and the player switches source.
4. **Nothing fetches ahead unless the stream attached a torrent.** `ReadaheadWindow` selects the next ~90 seconds only through a torrent attached when the stream opened. A stream served from disk (`useStoredFile`, `useFencedFile` with no torrent) does no readahead.

## Proposed design

```
backend /api/stream ─► media-load read
                       ├ open: storage record + layout (memory), open EncryptedFileReader, send headers
                       │   (no lock, no torrent, no database write)
                       │   └ file incomplete? ─yes─► fetcher.ensure(source)    (background, not awaited)
                       │                              ├ network allowed: attach now
                       │                              └ fenced: attach when the network is back
                       └ per piece:
                           stored (live piece list)? ─yes─► read from disk
                           └no─► fetcher.need(piece): wait; critical once attached
                       readahead: fetcher keeps the next ~90 s of missing pieces selected
```

### Per-piece decision

Whether to use WebTorrent is decided per piece, not per request. An unfinished video still has most of its pieces on disk, and those never depend on WebTorrent, the network or the source lock.

### Background attach as soon as a file is incomplete

When a stream opens and the live piece list shows the file is incomplete, the stream starts serving stored pieces at once and calls `fetcher.ensure(source)` without waiting for it. The torrent comes up in parallel, and the readahead fills holes before the reader reaches them.

Waiting to attach until a read hits a missing piece would mean nothing is fetched ahead. A file 90% downloaded would still stall at its first hole.

### One fetcher per source

The fetcher owns the source's torrent:

- `ensure()` is one shared promise per source. AVPlay's frequent range requests join the attach already running instead of starting their own. That removes today's repeated `startDownload` per request.
- While fenced, `ensure()` waits for `TorrentAttacher.setNetworkAllowed(true)` and attaches then, without needing a new request.
- `need(piece)` resolves when the piece is verified. It selects the piece and marks it critical once a torrent is attached. Until then it waits, and `blockedReads` tells source health whether the read is waiting for the network or for peers.
- `follow(reader)` keeps the next `readaheadPieceCount` _missing_ pieces ahead of each reader selected (the job `ReadaheadWindow` does today), whether or not the current piece was stored.

A complete file never attaches a torrent for playback. Seeding stays with `SeedScheduler`.

### Live stored-piece list

One in-memory set of verified pieces per source, filled from `storage.downloadedPieces` when first needed and updated on the torrent's `verified` events (`CompletionTracker` already listens to them to record progress). Every reader and the fetcher share it, which replaces the snapshot in `readVerifiedPiece`.

### Admission once per playback session

The playback claim, storage reservation and pausing speculative downloads (`admitStorage`, `claimFile`, `admitPlayback`) move to when the backend creates the playback session (`warmSource` / `promoteSource`). They're kept alive while the session lives and released when it ends (`releaseClaims`). A range request then checks that the claim exists, which is an in-memory lookup, and opens a reader.

This needs a contract change: `read` takes the claim's owner key, and the backend renews it on its session heartbeat.

### Missing pieces nearest the playhead first

The greedy download leaves scattered holes. When the network comes back, or a file is nearly complete, the fetcher should fill the holes in the next few minutes after each reader first, ahead of the rest of the file. This would have shortened the Firefly Wedding stall, since the 90-second window alone wasn't enough with one reconnecting peer.

## Steps

1. **Deploy the piece-wait logging** (`FileStreamer.logPieceWait`, written already). It records which piece a viewer waits for, the swarm's state and how long the wait lasts, to confirm where stalls come from before changing behavior.
2. **Live stored-piece list.** Replace the snapshot in `readVerifiedPiece`. Small, independent, and it fixes problem 2.
3. **Fetcher with background `ensure()` and readahead.** It takes over `ReadaheadWindow`, the critical/select code in `readVerifiedPiece`, and `useFencedFile`. A stored-file stream gets readahead for the first time (problem 4). A missing piece always waits instead of failing (problem 3).
4. **Admission per session.** Move claiming and reservation out of `startDownload` on the read path, with the `read` contract change (problem 1).
5. **Holes nearest the playhead first** after a reconnect, in the fetcher's selection.
6. **VPN detection.** Media-load's cached check missed the 33-second outage on 2026-12-04 that the sources service caught. Follow gluetun's health directly, so `need()` and source health know about an outage as soon as it starts.

Each step ships on its own. Steps 2 and 3 need no backend change.

## Evidence

- Episode 8's storage row on 2026-12-04: 419 pieces of 2 MiB (877,314,512 bytes), all verified, `videoCompletedAt` 17:13:48.815 UTC. The TV reported 178.178 s at both progress updates around 17:13:05 and 17:13:15, with AVPlay in `PLAYING`, and had moved on by about 17:13:45.
- gluetun restarted its tunnel six times from 17:12:21 to 17:12:53 UTC. Media-load logged no `Connection is not protected` in that window, and the sources service logged `Sources require a protected connection` at 17:12:39.
- The torrent snapshot during the stall showed one peer and one wire for that source, with 0 bytes per second.

## Risks

- **Claim lifetime.** With claims held per session, a backend crash or lost heartbeat must not keep a file claimed forever. Claims need an expiry renewed by the session heartbeat, like `warmup` claims today.
- **Concurrent attach and removal.** The fetcher must keep the order that `addTorrentWithLock` enforces today against expiry detachment and storage deletion.
- **Memory.** One piece set per source with an open stream: a bit per piece, a few hundred bytes even for large packs.

## What landed

- **Steps 2 and 3.** `FileStreamer` opens a viewer's stream from the stored record and layout when both are known, and serves stored pieces at once. The claim and attach (`startDownload`) run in the background through `ensureFetch`, one per file, shared by every range request and renewed after 30 seconds. A stream that starts on a missing piece still waits for it, so a failed claim is reported before any byte. Reads look up the attached torrent for each piece (`isStored`). With none, a viewer's read waits for the background claim, looks at the stored pieces again every second, and fails only with the claim's own error. A source whose layout isn't known yet still claims before opening.
- **Step 5.** `ReadaheadWindow` follows whichever torrent is attached. When a torrent appears after the stream opened, or the network comes back, it marks its window critical. That covers the next ~90 seconds, not a few minutes.
- **Step 6.** `VpnGuard` trusts gluetun's answer for 5 seconds instead of 5 minutes, and `watch` checks every 5 seconds. NordVPN results keep their longer cache.
- **Step 4, partly.** Claims no longer run on the request path, but each stream open still calls `admitPlayback` (counting the stream, pausing speculative downloads). Moving the claim to the playback session, with `read` taking the claim's owner key, is not done.
