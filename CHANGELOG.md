# Miauwatch Changelog

Release notes for viewers and self-hosters. See the [detailed changelog](DETAILED_CHANGELOG.md) for implementation and upgrade notes.

## Unreleased

### Playback

- On the TV, a video with more than one audio language now plays the one you chose, even when the source is new to the server. Before the server has read the file's tracks, the TV picks the language from the file itself, and a switch the TV refuses while buffering is tried again. Before, it could stay on the file's first track (often Japanese).
- The closed-captions menu is simpler. It lists Off and each language that has subtitles, with how many tracks it has. Choosing a language shows its last used track (or its first). Press Right on a language to see all its tracks and search online for more. More languages lists the other languages: choose one to search for its subtitles, and it joins the list once some are found. Searching never turns off the subtitles you're watching.
- The audio menu works the same way as the closed-captions menu. It lists every language you can listen in, counting the video's own tracks and the other sources. Choosing a language switches to its track, or to another source when the video doesn't have it. Press Right on a language to see its tracks and other sources and to search for more sources. More languages searches sources in the languages that have none yet.
- Online subtitle searches now list tracks for the deaf and hard of hearing (marked SDH) next to the others, so there's no SDH switch anymore. A language you choose starts on a plain track.
- Subtitles built into the video file no longer blink off and back on every minute. A line on screen as playback passed a full minute (for example, right after an anime's opening) used to vanish for a moment and then come back.
- The seek bar's light grey downloaded part now reaches the end of the bar when the whole video is downloaded.
- In the player, Back with the audio or subtitle menu open closes the menu and stays on the video. Before, it left the player.
- Videos start faster and keep playing what's already downloaded, even while the server is still connecting to a source or its VPN is down. The parts still missing download in the background as soon as playback starts, with the next minute or so first, and short VPN drops are noticed within seconds.
- The server's log now notes when a video waits for a part that hasn't downloaded yet, and for how long, so a pause in playback can be traced to its cause.
- An audio track that doesn't say its language now counts as the title's original language, when the file has no other track in that language. The audio menu calls it Original, and the original-language button plays it.
- Subtitles turn on by themselves when the audio is in another language than your subtitles, even with Automatic subtitles off. A choice you made for a title, subtitles off included, still wins.
- The player names the episode playing: messages such as Preparing “Severance S1 E3 · In Perpetuity” for playback say the episode's number and name, and the player's top bar shows them too.
- The player's top bar has icon buttons for Back, Play from beginning and, when there is one, Next episode. Their names show under them while one is focused with the remote or under the mouse.
- Hover over the seek bar to preview the frame at that point. On Samsung TVs, Left and Right pause the video and show a strip of frames 10 seconds apart. OK or Play jumps to the selected frame, and Back returns to where you were.
- When the server's VPN is down, the app says so: titles show a "Server offline" badge, and the player explains why a video stopped instead of trying every source. Playback starts again by itself once the connection is back, on the source that was playing.
- While the server's VPN is down, the part of a video already downloaded still plays, instead of every source failing to start.
- When the server's VPN drops, sources that were playing or starting are no longer marked as broken. Once the connection is back, they play again instead of being skipped for half an hour.
- On Samsung TVs, switching to another source from the audio menu no longer leaves a black picture with only the sound. The new source starts where you were instead of from the beginning, and pause works again.
- Choosing a language in the audio menu now closes the menu.
- On older Samsung TVs, audio tracks show their language instead of "Unknown language", so a language's count includes the source that's playing.
- The next episode plays straight away from the copy downloaded while you watched the previous one. Before, the server could mark that copy's source as broken while getting it ready, then skip the downloaded file and start a different source when you pressed play.
- A short buffering pause no longer makes the player switch sources in a loop. A source that has been playing reloads where you are instead of being dropped, and a new source is no longer marked as failed just because the server took a while to start it.
- Videos in 10-bit H.264 (Hi10P, common in older anime releases), which no TV or browser can play, are no longer sent to the player as they are: they're converted, or playback moves to another source.
- Video conversion now turns itself on when needed. The new "Video conversion" setting is automatic by default: a source that needs no conversion is played when a comparable one is available (alive, at most one quality step lower, in your language), and otherwise the video is converted if the server has CPU to spare, at 720p when 1080p doesn't fit. It can also be set to always or never; servers with "Convert H.265 to H.264" on keep converting always. Conversion uses more than one CPU thread when the video needs it, and a 24 fps film is no longer converted to 30 fps.
- Releases whose name says 10-bit H.264, or H.265 your device can't play, are tried after the others. When the server can't inspect a file right away, it tries again in the background, and a video already playing gets converted then if it needs it.
- On Samsung TVs, subtitles show every line on screen at once. A long on-screen sign ("[The Plot Thus Far]") no longer hides the dialogue under it.
- Continue watching follows the episode you moved on to. An earlier episode left unfinished (for example, closed during its credits) no longer brings the show back to it once you've watched later ones: the card and the show's page offer the latest episode you started, even one only just opened, while an earlier episode you only opened for a moment doesn't take its place. Closing the player during the credits or in the last 90 seconds, whichever comes first, now counts the episode or movie as watched; when a scene follows the credits, only once that scene starts.

### Home

- Home's rows follow what you watch. After Continue watching come Top picks for you (Trakt's recommendations, without what's already on your watchlist), My watchlist and Trending now (movies and shows together). Then anime, movie and TV rows take turns in proportion to how much of each you've watched lately (your Trakt history counts too): someone who watches mostly anime sees mostly anime rows, but every kind keeps at least a tenth of the rows, spread down the page. New profiles start from a mix of movies, shows and anime.
- New rows for each kind: Because you watched … (titles like one you recently watched or loved), a row for the genres you watch most (Sci-Fi movies for you, Drama shows for you, Action anime for you), the week's most watched movies and shows, Box office, Popular and Trending shows, Popular movies, and Trending, Top-rated, Movies and All-time popular anime. Your favorites from Trakt follow, then the popular Trakt lists. Without a Trakt account, home has every row but Top picks and Your favorites. The anime rows, like the Trakt ones, are refreshed in the background every hour and read from the server's database, and the server paces its requests to AniList so it isn't turned away for asking too often. Rows no longer come up empty after the server restarts while refreshing them, nor lose their titles to a refresh whose titles couldn't be loaded, and genre rows no longer repeat titles as you scroll along them.
- The separate Trakt watchlist, history and favorites rows are gone (your Trakt watchlist was already part of My watchlist), as is Trending Movies, now part of Trending now. A popular list that's a copy of another under the same name is shown once.
- Row names are in your interface language (Italian and Lithuanian too), including the title in Because you watched ….

### Sources

- The server's database takes far less disk space: only the best sources of each movie and episode keep their torrent file, and how many depends on how likely the title is to be watched: 4 for what someone is watching or saved to their watchlist, 2 for titles in lists and the later episodes of shows being watched, 1 for everything else (each configurable), and only the newest database backup is kept. The first start after the update drops the other files and shrinks the database, which can take a few minutes. A source without a file fetches it again when playback reaches it.
- The Storage screen shows the server's databases: they have their own part of the disk usage bar, and a list under it says how much space each takes (the server's own database, its backups and the download database). A button next to the backups deletes them, after asking. Under them, a collapsible section measures the server database table by table, and the storage settings now include how many torrent files to keep for titles being watched, titles not started and other titles.
- Downloads no longer pile up copies of the same movie or episode. When playback switched source, every source it tried stayed on the server (one movie had five copies). Now each title keeps a complete copy, the one played last, and the others are deleted once nobody has used them for 3 days (set "Delete extra copies after" on the Storage screen). A title is only cleaned up once one of its copies is complete.
- Downloads nobody watches are deleted after 14 days. A download goes once nobody has played any of its titles (or any episode of its show) for that long; titles on a watchlist keep theirs. Set "Delete unwatched downloads after" on the Storage screen, where the watch-once cleanup time (48 hours) is now set too.
- Watch-once fixes: finishing a title after its playback grant expired now deletes the file; finishing it in one tab or on one device no longer deletes the file under another session still watching it, or keeps it for that session's sake once it ends; a playback that starts while a finished file is being deleted keeps its file; a rejected file in a season pack no longer deletes the pack's other episodes; a failed session start no longer leaves its file held forever; and switching watch-once on and off quickly in Preferences keeps the last choice and shows whether it saved.
- A download nobody is using no longer holds space it never fills. Unfinished downloads left from before a restart kept reserving their full size, which counted against the storage limit; they now count only what they hold on disk, and reserve again when someone watches them.
- A real source could be wrongly marked as fake when the server read its file list at the same moment it was still downloading it. The next episode then wasn't preloaded and started from scratch, showing "trying source 2". Sources marked fake this way are restored on update.
- The server now chooses the source the next episode downloads on. When the prepared one turns out to be fake, or doesn't have your audio language, it keeps looking through every source until it finds one that plays in your language (or runs out of sources), downloads that one, and the next episode starts on it.
- Sources behind Cloudflare or DDoS-Guard checks are faster with FlareSolverr: once a site's check is passed, the server reuses it for later searches instead of opening a browser every time. Searches that send forms or data to such a site also work now.
- Stremio addons that give direct download links or HLS streams instead of torrents (debrid services, file hosts, streaming sites) now play. The server downloads these files the same way as torrents, encrypted on disk; an HLS stream is kept as one video file.
- The server now records which audio and subtitle languages each source has once its file has been inspected, including files inspected before this update. This is groundwork for finding a source in your preferred audio language.
- When you choose an audio language, such as English for anime, the player starts with a source likely to have it, and prepares the next episode the same way. It judges this from release names, including Dual-Audio, MULTi and dub tags, and from files it has already inspected.
- When the source playing turns out not to have your audio language, the player looks through other sources while you watch and offers to switch when it finds one. The next episode gets the same search before its download starts.
- Miauwatch no longer comes with source providers. Setup now asks you to add the ones you choose: it explains the three kinds (Stremio addon, your own Jackett or Prowlarr, or an indexer from the public catalog), each on its own page with step-by-step instructions, and turns on each source you add (also on servers configured from `.env`, where an admin is asked while no source is on), and you can change them later under Settings → Sources. Existing servers keep the providers they had.
- Newly found sources that hadn't been downloaded before could fail to play right away ("Invalid torrent identifier"). They play again, including the ones already saved, and start without waiting for the server to check an empty download.
- An episode no longer plays a special from a season pack instead (for example "Gintama Special - 01" for Gintama episode 1). Links already saved that way are removed when the server updates.
- Specials are matched by their title as well as their number, so a special no longer plays a different one that shares its number ("Gintama x Mameshiba - 01" for "Jump Festa 2005 Special").
- Anime specials and OVAs are looked up by the anime databases' own entries, so more of them find a source and fewer find the wrong one. Stremio addons that support Kitsu ids, such as Torrentio, are also asked by Kitsu id for regular anime episodes, which finds more sources. When Kitsu splits a season in two (JoJo's Stone Ocean Part 2), later episodes are asked in Kitsu's own numbering, so they no longer find another episode's sources. OVAs with an entry of their own are also searched on anime sites by that entry's title, in other languages too.
- Anime specials that belong to the main series (Gintama's "Jump Festa 2005 Special") are searched for by their title on anime sites. A file whose name runs the title's words together ("Daihanseikai" for "Dai Hanseikai") counts as named for the special.
- A source whose torrent file had to be fetched from peers could never be downloaded afterwards ("Invalid torrent identifier"), so it couldn't serve as a backup when the playing source slowed down. The file is now saved correctly, and the ones saved broken are fetched again when the server updates.
- A special's file can now be named the way anime databases name it rather than as the catalog does, so Gintama's "A Heart Without Love Does Not Smoke" plays `Aizome Kaori-hen - 02`. For a special with several episodes, the file must also give the right number.
- An anime episode no longer plays a spin-off, special or different show that shares its number (Gintama episode 3 played "3-nen Z-gumi Ginpachi-sensei - 03", episode 1 a Magi episode). Links already saved that way are removed when the server updates.
- An anime episode found only in complete-series packs (Gintama episode 3) could fail to load: the search stopped at the first pack and never asked Torrentio, which knows which file holds the episode. An anime pack now counts only once it is known to hold the episode.
- When the TV avoids converted audio, playback no longer moves to a much lower-resolution source whose name only claims the same quality (Gintama episode 3 left a 1080p file with Opus audio for a "1080p" release that is a 576p DVD upscale). The other source is checked first, and is used only when it is at most one step lower (720p for 1080p). Looking for that other source takes at most 20 seconds, skips releases whose name already rules them out, and refuses one whose name gives no quality, so playback no longer takes minutes to start.
- Searching for English audio on an anime episode now asks every source provider. Before, the search stopped at the first well-seeded release from the anime sites, usually with Japanese audio only, so the English dubs listed by Torrentio were never found (The World's Strongest Witch episode 6).
- The server learns which source providers bring releases in each audio language, for each show and for anime, TV shows and movies in general, and asks those first when looking for an episode or movie in your audio language. A show's first episode is searched on every provider to learn from. When two providers are about as good, it picks one at random each time, so the load is shared. What it learns follows the show: if the dubs start coming from another provider later in the season, that one moves up. What the server has already stored counts from the start.
- A search for sources that takes longer than 20 seconds now answers with what it has found so far, instead of failing with "No sources found". It keeps searching in the background, and what it finds later is listed the next time you open the menu.
- The audio menu lists Dual-Audio releases under each language they likely have (for an anime, Japanese and English), not under none.

### Samsung TV

- Each release now includes the Samsung TV app (`miauwatch.wgt`). When installing it with Apps2Samsung, you can enter your server's address, or leave it empty and pick the server on the TV.
- On a title's page, settings and the profile pages, the Back button on the left stays small when selected with the remote instead of widening over the page. Home's menu still opens.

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
