import { useGetConfigQuery, useSaveServiceConfigMutation } from '@features/config/api/config.api';
import { useConfigForm } from '@pages/config/hooks/useConfigForm';
import { t } from '@shared/i18n';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { parseSize, STORAGE_SETTINGS_GROUPS, storageSettingEntries } from './storageSettingsFields';

export type StorageSettingsOutcome =
  | { tone: 'success'; message: string }
  | { tone: 'danger'; message: string };

/**
 * The storage settings as a form: the stored values, edits not saved yet, and saving them. They
 * span media-load's group and the backend's source group; each group with changes is saved in
 * turn, with only these keys sent. Both keep their other settings and apply these without a
 * restart.
 */
export function useStorageSettings({
  onSaved,
  budgetBytes,
}: {
  onSaved?: () => void;
  /** The limit media-load applies now (the inventory's), which a clean field shows. */
  budgetBytes?: number;
} = {}) {
  const config = useGetConfigQuery(undefined);
  const [saveServiceConfig, saving] = useSaveServiceConfigMutation();
  const entries = useMemo(() => storageSettingEntries(config.data ?? []), [config.data]);
  const form = useConfigForm(entries);
  const [outcome, setOutcome] = useState<StorageSettingsOutcome | null>(null);
  const dirtyGroups = useMemo(
    () => STORAGE_SETTINGS_GROUPS.filter(group => form.dirtyServices.has(group)),
    [form.dirtyServices]
  );
  const hasChanges = dirtyGroups.length > 0;
  const { handleChange, getServiceEntries, markServiceSaved, dirtyFields } = form;
  // A limit just saved, shown until media-load reports it (its inventory is read again after)
  const [savedLimit, setSavedLimit] = useState<number | null>(null);
  useEffect(() => {
    if (savedLimit !== null && budgetBytes === savedLimit) setSavedLimit(null);
  }, [budgetBytes, savedLimit]);

  const change = useCallback(
    (key: string, value: string) => {
      setOutcome(null);
      handleChange(key, value);
    },
    [handleChange]
  );

  const save = useCallback(async () => {
    setOutcome(null);
    let savedAny = false;
    // One group at a time: a failure stops before the next, and the saved ones stay saved
    for (const group of dirtyGroups) {
      // Only what was changed: the others, as last read, could undo a newer value saved
      // elsewhere since
      const submitted = getServiceEntries(group).filter(entry => dirtyFields.has(entry.key));
      const response = await saveServiceConfig({ service: group, entries: submitted });
      const result = 'data' in response ? response.data : undefined;
      if (!result?.success) {
        const invalid = result?.invalidKeys ?? [];
        const failures = (result?.services ?? []).filter(item => !item.success);
        setOutcome({
          tone: 'danger',
          message: invalid.length
            ? t('storage.checkValues', { keys: invalid.join(', ') })
            : failures.length
              ? failures.map(item => item.message).join(' · ')
              : t('storage.saveFailed'),
        });
        // What did save shows on the page
        if (savedAny) onSaved?.();
        return;
      }
      // Edits made while it was saving stay to be saved
      markServiceSaved(group, submitted);
      const limit = submitted.find(entry => entry.key === 'STORAGE_THRESHOLD');
      if (limit) setSavedLimit(parseSize(limit.value));
      savedAny = true;
    }
    setOutcome({ tone: 'success', message: t('storage.saved') });
    onSaved?.();
  }, [dirtyFields, dirtyGroups, getServiceEntries, markServiceSaved, onSaved, saveServiceConfig]);

  return {
    entries,
    values: form.values,
    change,
    save,
    hasChanges,
    saving: saving.isLoading,
    outcome,
    loading: config.isLoading,
    failed: Boolean(config.error) && !config.data,
    /**
     * The limit and playback reserve (null while not a size, or to use media-load's own limit).
     * `limitBytes` is the limit typed, else the one just saved until media-load reports it, else
     * null; `formLimitBytes` is the field's value either way, for its warnings. `limitEdited`
     * says whether the limit is an edit not saved yet.
     */
    draft: {
      limitBytes: dirtyFields.has('STORAGE_THRESHOLD')
        ? parseSize(form.values['STORAGE_THRESHOLD'])
        : savedLimit,
      formLimitBytes: parseSize(form.values['STORAGE_THRESHOLD']),
      limitEdited: dirtyFields.has('STORAGE_THRESHOLD'),
      reserveBytes: parseSize(form.values['STORAGE_PLAYBACK_RESERVE']),
    },
  };
}

export type StorageSettingsForm = ReturnType<typeof useStorageSettings>;
