import type { MediaDto } from '@miauwatch/backend';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FocusPrefetch } from './useFocusPrefetch';

const { prefetch } = vi.hoisted(() => ({ prefetch: vi.fn() }));
vi.mock('@features/media/api/media.api', () => ({ mediaApi: { util: { prefetch } } }));
vi.mock('react-redux', () => {
  const dispatch = vi.fn();
  return { useDispatch: () => dispatch, useSelector: () => undefined };
});

const card = (mediaId: number, defer = true) => (
  <FocusPrefetch
    focused={{ _type: 'movie', mediaId } as MediaDto}
    sessionId="a"
    progress={[]}
    defer={defer}
  />
);

beforeEach(() => {
  vi.useFakeTimers();
  prefetch.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

it('preloads the first card and only the last title after rapid TV navigation', () => {
  const { rerender, unmount } = render(card(1));
  rerender(card(2));
  act(() => vi.advanceTimersByTime(200));
  rerender(card(3));
  act(() => vi.advanceTimersByTime(200));
  expect(prefetch.mock.calls.map(call => call[1])).toEqual([1]);
  act(() => vi.advanceTimersByTime(100));
  rerender(card(4));
  unmount();
  act(() => vi.advanceTimersByTime(500));
  expect(prefetch.mock.calls.map(call => call[1])).toEqual([1, 3]);
});

it('immediately preloads the opened title even during a slide', () => {
  const { rerender } = render(card(1));
  rerender(card(2));
  rerender(card(2, false));
  expect(prefetch.mock.calls.map(call => call[1])).toEqual([1, 2]);
});
