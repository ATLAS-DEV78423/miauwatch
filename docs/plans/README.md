# Plans and records

The documents here are **not** descriptions of the current system. They are plans, deferred roadmaps, and records of past investigations, kept for their reasoning. Parts may already be implemented, abandoned, or superseded; check the code and the reference docs before relying on them.

For how Miauwatch works today, use the [architecture references](../architecture/README.md), the [backend docs](../../backend/docs/), the service READMEs, and the [development guides](../development/). Planned user-facing work is tracked in [ToDo.md](../../ToDo.md).

| Document                                                    | Kind                 | Status                                                                            |
| ----------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------- |
| [Streaming status](streaming-status.md)                     | Status record        | Current as of 2026-12-21; read this first for streaming work                      |
| [Streaming mode plan](streaming-mode-plan.md)               | Plan                 | Superseded — CP0 shipped; CP1–CP4 replaced by the server transport setting (#144) |
| [HTTP subtitles + skip plan](http-subtitles-skip-plan.md)   | Plan                 | Implemented (#145, on `main` via #143)                                            |
| [Anime sources plan](anime-sources-plan.md)                 | Plan                 | In progress                                                                       |
| [Media-load streaming plan](media-load-streaming-plan.md)   | Plan                 | Steps 2, 3, 5, 6 done; step 4 partly                                              |
| [React Native plan](react-native-plan.md)                   | Plan                 | Phase 1 in progress                                                               |
| [TV performance plan](tv-performance-plan.md)               | Plan                 | In progress; each phase records what has landed                                   |
| [TV GL rows plan](tv-gl-rows-plan.md)                       | Spike and plan       | Spike behind a flag; not decided                                                  |
| [TV GL production plan](tv-gl-production-plan.md)           | Plan                 | Phases 0–1 landed; TV numbers to re-measure                                       |
| [TV remux plan](tv-remux-plan.md)                           | Plan                 | Phase 1 mostly landed; Phase 2 deferred                                           |
| [Legacy UI deferred roadmap](legacy-ui-deferred-roadmap.md) | Deferred roadmap     | Deferred                                                                          |
| [PR #48 CI review](pr48-ci-review-plan.md)                  | Record of a past fix | Applied; kept for the diagnosis and evidence                                      |

New plans go here, named `<topic>-plan.md`, with a `Status:` line at the top. When a plan is implemented, describe the result in the matching reference doc and either delete the plan or mark it done here.
