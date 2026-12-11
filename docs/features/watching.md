# Watching movies and episodes

[Back to all features](../features.md)

Choose a movie or episode and Miauwatch prepares a playable source for your device. A source is a particular copy of the video, which may differ in picture quality, sound, size, or available languages.

## Start watching before the download finishes

Miauwatch downloads media through BitTorrent, which transfers pieces of a file from other people sharing it. It can play the pieces already downloaded while fetching the rest. You do not have to wait for the whole movie or episode to arrive.

Startup time depends on the source, the people sharing it, your connection, and any conversion the server needs to do. A catalog entry alone does not promise immediate playback.

## Watch-once downloads

Turn on **Watch-once downloads** in Preferences for a profile. The setting is per profile and off by default; with it off, downloaded files are kept as before. With it on, Miauwatch claims the whole file first — not just the small range used for preloading — then waits for it to download before playback starts instead of playing the pieces that have arrived. It then checks that the file has a video extension and that a media probe finds a video stream. When ClamAV is configured (see [Antivirus scanning (watch-once)](../setup/docker-setup.md#antivirus-scanning-watch-once)), the completed file is also streamed through it before any bytes are served; without it, the extension and probe checks alone gate playback. clamd cannot scan files above 2 GB, so those sources are skipped by default: set `WATCH_ONCE_AV_SKIP_OVERSIZE=true` to play them unscanned after the same checks, or `WATCH_ONCE_AV_PROBE_ONLY=true` to never scan and rely on ffprobe alone. A single-video file that fails a check, or that ClamAV reports as infected, is removed at once, before any playback starts, and Miauwatch tries another source (a season pack is only skipped, so its other episodes stay; a file that can't be deleted right then is only skipped too); an oversized file is only skipped, never deleted, because the storage is shared with other profiles. If the scanner is unreachable or times out, playback fails closed: the file is not played and is not deleted, and Miauwatch tries another source. See [Antivirus scanning (watch-once)](../setup/docker-setup.md#antivirus-scanning-watch-once) for how to run the scanner.

When the movie or episode reports that it finished, Miauwatch deletes the file and stops its torrent. Only the playback that finished counts: another tab or device still playing the same file, for the same profile or another, keeps it until that playback finishes too or its playback grant expires, and the cleanup sweep then deletes it. A playback that starts while a finished file is being deleted keeps the file. Deletion also waits while a viewer is still streaming the source, then runs when the last viewer leaves; the wait is bounded, so a stream that never ends leaves the file to the next sweep. A file containing several episodes is never deleted per episode, and a season pack with several video files is kept intact, so finishing one episode never removes its unplayed siblings. Their watch-once claim is not used up either: it keeps holding the source, which leaves only when the storage budget evicts it or the unwatched-download cleanup removes it.

If nobody finishes it, a watch-once download of a single video is deleted once its playback grants have expired and nobody has played it for `WATCH_ONCE_ABANDONED_HOURS` (default 48 hours, "Delete watch-once downloads after" on the Storage screen). Season packs and files holding several episodes are never deleted by this sweep: they follow the storage budget and the ordinary unwatched-download cleanup (`DOWNLOAD_ABANDONED_AFTER`, default 14 days).

There is no rewatch of a deleted file. To see the title again it must be downloaded again from an available source. A download that never finished or never got to playback (the viewer left while it downloaded, or the download timed out) is not deleted by watch-once: it keeps following the normal [storage budget and cleanup](storage-privacy.md#automatic-space-management) rules. Files that failed a check are the exception described above, and a playback that started but was never watched is deleted by the sweep above. The feature reuses the existing download container and cleanup path; the optional `docker-compose.av.yml` file adds the ClamAV container that watch-once playback can use.

## Automatic source selection and fallback

Miauwatch chooses sources using quality, device compatibility, and bitrate preferences. Bitrate is roughly how much video data must arrive each second; a very large file may need a faster connection than a smaller one.

Completed downloads are preferred when suitable, so a title you have already downloaded can start from local storage. If a source is found to be unusable, playback can try another source. These choices are automatic; a quality picker beside Watch Now is still planned.

## Preparation while you browse

While you focus on a title, Miauwatch can begin fetching the information and initial file pieces needed for playback. It also checks audio and local subtitles ahead of time. During playback, it downloads pieces ahead of your current position to reduce interruptions.

## Player controls

The player supports play and pause, seeking to another point, volume controls where supported, and fullscreen. Keyboard and remote-control navigation let you reach player controls without a mouse. On Samsung TVs, the remote controls the TV's volume.

Hover over the seek bar with a mouse to preview the frame at that point. On Samsung TVs, Left or Right pauses the video and shows a strip of frames 10 seconds apart above the seek bar. Further presses move along the strip. OK or Play jumps to the selected frame and plays, and Back closes the strip without seeking. Frames from parts that have not downloaded yet take longer to appear.

Seeking to a part that has not downloaded yet can require more waiting. Sources that need sound or video conversion may restart that conversion at the requested position.

## Resume and Continue watching

Miauwatch saves playback progress for your account. The home screen's Continue watching row offers unfinished movies and shows, and playback can resume near where you stopped. It can also suggest the next episode of a show. Very short starts and completed titles are excluded from the unfinished list.

Progress belongs to the account, so different people can keep separate viewing positions. See the [feature overview](../features.md) for the related account, watchlist, and rating features.

## Skip intro

When a file has an opening chapter such as Intro, Opening, or OP, the player offers **Skip intro** while it plays. Skipping is manual. The opening must start in the first half of the video, have a following chapter, last no more than five minutes, and end before the video ends.

On a keyboard or TV remote, press Down from the video to reach the prompt, then Enter or OK to activate it. Intro, credits, and next-episode prompts sit between the video and seek bar in remote navigation. Focus returns to the video if a focused prompt disappears.

## Next episodes and credits

For TV playback, Miauwatch can prepare the next episode in advance and offer automatic continuation. It recognizes named end-credit chapters, including anime Ending, ED, and Outro chapters in the second half of the video. Without a usable credits marker, it uses a countdown near the final 90 seconds. Skipping to the next episode marks the current one complete; **Stay** cancels the next-episode prompt.

When chapters indicate a scene after the credits, **Skip credits** jumps to that scene after five seconds of playback through the credits. Select **Watch credits** to keep watching them. Seeking into the credits suppresses this automatic skip; seeking back before them allows it again. The next-episode countdown starts no earlier than the chapter where the scene resumes.

These choices use chapter names rather than inspecting the story. Missing or misleading chapter labels can leave scenes undetected; automatic scene analysis remains planned.

## Planned improvements

The following items are listed in [ToDo.md](../../ToDo.md), with no release date promised:

- **A quality picker beside Watch Now:** choose a quality yourself instead of relying on automatic selection.
- **A clearer quality badge:** show the highest available quality on the source indicator.
- **Accurate combined-episode playback:** handle a single video containing two or more broadcast episodes, with correct episode boundaries, resume positions, and subtitles. A season pack containing separate episode files is a different case and is already supported.
- **Smarter credits handling:** investigate credit detection and scenes during or after credits before using them for automatic transitions.
- **More end-to-end testing:** cover shared season packs, subtitles, playback reattachment, competing storage demands, notification focus, and cancelling the next-episode countdown. This is verification work, not an additional viewing feature.

## Implementation references

- [Streaming and seeking](../../backend/src/routes/stream.routes.ts)
- [Playback sessions and preparation](../../backend/src/services/playback/playback-session.service.ts)
- [Player](../../frontend/src/features/player/ui/PlayerView.tsx)
- [Player controls](../../frontend/src/features/player/ui/PlayerControls.tsx)
- [Continue watching](../../frontend/src/features/progress/lib/continue-watching.ts)
