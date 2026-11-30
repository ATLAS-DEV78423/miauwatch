# Plan: Miauwatch on React Native

Status: Phase 1 in progress (2026-11-29). Follows the Tizen 5.5 native-runtime spike
(`~/projects/tizen55-webview-spike`, `SPIKE.md`, outside this repository). See
[Progress](#progress).

## Goal

One React codebase written against the React Native API:

- **Browsers** render it with [react-native-web](https://necolas.github.io/react-native-web/), to
  the DOM, with server-side rendering kept.
- **Every Samsung TV** (Tizen 5.5 and newer) runs it in a native .NET app: JavaScript in Jint on
  a worker thread, drawn by a C# renderer with Evas objects. This replaces the Tizen Web build
  (the `.wgt`), its WebGL rows and its legacy-Chromium CSS pass.
- **No other platforms for now.** The API stays the React Native one (`react-native` imports,
  `StyleSheet`, `Animated`, `Platform`), so Android TV, Apple TV or phones could be added later on
  stock React Native without rewriting screens.

Requirements, in this order when they conflict:

1. **The web app keeps shipping.** The migration happens inside today's app, screen by screen;
   browsers never wait for the TV.
2. **The TV is at least as fast as the spike.** Run 10 is the bar: about 60 fps in all four
   `tv-bench.mjs` windows, Left/Right on screen in about 25 ms, startup about 3 s before lists.
3. **One look, written once.** A component's style lives in one `StyleSheet`; the TV and the web
   draw it the same way, or a test says they don't.

## Why

The spike, on a 2020 TU8072 (Tizen 5.5), against WebGL Home on the same TV (run 10 against the
2026-11-20 benchmarks):

| Window                      | Native runtime, fps | WebGL Home, fps |
| --------------------------- | ------------------- | --------------- |
| Row 3 first pass, 4 × Right | 60, 59, 60          | 54, 55, 55      |
| 4 × Left back               | 60, 59, 59          | 55, 55, 56      |
| Hold Right 2.5 s            | 60, 60, 60          | 36, 33, 40      |
| 3 × Down, 800 ms apart      | 60, 59, 60          | 51, 49, 47      |

The browser is the limit on these TVs: layout, style and paint of a DOM page in Chromium 69, with
software rasterization. The native runtime does none of that per frame: React runs off the main
thread, and animations run in C# on the Ecore animator.

What the spike did not have, and this plan has to build: flexbox layout, text measurement and
wrapping, focus and navigation, the player, SVG icons, fonts, and an API surface that matches
React Native's.

## Architecture

```text
frontend/src  (screens, features, design system: imports from 'react-native')
      │
      ├── web build (Vite) ── 'react-native' → react-native-web ── DOM, SSR
      │
      └── Tizen build (esbuild) ── 'react-native' → @miauwatch/react-native-tizen
                                        │  reconciler host config, StyleSheet, Animated, …
                                        ▼  op batches (create / props / append / remove)
                              tizen/  .NET app
                                ├── Jint on a worker thread, host shims (fetch, timers,
                                │   storage, WebSocket, Intl subset)
                                ├── renderer: nodes → Yoga layout → Evas objects
                                ├── native animator (Animated with useNativeDriver)
                                └── native modules: player, QR, image cache, device info
```

New places in the repository:

- **`packages/react-native-tizen`**: the React Native API subset for the TV, in TypeScript. It
  holds the react-reconciler host config (from the spike's `native.tsx`), the components, the
  `StyleSheet` encoding, `Animated`, and the bridge to the host. It's tested with Vitest against
  a fake host.
- **`tizen/`**: the .NET app (from the spike's `App.cs`, `MiauwatchHost.cs`, `NativeTree.cs` and
  `Gradients.cs`), split by concern: the host, the renderer, layout, the animator, and the native
  modules. The spike's Mac harness becomes its test project and runs the TV bundle against a
  recording renderer.
- **`frontend/src/platform/`**: the few things that differ per platform behind one interface
  (player, key events, device info, storage), chosen with `Platform.select` or `.tizen.ts` and
  `.web.ts` files.

### The API surface

Supported means it behaves like React Native, documented in `packages/react-native-tizen/README.md`
with what's left out:

- **Components:** `View`, `Text`, `Image`, `ImageBackground`, `Pressable`, `ScrollView`,
  `FlatList` (windowed, horizontal and vertical), `Modal`, `ActivityIndicator`, `TextInput`
  (TV keyboard).
- **APIs:** `StyleSheet`, `Animated` (`timing` and `spring`, native-driven `transform` and
  `opacity`), `Platform`, `Dimensions`, `useWindowDimensions`, `PixelRatio`, `AppRegistry`,
  `BackHandler` (the remote's Back), and `findNodeHandle` and `measure` for navigation.
- **Styles:**
  - flexbox, as Yoga does it;
  - position;
  - border, `borderRadius` and `overflow`;
  - `opacity` and `transform` (translate and scale);
  - text styles from the design system's fonts.
- **Extensions beyond React Native**, from the spike, as `experimental_` styles. react-native-web
  ignores them, so a migrated screen that uses one needs a web fallback, such as CSS through a
  `.web.tsx` component or a wrapper that maps the style:
  - `backgroundImage` gradients, linear and radial;
  - `maskImage` gradients;
  - `cornerColor` corner caps.

Anything else is a lint error in migrated code: lowercase JSX intrinsics (`div`, `button`),
`className`, `document` and `window`.

## Decisions

- **Layout: Yoga, as managed code.** Yoga is the layout engine of React Native. The first plan
  was the C++ library through P/Invoke, but Samsung TVs refuse to load native libraries shipped
  in an app (`dlopen`: "failed to map segment from shared object" on the TU8072, for Yoga as for
  Flutter's engine before it). So layout runs on [Yoga.Net](../../tizen/third_party/Yoga.Net/README.md),
  a line-by-line C# port of Yoga 3.2.1 with the C API's names, vendored for netstandard2.0, with
  React Native's default errata. react-native-web lays out with the browser's flexbox, which
  follows the same rules except for documented defaults (React Native's `flexDirection: column`,
  `flexShrink: 0`). react-native-web already applies those defaults.
- **No native libraries at all.** Everything in the `.tpk` is managed code; "native module" in
  this plan means C# in the TV app, which may call the TV's own system libraries (Evas, the
  player) but never a library we ship.
- **Navigation stays ours.** `shared/navigation` keeps its spatial model (grids, groups, the
  focus store). It reads layout through `measure` instead of the DOM: `dom.ts` becomes one
  adapter of two. React Native TV's focus engine isn't used, so web and Tizen move focus the same
  way. Focus lives outside React, as in the spike: a key causes one small commit, not a re-render
  of the screen.
- **Animation: `Animated` with the native driver.** framer-motion and GSAP (15 files, mostly the
  intro and page transitions) are rewritten on `Animated`. On the TV, `useNativeDriver` animations
  become the spike's C# animator. On the web, react-native-web runs them with CSS and JavaScript.
- **Icons: rasterized at build time for the TV.** The `~icons/...` SVG components become an
  `Icon` that draws an SVG on the web and, on the TV, an alpha mask tinted by its color (the
  spike's 9-slice approach). The masks are made at 1×, 1.5× and 2× by the Tizen build. Avatars
  (dicebear SVG) are rendered by the backend as PNG.
- **Text: Evas Textblock.** Text is measured and wrapped by Evas, and Yoga asks for its size
  through a measure function. Poppins ships in the `.tpk`.
- **The player: Tizen's native player.** On the TV, a native module wraps `Tizen.Multimedia.Player`,
  which is AVPlay's engine. It is drawn on the video plane under the Evas canvas, with the same
  interface as `avplay-media.ts`. On the web, the `video.js` path is unchanged, inside a
  react-native-web `View`.
- **Subtitles:**
  - VTT cues become `Text` nodes, which is how `SubtitleCaption` already works.
  - ASS (jassub is WebAssembly, which Jint cannot run) is the open problem. The fallback is the
    backend converting ASS to styled cues, which loses positioning and karaoke. The better route is
    a subtitle renderer in C#; libass can't load (no native libraries). See [Risks](#risks).

## Phases

Each phase ends with its exit check. TV numbers come from the scripted benchmark (the spike's
`bench.txt` run, moved into `tizen/` and matching `tv-bench.mjs`), recorded in
[TV benchmarks](../development/tv-benchmarks.md).

### Phase 0: Verify the riskiest assumptions

Before any migration:

1. **Yoga on the TV.** Cross-compile Yoga for Tizen's ARM toolchain, load it with P/Invoke, and lay
   out Home's tree. Measure the cost per commit. _Result: the TV refuses the library (see
   [Decisions](#decisions)); layout is managed Yoga instead, measured with the Phase 1 benchmark._
2. **The native player.** Play an HLS stream and a remuxed file from the backend with
   `Tizen.Multimedia.Player` under the Evas canvas, with seeking, audio track switching and
   external subtitles off.
3. **Distribution.** Install a signed `.tpk` with Apps2Samsung on a TV that has never had the
   spike. Check that updates keep the data folder (profiles, server address).

Exit: all three confirmed on the TU8072, or the plan is revised.

### Phase 1: Bring the runtime in

1. Move the spike into `tizen/` and `packages/react-native-tizen`, split by concern, with the
   Mac harness as the test project. Add the CI job that builds and signs the `.tpk`.
2. Yoga layout replaces the spike's absolute positions. Add Text measurement and wrapping, fonts,
   and `Image` with the existing image cache and fade.
3. Implement the components and APIs listed above, with tests against the fake host.
4. Add `react-native-web` to the frontend, with `react-native` aliased to it in Vite, Vitest and
   Storybook, and SSR checked: react-native-web's `AppRegistry.getApplication` style sheet in
   `main-server.tsx`.

Exit: the spike's Home, rewritten on the `react-native` API with flexbox instead of absolute
positions, matches run 10 on the TU8072. The web app is unchanged.

### Phase 2: The design system on React Native

`shared/design-system` (209 files, 97 `.css.ts` style files) becomes React Native components with
`StyleSheet`. Tokens (colors, spacing, type, radii, focus outline) stay one source, exported to
both. Each component keeps its stories; the Storybook visual tests run on react-native-web and
catch visual changes on the web.

Order:

1. **Foundations:** tokens, `Text` styles, `Icon`, focus outline.
2. **Controls:** button, icon-button, chip, choice, field, menu, option-list, dialog.
3. **Browse pieces:** collection-tile, carousel (as `FlatList`), artwork, nav-rail, badge,
   key-hint.
4. **Layout.**

The `gl/` folder is not migrated. It is deleted in Phase 5.

A Storybook for the TV: a story-runner mode in the Tizen app opens one story by id, so each
component can be checked on a real TV. Screenshots from the TV are investigated
(`ecore_evas` buffer capture), since Tizen 5.5's DevTools screenshots never worked.

Exit: every design-system story renders on react-native-web with unchanged visual snapshots, or
reviewed ones, and renders in the TV story runner.

### Phase 3: Navigation, shell and startup

1. `shared/navigation` reads layout through `measure` (the web adapter stays DOM-backed until
   Phase 5). Focus lives in a store outside React, as in the spike.
2. Migrate the app shell, router, screens, nav rail and intro (from GSAP to `Animated`), plus
   startup:
   - server discovery;
   - pairing;
   - Tizen device info (`app/startup/tizen.ts` becomes a native module).
3. Host shims for the rest of what the app uses:
   - `WebSocket` (the realtime client);
   - `Intl`: Jint's support is partial, so `translate.ts` and the language names use a small
     plural-rules and display-names table instead;
   - `crypto.getRandomValues`;
   - `TextEncoder`.

Exit: on the TV, the native app starts, finds its server, signs in and opens an empty Home.
Startup is measured against the spike's 3 s.

### Phase 4: Screens

Migrate in this order, each one shipping on the web as it lands:

1. **Home.** Bring over the spike's lessons:
   - the fixed focus ring;
   - focused card first in the track;
   - rows mounted two above and three below;
   - prefetch off the key's commit;
   - the hero settling after 300 ms;
   - corner caps instead of masks.
2. **Details.**
3. **Search**, with `TextInput` and the TV keyboard.
4. **Profiles:** Who's watching and the editor.
5. **Settings, configuration and setup**, including the QR screens. The QR code is drawn by a
   native module: in Jint it took 6 s.
6. **The player:**
   - the native player module;
   - controls and seek preview (seek thumbnails as `Image` sprites);
   - audio and subtitle menus;
   - VTT captions;
   - ASS as decided in Phase 0.

After each screen, the benchmark runs on the TV through the native app, with screens not yet
migrated shown as a placeholder. Home must match run 10.

Exit: every screen is DOM-free (the lint rule covers all of `frontend/src`), and the TV app
covers everything the `.wgt` does.

### Phase 5: Cut over and clean up

1. The Tizen build becomes the `.tpk`:
   - `scripts/package-tizen.sh` and `install-tizen.sh` build it;
   - [Samsung TV setup](../setup/samsung-tv.md) and the release workflow change to match;
   - the pairing service is unchanged.
2. Run both builds side by side on the TU8072 for one release, then drop the `.wgt`.
3. Delete what only the old TV build needed:
   - the GL rows and hero (`design-system/gl`, pixi.js, three);
   - the legacy-Chromium PostCSS pass;
   - the DOM adapter of navigation;
   - vanilla-extract;
   - framer-motion and GSAP.
4. Update the architecture docs: replace [TV GL rendering](../architecture/tv-gl-rendering.md) with
   the native runtime's reference, and mark the GL plans superseded.

Exit: one TV build, numbers recorded on the TU8072, and no DOM code left in `frontend/src` outside
the web-only player adapter and SSR entry.

## Testing

- **Unit and component tests** (185 files) keep Vitest and Testing Library. They render through
  react-native-web in jsdom, so queries by role and text mostly survive. Tests that query DOM
  structure or class names are rewritten as they're migrated.
- **The TV package** (`packages/react-native-tizen`) is tested against a fake host that records
  op batches and applies Yoga layout. It covers what the reconciler sends for each component.
- **The .NET renderer** is tested in the harness: it runs the TV bundle and checks the layout and
  Evas calls it records. It runs on CI without a TV.
- **Visual tests** stay in Storybook on react-native-web. The TV story runner is for manual
  checks until TV screenshots work.
- **Performance:** the scripted benchmark runs in each phase on the TU8072 at least. Its
  results go in [TV benchmarks](../development/tv-benchmarks.md), with the same four windows as
  WebGL Home.

## Risks

| Risk                                                                    | Effect                                              | What we do                                                                                                                                                   |
| ----------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Newer Tizen drops .NET apps                                             | The single TV path fails on new TVs                 | Not checked on a newer TV: Samsung's specifications list .NET through Tizen 10 (2026). The fallback is the `.wgt` on TVs where Chromium is fast              |
| ASS subtitles without WebAssembly                                       | Styled anime subtitles lose positioning and effects | libass can't load (the TV refuses native libraries). Backend conversion to styled cues first; a C# ASS renderer drawing to an Evas image if that falls short |
| Managed Yoga is slower than C++ Yoga                                    | Commits that change layout cost more on the TV      | Measured by the Phase 1 benchmark: the Home demo matches run 10. Layout runs only on commits, never per animation frame                                      |
| Jint is slow for heavy JavaScript (QR took 6 s; startup parse 1.7 s)    | Slow startup and stalls on large work               | Move hot paths to native modules; minify and pre-split the TV bundle; measure startup each phase                                                             |
| Keys queue when held (40–50 ms of React per key at one key every 50 ms) | Focus trails the remote by up to about 190 ms       | Coalesce repeated keys on the host (apply the latest one each frame), and keep per-key commits small                                                         |
| react-native-web differs from the TV renderer                           | A screen looks right on the web and wrong on the TV | Both follow React Native semantics; differences are documented and caught by the TV story runner                                                             |
| SSR with react-native-web                                               | Server rendering or hydration breaks                | Phase 1 checks SSR before any screen moves                                                                                                                   |
| A long migration with two style systems                                 | Inconsistent UI while it runs                       | Migrate the design system first (Phase 2), so screens only assemble migrated components                                                                      |

## Progress

Phase 1, 2026-11-28, continued 2026-11-29 (on `feat/react-native-tizen-demo`):

- Done: `tizen/` (Miauwatch.Native, its tests on the Mac, Miauwatch.Tv, `build.sh`),
  `packages/react-native-tizen` with fake-host tests, the spike's Home on the `react-native`
  API with flexbox (`tizen/js/home-demo`), and react-native-web in the frontend (alias in Vite,
  so Vitest, Storybook and the SSR build; the SSR head carries its style sheet).
- The Home demo on the TU8072, with managed Yoga, matches run 10 (`BENCH=true tizen/build.sh
run`, three cold launches):

  | Window                      | Home demo, fps | p90 / max (ms)    | Over 50 ms | Run 10 (spike), fps |
  | --------------------------- | -------------- | ----------------- | ---------- | ------------------- |
  | Row 3 first pass, 4 × Right | 60, 59, 59     | 20.2–20.4 / 23–41 | 0, 0, 0    | 60, 59, 60          |
  | 4 × Left back               | 60, 60, 60     | 20.1–20.2 / 23–31 | 0, 0, 0    | 60, 59, 59          |
  | Hold Right 2.5 s            | 60, 60, 60     | 20.3–20.5 / 33–40 | 0, 0, 0    | 60, 60, 60          |
  | 3 × Down, 800 ms apart      | 60, 59, 60     | 20.2–20.7 / 31–65 | 0, 0, 1    | 60, 59, 60          |

  Key-to-screen over 10 keys: median 57–67 ms, p90 115–176 ms (run 10's p90 was about 130 ms).
  Startup: JS host ready in about 650 ms, then about 3 s to Home's first render.

- Done on 2026-11-29: `Modal`, `ActivityIndicator`, `TextInput` (drawn, and typing from a
  hardware keyboard; the on-screen keyboard stays with Search in Phase 4), windowed `FlatList`,
  `Animated.loop`, and `scale` transforms drawn natively (Text through an Evas map), with fake-host
  and .NET tests. CI's `tizen-tv` job runs the .NET tests and builds the `.tpk` as an artifact,
  without Tizen Studio's signing (`SIGN=false`; apps2samsung-cli signs on install).
- The benchmark re-run with them (2026-11-29, `BENCH=true tizen/build.sh run`, three cold
  launches, the first right after install) still matches run 10:

  | Window                      | Home demo, fps | p90 / max (ms)    | Over 50 ms |
  | --------------------------- | -------------- | ----------------- | ---------- |
  | Row 3 first pass, 4 × Right | 60, 59, 59     | 20.3–20.6 / 25–47 | 0, 0, 0    |
  | 4 × Left back               | 59, 60, 59     | 20.4–20.6 / 36–54 | 0, 1, 1    |
  | Hold Right 2.5 s            | 60, 60, 60     | 20.3–21.2 / 35–45 | 0, 0, 0    |
  | 3 × Down, 800 ms apart      | 60, 60, 60     | 23.6–24.8 / 46–53 | 1, 0, 1    |

  Key-to-screen over 10 keys: median 71–77 ms, p90 102–212 ms. Startup: JS host ready in
  650–890 ms, Home's first render about 4 s after it (7 s on the launch right after install).
  The 3 × Down p90 is about 4 ms above the 2026-11-28 runs in all three launches, but it is not
  from this change. In an A/B on the same evening, the previous commit (d2a4fbc5) and this build
  were installed in turn, four launches each. 3 × Down p90 was 20.3–24.4 ms (mean 22.7) for the
  previous commit and 20.7–23.3 ms (mean 22.2) for this build. Over-50 ms frames were 6 and 9 in
  total, key-to-screen medians were 73–86 and 73–99 ms, and the other windows overlap. The rise
  comes from the TV or the network on that day, not from scale or the modal layer.

- Not done: scaled Text's Evas map and a shown `Modal` on the TV (the Home demo has only the
  empty modal layer), and signing in CI, which waits for the release workflow (Phase 5).

## Open questions

- Whether newer TVs (Tizen 7 and later) get a faster JS engine than Jint in the same host.
  Without a newer TV to measure, this stays open.
- Whether the TV keyboard for `TextInput` is Tizen's IME or our own on-screen keyboard. Search
  decides in Phase 4.
