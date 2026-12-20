import type { MediaDto } from '@miauwatch/backend';
import { configureStore } from '@reduxjs/toolkit';
import { realtimeSlice } from '@store/slices/realtime';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { Provider } from 'react-redux';
import { describe, expect, it, vi } from 'vitest';

const updateIntent = vi.fn();
vi.mock('@features/preload/api/preload.api', () => ({
  useUpdateIntentMutation: () => [updateIntent, { reset: vi.fn() }],
  useRemoveIntentMutation: () => [vi.fn()],
}));

import { useHomePreparation } from './useHomePreparation';

const movie = { _type: 'movie', mediaId: 7 } as MediaDto;
const preferences = { allowHevc: false, audioLanguage: 'it' };

const render = () => {
  const store = configureStore({ reducer: { realtime: realtimeSlice.reducer } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store, children });
  return renderHook(
    () =>
      useHomePreparation({
        sessionId: 'session',
        selectedMedia: movie,
        view: 'browse',
        preferences,
        subtitleLanguage: 'en',
      }),
    { wrapper }
  );
};

const sentPreferences = () =>
  updateIntent.mock.calls.map(([request]) => 'preferences' in request.intent);

describe('useHomePreparation heartbeat', () => {
  it('sends the intent again without preferences when an older server refuses them', async () => {
    updateIntent.mockReset();
    updateIntent
      .mockResolvedValueOnce({ error: { status: 400 } })
      .mockResolvedValue({ data: { preparation: null } });
    render();
    await waitFor(() => expect(updateIntent).toHaveBeenCalledTimes(2));
    expect(sentPreferences()).toEqual([true, false]);
  });

  it('keeps sending preferences when the server accepts them or fails otherwise', async () => {
    updateIntent.mockReset();
    updateIntent.mockResolvedValue({ error: { status: 503 } });
    render();
    await waitFor(() => expect(updateIntent).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sentPreferences()).toEqual([true]);
  });
});
