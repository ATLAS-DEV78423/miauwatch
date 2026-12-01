// 'react-native' is react-native-web in the browser build and its tests (vite.config.ts), so
// screens written against React Native's API render to the DOM.
import { render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { StyleSheet, Text, View } from 'react-native';
import { StyleSheet as WebStyleSheet } from 'react-native-web';

const styles = StyleSheet.create({
  box: { flexDirection: 'row', padding: 8, backgroundColor: '#123456' },
  spaced: { marginTop: 13 },
});

describe('react-native in the browser', () => {
  it('renders React Native components as DOM', () => {
    render(
      <View testID="box" style={styles.box}>
        <Text>Hello</Text>
      </View>
    );
    expect(screen.getByText('Hello').tagName).toBe('DIV');
    expect(getComputedStyle(screen.getByTestId('box')).flexDirection).toBe('row');
  });

  it('collects the styles a server render used', () => {
    renderToString(<View style={styles.spaced} />);
    expect(WebStyleSheet.getSheet().textContent).toContain('margin-top:13px');
  });
});
