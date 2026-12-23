import {
  useUpdateDualSourceOfferMutation,
  useUpdateLanguagePreferencesMutation,
  useUpdatePlaybackLimitsMutation,
  useUpdateShowSourceStatsMutation,
  useUpdateWatchOnceMutation,
} from '@features/profiles/api/profiles.api';
import {
  languagePreferencesOf,
  supportsAutoSubtitles,
} from '@features/profiles/lib/language-preferences';
import type { LanguagePreferences, UserDto } from '@miauwatch/backend';
import { List, Message, Section, Select, SettingRow } from '@shared/design-system';
import type { SelectItems } from '@shared/design-system/option-list/selectItems';
import {
  INTERFACE_LANGUAGES,
  languageName,
  MEDIA_LANGUAGES,
  type MessageKey,
  ORIGINAL_LANGUAGE,
  resolveInterfaceLanguage,
  type Translate,
  useT,
} from '@shared/i18n';
import { useAppSelector } from '@store';
import { selectCurrentSessionId, selectCurrentUser } from '@store/slices/auth';
import { useRef, useState } from 'react';

import { SettingsLayout } from '../settings/SettingsLayout';

/** The select value for "no choice" (null): the device's language, or anime's fallback. */
const AUTOMATIC = 'auto';

const NAV = {
  interface: 'preferences-interface',
  audio: 'preferences-audio',
  animeAudio: 'preferences-anime-audio',
  subtitles: 'preferences-subtitles',
  autoSubtitles: 'preferences-auto-subtitles',
  animeSubtitles: 'preferences-anime-subtitles',
  watchOnce: 'preferences-watch-once',
  sourceStats: 'preferences-source-stats',
  dualSource: 'preferences-dual-source',
  maxVideoQuality: 'preferences-max-video-quality',
  maxBitrate: 'preferences-max-bitrate',
} as const;

type PlaybackLimits = Partial<Pick<UserDto, 'maxBitrateKbps' | 'maxVideoQuality'>>;

/** The select value for no limit: any picture class, the device's own bitrate. */
const NO_LIMIT = 'none';

/** The bitrates offered, in kbit/s. */
const BITRATES_KBPS = [4_000, 6_000, 8_000, 11_000, 15_000, 20_000, 30_000, 50_000];

type Kind = 'audio' | 'subtitles';
type Audience = 'default' | 'anime';

const ROWS = {
  audio: {
    default: { navId: NAV.audio, description: 'preferences.audioDescription' },
    anime: { navId: NAV.animeAudio, description: 'preferences.animeAudioDescription' },
  },
  subtitles: {
    default: { navId: NAV.subtitles, description: 'preferences.subtitlesDescription' },
    anime: { navId: NAV.animeSubtitles, description: 'preferences.animeSubtitlesDescription' },
  },
} as const satisfies Record<Kind, Record<Audience, { navId: string; description: MessageKey }>>;

/**
 * The watching profile's languages: the interface's, and the audio and subtitles titles start
 * with (anime has its own), and whether subtitles turn on by themselves. Each choice is saved as
 * soon as it is made.
 */
