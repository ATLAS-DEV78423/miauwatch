Status: In progress (2026-11-29). Phases 1–4 are implemented and deployed on the VPS (Unreleased changelog). Phase 5's check is below: the specials work; the wrong links it found on regular episodes are fixed (not deployed yet).

# Anime sources: specials and Kitsu ids

Find sources for anime by the ids and titles anime releases are filed under (AniList, AniDB,
Kitsu), while the catalog stays on TMDB. The first target is TMDB's season 0 (specials, OVAs,
movies), where number-based lookups pick the wrong video or nothing; the Kitsu queries also help
regular anime episodes.

## Why not replace TMDB

TMDB stays the catalog: artwork, users' lists, progress and Trakt sync, and the IMDb ids that
movie and series addons are asked with, all speak it. What it lacks is the anime numbering
release groups and anime addons use. The project already downloads that mapping
(`@miauwatch/anime-mapping`: Fribb's anime-lists, ani.zip) for season layout and anime search,
so this plan uses more of it rather than adding a second catalog.

## What we found (Gintama, 2026-11-28)

- **Season 0 numbers disagree.** TMDB has 11 specials, Cinemeta (IMDb, what Stremio and our
  addon queries use) 25. They agree on 1–2, then diverge: TMDB 3 "Dai Hanseikai" is IMDb 21,
  TMDB 7 "Jump Festa 2015" is IMDb 12.
- **Torrentio by IMDb number gets specials wrong.** `tt0988818:0:1` (Jump Festa 2005) returns one
  stream, `Gintama x Mameshiba - 01.mkv`, an unrelated short; `tt0988818:0:21` returns nothing.
  Stremio itself would play the same wrong file.
- **Torrentio by Kitsu id gets them right.** Our torrentio instance's manifest accepts `kitsu`
  ids for `anime` streams. `kitsu:8627:1` (Jump Festa 2014 Special) returned 13 streams
  including `[TheJoint] Gintama' - Jump Festa 2014 Special`; `kitsu:43829:1` (The Semi-Final)
  9; `kitsu:11759:1` (Love Incense Arc OVA) 5; `kitsu:818:1` (the series, episode 1) 47, more
  than the IMDb query found.
- **Specials live in three shapes on the anime side.**
  - Their own entry: SPECIAL, OVA and MOVIE rows in Fribb's list, with TMDB season 0 and a
    Kitsu id (Jump Festa 2014: AniList 20882 / Kitsu 8627; Love Incense: AniList 21588 /
    Kitsu 11759, whose two episodes aired on the exact days of TMDB's specials 8 and 9).
  - An `S<n>` special inside the TV entry, in ani.zip (AniDB 3468 S1 "Jump Festa Anime Tour
    2005 Special", S2 "Jump Anime Tour 2008: Birth of White Demon", S3 "Daihanseikai"). No
    Kitsu entry of their own; some have a TVDB number.
  - Nowhere: a few TMDB specials (Monster Strike, Zenya Festival) may not be mapped at all.
- **Air dates alone are not enough.** TMDB dates Jump Festa 2005 24 days after AniDB and
  Jump Festa 2014 five months after AniList; `pickEpisode` allows 2 days.
- **Packs name specials by title.** Inside complete-series packs: `Gintama- The Movie 1`,
  `Gintama Special - The Semi-Final - 01`, `Gintama - The Final (2021)`, never "S00Exx".

## Gaps in the code

- `toCompact` (`packages/anime-mapping/src/fribb.ts`) keeps no Kitsu id, and the show index
  keeps only `SERIES_KINDS` (TV, TV_SHORT, ONA, OVA): a TV show's SPECIAL and MOVIE rows are
  dropped.
- `toEntry` (`anizip.ts`) leaves out `S<n>` specials, so the TV entry's specials are unknown.
- `AnimeResolver.resolve` (`services/sources/src/anime/resolver.ts`) picks season 0 episodes by
  air date within 2 days, then by number, which is the numbering that disagrees.
- The Stremio provider returns nothing for anime queries
  (`services/sources/src/providers/stremio/stremio.ts`, `query.kind === 'anime'`) and only
  builds `tt…:season:episode` ids.
- `SourceSearchRequest` carries no episode title, so the sources service cannot match a special
  by name.
- The backend's season 0 check (`episode-file-matcher.ts`) only knows TMDB's title: a release
  named by AniList ("Aizome Kaori-hen 01" for TMDB's "A Heart Without Love Does Not Smoke")
  fails it.

## Phases

### 1. Map TMDB specials to anime entries (anime-mapping, sources)

- Keep `kitsu_id` in the compact rows. This changes the saved `anime-lists.json` format: version
  it, so an old file is downloaded again instead of read wrong.
- Index a show's SPECIAL and MOVIE rows too, for season 0 only (`seasonZero(tmdbId)` next to
  `show`), leaving regular season layout as it is.
- `toEntry` gains an option to include `S<n>` specials as episodes (key, titles, dates) of the
  TV entry, used for season 0 only.
- Add `episodeTitle` to `SourceSearchRequest` (contract minor version), sent by the backend
  with the catalog episode name.
- In `resolve`, season 0: candidates are the season 0 entries plus the TV entries' `S<n>`
  specials. Pick by title first (the same distinctive-words rule as the backend's, against the
  entry's English/romaji titles and the `S<n>` episode titles), then by air date with a wider
  window (60 days) when the title is ambiguous. Never by number alone. An entry of one or two
  episodes is matched as a whole; its episode is then picked by title or date.
- `AnimeContext` gains `kitsuId`, the matched entry's or special's titles, and whether the
  match is a dedicated entry or an `S<n>` special.

### 2. Ask Stremio addons by Kitsu id

- `ProviderQuery.kitsuId`; the planner adds a Kitsu query when the context has one.
- The Stremio provider asks `/stream/anime/kitsu:<id>:<ep>` (`kitsu:<id>` for movies) when the
  addon's manifest accepts the `kitsu` prefix for streams, besides the IMDb query (results are
  deduplicated by hash). Results carry `streamFile` in the TMDB numbering requested, as IMDb
  results do now, so the backend's matching is unchanged.
- Regular seasons: send the Kitsu query too when the resolver matched an entry. The 47 vs. ~30
  streams for Gintama episode 1 suggest it widens anime results generally.
- Season 0: when the match is a dedicated entry, the Kitsu query replaces the IMDb one (whose
  number points at another special); for an `S<n>` special, ask IMDb only with its TVDB number,
  when ani.zip has one.

### 3. Title search for specials without an id

- For `S<n>` specials and unmatched ones, the anime providers (AnimeTosho, Nyaa) get title
  queries from the special's titles ("Gintama Jump Festa 2005", the romaji title), and
  AnimeTosho its AniDB episode id where ani.zip gives one.

### 4. Let the backend accept anime titles

- Candidates from a dedicated entry's Kitsu/AniDB query carry that entry's titles and the
  episode's number within it (extend `episodeAliases`, which `namesAnimeEpisode` already reads).
- The season 0 check accepts a file naming the TMDB title, or one of the entry's titles, or (in
  a dedicated entry's own release) that entry's episode number. Packs answering by IMDb number
  still need a title.

### 5. Verify

Expected for Gintama's TMDB season 0 after phases 1–4:

| TMDB       | Title                                 | Anime side                 | Expected                               |
| ---------- | ------------------------------------- | -------------------------- | -------------------------------------- |
| 1          | Jump Festa 2005 Special               | AniDB 3468 S1              | Title search; may find none            |
| 2          | Jump Anime Tour 2008                  | AniDB 3468 S2 (same day)   | Title search                           |
| 3          | Gintama Dai Hanseikai                 | AniDB 3468 S3, TVDB S0E21  | Title search (IMDb 21 is empty)        |
| 6          | Jump Festa 2014 Special               | AniList 20882, Kitsu 8627  | Kitsu streams, TheJoint release        |
| 7          | Jump Festa 2015 Special               | to check                   | Title match in packs (HorribleSubs SP) |
| 8–9        | Love Incense Arc 1–2                  | AniList 21588, Kitsu 11759 | Kitsu streams, by date                 |
| 4–5, 10–11 | Sakura/Zenya Festival, Monster Strike | possibly unmapped          | None rather than a wrong file          |

Tests: anime-mapping (compact rows with Kitsu, `S<n>` episodes), the resolver's season 0 picks
on fixtures from the ani.zip and Fribb data above, the Stremio provider's Kitsu ids and the
manifest gate, the backend check with entry titles. Then on the VPS: play TMDB specials 1, 6, 8
and a regular episode, and compare the sources found before and after.

### Phase 5 results (VPS, 2026-11-29)

Sources searched for each TMDB special (sources service `local-anime-names`), and the files the
backend linked:

| TMDB | Found                                                                   | Linked                                        | Plan said              |
| ---- | ----------------------------------------------------------------------- | --------------------------------------------- | ---------------------- |
| 1    | 3 by title (Odd-Jobs DVD, a 2005+2008 pack)                             | Odd-Jobs (Hi10P, converted; plays), bxyh pack | Title search; met      |
| 2    | None                                                                    | None                                          | Title search; not met  |
| 3    | 7 by title (lucidwolfe, Hacchi Fansub)                                  | None yet (not played)                         | Title search; met      |
| 4–5  | 1 by IMDb each: the HorribleSubs collection, a file chosen by Torrentio | None (the title check decides)                | None rather than wrong |
| 6    | 13 by Kitsu (TheJoint, WhyNot, batches)                                 | TheJoint, WhyNot ×3, an `[S08] OVA 1` file    | Kitsu; met             |
| 7    | 9 by title, 1 by IMDb (Ayashii, DeadFish, HorribleSubs)                 | Ayashii                                       | Title; met             |
| 8–9  | 5 by Kitsu each (AMZN WEB-DL, WhyNot, Silver-Yasha)                     | `Gintama° OAD Aizome Kaori-hen - 01` / `- 02` | Kitsu by date; met     |
| 10   | None                                                                    | None                                          | None; met              |
| 11   | 2 by title (`[ZeroEffort] Gintama - Monster Strike-hen`)                | None yet                                      | None; better           |

Specials 1, 6, 8 and 9 played on the TV. Regular episodes showed wrong links, found by
title or addon picks rather than by this plan:

- **S01E03 is linked only to another show**: `Gintama - 3-nen Z-gumi Ginpachi-sensei - 03`
  (the 2025 spin-off, its own TMDB show). Title results for `Gintama - NN` include the
  spin-off's episodes (62 title results for S01E02, the top ones the spin-off's), and the anime
  release check reads only the number after the show's name.
- **S01E01/E02 have addon picks from unrelated files**: `Magi The Kingdom of Magic 01.mkv`,
  a Russian DanMachi `…Ep.01.avi`, and `[HorribleSubs] Gintama Jump Festa 2015 - 01` (a special;
  "Jump Festa" is not a special marker). `matchChosenFile` takes a chosen file naming no
  `SxxEyy` as the episode itself.

Fixed (2026-11-29): a release or file naming a title before its number that is none of the
show's, the entry's or the season's names is another work (`namesOtherTitle`), in the sources
service's anime check and the backend's anime file matching, addon picks included. The
`dropOtherWorkLinks` migration removes the 8 wrong Gintama links stored on the VPS.

## Risks and open questions

- Fribb's coverage of specials varies, and some are filed under other shows; unmapped specials
  keep the TMDB-title-only check.
- ani.zip is rate limited (the resolver already caches and limits to 60 a minute); season 0
  reads more entries per show, bounded by `MAX_ENTRIES`.
- Other torrentio instances and Comet may not accept `kitsu` ids: gated on each manifest.
- Kitsu numbering of a multi-cour entry can differ from AniList's. Checked on 2026-11-29: no
  Kitsu id in Fribb's list is shared by two AniList entries, and 87 of 5,920 finished entries
  have a different episode count on Kitsu (57 fewer, 30 more; many off by one for an episode 0).
  The split case is real: AniList's Stone Ocean Part 2 (146722, 26 episodes) is Kitsu's 46010
  (12) and its sequel 46598 (14). `KitsuEpisodes` (sources, `anime/kitsu.ts`) counts an episode
  past the mapped entry's end on along its single series sequel (up to 3 hops), checks the air
  date when both sides have one (7 days), and drops the Kitsu query when that fails; when Kitsu
  is unreachable or slow (4 s) the numbering is taken as it is.
