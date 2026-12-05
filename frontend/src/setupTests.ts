import '@testing-library/jest-dom/vitest';

import { vi } from 'vitest';

// Mock gsap to avoid module resolution issues during unit tests
vi.mock('gsap', () => ({
  gsap: {
    set: vi.fn(),
    to: vi.fn(),
    fromTo: vi.fn(),
    timeline: vi.fn(() => ({
      set: vi.fn(),
      to: vi.fn(),
      fromTo: vi.fn(),
      play: vi.fn(),
      pause: vi.fn(),
      kill: vi.fn(),
    })),
  },
  ExpoScaleEase: {
    config: vi.fn(),
  },
}));

vi.mock('gsap/EasePack', () => ({
  ExpoScaleEase: {
    config: vi.fn(),
  },
}));

// Node 26 exposes a global localStorage accessor, so Vitest skips copying jsdom's Storage
// onto the test global. Restore jsdom's real storages instead of using a hand-rolled mock.
const jsdomWindow = (globalThis as { jsdom?: { window: Window } }).jsdom?.window;
if (jsdomWindow) {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: jsdomWindow.localStorage,
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: jsdomWindow.sessionStorage,
  });
}

// A function, not an arrow: code under test constructs it with `new`
global.ResizeObserver = vi.fn().mockImplementation(function () {
  return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
});

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(query => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});