export default function PreferencesPage({ onDismiss }: { onDismiss: () => void }) {
  const t = useT();
  const user = useAppSelector(selectCurrentUser);
  const session = useAppSelector(selectCurrentSessionId);
  const [save, saving] = useUpdateLanguagePreferencesMutation();
  const [updateWatchOnce, savingWatchOnce] = useUpdateWatchOnceMutation();
  // The watch-once choice until its save lands, and the newest one, which a late save of an
  // older choice must not override
  const [watchOnceDraft, setWatchOnceDraft] = useState<boolean | null>(null);
  const latestWatchOnce = useRef<{ watchOnce: boolean } | null>(null);
  const [updateSourceStats, savingSourceStats] = useUpdateShowSourceStatsMutation();
  // Same as watch-once: the choice until its save lands, and the newest one
  const [sourceStatsDraft, setSourceStatsDraft] = useState<boolean | null>(null);
  const latestSourceStats = useRef<{ showSourceStats: boolean } | null>(null);
  // A server from before the setting sends no flag, and has no route to save it
  const sourceStatsSupported = typeof user?.showSourceStats === 'boolean';
  const [updateDualSource, savingDualSource] = useUpdateDualSourceOfferMutation();
  // Same as watch-once: the choice until its save lands, and the newest one
  const [dualSourceDraft, setDualSourceDraft] = useState<boolean | null>(null);
  const latestDualSource = useRef<{ dualSourceOffer: boolean } | null>(null);
  const dualSourceSupported = typeof user?.dualSourceOffer === 'boolean';
  const [updateLimits, savingLimits] = useUpdatePlaybackLimitsMutation();
  // The limits chosen until their save lands, and the newest choice
  const [limitsDraft, setLimitsDraft] = useState<PlaybackLimits | null>(null);
  const latestLimits = useRef<PlaybackLimits | null>(null);
  // A server from before the setting sends no limits, and has no route to save them
  const limitsSupported = user?.maxVideoQuality !== undefined;
  const limits = { ...user, ...limitsDraft };
  const [changed, setChanged] = useState(false);
  // Choices not yet saved. Each save replaces every preference, so later choices build on these
  // rather than on the stored profile; kept after a failure, so the next choice retries them.
  const [draft, setDraft] = useState<LanguagePreferences | null>(null);
  const latest = useRef<LanguagePreferences | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const preferences = draft ?? languagePreferencesOf(user);
  const autoSubtitlesSupported = supportsAutoSubtitles(user);
  const failed =
    saving.isError ||
    savingWatchOnce.isError ||
    savingSourceStats.isError ||
    savingDualSource.isError ||
    savingLimits.isError;

  const update = (next: LanguagePreferences) => {
    if (!session) return;
    setChanged(true);
    setDraft(next);
    latest.current = next;
    // One save at a time, so an older payload never lands after a newer one
    queue.current = queue.current.then(async () => {
      // Superseded: the newer save carries this choice too
      if (latest.current !== next) return;
      try {
        // A server from before automatic subtitles rejects preferences that carry the setting
        const { autoSubtitles, ...languages } = next;
        await save({
          session,
          preferences: autoSubtitlesSupported ? { ...languages, autoSubtitles } : languages,
        }).unwrap();
        if (latest.current === next) setDraft(null);
      } catch {
        // The message reports the failure; the draft stays for the next choice to retry
      }
    });
  };
  const changeWatchOnce = (watchOnce: boolean) => {
    if (!session) return;
    setChanged(true);
    setWatchOnceDraft(watchOnce);
    const choice = { watchOnce };
    latestWatchOnce.current = choice;
    // In the same queue as the languages: the saves land in the order they were made
    queue.current = queue.current.then(async () => {
      // Superseded: only the newest choice is saved
      if (latestWatchOnce.current !== choice) return;
      try {
        await updateWatchOnce({ session, watchOnce }).unwrap();
        if (latestWatchOnce.current === choice) setWatchOnceDraft(null);
      } catch {
        // The message reports the failure; the switch shows the choice until a later one
      }
    });
  };
  const changeDualSource = (dualSourceOffer: boolean) => {
    if (!session) return;
    setChanged(true);
    setDualSourceDraft(dualSourceOffer);
    const choice = { dualSourceOffer };
    latestDualSource.current = choice;
    queue.current = queue.current.then(async () => {
      if (latestDualSource.current !== choice) return;
      try {
        await updateDualSource({ session, dualSourceOffer }).unwrap();
        if (latestDualSource.current === choice) setDualSourceDraft(null);
      } catch {
        // The message reports the failure; the switch shows the choice until a later one
      }
    });
  };
  const changeLimits = (change: PlaybackLimits) => {
    if (!session) return;
    setChanged(true);
    // Unsaved choices go along: the newest save carries both limits
    const next = { ...latestLimits.current, ...change };
    setLimitsDraft(next);
    latestLimits.current = next;
    queue.current = queue.current.then(async () => {
      if (latestLimits.current !== next) return;
      try {
        await updateLimits({ session, limits: next }).unwrap();
        if (latestLimits.current === next) {
          setLimitsDraft(null);
          latestLimits.current = null;
        }
      } catch {
        // The message reports the failure; the selects show the choice until a later one
      }
    });
  };
  const changeSourceStats = (showSourceStats: boolean) => {
    if (!session) return;
    setChanged(true);
    setSourceStatsDraft(showSourceStats);
    const choice = { showSourceStats };
    latestSourceStats.current = choice;
    queue.current = queue.current.then(async () => {
      if (latestSourceStats.current !== choice) return;
      try {
        await updateSourceStats({ session, showSourceStats }).unwrap();
        if (latestSourceStats.current === choice) setSourceStatsDraft(null);
      } catch {
        // The message reports the failure; the switch shows the choice until a later one
      }
    });
  };
  const fromValue = (value: string) => (value === AUTOMATIC ? null : value);
  const choose = (kind: Kind, audience: Audience) => (value: string) =>
    update({ ...preferences, [kind]: { ...preferences[kind], [audience]: fromValue(value) } });

  const row = (kind: Kind, audience: Audience) => {
    const anime = audience === 'anime';
    const { navId, description } = ROWS[kind][audience];
    return (
      <SettingRow
        title={t(anime ? 'preferences.anime' : 'preferences.moviesAndShows')}
        description={t(description)}
        control={props => (
          <Select
            {...props}
            navId={navId}
            value={preferences[kind][audience] ?? AUTOMATIC}
            items={mediaLanguageItems(t, { original: kind === 'audio', anime })}
            onChange={choose(kind, audience)}
          />
        )}
      />
    );
  };

  return (
    <SettingsLayout
      title={t('preferences.title')}
      description={t('preferences.description', {
        name: user?.displayName || user?.email || '',
      })}
      onBack={onDismiss}
      backLabel={t('preferences.back')}
      initialNavId={NAV.interface}
    >
      <Section title={t('preferences.interface')}>
        <List>
          <SettingRow
            title={t('preferences.interfaceLanguage')}
            description={t('preferences.interfaceLanguageDescription')}
            control={props => (
              <Select
                {...props}
                navId={NAV.interface}
                value={preferences.interface ?? AUTOMATIC}
                items={interfaceItems(t)}
                onChange={value => update({ ...preferences, interface: fromValue(value) })}
              />
            )}
          />
          <SettingRow
            title={t('preferences.watchOnce')}
            description={t('preferences.watchOnceDescription')}
            toggle={{
              navId: NAV.watchOnce,
              checked: watchOnceDraft ?? user?.watchOnce ?? false,
              onCheckedChange: changeWatchOnce,
            }}
          />
          {sourceStatsSupported && (
            <SettingRow
              title={t('preferences.sourceStats')}
              description={t('preferences.sourceStatsDescription')}
              toggle={{
                navId: NAV.sourceStats,
                checked: sourceStatsDraft ?? user?.showSourceStats ?? false,
                onCheckedChange: changeSourceStats,
              }}
            />
          )}
        </List>
      </Section>
      {(limitsSupported || dualSourceSupported) && (
        <Section title={t('preferences.playback')}>
          <List>
            {limitsSupported && (
              <SettingRow
                title={t('preferences.maxVideoQuality')}
                description={t('preferences.maxVideoQualityDescription')}
                control={props => (
                  <Select
                    {...props}
                    navId={NAV.maxVideoQuality}
                    value={limits.maxVideoQuality ?? NO_LIMIT}
                    items={qualityItems(t)}
                    onChange={value =>
                      changeLimits({
                        maxVideoQuality:
                          value === NO_LIMIT ? null : (value as UserDto['maxVideoQuality']),
                      })
                    }
                  />
                )}
              />
            )}
            {limitsSupported && (
              <SettingRow
                title={t('preferences.maxBitrate')}
                description={t('preferences.maxBitrateDescription')}
                control={props => (
                  <Select
                    {...props}
                    navId={NAV.maxBitrate}
                    value={limits.maxBitrateKbps ? String(limits.maxBitrateKbps) : NO_LIMIT}
                    items={bitrateItems(t, limits.maxBitrateKbps ?? null)}
                    onChange={value =>
                      changeLimits({ maxBitrateKbps: value === NO_LIMIT ? null : Number(value) })
                    }
                  />
                )}
              />
            )}
            {dualSourceSupported && (
              <SettingRow
                title={t('preferences.dualSource')}
                description={t('preferences.dualSourceDescription')}
                toggle={{
                  navId: NAV.dualSource,
                  checked: dualSourceDraft ?? user?.dualSourceOffer ?? true,
                  onCheckedChange: changeDualSource,
                }}
              />
            )}
          </List>
        </Section>
      )}
      <Section title={t('preferences.audio')}>
        <List>
          {row('audio', 'default')}
          {row('audio', 'anime')}
        </List>
      </Section>
      <Section title={t('preferences.subtitles')}>
        <List>
          {autoSubtitlesSupported && (
            <SettingRow
              title={t('preferences.autoSubtitles')}
              description={t('preferences.autoSubtitlesDescription')}
              toggle={{
                navId: NAV.autoSubtitles,
                checked: preferences.autoSubtitles,
                onCheckedChange: autoSubtitles => update({ ...preferences, autoSubtitles }),
              }}
            />
          )}
          {row('subtitles', 'default')}
          {row('subtitles', 'anime')}
        </List>
      </Section>
      {changed && (
        <Message
          tone={failed ? 'danger' : 'success'}
          toneLabel={failed ? t('common.error') : undefined}
          live={failed ? 'assertive' : 'polite'}
        >
          {saving.isLoading ||
          savingWatchOnce.isLoading ||
          savingSourceStats.isLoading ||
          savingDualSource.isLoading ||
          savingLimits.isLoading
            ? t('preferences.saving')
            : failed
              ? t('preferences.saveFailed')
              : t('preferences.saved')}
        </Message>
      )}
    </SettingsLayout>
  );
}

