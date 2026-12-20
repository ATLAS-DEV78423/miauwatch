import type { PlayerMedia } from '@features/player/lib/avplay-media';
import type { SubtitleCandidateDto } from '@miauwatch/backend';
import {
  Button,
  List,
  ListItem,
  Popover,
  RadioGroup,
  type RadioOption,
  ScrollArea,
  SplitRow,
  SplitRows,
  Text,
} from '@shared/design-system';
import { languageName, MEDIA_LANGUAGES, mediaLanguage, t as translate, useT } from '@shared/i18n';
import { FocusGroup, useOptionalNavigation } from '@shared/navigation';
import { type RefObject, useEffect, useRef, useState } from 'react';

import { SheetHeader, ViewHeading } from './PlayerSheet';
import * as styles from './playerSheet.css';
import { SubtitleTiming, type SubtitleTimingCue } from './SubtitleTiming';

import ChevronRightIcon from '~icons/mdi/chevron-right';
import CaptionsIcon from '~icons/mdi/closed-caption-outline';
import SearchIcon from '~icons/mdi/magnify';
import SyncIcon from '~icons/mdi/swap-horizontal';

/** Navigation IDs inside the panel. */
const NAV = {
  close: 'subtitle-close',
  back: 'subtitle-back',
  language: 'subtitle-language',
  moreLanguages: 'subtitle-more-languages',
  allLanguages: 'subtitle-all-languages',
  search: 'subtitle-search',
  tracks: 'subtitle-tracks',
  timing: 'subtitle-timing',
} as const;

const OFF_ROW = `${NAV.language}:off`;
const languageRow = (language: string) => `${NAV.language}:${language}`;
const moreRow = (language: string) => `${NAV.allLanguages}:${language}`;

/**
 * A drill-in screen over the languages: a language's tracks, the languages without tracks, or the
 * timing. Screens stack (a language opened from More languages returns there).
 */
type Screen =
  | { kind: 'language'; language: string }
  | { kind: 'more'; languages: readonly string[] }
  | { kind: 'timing' };

interface Preferences {
  language: string;
}

const isMediaLanguage = (value: string | null | undefined): value is string =>
  !!value && (MEDIA_LANGUAGES as readonly string[]).includes(value);

function readPreferences(key: string | null): Preferences {
  const browserLanguage =
    typeof navigator === 'undefined' ? 'en' : navigator.language.split('-')[0];
  const defaults = {
    language: isMediaLanguage(browserLanguage) ? browserLanguage : 'en',
  };
  if (!key || typeof window === 'undefined') return defaults;
  try {
    const stored = JSON.parse(
      window.localStorage.getItem(`miauwatch.subtitle.${key}`) ?? 'null'
    ) as Partial<Preferences> | null;
    if (!stored) return defaults;
    return {
      language: isMediaLanguage(stored.language) ? stored.language : defaults.language,
    };
  } catch {
    return defaults;
  }
}

function savePreferences(key: string | null, preferences: Preferences): void {
  if (!key || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`miauwatch.subtitle.${key}`, JSON.stringify(preferences));
  } catch {
    // Browser storage may be unavailable; subtitle selection still works for this playback.
  }
}

/** The set without `item`. */
const without = (set: ReadonlySet<string>, item: string) => {
  const next = new Set(set);
  next.delete(item);
  return next;
};

const isLocal = (candidate: SubtitleCandidateDto) =>
  candidate.provider === 'embedded' || candidate.provider === 'torrent';

/** The tracks of each language, in the order they were found. */
function tracksByLanguage(candidates: readonly SubtitleCandidateDto[]) {
  const byLanguage = new Map<string, SubtitleCandidateDto[]>();
  for (const candidate of candidates) {
    const language = mediaLanguage(candidate.language) ?? candidate.language;
    const tracks = byLanguage.get(language);
    if (tracks) tracks.push(candidate);
    else byLanguage.set(language, [candidate]);
  }
  return byLanguage;
}

/** The profile's default first, then the rest by name in the interface language. */
function byName(languages: Iterable<string>, first: string): string[] {
  const locale = translate('meta.locale');
  return [...languages].sort(
    (left, right) =>
      Number(right === first) - Number(left === first) ||
      languageName(left).localeCompare(languageName(right), locale)
  );
}

/** Where a track comes from, as shown under it. */
function subtitlesProviderText(provider: SubtitleCandidateDto['provider']): string {
  switch (provider) {
    case 'embedded':
      return translate('subtitles.embedded');
    case 'torrent':
      return translate('subtitles.files');
    case 'http-source':
      return translate('subtitles.source');
    default:
      return translate('subtitles.online');
  }
}

