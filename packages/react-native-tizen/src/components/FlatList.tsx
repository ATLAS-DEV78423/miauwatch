// React Native's FlatList, windowed: it mounts the first initialNumToRender items, plus the items
// within windowSize viewports around what's on screen, and stands spacers in for the rest. A TV
// has no touch scrolling, so what's on screen moves only through scrollToIndex, scrollToOffset,
// scrollToEnd and scrollTo (from focus moving).
//
// Item lengths come from getItemLayout or, without it, from each cell's layout once mounted
// (items never mounted count as the average). Lengths are summed: gap and padding in
// contentContainerStyle are not counted, so space items with ItemSeparatorComponent or margins.
import {
  type ComponentType,
  createElement,
  isValidElement,
  memo,
  type ReactElement,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';

import { Dimensions } from '../apis/Dimensions';
import type { LayoutChangeEvent } from '../types';
import { ScrollView, type ScrollViewHandle, type ScrollViewProps, View } from './index';

export interface ItemLayout {
  length: number;
  /** From the start of the content, the header included. */
  offset: number;
  index: number;
}

export interface FlatListHandle extends ScrollViewHandle {
  scrollToIndex(params: {
    index: number;
    animated?: boolean;
    /** Points to leave before the item. */
    viewOffset?: number;
    /** Where the item lands: 0 at the start of the viewport, 0.5 in the middle, 1 at the end. */
    viewPosition?: number;
  }): void;
  scrollToOffset(params: { offset: number; animated?: boolean }): void;
  scrollToEnd(params?: { animated?: boolean }): void;
}

export interface FlatListProps<T> extends Omit<ScrollViewProps, 'children' | 'ref'> {
  data: readonly T[] | null | undefined;
  renderItem: (info: { item: T; index: number }) => ReactNode;
  keyExtractor?: (item: T, index: number) => string;
  getItemLayout?: (data: readonly T[], index: number) => ItemLayout;
  /** Items mounted first and never unmounted (10). */
  initialNumToRender?: number;
  /** How much is mounted, in viewports: half before what's on screen, half after (21). */
  windowSize?: number;
  /** Re-renders the items when it changes (items are memoized on item, index and renderItem). */
  extraData?: unknown;
  ItemSeparatorComponent?: ComponentType;
  ListHeaderComponent?: ComponentType | ReactElement | null;
  ListFooterComponent?: ComponentType | ReactElement | null;
  ListEmptyComponent?: ComponentType | ReactElement | null;
  ref?: Ref<FlatListHandle>;
}

interface CellProps<T> {
  item: T;
  index: number;
  last: boolean;
  cellKey: string;
  renderItem: FlatListProps<T>['renderItem'];
  Separator: ComponentType | undefined;
  extraData: unknown;
  onCellLayout: ((key: string, event: LayoutChangeEvent) => void) | undefined;
}

// React Native's CellRenderer: the item and the separator after it, re-rendered only when they
// change, so moving the window commits only the cells that mount or unmount.
const Cell = memo(function Cell<T>({
  item,
  index,
  last,
  cellKey,
  renderItem,
  Separator,
  onCellLayout,
}: CellProps<T>) {
  return (
    <View onLayout={onCellLayout ? event => onCellLayout(cellKey, event) : undefined}>
      {renderItem({ item, index })}
      {!last && Separator ? <Separator /> : null}
    </View>
  );
}) as <T>(props: CellProps<T>) => ReactElement;

function element(component: ComponentType | ReactElement | null | undefined) {
  return !component ? null : isValidElement(component) ? component : createElement(component);
}

function spacer(length: number, horizontal: boolean, key: string) {
  return length > 0 ? (
    <View key={key} style={horizontal ? { width: length } : { height: length }} />
  ) : null;
}

/** Turning the list (horizontal changing) remounts it: its measured lengths, offset and
 * viewport are all along the old axis. */
export function FlatList<T>(props: FlatListProps<T>) {
  return <List key={props.horizontal ? 'horizontal' : 'vertical'} {...props} />;
}

function List<T>({
  data,
  renderItem,
  keyExtractor,
  getItemLayout,
  initialNumToRender = 10,
  windowSize = 21,
  extraData,
  ItemSeparatorComponent,
  ListHeaderComponent,
  ListFooterComponent,
  ListEmptyComponent,
  horizontal = false,
  onLayout,
  ref,
  ...rest
}: FlatListProps<T>) {
  const items = data ?? [];
  const [offset, setOffset] = useState(0);
  const [viewport, setViewport] = useState(() => {
    const window = Dimensions.get('window');
    return horizontal ? window.width : window.height;
  });
  const [, setRevision] = useState(0);
  const scroll = useRef<ScrollViewHandle>(null);
  const measured = useRef(new Map<string, number>());
  const ends = useRef({ header: 0, footer: 0 });

  // As React Native's default keyExtractor: item.key, then item.id, then the index, so a row's
  // state and measured length follow it when items move.
  const keyOf = (item: T, index: number) => {
    if (keyExtractor) return keyExtractor(item, index);
    const { key, id } = (item ?? {}) as { key?: unknown; id?: unknown };
    if (typeof key === 'string' || typeof key === 'number') return String(key);
    if (typeof id === 'string' || typeof id === 'number') return String(id);
    return String(index);
  };
  // horizontal is fixed for a List's life (FlatList remounts it when it changes).
  const axis = (event: LayoutChangeEvent) =>
    horizontal ? event.nativeEvent.layout.width : event.nativeEvent.layout.height;

  // A removed header or footer takes no space (and is measured afresh if it comes back).
  const headerElement = element(ListHeaderComponent);
  const footerElement = element(ListFooterComponent);
  if (!headerElement) ends.current.header = 0;
  if (!footerElement) ends.current.footer = 0;

  // Each item's start (from the first item) and length.
  const starts: number[] = new Array(items.length);
  const lengths: number[] = new Array(items.length);
  let header = ends.current.header;
  if (getItemLayout && items.length) {
    const first = getItemLayout(items, 0);
    header = first.offset;
    for (let i = 0; i < items.length; i++) {
      const layout = i === 0 ? first : getItemLayout(items, i);
      starts[i] = layout.offset - first.offset;
      lengths[i] = layout.length;
    }
  } else {
    let known = 0;
    let knownCount = 0;
    measured.current.forEach(length => {
      known += length;
      knownCount++;
    });
    const average = knownCount ? known / knownCount : viewport / Math.max(1, initialNumToRender);
    let at = 0;
    for (let i = 0; i < items.length; i++) {
      starts[i] = at;
      lengths[i] = measured.current.get(keyOf(items[i]!, i)) ?? average;
      at += lengths[i]!;
    }
  }
  const itemsLength = items.length ? starts[items.length - 1]! + lengths[items.length - 1]! : 0;
  const total = header + itemsLength + ends.current.footer;
  const clamp = (value: number) => Math.max(0, Math.min(value, Math.max(0, total - viewport)));
  // Within the content even after items are removed or the viewport grows.
  const current = clamp(offset);

  // The window: windowSize viewports centred on what's on screen, in item coordinates.
  const extra = (viewport * Math.max(1, windowSize) - viewport) / 2;
  const from = current - header - extra;
  const to = current - header + viewport + extra;
  let first = -1;
  let last = -1;
  for (let i = 0; i < items.length; i++) {
    if (starts[i]! + lengths[i]! <= from) continue;
    if (starts[i]! >= to) break;
    if (first < 0) first = i;
    last = i;
  }
  const initialLast = Math.min(initialNumToRender, items.length) - 1;

  // A cell measured with a new length: re-render, as the window and the spacers may change
  // (React batches the cells of one commit into one render).
  const latest = useRef<() => void>(() => {});
  latest.current = () => setRevision(revision => revision + 1);
  const layoutListener = useRef<((key: string, event: LayoutChangeEvent) => void) | null>(null);
  layoutListener.current ??= (key, event) => {
    const length = axis(event);
    if (measured.current.get(key) === length) return;
    measured.current.set(key, length);
    latest.current();
  };

  // The scroll view follows a clamped offset too.
  useEffect(() => {
    if (current === offset) return;
    scroll.current?.scrollTo(
      horizontal ? { x: current, animated: false } : { y: current, animated: false }
    );
    setOffset(current);
  }, [current, offset, horizontal]);

  const scrollToOffset = (to: number, animated?: boolean) => {
    const next = clamp(to);
    scroll.current?.scrollTo(horizontal ? { x: next, animated } : { y: next, animated });
    setOffset(next);
  };

  useImperativeHandle(ref, () => ({
    measure: callback => scroll.current?.measure(callback),
    measureInWindow: callback => scroll.current?.measureInWindow(callback),
    scrollTo({ x = 0, y = 0, animated }) {
      scrollToOffset(horizontal ? x : y, animated);
    },
    scrollToOffset: ({ offset: to, animated }) => scrollToOffset(to, animated),
    scrollToIndex({ index, animated, viewOffset = 0, viewPosition = 0 }) {
      if (index < 0 || index >= items.length) {
        throw new Error(`scrollToIndex: index ${index} is out of 0–${items.length - 1}`);
      }
      const start = header + starts[index]!;
      scrollToOffset(start - viewOffset - viewPosition * (viewport - lengths[index]!), animated);
    },
    scrollToEnd: ({ animated } = {}) => scrollToOffset(total - viewport, animated),
  }));

  const cell = (index: number) => {
    const item = items[index]!;
    const key = keyOf(item, index);
    return (
      <Cell
        key={key}
        cellKey={key}
        item={item}
        index={index}
        last={index === items.length - 1}
        renderItem={renderItem}
        Separator={ItemSeparatorComponent}
        extraData={extraData}
        onCellLayout={getItemLayout ? undefined : layoutListener.current!}
      />
    );
  };

  // Mounted: 0…initialLast, then first…last; spacers for the gaps.
  const children: ReactNode[] = [];
  for (let i = 0; i <= initialLast; i++) children.push(cell(i));
  let next = initialLast + 1;
  if (first >= 0 && last >= next) {
    const start = Math.max(first, next);
    children.push(spacer(starts[start]! - (starts[next] ?? itemsLength), horizontal, 'before'));
    for (let i = start; i <= last; i++) children.push(cell(i));
    next = last + 1;
  }
  if (next < items.length) {
    children.push(spacer(itemsLength - starts[next]!, horizontal, 'after'));
  }

  const endListener = (end: 'header' | 'footer') => (event: LayoutChangeEvent) => {
    const length = axis(event);
    if (ends.current[end] === length) return;
    ends.current[end] = length;
    latest.current();
  };

  return (
    <ScrollView
      ref={scroll}
      horizontal={horizontal}
      onLayout={event => {
        setViewport(axis(event));
        onLayout?.(event);
      }}
      {...rest}
    >
      {headerElement ? <View onLayout={endListener('header')}>{headerElement}</View> : null}
      {items.length ? children : element(ListEmptyComponent)}
      {footerElement ? <View onLayout={endListener('footer')}>{footerElement}</View> : null}
    </ScrollView>
  );
}
