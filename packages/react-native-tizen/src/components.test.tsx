import { createRef, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Operation } from './renderer/bridge';
import { render } from './renderer/hostConfig';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  type FlatListHandle,
  flushSync,
  Modal,
  Text,
  TextInput,
  type TextInputHandle,
  View,
} from './index';
import { type FakeHost, flushQueued, hostEvent, installFakeHost } from './testing';

let host: FakeHost;
// Operations from before this test (the modal layer is created once), replayed by tree().
const history: Operation[] = [];

beforeEach(() => {
  if (host) history.push(...host.ops);
  host = installFakeHost();
  render(null);
  flushQueued();
  history.push(...host.ops);
  host.reset();
});

interface Node {
  id: number;
  type: string;
  props: Record<string, unknown>;
  children: Node[];
}

/** The native tree the operations so far build (the root is node 0). */
function tree(): Node {
  const nodes = new Map<number, Node>([[0, { id: 0, type: 'Root', props: {}, children: [] }]]);
  const detach = (child: Node) =>
    nodes.forEach(n => (n.children = n.children.filter(c => c !== child)));
  for (const op of [...history, ...host.ops] as Operation[]) {
    if (op[0] === 'c') nodes.set(op[1], { id: op[1], type: op[2], props: op[3], children: [] });
    else if (op[0] === 'p') nodes.get(op[1])!.props = op[2];
    else if (op[0] === 'a') {
      const child = nodes.get(op[2])!;
      detach(child);
      nodes.get(op[1])!.children.push(child);
    } else if (op[0] === 'i') {
      const child = nodes.get(op[2])!;
      detach(child);
      const parent = nodes.get(op[1])!;
      parent.children.splice(parent.children.indexOf(nodes.get(op[3])!), 0, child);
    } else if (op[0] === 'r') detach(nodes.get(op[2])!);
  }
  return nodes.get(0)!;
}

function all(node: Node = tree()): Node[] {
  return [node, ...node.children.flatMap(child => all(child))];
}

const texts = () =>
  all()
    .filter(n => n.type === 'Text')
    .map(n => n.props.text);

/** Sends a host event and commits the updates it causes, as a key would. */
const event = (name: string, ...args: unknown[]) => flushSync(() => hostEvent(name, ...args));

const timings = () => host.ops.filter(op => op[0] === 't') as ['t', number, number, ...unknown[]][];

describe('transforms', () => {
  it('sends scale as scaleX and scaleY, numbers or animated', () => {
    const value = new Animated.Value(1);
    render(
      <View>
        <View style={{ transform: [{ scale: 1.2 }, { translateX: 4 }] }} />
        <View style={{ transform: [{ scale: value }, { scaleY: 2 }] }} />
      </View>
    );
    const [, fixed, animated] = all().filter(n => n.type === 'View');
    expect(fixed!.props).toEqual({ scaleX: 1.2, scaleY: 1.2, translateX: 4 });
    expect(animated!.props).toEqual({ scaleX: expect.stringMatching(/^@\d+$/), scaleY: 2 });
  });
});