/** A track as a choice: its number in the language (and SDH), with where it comes from under it. */
function trackOption(candidate: SubtitleCandidateDto, index: number): RadioOption {
  const source = subtitlesProviderText(candidate.provider);
  return {
    value: candidate.id,
    label: [
      translate('subtitles.track', { number: index + 1 }),
      candidate.hearingImpaired ? translate('subtitles.sdh') : null,
    ]
      .filter(Boolean)
      .join(' · '),
    description: [
      source,
      candidate.release && candidate.release !== 'root' ? candidate.release : null,
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

/**
 * Closed captions: a Button in the player's controls row opening a modal side sheet over the
 * player (`container`), its full height. The main screen lists Off and every language with
 * tracks; a language row chooses the language (its last used track, else its first) and, to its
 * right, opens its tracks, where more can be searched for online. More languages lists the
 * languages without tracks, each searched for online on a press; one that has tracks then works
 * like a row of the main screen, and is listed there. Back returns to the screen before, then
 * closes the panel.
 */
export function SubtitleMenu({
  searchPreferences,
  videoRef,
  subtitleCues = [],
  pendingPosition,
  candidates,
  configured,
  available,
  loading,
  searchingLanguage = null,
  message,
  selectedId,
  offset,
  onSearch,
  onSelect,
  onOffsetChange,
  preferencesKey,
  defaultLanguage,
  container,
  navId,
  onOpenChange,
}: {
  /** The trigger's navigation ID in the player's controls row. */
  navId?: string;
  /** The panel opened or closed (the player keeps its controls up while it is open). */
  onOpenChange?: (open: boolean) => void;
  /** The player, which the sheet covers the end of (also in full screen). */
  container?: HTMLElement | null;
  searchPreferences?: { language: string };
  videoRef?: RefObject<PlayerMedia | null>;
  subtitleCues?: SubtitleTimingCue[];
  pendingPosition?: number;
  candidates: SubtitleCandidateDto[];
  configured: boolean | null;
  available: boolean | null;
  /** The tracks are being looked for (the player's own search, at start or for a language). */
  loading: boolean;
  /** The language `onSearch` is looking up, while it does. */
  searchingLanguage?: string | null;
  message: string;
  selectedId: string | null;
  offset: number;
  /**
   * Looks a language's tracks up online, adding them to `candidates`; what shows stays. Resolves
   * true once the online provider answered (not when it wasn't asked, or failed).
   */
  onSearch: (language: string) => Promise<boolean> | void;
  onSelect: (id: string | null) => void;
  onOffsetChange: (offset: number) => void;
  preferencesKey: string | null;
  /** The profile's subtitle language for this title, listed first (ISO 639-1). */
  defaultLanguage?: string;
}) {
  const t = useT();
  const navigation = useOptionalNavigation();
  const [open, setOpen] = useState(false);
  const [screens, setScreens] = useState<Screen[]>([]);
  /**
   * Languages a provider answered a search for since the panel opened: only those can say nothing
   * was found (not one it couldn't search, or whose search failed).
   */
  const [searched, setSearched] = useState<ReadonlySet<string>>(new Set());
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  /** Bumped as the panel closes: a search answered after that is not this opening's. */
  const opening = useRef(0);
  useEffect(() => {
    onOpenChangeRef.current?.(open);
    if (!open) {
      opening.current++;
      setScreens([]);
      setSearched(new Set());
    }
  }, [open]);
  const [preferences, setPreferences] = useState(() => readPreferences(preferencesKey));
  const updatePreferences = (next: Preferences) => {
    setPreferences(next);
    savePreferences(preferencesKey, next);
  };

  useEffect(() => {
    setPreferences(readPreferences(preferencesKey));
  }, [preferencesKey]);

  useEffect(() => {
    if (searchPreferences) setPreferences(searchPreferences);
  }, [searchPreferences]);

  const byLanguage = tracksByLanguage(candidates);
  const selected = candidates.find(candidate => candidate.id === selectedId) ?? null;
  const showing = selected ? (mediaLanguage(selected.language) ?? selected.language) : null;
  const profileDefault = isMediaLanguage(defaultLanguage) ? defaultLanguage : preferences.language;

  /** The track last shown in each language, chosen again when its language is. */
  const lastTrack = useRef(new Map<string, string>());
  useEffect(() => {
    if (selected && showing) lastTrack.current.set(showing, selected.id);
  }, [selected, showing]);

  // Turning subtitles off leaves nothing to time
  useEffect(() => {
    if (!selectedId) setScreens(current => current.filter(screen => screen.kind !== 'timing'));
  }, [selectedId]);

  // A screen opens on its choices; coming back from it lands on the row that opened it
  const returnTo = useRef<{ id: string; part?: string }[]>([]);
  const screen = screens.length ? screens[screens.length - 1] : null;
  const depth = screens.length;
  const previousDepth = useRef(0);
  useEffect(() => {
    const deeper = depth > previousDepth.current;
    previousDepth.current = depth;
    if (deeper && screen) {
      // Timing focuses its own adjustment
      if (screen.kind === 'language') navigation?.focus(NAV.tracks);
      else if (screen.kind === 'more') navigation?.focus(NAV.allLanguages);
      return;
    }
    const target = returnTo.current.pop();
    if (target) navigation?.focus(target.id, target.part ? { part: target.part } : undefined);
    // Only a change of screen moves focus; the store's methods are stable
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depth]);
  const push = (next: Screen, from: string, part?: string) => {
    returnTo.current.push({ id: from, part });
    setScreens(current => [...current, next]);
  };
  const back = () => setScreens(current => current.slice(0, -1));
  useEffect(() => {
    if (!open) returnTo.current = [];
  }, [open]);

  /** Shows the language: its last used track, else its first plain one (not SDH), else its first. */
  const chooseLanguage = (language: string) => {
    const tracks = byLanguage.get(language);
    if (!tracks?.length) return;
    if (isMediaLanguage(language)) updatePreferences({ language });
    if (showing === language) return;
    const last = lastTrack.current.get(language);
    const track =
      tracks.find(candidate => candidate.id === last) ??
      tracks.find(candidate => !candidate.hearingImpaired) ??
      tracks[0];
    onSelect(track.id);
  };
  const search = (language: string) => {
    if (searchingLanguage === language) return;
    setSearched(current => without(current, language));
    const current = opening.current;
    // A search that throws or rejects failed: it stays one to try again
    void new Promise<boolean | void>(resolve => resolve(onSearch(language)))
      .catch(() => false)
      .then(answered => {
        if (answered && opening.current === current)
          setSearched(searched => new Set(searched).add(language));
      });
  };

  const countText = (language: string) => {
    const count = byLanguage.get(language)?.length ?? 0;
    return {
      suffix: t('subtitles.count', { count }),
      description: t('subtitles.trackCount', { count }),
    };
  };
  /** A language with tracks: chooses it, and opens its tracks to the right. */
  const trackedRow = (language: string, rowId: string) => (
    <SplitRow
      key={language}
      navId={rowId}
      kind="radio"
      label={languageName(language)}
      {...countText(language)}
      checked={showing === language}
      onActivate={() => chooseLanguage(language)}
      onOpen={() => push({ kind: 'language', language }, rowId, 'open')}
      openLabel={t('subtitles.languageTracks', { language: languageName(language) })}
    />
  );

  const label = t('subtitles.subtitles');
  const offsetText = `${offset > 0 ? '+' : ''}${Number(offset.toFixed(2))}`;

  const languages = [...byLanguage.keys()].sort(
    (left, right) =>
      Number(right === profileDefault) - Number(left === profileDefault) ||
      Number(right === showing) - Number(left === showing) ||
      languageName(left).localeCompare(languageName(right), t('meta.locale'))
  );
  const withoutTracks = () =>
    byName(
      MEDIA_LANGUAGES.filter(language => !byLanguage.has(language)),
      profileDefault
    );

  const mainScreen = (
    <>
      <div className={styles.part}>
        <FocusGroup id={NAV.language} layout="vertical">
          <SplitRows radio label={t('subtitles.language')}>
            <SplitRow
              navId={OFF_ROW}
              kind="radio"
              label={t('subtitles.off')}
              checked={selectedId === null}
              // Always passed on: turning off also cancels a search that would pick a track
              onActivate={() => onSelect(null)}
            />
            {languages.map(language => trackedRow(language, languageRow(language)))}
          </SplitRows>
        </FocusGroup>
        {loading && <Text tone="secondary">{t('subtitles.searching')}</Text>}
        <List>
          <ListItem
            navId={NAV.moreLanguages}
            title={t('subtitles.moreLanguages')}
            metadata={<ChevronRightIcon aria-hidden="true" />}
            onClick={() => push({ kind: 'more', languages: withoutTracks() }, NAV.moreLanguages)}
          />
        </List>
      </div>
      <div className={styles.part}>
        <List>
          <ListItem
            navId={NAV.timing}
            leading={<SyncIcon aria-hidden="true" />}
            title={t('subtitles.synchronize')}
            metadata={
              <>
                {selectedId && t('subtitles.offsetValue', { offset: offsetText })}
                <ChevronRightIcon aria-hidden="true" />
              </>
            }
            disabled={!selectedId}
            onClick={() => push({ kind: 'timing' }, NAV.timing)}
          />
        </List>
      </div>
    </>
  );

  const providerNote =
    configured === false ? (
      <Text tone="secondary">{t('subtitles.notConfigured')}</Text>
    ) : configured && available === false ? (
      <Text tone="secondary">{t('subtitles.providerUnavailable')}</Text>
    ) : null;

  const languageScreen = (language: string) => {
    const tracks = byLanguage.get(language) ?? [];
    const searching = searchingLanguage === language;
    const nothingOnline =
      searched.has(language) && !searching && !tracks.some(candidate => !isLocal(candidate));
    return (
      <>
        {tracks.length > 0 && (
          <RadioGroup
            navId={NAV.tracks}
            appearance="rows"
            label={t('subtitles.tracks')}
            hideLabel
            options={tracks.map(trackOption)}
            value={tracks.some(candidate => candidate.id === selectedId) ? selectedId : null}
            onChange={onSelect}
          />
        )}
        <div className={styles.online}>
          <Button
            navId={NAV.search}
            icon={<SearchIcon />}
            loading={searching}
            onClick={() => search(language)}
          >
            {searching ? t('subtitles.searching') : t('subtitles.searchOnline')}
          </Button>
          {providerNote}
          {nothingOnline && <Text tone="secondary">{t('subtitles.noneOnline')}</Text>}
        </div>
      </>
    );
  };

  const moreScreen = (moreLanguages: readonly string[]) => (
    <>
      <FocusGroup id={NAV.allLanguages} layout="vertical">
        {/* A choice once a language has tracks; only searches before that */}
        <SplitRows
          radio={moreLanguages.some(language => byLanguage.has(language))}
          label={t('subtitles.moreLanguages')}
        >
          {moreLanguages.map(language => {
            const rowId = moreRow(language);
            if (byLanguage.has(language)) return trackedRow(language, rowId);
            const searching = searchingLanguage === language;
            const noneFound = searched.has(language) && !searching;
            return (
              <SplitRow
                key={language}
                navId={rowId}
                kind="action"
                icon={<SearchIcon />}
                label={languageName(language)}
                description={
                  searching
                    ? t('subtitles.searching')
                    : noneFound
                      ? undefined
                      : t('subtitles.searchOnline')
                }
                detail={noneFound ? t('subtitles.noneFound') : undefined}
                busy={searching}
                onActivate={() => search(language)}
              />
            );
          })}
        </SplitRows>
      </FocusGroup>
      {providerNote && <div className={styles.note}>{providerNote}</div>}
    </>
  );

  const screenTitle = (current: Screen) => {
    switch (current.kind) {
      case 'language':
        return languageName(current.language);
      case 'more':
        return t('subtitles.moreLanguages');
      case 'timing':
        return t('subtitles.timingTitle');
    }
  };

  const screenContent = (current: Screen) => {
    switch (current.kind) {
      case 'language':
        return languageScreen(current.language);
      case 'more':
        return moreScreen(current.languages);
      case 'timing':
        return (
          <SubtitleTiming
            key={selectedId}
            cues={subtitleCues}
            videoRef={videoRef}
            pendingPosition={pendingPosition}
            offset={offset}
            onOffsetChange={onOffsetChange}
          />
        );
    }
  };

  return (
    <Popover
      open={open}
      onDismiss={() => (screen ? back() : setOpen(false))}
      modality="modal"
      title={screen ? screenTitle(screen) : t('subtitles.panelTitle')}
      hideTitle
      placement="sheet"
      container={container}
      initialNavId={NAV.language}
      align="end"
      size="lg"
      trigger={props => (
        <Button
          {...props}
          navId={navId}
          size="lg"
          selected={open}
          aria-label={label}
          onClick={() => setOpen(value => !value)}
        >
          {t('subtitles.trigger')}
        </Button>
      )}
    >
      <SheetHeader
        icon={<CaptionsIcon />}
        title={t('subtitles.panelTitle')}
        closeLabel={t('subtitles.close')}
        closeNavId={NAV.close}
        onClose={() => setOpen(false)}
      />
      <div className={styles.body}>
        <ScrollArea label={label}>
          {screen ? (
            <>
              <ViewHeading
                title={screenTitle(screen)}
                backLabel={t('subtitles.back')}
                backNavId={NAV.back}
                onBack={back}
              />
              {screenContent(screen)}
            </>
          ) : (
            mainScreen
          )}
          {message && (
            <div className={styles.note}>
              <Text role="status" aria-live="polite">
                {message}
              </Text>
            </div>
          )}
        </ScrollArea>
      </div>
    </Popover>
  );
}
