import type { ConfigEntryView } from '@miauwatch/backend';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useConfigForm } from './useConfigForm';

const entry = (overrides: Partial<ConfigEntryView>): ConfigEntryView => ({
  key: 'KEY',
  value: 'stored',
  isSecret: false,
  serviceGroup: 'SERVICE',
  serviceDescription: 'Service description',
  description: 'Description',
  required: false,
  hasValue: true,
  inputType: 'text',
  ...overrides,
});

describe('useConfigForm', () => {
  it('hydrates values when configuration arrives after the first render', () => {
    const { result, rerender } = renderHook(
      ({ entries }: { entries: ConfigEntryView[] }) => useConfigForm(entries),
      { initialProps: { entries: [] } }
    );

    rerender({ entries: [entry({ key: 'URL', value: 'https://example.com' })] });

    expect(result.current.values.URL).toBe('https://example.com');
  });

  it('suggests the current browser origin for an unset redirect URI', () => {
    const { result } = renderHook(() =>
      useConfigForm([
        entry({
          key: 'REDIRECT_URI',
          value: '',
          hasValue: false,
          defaultValueSource: 'browser-origin',
        }),
      ])
    );

    expect(result.current.values.REDIRECT_URI).toBe(window.location.origin);
    expect(result.current.getSubmittableEntries()).toEqual([
      { key: 'REDIRECT_URI', value: window.location.origin },
    ]);
  });

  it('does not replace a saved redirect URI with the browser origin', () => {
    const { result } = renderHook(() =>
      useConfigForm([
        entry({
          key: 'REDIRECT_URI',
          value: 'https://registered.example/callback',
          defaultValueSource: 'browser-origin',
        }),
      ])
    );

    expect(result.current.values.REDIRECT_URI).toBe('https://registered.example/callback');
    expect(result.current.getSubmittableEntries()).toEqual([]);
  });

  it('builds service payloads without blank configured secrets and clears saved dirty state', () => {
    const entries = [
      entry({ key: 'URL', value: 'https://old.example.com' }),
      entry({ key: 'TOKEN', value: 'abcd****', isSecret: true }),
    ];
    const { result } = renderHook(() => useConfigForm(entries));

    act(() => result.current.handleChange('URL', 'https://new.example.com'));
    expect(result.current.getServiceEntries('SERVICE')).toEqual([
      { key: 'URL', value: 'https://new.example.com' },
    ]);
    expect(result.current.dirtyServices.has('SERVICE')).toBe(true);

    act(() => result.current.handleChange('TOKEN', 'new-secret'));
    expect(result.current.getServiceEntries('SERVICE')).toContainEqual({
      key: 'TOKEN',
      value: 'new-secret',
    });

    act(() => result.current.markServiceSaved('SERVICE'));
    expect(result.current.dirtyServices.has('SERVICE')).toBe(false);
    expect(result.current.values.TOKEN).toBe('');
  });

  it('keeps an edit made while a save was under way, clearing only what the save sent', () => {
    const entries = [
      entry({ key: 'URL', value: 'https://old.example.com' }),
      entry({ key: 'NAME', value: 'old' }),
    ];
    const { result } = renderHook(() => useConfigForm(entries));
    act(() => result.current.handleChange('URL', 'https://new.example.com'));
    act(() => result.current.handleChange('NAME', 'sent'));
    const submitted = result.current.getServiceEntries('SERVICE');
    // Typed again before the save came back
    act(() => result.current.handleChange('NAME', 'typed after'));

    act(() => result.current.markServiceSaved('SERVICE', submitted));
    expect(result.current.dirtyServices.has('SERVICE')).toBe(true);
    expect(result.current.values['NAME']).toBe('typed after');
    expect(result.current.getServiceEntries('SERVICE')).toContainEqual({
      key: 'NAME',
      value: 'typed after',
    });
  });

  it('counts a blank configured secret left out of a save as saved, unless typed into since', () => {
    const entries = [
      entry({ key: 'URL', value: 'https://old.example.com' }),
      entry({ key: 'TOKEN', value: 'abcd****', isSecret: true }),
      entry({ key: 'KEY', value: 'efgh****', isSecret: true }),
    ];
    const { result } = renderHook(() => useConfigForm(entries));
    act(() => result.current.handleChange('URL', 'https://new.example.com'));
    // Typed and cleared again: the stored secret stays, so it is not sent
    act(() => result.current.handleChange('TOKEN', 'x'));
    act(() => result.current.handleChange('TOKEN', ''));
    act(() => result.current.handleChange('KEY', ''));
    const submitted = result.current.getServiceEntries('SERVICE');
    expect(submitted.map(item => item.key)).toEqual(['URL']);
    // Typed into while the save ran
    act(() => result.current.handleChange('KEY', 'new-key'));

    act(() => result.current.markServiceSaved('SERVICE', submitted));
    expect(result.current.dirtyFields.has('TOKEN')).toBe(false);
    expect(result.current.dirtyFields.has('KEY')).toBe(true);
    expect(result.current.values.KEY).toBe('new-key');
  });

  it('shows a saved value until the configuration is read again', () => {
    const stale = [entry({ key: 'URL', value: 'https://old.example.com' })];
    const { result, rerender } = renderHook(
      ({ entries }: { entries: ConfigEntryView[] }) => useConfigForm(entries),
      { initialProps: { entries: stale } }
    );
    act(() => result.current.handleChange('URL', 'https://new.example.com'));
    const submitted = result.current.getServiceEntries('SERVICE');

    act(() => result.current.markServiceSaved('SERVICE', submitted));
    expect(result.current.dirtyServices.has('SERVICE')).toBe(false);
    expect(result.current.values['URL']).toBe('https://new.example.com');

    rerender({ entries: [entry({ key: 'URL', value: 'https://stored.example.com' })] });
    expect(result.current.values['URL']).toBe('https://stored.example.com');
  });
});
