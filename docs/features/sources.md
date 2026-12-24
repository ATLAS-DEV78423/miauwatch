# Finding something to play

[Back to all features](../features.md)

A source is a particular downloadable release of a movie or episode. Several sources might offer the same title in different qualities, languages, or file formats. Miauwatch searches for these releases and checks them before playback.

Most media is downloaded through BitTorrent, which transfers pieces of a file between participating computers. The group sharing a particular download is called its swarm. A provider, sometimes called an indexer, helps locate a release; it does not guarantee the swarm has enough people online to play it smoothly. Some Stremio addons give direct links instead (see [Adding Stremio addons](#adding-stremio-addons)), which have no swarm.

## Adding providers

Miauwatch comes with no providers, and until at least one is on, no searches run. An administrator adds the ones they choose:

- **During first-run setup** (or the sources prompt shown while none is on), where a provider is switched on as soon as it is added.
- **Later, under Settings → Sources**, where a provider starts switched off when it is added: turn it on there once it is set up.

Servers set up before this change keep the providers they had.

Miauwatch doesn't recommend any site: check that the providers you add are legal to use where you live.

## Background and on-demand searches

Miauwatch looks for sources in the background, so it can prepare titles before you press Watch. If a title still needs sources, it can search when you open or request it. Results arrive as providers respond rather than waiting for every provider to finish.

Discovery depends on the configured providers and their availability. Finding a title in the catalog does not guarantee a playable source exists.

## Searching several providers

A provider is a website or service that helps find releases. Miauwatch can search several providers, combine their results, and remove duplicates. Searches use title identifiers where supported, with title-based alternatives when needed.

For TV shows, it can look for individual episodes or a whole-season download. A season pack contains separate episode files; support for two episodes combined into one video is a different, unfinished feature described under [Watching](watching.md).

## Anime

Anime is recognised from a public list that links TMDB titles to AniList and AniDB entries; no setting is needed. TMDB often lists several anime seasons (cours) as one long season, while release groups number each cour from 1 ("2nd Season - 07") or count from the first episode ("- 31"). Miauwatch works out which cour and episode a TMDB episode is from the air dates, searches with the AniDB episode id where a provider supports it, and with the anime's romaji and English titles otherwise. It accepts a release only when its season and number fit, and finds the episode's file inside batch downloads.

Providers built for anime are only used for anime; Miauwatch marks the releases SeaDex recommends when a provider's definition reports them. Specials and OVAs, a preference for recommended releases or particular groups, and Japanese audio by default are not implemented yet.

## Checking sources before playback

An indexer's search result is only a candidate. Miauwatch also inspects torrent information and verifies whether the source contains usable video. Playback considers quality and device compatibility, and can try another source when one is unusable.

The automatic selection behavior and planned manual quality picker are described under [Watching](watching.md).

## Source catalogs

A **source catalog** is one community collection of sources: an administrator adds it once — by its web address or by pasting its JSON — previews where it will fetch from, and confirms. Miauwatch then keeps a snapshot of what the catalog offers, and the administrator browses one list (search, type filters with counts, attribution shown where the publisher requires it) and adds the sources they choose. A catalog can mix indexer definitions (Cardigann), Stremio addons, Miauwatch-format sources, and Nuvio script listings; Nuvio scripts are shown but cannot be installed yet, because Miauwatch has no runner for them.

Refreshing a catalog updates the snapshot only: it never installs a provider, runs a script, or moves credentials. If a refresh fails, the last good snapshot stays and shows its age and error. Removing a catalog removes the listing only — sources already added keep working, with the definitions they were installed from. Adding a catalog entry always starts switched off (whatever the catalog suggests), and a Stremio addon is re-checked live before it is installed.

A fresh server has no catalogs and makes no discovery requests until an administrator adds one or configures Cardigann definition sources explicitly. Servers upgraded from older versions keep their providers exactly as they were; their repositories also appear as catalogs, and providers installed earlier keep resolving the definition sources they were installed from.

## Adding sources with Cardigann definitions

A Cardigann definition is a small instruction file that teaches Miauwatch how to search an indexer. This lets administrators add supported indexers without writing a new Miauwatch integration for every site.

Miauwatch can obtain Jackett/Prowlarr-format definitions from configured definition sources and refresh them when they change; no sources are configured by default, so add them explicitly or via a [source catalog](#source-catalogs). The Add providers screen lets an administrator browse and search the supported definitions, then install them.

Compatibility is partial: Miauwatch does not implement every Cardigann instruction. Unsupported definitions and private-tracker sign-in flows are excluded from this path.

## Connecting Jackett or Prowlarr

If you already run Jackett or Prowlarr, you can connect its Torznab endpoint by supplying a name and address, plus an API key when the endpoint requires authentication. Torznab is a shared search format that lets these applications communicate.

This is a working integration. An arbitrary website address is not enough to create a provider, and the declared generic HTTP provider type does not currently have a working implementation.

## Adding Stremio addons

Stremio addons can be added by pasting the addon's install link under Sources → Advanced setup. Configure the addon on its own page first, because its settings (and any keys) are part of the link; Miauwatch keeps the link hidden after saving it. An addon that says it must be configured first is refused until you paste the configured link.

An addon can return two kinds of result, and Miauwatch uses both:

- **Torrents**, which play like any other torrent source.
- **Direct links** (HTTP streams) from debrid services, file hosts or streaming sites. The server downloads the file itself, the same way it downloads a torrent, encrypted on disk, and sends the request headers the addon asks for (such as a Referer). A link to an HLS playlist (`.m3u8`) is downloaded as a single video file. When the playlist serves each language's audio separately, up to eight of those languages are joined into that file as audio tracks. Direct sources have no seeders, so the Audio menu shows them as Direct.

Some results can't be used and are skipped:

- Results that only open a web page (Stremio's `externalUrl`) rather than giving a torrent or a file. Some addons use these pages to find the video from the viewer's own browser; Miauwatch's server can't run them, so such an addon returns nothing.
- Direct links to a private or local network address, including after a redirect. An addon itself may run on your own network if you add its host to `SOURCES_TRUSTED_HOSTS`, but the files it links to must still be on the public internet.

Addons are searched by IMDb id, and for anime also by Kitsu id when the addon supports it. Anime is otherwise searched only through providers that support it.

## Administrator source controls

Administrators can enable or disable providers, test whether they respond, change their order, edit supported settings, and remove user-added providers. Provider repositories can also distribute provider definitions and updates.

When a movie or episode already has playable sources, Miauwatch can start playback while it checks providers for the viewer’s preferred audio language. Newly found sources become available for selection without interrupting playback.

Enable **Prefer HTTP sources** (`SOURCE_PREFER_HTTP`, off by default) to favor compatible direct links over torrents with comparable audio and playback requirements. Torrents remain available as a fallback. The allowed transports setting always takes precedence.

Miauwatch limits requests, caches results, and temporarily backs off from failing providers. Background searches share the available request budget with interactive searches, so background work does not use every request allowance.

## FlareSolverr support

Some supported indexers present browser checks that prevent a normal search request. An optional FlareSolverr service can handle supported checks for source searches. Providers that require it need FlareSolverr to be configured; it does not guarantee access to every protected website.

## Running or replacing the source service

Source searching runs in a separate service that can be deployed in Docker. Developers can replace it with a compatible service that follows Miauwatch's communication contract. Installing any Docker image does not automatically turn it into a source provider; ordinary source additions use Cardigann definitions or Torznab.

## Implementation references

- [Search planning and request budgets](../../services/sources/src/planner/planner.ts)
- [Anime identity and release matching](../../services/sources/src/anime/)
- [Implemented provider types](../../services/sources/src/providers/registry.ts)
- [Provider management](../../services/sources/src/providers/admin.ts)
- [Torznab integration](../../services/sources/src/providers/torznab/torznab.ts)
- [Stremio addons](../../services/sources/src/providers/stremio/stremio.ts)
- [FlareSolverr handling](../../services/sources/src/http/http-client.ts)
- [Administrator Sources page](../../frontend/src/pages/settings/SourcesPage.tsx)
- [Source catalogs](../../services/sources/src/repositories/catalog.service.ts) and the [catalog contract](../../services/sources/src/repositories/catalog.ts)
- [Unified catalogs plan](../../docs/plans/source-catalogs.md)