/** The picture classes, highest first; each named by its height, as players show them. */
function qualityItems(t: Translate): SelectItems {
  return [
    { value: NO_LIMIT, label: t('preferences.anyQuality') },
    { value: '4K', label: '4K (2160p)' },
    { value: '2K', label: '1440p' },
    { value: 'FHD', label: '1080p' },
    { value: 'HD', label: '720p' },
  ];
}

/** The offered bitrates, with the saved one when it is not among them. */
function bitrateItems(t: Translate, saved: number | null): SelectItems {
  const values =
    saved && !BITRATES_KBPS.includes(saved) ? [...BITRATES_KBPS, saved] : BITRATES_KBPS;
  return [
    { value: NO_LIMIT, label: t('preferences.deviceBitrate') },
    ...[...values]
      .sort((a, b) => a - b)
      .map(kbps => ({
        value: String(kbps),
        label: t('preferences.megabits', { value: String(kbps / 1000) }),
      })),
  ];
}

function deviceLanguage(t: Translate, code: string): string {
  return t('preferences.deviceLanguage', { language: languageName(code) });
}

/** Device language first, then each interface language in its own name's translation. */
function interfaceItems(t: Translate): SelectItems {
  const device = resolveInterfaceLanguage(null, navigator.languages ?? []);
  return [
    { value: AUTOMATIC, label: deviceLanguage(t, device) },
    ...INTERFACE_LANGUAGES.map(code => ({ value: code, label: languageName(code) })),
  ];
}

function mediaLanguageItems(
  t: Translate,
  { original, anime }: { original: boolean; anime: boolean }
): SelectItems {
  const device = navigator.language?.split('-')[0] ?? 'en';
  return [
    {
      value: AUTOMATIC,
      label: anime ? t('preferences.sameAsMovies') : deviceLanguage(t, device),
    },
    ...(original ? [{ value: ORIGINAL_LANGUAGE, label: t('preferences.original') }] : []),
    ...MEDIA_LANGUAGES.map(code => ({ value: code, label: languageName(code) })).sort(
      (left, right) => left.label.localeCompare(right.label, t('meta.locale'))
    ),
  ];
}
