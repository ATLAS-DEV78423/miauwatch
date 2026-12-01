// react-native-web ships no types; screens import 'react-native' (typed by
// packages/react-native-tizen). Web-only code that needs react-native-web itself declares it here.
declare module 'react-native-web' {
  export const StyleSheet: {
    /** The styles rendered so far, for server rendering. */
    getSheet(): { id: string; textContent: string };
  };
}