describe('Animated.loop', () => {
  it('resets and restarts each iteration, and stops', () => {
    const value = new Animated.Value(0);
    const done = vi.fn();
    const loop = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: 100, useNativeDriver: true }),
      { iterations: 2 }
    );
    loop.start(done);
    flushQueued();
    expect(timings()).toHaveLength(1);
    hostEvent('__hostAnimationEnd', timings()[0]![1], true, 1);
    flushQueued();
    expect(timings()).toHaveLength(2);
    expect(value.__getValue()).toBe(0);
    hostEvent('__hostAnimationEnd', timings()[1]![1], true, 1);
    expect(done).toHaveBeenCalledWith({ finished: true });

    const forever = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: 100, useNativeDriver: true })
    );
    const stopped = vi.fn();
    forever.start(stopped);
    flushQueued();
    forever.stop();
    flushQueued();
    hostEvent('__hostAnimationEnd', timings()[2]![1], false, 0.5);
    expect(stopped).toHaveBeenCalledWith({ finished: false });
    expect(timings()).toHaveLength(3);
  });

  it('schedules iterations that finish at once instead of recursing', () => {
    vi.useFakeTimers();
    try {
      const done = vi.fn();
      Animated.loop(Animated.parallel([]), { iterations: 3 }).start(done);
      expect(done).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(done).toHaveBeenCalledWith({ finished: true });

      const stopped = vi.fn();
      const forever = Animated.loop(Animated.parallel([]));
      forever.start(stopped);
      vi.advanceTimersByTime(10);
      forever.stop();
      vi.runAllTimers();
      expect(stopped).toHaveBeenCalledTimes(1);
      expect(stopped).toHaveBeenCalledWith({ finished: false });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Animated.loop restarts', () => {
  it('lets a run from before a restart end only its own start', () => {
    const value = new Animated.Value(0);
    const loop = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: 100, useNativeDriver: true })
    );
    const first = vi.fn();
    const second = vi.fn();
    loop.start(first);
    flushQueued();
    loop.stop();
    loop.start(second);
    flushQueued();
    expect(timings()).toHaveLength(2);
    // The first run's timing lands as finished after the restart.
    hostEvent('__hostAnimationEnd', timings()[0]![1], true, 1);
    flushQueued();
    expect(first).toHaveBeenCalledWith({ finished: false });
    expect(second).not.toHaveBeenCalled();
    expect(timings()).toHaveLength(2);
  });

  it('keeps a late child of an earlier parallel from stopping the restarted one', () => {
    const a = new Animated.Value(0);
    const b = new Animated.Value(0);
    const loop = Animated.loop(
      Animated.parallel([
        Animated.timing(a, { toValue: 1, duration: 100, useNativeDriver: true }),
        Animated.timing(b, { toValue: 1, duration: 100, useNativeDriver: true }),
      ])
    );
    loop.start();
    flushQueued();
    loop.stop();
    loop.start();
    flushQueued();
    const oldA = timings()[0]![1];
    host.reset();
    // The first run's a lands as stopped after the restart: b's new timing keeps running.
    hostEvent('__hostAnimationEnd', oldA, false, 0.5);
    flushQueued();
    expect(host.ops.filter(op => op[0] === 's')).toEqual([]);
  });

  it('ends a start whose next iteration was scheduled before a restart', () => {
    vi.useFakeTimers();
    try {
      const loop = Animated.loop(Animated.parallel([]), { iterations: 2 });
      const first = vi.fn();
      const second = vi.fn();
      loop.start(first);
      loop.stop();
      loop.start(second);
      vi.runAllTimers();
      expect(first).toHaveBeenCalledWith({ finished: false });
      expect(second).toHaveBeenCalledWith({ finished: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ActivityIndicator', () => {
  it('draws eight dots driven by one native loop', () => {
    render(<ActivityIndicator size="large" color="red" />);
    flushQueued();
    const dots = all().filter(n => n.type === 'View' && n.props.borderRadius);
    expect(dots).toHaveLength(8);
    const bindings = dots.map(dot => String(dot.props.opacity).split('|')[0]);
    expect(new Set(bindings).size).toBe(1);
    expect(dots[0]!.props).toMatchObject({ width: 7, height: 7, backgroundColor: '#ff0000ff' });
    expect(timings()).toHaveLength(1);
  });

  it('is hidden and still when not animating', () => {
    render(<ActivityIndicator animating={false} />);
    flushQueued();
    expect(tree().children[0]!.props).toMatchObject({ width: 20, height: 20, opacity: 0 });
    expect(timings()).toHaveLength(0);
  });
});

describe('Modal', () => {
  it('draws over the screen from the root and takes Back while shown', () => {
    const exit = vi.fn();
    host.exit = exit;
    const close = vi.fn();
    const element = (visible: boolean) => (
      <View>
        <Text>Screen</Text>
        <Modal visible={visible} transparent onRequestClose={close}>
          <Text>Dialog</Text>
        </Modal>
      </View>
    );
    render(element(true));
    // The app, then the modal layer over it.
    const [app, layer] = tree().children;
    expect(app!.children.map(n => n.type)).toEqual(['Text']);
    expect(layer!.children[0]!.props).toMatchObject({ position: 'absolute', top: 0, bottom: 0 });
    expect(texts()).toEqual(['Screen', 'Dialog']);

    event('__hostKey', 'XF86Back');
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();

    render(element(false));
    expect(texts()).toEqual(['Screen']);
    event('__hostKey', 'XF86Back');
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalled();
  });

  it('fades out before it unmounts', () => {
    const dismissed = vi.fn();
    const element = (visible: boolean) => (
      <Modal visible={visible} animationType="fade" onDismiss={dismissed}>
        <Text>Dialog</Text>
      </Modal>
    );
    render(element(true));
    flushQueued();
    expect(tree().children.slice(-1)[0]!.children[0]!.props).toMatchObject({
      backgroundColor: '#ffffffff',
      opacity: expect.stringMatching(/^@/),
    });
    render(element(false));
    flushQueued();
    expect(texts()).toEqual(['Dialog']);
    const out = timings().slice(-1)[0]!;
    expect(out[3]).toBe(0);
    event('__hostAnimationEnd', out[1], true, 0);
    expect(texts()).toEqual([]);
    expect(dismissed).toHaveBeenCalled();
  });

  it('keeps Back while it animates out, without asking to close again', () => {
    const exit = vi.fn();
    host.exit = exit;
    const close = vi.fn();
    const element = (visible: boolean) => (
      <Modal visible={visible} animationType="slide" onRequestClose={close}>
        <Text>Dialog</Text>
      </Modal>
    );
    render(element(true));
    render(element(false));
    flushQueued();
    event('__hostKey', 'XF86Back');
    expect(close).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    event('__hostAnimationEnd', timings().slice(-1)[0]![1], true, 0);
    event('__hostKey', 'XF86Back');
    expect(exit).toHaveBeenCalled();
  });

  it('keeps its content mounted when it re-renders', () => {
    let mounts = 0;
    function Content({ label }: { label: string }) {
      const [mountedAs] = useState(() => {
        mounts++;
        return label;
      });
      return <Text>{`${mountedAs} ${label}`}</Text>;
    }
    const element = (label: string) => (
      <Modal transparent>
        <Content label={label} />
      </Modal>
    );
    render(element('one'));
    render(element('two'));
    expect(texts()).toEqual(['one two']);
    expect(mounts).toBe(1);
  });
});

describe('TextInput', () => {
  it('shows the placeholder, types while focused and submits', () => {
    const ref = createRef<TextInputHandle>();
    const submit = vi.fn();
    function Search() {
      const [query, setQuery] = useState('');
      return (
        <TextInput
          ref={ref}
          value={query}
          onChangeText={setQuery}
          onSubmitEditing={submit}
          placeholder="Search"
          placeholderTextColor="gray"
          maxLength={3}
        />
      );
    }
    render(<Search />);
    expect(tree().children[0]!.props).toMatchObject({ text: 'Search', color: '#808080ff' });

    event('__hostKey', 'a');
    expect(texts()).toEqual(['Search']);

    flushSync(() => ref.current!.focus());
    expect(ref.current!.isFocused()).toBe(true);
    for (const key of ['c', 'space', 'Left', 'd', 'BackSpace', 'x', 'y']) event('__hostKey', key);
    expect(texts()).toEqual(['c x']);
    event('__hostKey', 'Return');
    expect(submit).toHaveBeenCalledWith({ nativeEvent: { text: 'c x' } });

    flushSync(() => ref.current!.blur());
    event('__hostKey', 'z');
    expect(texts()).toEqual(['c x']);
  });

  it('focuses one input at a time, autoFocus included', () => {
    const a = createRef<TextInputHandle>();
    const b = createRef<TextInputHandle>();
    const focusA = vi.fn();
    const blurA = vi.fn();
    render(
      <View>
        <TextInput ref={a} autoFocus onFocus={focusA} onBlur={blurA} />
        <TextInput ref={b} defaultValue="" placeholder="b" />
      </View>
    );
    flushQueued();
    expect(focusA).toHaveBeenCalledTimes(1);
    expect(a.current!.isFocused()).toBe(true);

    flushSync(() => b.current!.focus());
    expect(a.current!.isFocused()).toBe(false);
    expect(blurA).toHaveBeenCalledTimes(1);
    event('__hostKey', 'q');
    expect(texts()).toEqual(['', 'q']);
  });

  it('leaves focus with an input focused from the onBlur of another', () => {
    const a = createRef<TextInputHandle>();
    const b = createRef<TextInputHandle>();
    const c = createRef<TextInputHandle>();
    render(
      <View>
        <TextInput ref={a} onBlur={() => c.current!.focus()} />
        <TextInput ref={b} />
        <TextInput ref={c} />
      </View>
    );
    flushSync(() => a.current!.focus());
    flushSync(() => b.current!.focus());
    expect([a, b, c].map(r => r.current!.isFocused())).toEqual([false, false, true]);
  });

  it('types into its own value once it stops being controlled while focused', () => {
    const ref = createRef<TextInputHandle>();
    const changed = vi.fn();
    render(<TextInput ref={ref} value="A" onChangeText={changed} />);
    flushSync(() => ref.current!.focus());
    render(<TextInput ref={ref} onChangeText={changed} />);
    event('__hostKey', 'b');
    expect(changed).toHaveBeenCalledWith('b');
    expect(texts()).toEqual(['b']);
  });

  it('hides secure text', () => {
    render(<TextInput defaultValue="1234" secureTextEntry />);
    expect(texts()).toEqual(['••••']);
  });
});

describe('FlatList windowing', () => {
  const data = Array.from({ length: 100 }, (_, i) => `Item ${i}`);
  const spacers = () =>
    all()
      .filter(n => n.type === 'View' && typeof n.props.height === 'number' && !n.children.length)
      .map(n => n.props.height);

  it('mounts the initial items and the window, with spacers for the rest', () => {
    const ref = createRef<FlatListHandle>();
    render(
      <FlatList
        ref={ref}
        data={data}
        renderItem={({ item }) => <Text>{item}</Text>}
        getItemLayout={(_, index) => ({ length: 100, offset: 100 * index, index })}
        windowSize={3}
      />
    );
    // A 1080-point viewport, one more before and after: items 0–21.
    expect(texts()).toHaveLength(22);
    expect(spacers()).toEqual([7800]);

    flushSync(() => ref.current!.scrollToIndex({ index: 50, animated: false }));
    // Offset 5000: the window is 3920–7160, items 39–71, after the first 10.
    expect(texts()).toEqual([...data.slice(0, 10), ...data.slice(39, 72)]);
    expect(spacers()).toEqual([2900, 2800]);
    expect(host.ops).toContainEqual(['x', expect.any(Number), -5000]);

    // Clamped to the end of the content.
    flushSync(() => ref.current!.scrollToEnd({ animated: false }));
    expect(texts().slice(-1)).toEqual(['Item 99']);
    expect(host.ops).toContainEqual(['x', expect.any(Number), -(10000 - 1080)]);
  });

  it('sizes unmounted items from the measured ones', () => {
    const ref = createRef<FlatListHandle>();
    render(
      <FlatList
        ref={ref}
        data={data}
        renderItem={({ item }) => <Text>{item}</Text>}
        initialNumToRender={5}
        windowSize={1}
      />
    );
    // Before anything is measured an item counts as a fifth of the viewport (216).
    expect(texts()).toHaveLength(5);
    expect(spacers()).toEqual([95 * 216]);

    const cells = all().filter(
      n => n.type === 'View' && n.props.onLayout && n.children[0]?.type === 'Text'
    );
    flushSync(() => {
      for (const cell of cells) hostEvent('__hostLayout', cell.id, 0, 0, 1920, 60);
    });
    // 60 points each: 18 items fill the viewport.
    expect(texts()).toHaveLength(18);
    expect(spacers()).toEqual([82 * 60]);
  });

  it('keys items by key or id, so their cells move with them', () => {
    const element = (items: { id: string }[]) => (
      <FlatList data={items} renderItem={({ item }) => <Text>{item.id}</Text>} />
    );
    render(element([{ id: 'a' }, { id: 'b' }]));
    const idOf = (text: string) => all().find(n => n.props.text === text)!.id;
    const a = idOf('a');
    render(element([{ id: 'b' }, { id: 'a' }]));
    expect(texts()).toEqual(['b', 'a']);
    expect(idOf('a')).toBe(a);
  });

  it('keeps the window within the content when items are removed', () => {
    const ref = createRef<FlatListHandle>();
    const element = (items: string[]) => (
      <FlatList
        ref={ref}
        data={items}
        renderItem={({ item }) => <Text>{item}</Text>}
        getItemLayout={(_, index) => ({ length: 100, offset: 100 * index, index })}
        windowSize={1}
      />
    );
    render(element(data));
    flushSync(() => ref.current!.scrollToEnd({ animated: false }));
    render(element(data.slice(0, 60)));
    flushQueued();
    // The end is now at 4920: items 49–59 are on screen.
    expect(texts().slice(-11)).toEqual(data.slice(49, 60));
    expect(host.ops).toContainEqual(['x', expect.any(Number), -(6000 - 1080)]);
  });

  it('stops counting a footer once it is removed', () => {
    const ref = createRef<FlatListHandle>();
    const element = (footer: boolean) => (
      <FlatList
        ref={ref}
        data={data}
        renderItem={({ item }) => <Text>{item}</Text>}
        getItemLayout={(_, index) => ({ length: 100, offset: 100 * index, index })}
        windowSize={1}
        ListFooterComponent={footer ? <Text>Footer</Text> : null}
      />
    );
    render(element(true));
    flushSync(() => ref.current!.scrollToEnd({ animated: false }));
    const footer = all().find(n => n.props.onLayout && n.children[0]?.props.text === 'Footer')!;
    flushSync(() => hostEvent('__hostLayout', footer.id, 0, 0, 1920, 500));
    flushSync(() => ref.current!.scrollToEnd({ animated: false }));
    expect(host.ops).toContainEqual(['x', expect.any(Number), -(10500 - 1080)]);

    render(element(false));
    host.reset();
    flushSync(() => ref.current!.scrollToEnd({ animated: false }));
    expect(host.ops).toContainEqual(['x', expect.any(Number), -(10000 - 1080)]);
  });
});
