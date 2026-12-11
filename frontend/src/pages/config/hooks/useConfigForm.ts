import type { ConfigEntryView } from '@miauwatch/backend';
import { webAppOrigin } from '@shared/config/constants';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface FormValues {
  [key: string]: string;
}

function suggestedValue(entry: ConfigEntryView): string {
  if (entry.value) return entry.value;
  if (entry.defaultValueSource === 'browser-origin' && typeof window !== 'undefined') {
    return webAppOrigin();
  }
  return entry.isSecret ? '' : entry.value;
}

export function useConfigForm(entries: ConfigEntryView[]) {
  const initialValues = useMemo<FormValues>(() => {
    const result: FormValues = {};
    for (const entry of entries) {
      result[entry.key] = entry.isSecret ? '' : suggestedValue(entry);
    }
    return result;
  }, [entries]);

  const initialDirtyFields = useMemo(
    () =>
      new Set(
        entries
          .filter(entry => entry.defaultValueSource === 'browser-origin' && !entry.value)
          .map(entry => entry.key)
      ),
    [entries]
  );

  const [values, setValues] = useState<FormValues>(initialValues);
  // The latest values, for saves that finish after more typing
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const [dirtyFields, setDirtyFields] = useState<Set<string>>(initialDirtyFields);
  // Values a save was acknowledged for, shown until the entries are read again: the entries
  // held until then are from before the save.
  const [acknowledged, setAcknowledged] = useState<{
    entries: ConfigEntryView[];
    values: FormValues;
  }>({ entries, values: {} });
  const savedValues = acknowledged.entries === entries ? acknowledged.values : null;

  useEffect(() => {
    if (initialDirtyFields.size === 0) return;
    setDirtyFields(current => {
      const next = new Set(current);
      let changed = false;
      for (const key of initialDirtyFields) {
        if (next.has(key)) continue;
        next.add(key);
        changed = true;
      }
      return changed ? next : current;
    });
  }, [initialDirtyFields]);

  useEffect(() => {
    setValues(current => {
      const next: FormValues = {};
      let changed = false;
      for (const entry of entries) {
        const nextValue = dirtyFields.has(entry.key)
          ? (current[entry.key] ?? '')
          : entry.isSecret
            ? ''
            : (savedValues?.[entry.key] ?? suggestedValue(entry));
        next[entry.key] = nextValue;
        if (current[entry.key] !== nextValue) changed = true;
      }
      if (Object.keys(current).length !== Object.keys(next).length) changed = true;
      return changed ? next : current;
    });
  }, [entries, dirtyFields, savedValues]);

  const handleChange = useCallback((key: string, value: string) => {
    setValues(prev => ({ ...prev, [key]: value }));
    setDirtyFields(prev => new Set(prev).add(key));
  }, []);

  const getSubmittableEntries = useCallback((): { key: string; value: string }[] => {
    return entries
      .filter(entry => {
        const value = values[entry.key] ?? '';
        if (entry.isSecret) {
          // For secrets: only include if the user typed something non-empty
          return value.trim().length > 0;
        }
        // For non-secrets: only include if dirty
        return dirtyFields.has(entry.key);
      })
      .map(entry => ({ key: entry.key, value: values[entry.key] ?? '' }));
  }, [entries, values, dirtyFields]);

  const getServiceEntries = useCallback(
    (serviceGroup: string): { key: string; value: string }[] =>
      entries
        .filter(entry => entry.serviceGroup === serviceGroup)
        .filter(entry => !entry.isSecret || (values[entry.key] ?? '').trim().length > 0)
        .map(entry => ({ key: entry.key, value: values[entry.key] ?? '' })),
    [entries, values]
  );

  const dirtyServices = useMemo(
    () =>
      new Set(entries.filter(entry => dirtyFields.has(entry.key)).map(entry => entry.serviceGroup)),
    [dirtyFields, entries]
  );

  /**
   * The group's values were saved. With `submitted` (what the save sent), a value edited again
   * while the save was under way stays dirty: only keys still holding what was sent are cleared.
   */
  const markServiceSaved = useCallback(
    (serviceGroup: string, submitted?: { key: string; value: string }[]) => {
      const sent = submitted && new Map(submitted.map(entry => [entry.key, entry.value]));
      const saved = (entry: ConfigEntryView) => {
        const current = valuesRef.current[entry.key] ?? '';
        if (!sent || sent.get(entry.key) === current) return true;
        // A blank secret is left out of a save and keeps its stored value: unchanged, unless
        // something was typed into it while the save ran.
        return entry.isSecret && !sent.has(entry.key) && current.trim() === '';
      };
      const serviceEntries = entries.filter(
        entry => entry.serviceGroup === serviceGroup && saved(entry)
      );
      const serviceKeys = new Set(serviceEntries.map(entry => entry.key));
      setAcknowledged(current => {
        const values = current.entries === entries ? { ...current.values } : {};
        for (const entry of serviceEntries) {
          // What the save sent; without it, what the form holds
          if (!entry.isSecret)
            values[entry.key] = sent?.get(entry.key) ?? valuesRef.current[entry.key] ?? '';
        }
        return { entries, values };
      });
      setDirtyFields(current => new Set([...current].filter(key => !serviceKeys.has(key))));
      setValues(current => {
        const next = { ...current };
        for (const entry of serviceEntries) {
          if (entry.isSecret) next[entry.key] = '';
        }
        return next;
      });
    },
    [entries]
  );

  const reset = useCallback(() => {
    setValues(initialValues);
    setDirtyFields(initialDirtyFields);
  }, [initialDirtyFields, initialValues]);

  return {
    values,
    dirtyFields,
    dirtyServices,
    handleChange,
    getSubmittableEntries,
    getServiceEntries,
    markServiceSaved,
    reset,
  };
}
