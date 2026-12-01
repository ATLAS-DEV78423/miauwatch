import { memo, useEffect, useRef, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeColor } from './renderer/colors';
import { encodeGradients } from './renderer/gradients';
import { render } from './renderer/hostConfig';
import {
  Animated,
  AppRegistry,
  BackHandler,
  Easing,
  FlatList,
  Image,
  StyleSheet,
  Text,
  useTVEventHandler,
  View,
} from './index';
import { type FakeHost, flushQueued, hostEvent, installFakeHost } from './testing';

let host: FakeHost;

beforeEach(() => {
  host = installFakeHost();
  render(null);
  flushQueued();
  host.reset();
});

const created = (type: string) => host.ops.filter(op => op[0] === 'c' && op[2] === type);
const propsOf = (op: unknown) => (op as [string, number, string, Record<string, unknown>])[3];

describe('rendering', () => {
  it('renders memoized list headers and element footers', () => {
    const Header = memo(() => <Text>Header</Text>);
    render(
      <FlatList
        data={['Item']}
        renderItem={({ item }) => <Text>{item}</Text>}
        ListHeaderComponent={Header}
        ListFooterComponent={<Text>Footer</Text>}
      />
    );
    expect(created('Text').map(op => propsOf(op).text)).toEqual(['Header', 'Item', 'Footer']);
  });

  it('sends one batch per commit: create, props and the tree', () => {
    render(
      <View style={[{ width: 100, height: 50 }, { backgroundColor: 'white' }]}>
        <Text style={{ fontSize: 20 }} numberOfLines={1}>
          Hello {'world'}
        </Text>
      </View>
    );
    expect(host.batches).toHaveLength(1);
    const [view] = created('View');
    const [text] = created('Text');
    expect(propsOf(view)).toEqual({ width: 100, height: 50, backgroundColor: '#ffffffff' });
    expect(propsOf(text)).toEqual({ fontSize: 20, text: 'Hello world', numberOfLines: 1 });
    expect(host.ops).toContainEqual(['a', view![1], text![1]]);
    // The app's root view goes in before the modal layer.
    expect(host.ops).toContainEqual(['i', 0, view![1], expect.any(Number)]);
  });

  it('flattens nested Text into one string', () => {
    render(
      <Text>
        Season <Text style={{ color: 'red' }}>2</Text>, episode {3}
      </Text>
    );
    expect(propsOf(created('Text')[0]).text).toBe('Season 2, episode 3');
  });

  it("sends only changed props, and nothing when they're the same", () => {
    const element = (width: number) => <View style={{ width, height: 10 }} />;
    render(element(10));
    host.reset();
    render(element(10));
    expect(host.ops).toEqual([]);
    render(element(20));
    expect(host.ops).toEqual([['p', expect.any(Number), { width: 20, height: 10 }]]);
  });

  it('splits transforms, encodes gradients and corner colours, and keeps images cover by default', () => {
    render(
      <View
        style={{
          transform: [{ translateX: 5 }, { translateY: -3 }],
          experimental_gradients: [
            {
              type: 'linear',
              x0: 0,
              y0: 0,
              x1: 0,
              y1: 10,
              stops: [
                [0, '#000'],
                [1, 'rgba(0,0,0,0)'],
              ],
            },
          ],
          experimental_cornerColor: '#000',
          borderRadius: 8,
        }}
      >
        <Image source={{ uri: 'https://example.com/a.jpg' }} style={StyleSheet.absoluteFill} />
      </View>
    );
    expect(propsOf(created('View')[0])).toEqual({
      translateX: 5,
      translateY: -3,
      gradients: 'L 0 0 0 10|0 0 0 0 1|1 0 0 0 0',
      cornerColor: '#000000ff',
      borderRadius: 8,
    });
    expect(propsOf(created('Image')[0])).toMatchObject({
      uri: 'https://example.com/a.jpg',
      resizeMode: 'cover',
      position: 'absolute',
    });
  });

  it('runs a registered application', () => {
    AppRegistry.registerComponent('demo', () => () => <View style={{ flex: 1 }} />);
    hostEvent('__hostRunApplication', 'demo');
    expect(propsOf(created('View')[0])).toEqual({ flex: 1 });
  });

  it('reports layout to onLayout', () => {
    const onLayout = vi.fn();
    render(<View onLayout={onLayout} />);
    const id = created('View')[0]![1];
    expect(propsOf(created('View')[0])).toEqual({ onLayout: true });
    hostEvent('__hostLayout', id, 1, 2, 3, 4);
    expect(onLayout).toHaveBeenCalledWith({
      nativeEvent: { layout: { x: 1, y: 2, width: 3, height: 4 } },
    });
  });

  it('measures through the ref', () => {
    const measured = vi.fn();
    function Measured() {
      const ref = useRef<import('./renderer/hostConfig').HostInstance>(null);
      useEffect(() => ref.current?.measure(measured), []);
      return <View ref={ref} />;
    }
    render(<Measured />);
    flushQueued();
    const measure = host.ops.find(op => op[0] === 'm') as ['m', number, number];
    expect(measure[1]).toBe(created('View')[0]![1]);
    hostEvent('__hostMeasure', measure[2], 1, 2, 3, 4, 5, 6);
    expect(measured).toHaveBeenCalledWith(1, 2, 3, 4, 5, 6);
  });
});

