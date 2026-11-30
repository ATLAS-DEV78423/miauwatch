# @miauwatch/react-native-tizen

React Native's API for Samsung TVs. Screens import `react-native`; the Tizen build
(`tizen/js/build.mjs`) resolves it here, browsers get react-native-web. The renderer is a
react-reconciler host config that sends flat operations to the TV app ([`tizen/`](../../tizen/README.md)),
which lays them out with Yoga and draws them with Evas. See the
[React Native plan](../../docs/plans/react-native-plan.md).

## Supported

Supported means it behaves like React Native. What differs is listed below.

- **Components:** `View`, `Text` (nested `Text` flattens to one string with the outer style),
  `Image` (`source.uri`, `resizeMode` cover/contain/stretch, `fadeDuration`, default 250 ms,
  native), `ImageBackground`, `ScrollView` (`scrollTo`, animated natively), `FlatList`
  (windowed), `Pressable`, `Modal`, `ActivityIndicator`, `TextInput`.
- **Styles:** Yoga's flexbox (sizes, `%`, `auto`, margins, padding, borders, `gap`, positions,
  `flexWrap`, `aspectRatio`, `display: none`), colors in every React Native form,
  `borderRadius`, `borderColor`/`borderWidth`, `opacity`, `overflow: hidden`, `transform` with
  `translateX`/`translateY` and `scale`/`scaleX`/`scaleY` (around the centre, children included), text styles (Poppins, weights 400–700, `lineHeight`,
  `letterSpacing`, `textAlign`, `numberOfLines`).
- **APIs:** `StyleSheet`, `Animated` (`Value`, `interpolate`, `timing`, `parallel`, `sequence`,
  `delay`, `loop`), `Easing`, `Platform` (`OS: 'tizen'`, `isTV`), `Dimensions`, `useWindowDimensions`,
  `PixelRatio`, `AppRegistry`, `useTVEventHandler`, `BackHandler`, `findNodeHandle`,
  `measure`/`measureInWindow` on refs, `onLayout`.
- **Extensions** (react-native-web ignores them): `experimental_gradients` (linear and radial
  layers, rasterized natively), `experimental_mask` (a gradient alpha mask over the children),
  `experimental_cornerColor` (corner caps in a solid colour instead of clipping).

## Differs from React Native

- **Animated** always runs natively: JavaScript samples the easing at 60 fps once, and the TV
  interpolates the frames. Only `opacity`, `translateX`/`translateY` and `scale` take animated
  values. `loop` restarts its animation from JavaScript once per iteration. `spring` and `decay`
  are not there yet.
- **scale:** frames, images and square borders scale; Text is zoomed as drawn (an Evas map), not
  re-shaped; rounded corners and rounded borders keep their unscaled radius and width.
- **Pressable** has no focus yet: focus is `shared/navigation`'s, wired in Phase 3.
- **FlatList** windows as React Native does (`initialNumToRender`, `windowSize`), but a TV has no
  touch scrolling: what's on screen moves only with `scrollTo`, `scrollToIndex`, `scrollToOffset`
  and `scrollToEnd`, which clamp to the content. Unmounted items are sized from `getItemLayout`
  or from the cells measured so far (their average for items never mounted); `gap` and padding in
  `contentContainerStyle` are not counted. `onScroll`, `onEndReached`, `inverted`, `numColumns`
  and sticky headers are not there.
- **Modal** draws in a layer over the app, opaque white unless `transparent` (as
  react-native-web). Back calls `onRequestClose`. It doesn't move focus yet (Phase 3).
- **ActivityIndicator** is eight dots whose brightness goes round, not a spinning arc (no
  rotation yet). The default colour is `#999999`.
- **TextInput** has no on-screen keyboard yet (Phase 4 decides between Tizen's IME and our own).
  It draws one line, its value or the placeholder; after `focus()` it types keys from a USB or
  Bluetooth keyboard (Backspace deletes, Enter calls `onSubmitEditing`). No caret or selection.
- **Remote keys:** `useTVEventHandler` gets key down only, with the Tizen key name in `key`.
  Back goes to `BackHandler`; with no handler taking it, the app exits.
- Not there yet: `rotate` transforms, shadows.

## Tests

```bash
npx vitest run --root packages/react-native-tizen
```

`src/testing.ts` installs a fake host that records the operations, for tests of the renderer and
of components.
