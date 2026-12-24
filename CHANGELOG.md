# Miauwatch Changelog

Release notes for viewers and self-hosters. See the [detailed changelog](DETAILED_CHANGELOG.md) for implementation and upgrade notes.

## Unreleased

### Diagnostics

- Administrators get a Diagnostics page under Settings, recording only while its Collect diagnostics switch is on (off by default; also under the Download server settings). It shows how often Watch started on the first source and how long playback took to start. Each Watch has a timeline of the searches, the source picked from the ranked candidates, the downloads, the safety checks and any switch to another source, kept for 30 days.
- The page also records the work that prepares titles ahead of Watch: preloads while browsing, the next episode while one plays, and watchlist downloads. Each Watch shows whether it played the source that was prepared for it, and the page shows how often that happens.
- A Providers table shows each source provider's part: how often it was searched, failed or wasn't needed, how fast it answered, and how the releases picked from it played. Each search also shows when each provider was asked, how long it took and why it failed or was skipped.
- Diagnostics also charts the server's activity over the chosen period: download and upload speed split between torrent peers and direct HTTP, the VPN connection's uptime (with its percentage, when a VPN is in use), the seeders and leechers a chosen torrent is connected to, and searches, successful searches and errored searches by source. History is kept for 30 days.
- In Settings → Sources, each source has an Activity button that charts its own searches, successful ones and errors, and Advanced setup links to the community Stremio addons site. In Settings → Storage, a loaded torrent shows its connected seeders and leechers and its speeds, and selecting a download opens its charts for the last 24 hours.

### Sources