describe('Animated', () => {
  it('creates a value natively only while a node uses it, and drops it after', () => {
    const value = new Animated.Value(0);
    render(
      <Animated.View
        style={{
          opacity: value,
          transform: [
            { translateX: value.interpolate({ inputRange: [0, 1], outputRange: [0, 100] }) },
          ],
        }}
      />
    );
    const create = host.ops.find(op => op[0] === 'v') as ['v', number, number];
    expect(host.ops.filter(op => op[0] === 'v')).toHaveLength(1);
    expect(propsOf(created('View')[0])).toEqual({
      opacity: `@${create[1]}`,
      translateX: `@${create[1]}|0,1|0,100|extend`,
    });
    host.reset();
    render(null);
    flushQueued();
    expect(host.ops).toContainEqual(['d', create[1]]);
  });

  it('runs timing natively with sampled easing, and reports the end', () => {
    const value = new Animated.Value(0);
    const done = vi.fn();
    Animated.timing(value, {
      toValue: 1,
      duration: 100,
      easing: Easing.linear,
      useNativeDriver: true,
    }).start(done);
    flushQueued();
    const timing = host.ops.find(op => op[0] === 't') as [
      't',
      number,
      number,
      number,
      number,
      number[],
      number,
    ];
    expect(timing.slice(2, 5)).toEqual([expect.any(Number), 1, 100]);
    expect(timing[5][0]).toBe(0);
    expect(timing[5][timing[5].length - 1]).toBe(1);
    // 100 ms at 60 fps: frames at 0, 16.7, …, 100 ms.
    expect(timing[5]).toHaveLength(7);
    hostEvent('__hostAnimationEnd', timing[1], true, 1);
    expect(done).toHaveBeenCalledWith({ finished: true });
    expect(value.__getValue()).toBe(1);
    flushQueued();
    expect(host.ops).toContainEqual(['d', timing[2]]);
  });

  it('preserves an explicit value after an older native completion', () => {
    const value = new Animated.Value(0);
    const done = vi.fn();
    const originalStop = vi.fn();
    const stopAfterSet = vi.fn();
    Animated.timing(value, { toValue: 50, duration: 100, useNativeDriver: true }).start(done);
    flushQueued();
    const timing = host.ops.find(op => op[0] === 't') as ['t', number, number, ...unknown[]];

    value.stopAnimation(originalStop);
    value.setValue(100);
    value.stopAnimation(stopAfterSet);
    expect(stopAfterSet).toHaveBeenCalledWith(100);

    hostEvent('__hostAnimationEnd', timing[1], false, 20);
    expect(originalStop).toHaveBeenCalledWith(20);
    expect(done).toHaveBeenCalledWith({ finished: false });
    expect(value.__getValue()).toBe(100);
    flushQueued();
    expect(host.ops).toContainEqual(['d', timing[2]]);
  });

  it('runs a parallel group and reports when all have finished', () => {
    const a = new Animated.Value(0);
    const b = new Animated.Value(0);
    const done = vi.fn();
    Animated.parallel([
      Animated.timing(a, { toValue: 1, duration: 50, useNativeDriver: true }),
      Animated.timing(b, { toValue: 1, duration: 50, useNativeDriver: true }),
    ]).start(done);
    flushQueued();
    const timings = host.ops.filter(op => op[0] === 't') as ['t', number, ...unknown[]][];
    hostEvent('__hostAnimationEnd', timings[0]![1], true, 1);
    expect(done).not.toHaveBeenCalled();
    hostEvent('__hostAnimationEnd', timings[1]![1], true, 1);
    expect(done).toHaveBeenCalledWith({ finished: true });
  });
});

describe('the remote', () => {
  it('maps keys to TV events and commits their updates before returning', () => {
    function Counter() {
      const [count, setCount] = useState(0);
      useTVEventHandler(event => event.eventType === 'right' && setCount(c => c + 1));
      return <Text>{count}</Text>;
    }
    render(<Counter />);
    hostEvent('__hostKey', 'Right');
    expect(
      host.ops
        .filter(op => op[0] === 'p')
        .map(op => (op as ['p', number, { text: string }])[2].text)
    ).toEqual(['1']);
  });

  it('gives Back to the last BackHandler listener, and exits when none takes it', () => {
    const exit = vi.fn();
    host.exit = exit;
    const first = vi.fn(() => true);
    const subscription = BackHandler.addEventListener('hardwareBackPress', first);
    hostEvent('__hostKey', 'XF86Back');
    expect(first).toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    subscription.remove();
    hostEvent('__hostKey', 'XF86Back');
    expect(exit).toHaveBeenCalled();
  });
});

describe('colours and gradients', () => {
  it.each([
    ['#fff', '#ffffffff'],
    ['#ffffff80', '#ffffff80'],
    ['rgba(255, 0, 0, 0.5)', '#ff000080'],
    ['rgb(0 128 255)', '#0080ffff'],
    ['transparent', '#00000000'],
    ['nope', null],
  ])('%s → %s', (input, output) => expect(normalizeColor(input)).toBe(output));

  it('encodes radial layers with a rect', () => {
    expect(
      encodeGradients([
        {
          type: 'radial',
          cx: 1,
          cy: 2,
          rx: 3.333,
          ry: 4,
          rect: { left: 0, top: 0, width: 10, height: 20 },
          stops: [[0.5, '#ff0000']],
        },
      ])
    ).toBe('R 1 2 3.33 4 0 0 10 20|0.5 255 0 0 1');
  });
});
