import { configureStore } from '@reduxjs/toolkit';
import { authSlice } from '@store/slices/auth';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PreferencesPage from './PreferencesPage';

const mocks = vi.hoisted(() => ({
  updateLanguagePreferences: vi.fn(),
  updateWatchOnce: vi.fn(),
  updateShowSourceStats: vi.fn(),
}));

vi.mock('@features/profiles/api/profiles.api', async importOriginal => ({
  ...(await importOriginal<object>()),
  useUpdateLanguagePreferencesMutation: () => [
    mocks.updateLanguagePreferences,
    { isLoading: false, isError: false },
  ],
  useUpdateWatchOnceMutation: () => [mocks.updateWatchOnce, { isLoading: false, isError: false }],
  useUpdateShowSourceStatsMutation: () => [
    mocks.updateShowSourceStats,
    { isLoading: false, isError: false },
  ],
}));

const user = {
  id: 'user-1',
  email: 'alex@example.com',
  displayName: 'Alex',
  role: 'user' as const,
  avatar: null,
  avatarVersion: null,
  languagePreferences: {
    interface: null,
    audio: { default: null, anime: null },
    subtitles: { default: null, anime: null },
    autoSubtitles: false,
  },
  watchOnce: false,
  showSourceStats: false,
};

// `showSourceStats` null: a server from before the setting, which sends no flag
const setupTest = (watchOnce = false, showSourceStats: boolean | null = false) => {
  const currentUser =
    showSourceStats === null
      ? ({ ...user, watchOnce, showSourceStats: undefined } as unknown as typeof user)
      : { ...user, watchOnce, showSourceStats };
  const store = configureStore({
    reducer: { auth: authSlice.reducer },
    preloadedState: {
      auth: {
        currentSessionId: 'session-1',
        currentUser,
        availableSessions: [],
      },
    },
  });
  render(
    <Provider store={store}>
      <PreferencesPage onDismiss={vi.fn()} />
    </Provider>
  );
};

beforeEach(() => {
  Object.values(mocks).forEach(mock => mock.mockReset());
  // jsdom lays nothing out; the navigation layer only sees elements with a box
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
    () => [{}] as unknown as DOMRectList
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PreferencesPage', () => {
  it('shows live source details once turned on, off by default', async () => {
    mocks.updateShowSourceStats.mockReturnValue({ unwrap: () => Promise.resolve({}) });
    setupTest();
    const toggle = screen.getByRole('switch', { name: 'Live source details' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await waitFor(() =>
      expect(mocks.updateShowSourceStats).toHaveBeenCalledWith({
        session: 'session-1',
        showSourceStats: true,
      })
    );
  });

  it('leaves out live source details on a server without the setting', () => {
    setupTest(false, null);
    expect(screen.queryByRole('switch', { name: 'Live source details' })).toBeNull();
  });

  it('turns on watch-once downloads for the current session', async () => {
    mocks.updateWatchOnce.mockReturnValue({ unwrap: () => Promise.resolve({}) });
    setupTest();
    const toggle = screen.getByRole('switch', { name: 'Watch-once downloads' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    await waitFor(() =>
      expect(mocks.updateWatchOnce).toHaveBeenCalledWith({ session: 'session-1', watchOnce: true })
    );
  });

  it('saves only the latest watch-once choice once the earlier save lands', async () => {
    let finish!: () => void;
    mocks.updateWatchOnce
      .mockReturnValueOnce({ unwrap: () => new Promise<void>(resolve => (finish = resolve)) })
      .mockReturnValue({ unwrap: () => Promise.resolve({}) });
    setupTest();
    const toggle = screen.getByRole('switch', { name: 'Watch-once downloads' });
    fireEvent.click(toggle);
    await waitFor(() => expect(mocks.updateWatchOnce).toHaveBeenCalledTimes(1));
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    finish();
    await waitFor(() => expect(mocks.updateWatchOnce).toHaveBeenCalledTimes(2));
    expect(mocks.updateWatchOnce).toHaveBeenLastCalledWith({
      session: 'session-1',
      watchOnce: false,
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });
});