- Administrators can add source catalogs (by web address or pasted JSON) in Settings → Sources, then search them and add the sources they choose, which start switched off. Existing repositories also appear as catalogs. Going back to an older version requires a backup of the sources data from before the upgrade.
- Sources can be installed from Nuvio plugin repositories (such as PriSynx). Each scraper is added disabled; approve the hosts it may contact under its settings (`*.example.com` covers a site's subdomains), then enable it. Its Test button runs a sample title and lists any hosts it still needs. Scrapers run in an isolated sandbox with time, memory and request limits, and can only reach the hosts you approved.
- Scrapers that build their own stream playlist (such as PriSynx's DualSync, which joins a video with Italian audio served separately) now play, with the extra audio in the Audio menu, as long as every host the playlist names is approved.
- Scraper and Stremio addon sources have a Parallel connections setting for their direct downloads. Set it to 1 for hosts that cut off downloads read over several connections at once (such as Altadefinizione, whose downloads stopped around halfway).

### Home

- Moving between Home's rows is lighter on Samsung TVs: the rows already on screen no longer redraw with each move.

### Playback

- HLS streams that offer subtitles as separate tracks now bring them along: the server saves each one (up to 10) next to the video, and they show in the Subtitles menu like a release's own subtitle files. A subtitle the addon also lists directly appears once.
- TV versions of a video now carry its separate subtitle files too (such as those an HLS stream brings), so they stay with the TV version.
- The Audio menu lists each source's seeders (green) and leechers (red), or Direct for a source streamed from a direct link, which has no peers, plays first a language's sources that can play on your device, and marks those that can't. Turn on Live source details in Preferences to see, while a video plays, the source's seeders and leechers and its download and upload speeds on a small line above the seek bar (off by default).
- The Audio menu marks the tracks the player switches to instantly, without reloading the video (Instant), and says so under each language that switches that way. On Samsung TVs, after a track that needs converted audio, choosing a track the TV plays itself returns to the TV's own player, so later switches are instant again.
- Streams from Stremio addons that serve each language's audio separately (common on Italian streaming sites) now play, with every language in the Audio menu. Before, they were skipped. Direct links now rank as available instead of behind every torrent with a seeder, and the language an addon marks with a flag (🇮🇹) counts from the first search, so a direct Italian stream plays before dead Italian torrents are tried. A direct link's quality (720p, 360p) is read from its file name when the addon's title doesn't give it.
- Preferences has a Playback section where you choose the highest picture quality (720p up to 4K) and the highest bitrate your connection keeps up with, for example 11 Mbit/s on a TV whose connection tops out there. Every source choice keeps within them: starting a title, preloading, failing over, the next episode and the better-video search. A source above them still plays when it is the only one. The bitrate you set replaces the device's own limit (8 Mbit/s on the TV).
- When you watch a film in a language other than its original one, Miauwatch searches in the background for a sharper copy that downloads fast enough and is the same cut: one in your language, or one in the original language that lines up with your audio. When it finds one, the player switches to it, keeping your language, and shows "Switching to higher quality video". Turn off Search for better video quality in Preferences to stop the search; it goes no higher than your Highest picture quality and bitrate. If a synced track (marked Synced in the Audio menu) is out of sync, choose Report out of sync: the release the audio comes from plays instead, and the track is checked again, or dropped if it was already checked.

### Fixes

- Direct links from addons that round a file's size (such as HdHub) now play; they were all refused before.
- Torrents connect to more of their peers and start sooner, above all behind a VPN: the server now contacts peers at a steady pace instead of all at once, which made the VPN lose most of the attempts. A film also no longer waits up to half a minute when a peer goes silent partway through its first seconds.
- Direct links from addons such as HdHub are now read with their real name, quality and languages. Many working links were passed over before because they looked like Hindi-only versions or not like videos. Links that only lead to a download page are left out.
- When a VPN server stops answering, Miauwatch notices within about 20 seconds, says the connection is down and keeps the title's sources for when it returns. Before, it could take minutes, and good sources were given up meanwhile.

- Seeder and leecher counts are more accurate: a source's own trackers are checked too, and a release no tracker knows (common for Italian releases) counts the peers sharing it through the DHT instead of showing 0/0.
- Searching for more sources in a language now also asks addons that only carry that language (such as IlCorsaroViola for Italian), even for titles searched before the addon was added.
- Choosing a profile on Who's watching no longer leaves Home stuck behind the pulsing logo, as it could on Samsung TVs after picking an admin profile.
- Switching audio to another language no longer gets stuck on a source the device can't play (such as an AV1 file whose audio would need converting). The player plays another source in that language instead, and keeps it. When there is none, it goes back to the source you were watching and says the language can't play, rather than stopping on an error. Switch to … audio is only offered for sources that can play.
- Picking a specific source in the Audio menu plays that source, even one that stalled earlier; another source used to play instead. A torrent the server hasn't opened before now starts within seconds: it used to wait 45 seconds or more first.
- The server no longer stops saving changes while Diagnostics records playback, which could discard watch progress and sign the TV out at the next server restart.
- A source picked in the Audio menu that gets no data no longer leaves playback stuck on it: the player moves to the best source in the same language (one already downloaded first) instead of asking for the dead one again.
- Anime prepared while you browse Home's rows no longer gets the audio language meant for other titles when your profile picks a different one for anime.
- In a browser, switching audio track or seeking on a source stored as an MPEG-TS file (`.ts`) works: before, the player could fail with "The selected source could not provide the requested playback position" or a conversion error.

## 2026-12-13 v0.5.0 Smarter Playback and a more personalized home

### Playback

- The TV starts on your chosen audio language even before the server has inspected a new source. If the TV refuses a track switch while buffering, the player tries again when buffering ends. A file with a track the TV can't decode (such as DTS) no longer starts in another language than the one the Audio menu shows.
- The audio and subtitle menus now group tracks by language and show how many choices each has. Select a language to use its last-used track or the first available one. Audio can switch to another source if the current file lacks the language. Press Right on a language to see its tracks and search for more. Use More languages to search for a language that isn't listed yet.
- Online subtitle searches include tracks marked SDH (subtitles for deaf and hard-of-hearing viewers). The menu prefers a standard track when you select a language for the first time, and searching leaves the current subtitles on. Back closes either menu, and choosing an audio language closes the audio menu.
- When the file has exactly one untagged audio track and no track already marked as the title's original language, the player treats that track as Original. Older Samsung TVs also read language tags correctly again.
- Subtitles turn on at the start of playback when the audio and your subtitle preference are in different languages, even with Automatic subtitles off. A saved choice, including Off, still takes priority, and the show's latest choice wins over an older one for the episode.
- Embedded subtitles stay visible across minute boundaries. Samsung TVs also show overlapping lines together, so a long caption for a sign no longer hides the dialogue.
- The player and its status messages show the episode number and name. The top bar has buttons for Back, Play from beginning and Next episode when available. Focus or hover on a button to see its label.
- Hover over the seek bar to preview a frame. On Samsung TVs, Left and Right pause playback and open a strip of frames 10 seconds apart. OK or Play jumps to the selected frame. Back returns to your previous position. The downloaded portion of the seek bar now reaches the end for a complete file.
- Playback can start from downloaded data while the server connects to a source or its VPN is down. Missing parts download in the background, starting with roughly the next minute of playback. The server logs how long playback waits for missing data.
- During a VPN outage, title pages show “Server offline.” If playback stops, the player explains why, keeps the source and retries it when the connection returns. The server checks for short VPN drops within seconds and no longer marks sources as failed during an outage.
- After a brief interruption, a source that has already been playing can reload at the current position. New sources get time to start before they count as failed. On Samsung TVs, changing sources from the audio menu resumes at the same position with the picture and pause controls working.
- A show remembers the audio and subtitle languages you pick while watching it, on every device, and its next episodes play in them. The server starts downloading the next episode once you've watched 40% of the current one and it is almost fully downloaded, in those languages and with the same TV settings. If no known release has your audio language, it searches the providers for one, as the Audio menu does. The next episode can start from that copy, even if the server's connection drops partway through. The server inspects that copy, lists its subtitles and picks a source that plays without conversion ahead of time, so the episode starts right away. On Samsung TVs, its TV version is built as soon as the download finishes, ahead of TV versions nobody is waiting for. Preparing an episode in advance no longer makes the server mark its source as failed.
- Video conversion is automatic by default. If your device can't play a format such as 10-bit H.264 or H.265, Miauwatch looks for a comparable source in your language. If it needs to convert, it uses 720p when the server has enough CPU for that but can't manage 1080p. You can set Video conversion to Always or Never. Servers with “Convert H.265 to H.264” enabled keep converting in Always mode. Conversion can use multiple CPU threads and preserves frame rates up to 30 fps.
- Releases whose names indicate an incompatible codec rank behind other options. Failed file inspections retry in the background, so the player can apply conversion when it learns the file needs it.
- Continue watching and the show's details page follow the latest episode you moved on to, even if you only just opened it. Briefly revisiting an earlier episode leaves that choice in place. Leaving once the credits start counts as watched. For titles over five minutes, the last 90 seconds count too. If there's a post-credits scene, the completion point moves to the start of that scene or the last 90 seconds, whichever comes later.
- With many open sessions, the server notices a struggling source sooner. Viewers watching the same file share one health check, and a session that has already switched source no longer gets a backup started for it.

### Home

- Continue watching is followed by Top picks for you, My watchlist and Trending now. Top picks comes from Trakt and excludes titles already on your watchlist. Trending now combines movies and shows.
- The rest of Home mixes anime, movie and TV rows based on recent viewing, including Trakt history. Each kind gets at least 10% of the mix, and new profiles start with all three.
- New rows include Because you watched, recommendations by genre, the week's most watched movies and shows, box office, popular and trending shows, popular movies, and more anime lists. Trakt favorites and popular community lists follow. Home works without a Trakt account, with Top picks and Your favorites available once you connect one.
- My watchlist includes your Trakt watchlist. Your favorites combines the old movie and show favorites rows, and the separate Trakt history rows are gone. Duplicate community lists with the same name appear once.
- Row names follow the interface language, including the title in Because you watched. Genre rows no longer repeat titles as you scroll. Anime lists refresh hourly within AniList's request limits, and overlapping or incomplete refreshes keep the last usable list.

### Storage

- The server keeps torrent files for the highest-ranked sources per movie or episode. The default limits are four for titles being watched or on a watchlist, two for titles you might watch next, and one for the rest. The first startup after upgrading removes surplus files and compacts the database. This can take a few minutes. Playback can fetch a removed torrent file again. The server keeps the latest migration backup.
- The Storage screen shows how much space the server database, its backups and the download database use. It can measure individual tables and delete backups after confirmation. The torrent file limits are adjustable there, too.
- Downloads keep one complete copy of each title where possible. Extra copies unused for three days are cleaned up once each title they contain has a complete copy. Downloads with no recent activity are removed after 14 days. Watching another episode of the same show or keeping the title on a watchlist protects it from this cleanup. Both delays and the 48-hour watch-once cleanup delay are adjustable under Storage.
- Finishing a watch-once title can release its download even after the playback grant expires. Other active sessions and season packs keep their files. Failed starts release their claims, and Preferences saves the latest watch-once setting if you change it several times in a row.
- Idle partial downloads count only the space they use on disk. They reserve the rest again when a new download claim needs it.

### Sources

- Fresh installs prompt you to add a Stremio addon, connect Jackett or Prowlarr, or pick an indexer from the public catalog. Setup enables providers as you add them and reports any that fail to enable. Admins who configure their server through `.env` also see the prompt when no providers are enabled. Manage providers later under Settings → Sources. Upgrades keep existing providers and their settings.
- Miauwatch uses release names and inspected files to rank sources in your preferred audio language. The audio menu lists Dual-Audio releases under each likely language. If the playing file is missing your language, the player can search while you watch and offer a switch. For the next episode, the server can skip unusable sources and move the download to a source confirmed to have your language.
- Searches prioritize providers that have found the requested language for that show or kind of title. The server learns from saved sources and updates its ranking as it searches new episodes. It searches across providers on the first search for a show or when you explicitly search for an audio language. If an episode search takes more than 20 seconds, it returns the sources found so far and continues in the background.
- Recently discovered sources and backups fetched from peers now start without “Invalid torrent identifier.” The upgrade clears damaged torrent files so they can be fetched again. It also restores playable sources that were marked fake after a temporary empty file list.
- Regular episodes no longer play a special, spin-off or another show with the same episode number. Existing bad links are cleaned up on upgrade. An anime pack only satisfies a source search once it is known to contain the requested episode.
- Anime specials and OVAs can match their anime database titles as well as their catalog titles, including names with words run together. Multi-episode entries also need the right episode number. Miauwatch searches for in-series specials by title and uses Kitsu IDs and Kitsu episode numbering with addons that support them, including when Kitsu splits a season.
- When the player looks for a source that can play without conversion, it compares actual resolution when possible. A replacement can be at most one quality step lower, such as 720p for 1080p. The search takes at most 20 seconds.
- Sources behind Cloudflare or DDoS-Guard checks are faster with FlareSolverr: once a site's check is passed, the server reuses it for later searches instead of opening a browser every time. Searches that send forms or data to such a site also work now.
- Stremio addons that give direct download links or HLS streams instead of torrents (debrid services, file hosts, streaming sites) now play. The server downloads these files the same way as torrents, encrypted on disk; an HLS stream is kept as one video file.
- A movie source search that finds sources the server already knows no longer fails when it runs right after the server starts.

### Samsung TV

- Releases include the Samsung TV app (`miauwatch.wgt`). With Apps2Samsung, you can enter your server address during installation or pick the server on the TV.
- On title, settings and profile pages, the left rail stays compact when the Back button is focused with the remote. Home's menu still expands.

## 2026-11-23 v0.4.0 Rename into Miauwatch

Miauflix is now Miauwatch. The web and Samsung TV apps have a new wordmark and icon. In the new Home intro, the letters fold into the cat-shaped M, the cat blinks to the beat, and Home appears through its face.

### Upgrading from Miauflix

- Existing Docker installs can upgrade in place. The old image names and `MIAUFLIX_*` settings still work. The new names include the `miauwatch` images and Compose services, the `MIAUWATCH_*` settings, and the TV pairing service at `pair.miau.watch`.
- To switch to the new names, download the latest `update.sh` and run `./update.sh --files`. It updates the keys in `.env` and the service names in your Compose overrides. Your data, TV sign-ins and saved preferences carry over.
- The Samsung TV app can connect to servers that still run Miauflix.

### Languages and playback

- The app is available in Italian and Lithuanian. Open Preferences from the profile menu to choose your interface, audio and subtitle languages. You can use a title's original audio and set separate audio and subtitle preferences for anime. Home, title details, search and season episode lists show translated titles, descriptions and genres where available.
- Source search can also look up a title under names in the interface and audio languages people use on your server. The server keeps an English copy of the catalog details. It recognizes more language tags in release names, including Polish, Russian, Ukrainian, Hungarian, Turkish, Hindi, Greek and several Nordic languages. It also picks up more Czech, Slovak, Spanish, Portuguese and Dutch releases. This helps it rank releases in your preferred language first.
- Turn on Automatic subtitles in Preferences to start with subtitles in your chosen language. The player remembers any subtitle choice you made for that title, including Off. Up to three buttons under the seek bar let you switch between your preferred audio, original audio with subtitles, and preferred audio with subtitles.
- Use the headphones button to see the current file's audio tracks. The panel shows Original or Dubbed labels and channel layouts where known, and marks your preferred language as Default. You can also search for and play a different source in another language. Languages with sources already found appear first, with a count.
- The closed-captions panel opens at the side of the player, including in full screen. It puts your default subtitle language first and groups the other choices under More languages as needed. You can turn on hearing-impaired subtitles, pick tracks from the video or the download, search online, and adjust timing. Back returns from timing to the panel before closing it.
- A movie's progress bar shows how much you've watched. Torrent preparation appears separately under the watch button, for example "Preparing torrent (65%)". Movies played for five seconds or less still show Watch now, in line with Continue watching.
- Playback tries releases with seeders first, so a higher-quality release with no seeders won't stall playback when a shared copy is available. Movie notifications show the title once.

### App and remote navigation

- Configuration, Sources, Storage, the Trakt dialog and TV sign-in approval now use the same controls as the rest of the app. Back exits text editing first. Source settings open on the first field, and on phones the source actions sit below the description.
- Storage breaks down disk usage by movies, episodes, anime, TV copies, free space and other files, with the Miauwatch limit marked. Downloads show artwork, size, progress and status. You can sort by size, name, type, progress or status. Admins can change the storage limit, space reserved for playback, how long finished downloads keep sharing, and the download folder. The bar previews a new limit before you save it.
- The server picker, error pages and title quality badges now match the rest of the app. The TV server picker scrolls to keep the selected server or field visible. The app also builds its styles ahead of time to reduce work on the TV.
- The logo lines up with the content on Home, title details, search, settings and profile pages. On settings and profile pages, content scrolls under a strip behind the logo. Sign-in and setup use a static logo. The loading logo pulses from the first frame, and pages such as Who's watching open with the logo already in its corner.
- Leaving a number field without editing it preserves its value. Clicking a text field in settings, the profile editor or search lets you type again. Back works when a slider has focus.
- On TV, the sign-in approval page focuses Approve as soon as it's ready. Copying the Trakt code keeps the selection in place, and closing the Trakt dialog with the keyboard returns focus to Home.

### Sources and VPN

- Admins can add torrent-based Stremio addons such as Torrentio, Comet and MediaFusion under Sources → Advanced setup. Configure the addon on its own page, then paste its install link and enable the new source. Miauwatch keeps the link hidden because it contains the addon's settings. The built-in Torrentio provider switches to the same integration and keeps its settings. Support currently covers torrent streams.
- Source search and downloads detect gluetun and use its health check to tell when the VPN tunnel is up. This works with any VPN provider gluetun supports.

## 2026-11-20 v0.3.0 Samsung TV playback and a faster Home

### On Samsung TVs

- Home uses WebGL for its rows and hero, reaching about 50 fps on a first pass along a row in our tests. It switches back to the regular renderer if WebGL fails. The hero waits for you to pause on a title before updating its details and backdrop.
- Miauflix builds a TV-friendly copy of downloaded files with audio the TV can't play, such as TrueHD or DTS. It keeps the original picture, one compatible audio track per language and all the subtitles. The player switches over once the copy is ready or at least a minute ahead of where you're watching. The next episode is prepared once it downloads, and deleting the download removes its TV copy.
- TVs that report their codecs can tell Miauflix which releases they can play directly. The player skips releases with unsupported video and looks for a compatible source when audio would otherwise need live conversion. A source with a compatible TV copy ready or in progress keeps its place.
- Closing or reloading the TV app during session renewal keeps you signed in if you reopen it within 30 seconds. Signing out during that window also ends the session on the server.

### App and navigation

- Sign-in and first-time setup work entirely with the remote. Down moves between fields, OK starts typing, and Done on the TV keyboard moves from email to password. A failed sign-in returns focus to the password.
- Home starts on Continue Watching when there's something in progress. Left from the first title in a row opens the sidebar, and Back switches between the sidebar and the rows. Notifications, profile actions and Settings open beside the sidebar. Settings gives admins direct access to Configuration, Storage and Sources, plus the server picker on TV.
- Search shows an on-screen keyboard on TV, with genres and recent searches underneath. Elsewhere you can type straight into the search box and press Down to reach the results. You can remove individual recent searches, and returning from a title puts you back on the result you opened.
- Title details open on the main action. Choosing a season takes you to the next episode to watch, and episode cards show the synopsis and your progress. Watchlist and rating buttons show their labels on focus.
- On Who's Watching, press Down from a profile to edit it directly. The editor follows the remote through the name, appearance options and Fine-tune sliders. OK applies the highlighted option.
- The player puts Play/Pause next to the seek bar. Left and Right seek from that button and while the controls are hidden. Up, Down or OK brings the controls back, and they stay visible while paused or while the subtitles panel is open.
- Home cards use a single image with a larger logo or a title fallback. Rows load when you scroll to them with a mouse or by touch, and the last row scrolls into the same position as the others.
- Continue Watching loads cards in batches so long lists don't hit the server's request limit. Trakt and AniList rows keep showing available titles if a later provider page fails. Trakt lists with mixed entries show movies and shows without gaps where episodes were filtered out.
- Search distinguishes an empty result from a service error and offers Clear search or Try again. Errors on Search, Home and title pages explain what admins can fix or give an error ID to look up in the server logs.

### Playback fixes

- New large downloads can start streaming without checking a whole empty file first.
- Seeking or changing audio tracks during live conversion shows whether Miauflix is waiting for the download or converting it. Resume works when a stream reports its length late, including files with converted audio. Blu-ray H.264 sources with converted audio play on Chrome for Mac, and Samsung TVs stop jumping during live conversion.
- Playback moves on when a source fails before inspection finishes. A source downloading faster than playback needs gets more time to start, and sources that can't fit on disk are skipped. If none fit, the player explains that there isn't enough space.
- Next-episode preparation follows changes to the queued episode. Season-pack progress reflects the selected episode, and background downloads resume after playback releases them.

### Self-hosting and security

- New downloads use a separate encryption key and random disk names. Size padding is enabled by default. Files over 64 KiB grow by up to about 3%, and smaller files occupy 64 KiB. Set `STORAGE_PAD_FILE_SIZES=false` to opt out. Existing downloads still play. `DOWNLOAD_SALT` is retired.
- On startup, media-load removes untracked files in its download directory, including downloads left after a database reset. Set `DOWNLOAD_PATH_EXCLUSIVE=false` if you store other files there.
- After 10 wrong passwords, an account can be locked for up to 15 minutes. New passwords must be at least eight characters, and sign-in response times no longer disclose whether an email is registered.
- Signing out revokes access tokens and closes live connections. Reuse of a rotated refresh token after 30 seconds also revokes its session.
- New audit entries, traces and server logs redact credentials or torrent identifiers where applicable. Browser sessions keep refresh tokens in HttpOnly cookies. Responses now include security headers, and the Caddy setup enables HSTS. Use `CSP_IMAGE_ORIGINS` for additional artwork hosts. Hono and TypeORM received security updates.
- Internal services can require a shared `SERVICE_TOKEN`. FlareSolverr and Jaeger images are pinned to specific versions.
- Schema updates run through explicit migrations. Before applying them, Miauflix backs up the database to `data/backups` and keeps the last three backups. The first startup after upgrading backs up and converts the existing database.
- Audit writes run off the request path. Daily cleanup removes expired sessions, QR codes and stream keys. API access logs are kept for 14 days and other audit entries for 90 days. The first startup clears the backlog.
- Live messages are rate-limited per user. The backend exits after an unexpected crash so Docker can restart it. The standalone catalog image can start offline, and repeated backend restarts no longer leave extra catalog instances running.
- Trakt setup needs only the client ID and redirect URI. Sign-in goes through `auth.trakt.tv`, and Home shows your Trakt lists as soon as you connect.
- Failed settings saves roll back, and setup reports all failing service checks together. In the setup wizard, Enter keeps a saved password and `--only-config` exits with an error if a required setting is missing.

### Development and removals

- Run `bun install` to install dependencies. Docker and CI use Bun too, and the root `bun.lock` covers the whole workspace.
- Pre-commit formats and lints staged files and runs type checks. Unit tests run before push. Backend E2E and frontend snapshot updates work again. See the [development workflow](docs/development/workflow.md#toolchain-at-a-glance).
- Backend and frontend files are grouped by feature. API errors use a consistent response body with an error ID that matches the server log.
- Removed the legacy nginx/certbot setup, `npm run deploy:frontend`, unused dependencies and files, and `STREAM_TOKEN_SECRET`. Playback session keys replace the old movie streaming endpoint (`POST /api/movies/:mediaId/:quality`), so `STREAM_KEY_SALT` is retired.
- The [storage privacy guide](docs/features/storage-privacy.md#what-the-disk-shows) explains what a disk copy can reveal. The [media-load guide](services/media-load/docs/chunk-stores.md) covers encrypted storage, and project plans and investigations live under [docs/plans](docs/plans/README.md).

## 2026-11-08 v0.2.0 Anime and improved subs

### Anime and subtitles

- Miauflix recognizes anime and searches by AniDB episode number, accounting for fansub naming, continuous numbering and batch releases. Anime providers are searched even when a general provider has already found a source. AnimeTosho is enabled by default for anime and marks SeaDex recommendations.
- Home can show AniList's seasonal, trending and all-time popular lists without an account.
- Shows that TMDB groups into one long season can use AniList's season layout. Tokyo Revengers, for example, shows four seasons. Existing progress follows the episodes, and notifications and Trakt sync use the appropriate numbering.
- Subtitles use outlined text near the bottom of the screen and move up when the controls open. Browsers render styled ASS/SSA tracks with their original positioning, colors, karaoke and bundled fonts. TVs use plain subtitles.
- Use Skip intro when the file marks its opening. If there's a post-credits scene, the player offers to skip the credits and jumps to it after five seconds unless you choose Watch credits. The next-episode countdown waits for the scene. On TV, press Down and then OK to use these actions.

### Profiles

- Who's Watching lets you choose from the accounts signed in on the device. Open your profile from Home's sidebar to switch, edit or sign out. Admins can add profiles.
- Give each profile a name and a 3D Plushie avatar. Samsung TVs can animate Plushies in the picker and editor.

### Playback and deployment

- Sources that have streamed well recently get a temporary boost among otherwise similar candidates. Episodes with poorly seeded sources can be searched again after six hours. Releases in your browser's languages or in English take priority over releases tagged for other languages.
- Playback takes priority over background downloads, and the seek bar shows which parts are already on disk. Tracker requests are batched and combine counts from multiple trackers.
- An episode's first play waits for at most one slow source lookup. Failed sources release bandwidth when playback switches away, and stopped previews release unused disk reservations. Failed audio and subtitle checks retry during playback.
- TV discovery uses detected addresses when `TV_PAIRING_ADDRESSES` is unset.
- The new media-load service handles downloads, streaming, tracker counts and storage on port 3004. It records transfer statistics and imports existing downloads on first startup. The main server now runs on Bun.
- Catalog, sources and media-load can run in separate containers or together with `docker-compose.all-in-one.yml`. Only sources, media-load and FlareSolverr use VPN routing. Without a working VPN, media-load plays existing downloads and disconnects from peers and trackers. Update the Compose files with `./update.sh --files`. You can remove `MIAUFLIX_UPSTREAM=vpn:3000`.

## 2026-11-03 v0.1.0 Samsung TV support, smarter sources, smoother playback, and better reliability

### Samsung TV app

- Install Miauflix on a Samsung TV and find your server on the local network or enter its address. See `docs/setup/samsung-tv.md`.
- Use the remote to sign in, renew expired QR codes, open Home's sidebar with Back and control playback. Source selection favors lower bitrates on TVs and slow connections.
- Home loads nearby rows ahead of time, moves more smoothly between titles and sharpens the hero backdrop when you pause on a title. Empty lists are hidden.

### Sources and notifications

- Source search runs in its own service and can find season packs and older episodes. Admins can manage providers, request budgets and definition repositories in Settings → Sources.
- Site definitions load at runtime from Prowlarr and the Miauflix indexer repository by default. You can add public Jackett definitions or connect your own Jackett or Prowlarr Torznab endpoint.
- The player skips fake releases and tries another source if one fails. If a title has no playable source, choose Notify me and Miauflix will tell you when it finds one.
- The notifications panel shows posters, quality and read status. Select a notification to start playback. The website and TV app also have new icons.

### Fixes

- Fixed server slowdowns after several hours and added automatic restarts when the server stops responding.
- Improved high-bitrate playback and made Continue Watching open the episode shown on the card.
- Fixed QR approval on a second device, remote navigation in subtitle search, and focus after changing the watchlist.
- Connecting Trakt now ends cleanly when you deny access or the code expires. Settings is visible only to admins.

### Security and upgrades

- The database encrypts sensitive viewing and storage details.
- Prebuilt installations update nightly. Run `scripts/update.sh` to update immediately.
- Docker now uses a base `docker-compose.yml` with optional files for features such as VPN and HTTPS. Source-built installations need the [data migration steps](docs/setup/docker-setup.md#moving-from-the-old-source-built-stack). If your secrets are in `.env`, follow the [environment setup instructions](docs/setup/docker-setup.md#secrets-set-in-env).
- Update the backend and its services together for this release.

## 2026-10-26 v0.0.2 Streaming reliability and HTTPS fixes

### Fixes

- Playback uses source scores again, so a well-seeded 1080p release can beat a poorly seeded 4K release.
- Live updates and notifications work behind HTTPS
- HTTPS and the VPN can be used together
- HTTPS streaming uses HTTP/1.1 or HTTP/2 to avoid the buffering seen over HTTP/3 on VPN connections.
- Playback no longer stops with "The SourceBuffer is full"
- The player no longer shows a blue rectangle around its controls

## 2026-10-25 v0.0.1 Smoother streaming and version display

### New

- Find the running version in the lower-right corner, except on Home, title details and the player.

### Fixes

- Less buffering on high-bitrate sources
- Lower server CPU use while streaming

## 2026-10-25 VPN with gluetun

### New

- The VPN setup uses gluetun with NordVPN over WireGuard. Its firewall acts as a kill switch.

### Fixes

- The quick start no longer turns off the VPN check

## 2026-10-25 Quick start deployment fixes

### New

- HTTPS with automatic certificates for the quick start

### Fixes

- The services container no longer crash-loops after a restart

## 2026-10-25 Search

### New

- Search with an on-screen keyboard, browse genres (with an Anime shortcut) and see recent searches
- Open search with the remote's Search key or from the sidebar

## 2026-10-24 Frontend refactoring

### New

- Home mixes fixed and popular categories, with Continue Watching
- Show details list seasons and episodes with your progress
- The opening animation respects reduced-motion settings

### Improvements

- Smoother scrolling on Home
- Community lists work even when their owner's profile is private

## 2026-10-24 TV Show discovery

### New

- Watch TV episodes, with the next episode prefetched and a countdown to it
- Episodes of shows on your watchlist are fetched automatically
- Notifications for new episodes and better-quality movies

## 2026-10-11 Subtitles and audio transcoding

### New

- Like, love, dislike or clear your rating for a movie or show.
- Pick a subtitle track, search OpenSubtitles or adjust subtitle timing from the player.
- Choose an audio track from the player. Unsupported audio is converted automatically.
- Storage screen to free space by deleting downloaded media

## 2026-10-10 Clearer logos and backdrops

### New

- Home picks logos that stand out against their backdrops.

## 2026-10-10 Trakt recommendations and playback progress

### New

- Connect Trakt to sync your watchlist and progress, and resume from Home
- Add titles to your watchlist and rate them from their details

## 2026-10-03 Details and in-app player

### New

- Movie and show details with watched indicators
- In-app player with resume and progress tracking

## 2026-10-01 Face-aware backdrop framing

### New

- Home backdrops keep faces and key content in view

## 2026-09-30 Community lists and browsing

### New

- Popular community lists on Home

## 2026-09-25 Playback preparation and storage

### New

- Titles you focus are prepared ahead, so playback starts faster

## 2026-09-24 Configuration and local HTTPS

### New

- Set up TMDB and Trakt from the setup screen
- Cached content stays available when a provider is down

## 2026-09-21 Trakt-backed list service

### New

- Sign in with a QR code
- Personal and public Trakt lists

## 2026-09-19 Catalog setup and service integration

### New

- Catalog setup in the first-run configuration
- Browse TV seasons and episodes

## 2026-08-27 Initial account setup

### New

- Create the first admin account and configure Miauflix from a guided wizard

## 2026-04-19 Runtime configuration

### New

- Change settings while Miauflix runs
- Run without a VPN

## 2026-04-10 Admin setup and home browsing

### New

- Home page with category rows

## 2025-12-28 Network resilience and statistics

### Improvements

- Source lookups can retry Cloudflare challenges through FlareSolverr.

## 2025-12-26 Intro audio

### New

- Sound for the intro animation

## 2025-11-10 Session authentication updates

### New

- Switch between multiple signed-in accounts

## 2025-08-17 Frontend and backend integration

### New

- Sign in with email or QR code

## 2025-08-10 Server rendering and browser testing

### New

- Animated logo intro
