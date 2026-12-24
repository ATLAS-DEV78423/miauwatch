import type { AudioSourceDto, CreatePlaybackSessionResponse } from '@miauwatch/backend';
import {
  Badge,
  Button,
  IconButton,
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
import { qualityLabel, sourceLabel } from '@shared/lib/source-quality';
import { FocusGroup, useOptionalNavigation } from '@shared/navigation';
import { useEffect, useRef, useState } from 'react';

import { SheetHeader, ViewHeading } from './PlayerSheet';
import * as styles from './playerSheet.css';
import { PeerCounts } from './SourceStats';

import ChevronRightIcon from '~icons/mdi/chevron-right';
import HeadphonesIcon from '~icons/mdi/headphones';
import InstantIcon from '~icons/mdi/lightning-bolt';
import DirectIcon from '~icons/mdi/link-variant';
import SearchIcon from '~icons/mdi/magnify';
import PlayIcon from '~icons/mdi/play';
import SyncedIcon from '~icons/mdi/sync';

export type AudioTrack = NonNullable<
  NonNullable<CreatePlaybackSessionResponse['delivery']>['audioTracks']
>[number] & {
  /** The player switches to it in place, the video playing on, with nothing reloaded. */
  switchesInPlace?: boolean;
};

/** Navigation IDs inside the panel. */
const NAV = {
  close: 'audio-close',
  back: 'audio-back',
  language: 'audio-language',
  moreLanguages: 'audio-more-languages',
  allLanguages: 'audio-all-languages',
  tracks: 'audio-tracks',
  search: 'audio-search',
  outOfSync: 'audio-out-of-sync',
  source: (id: number) => `audio-source-${id}`,
} as const;

/** A track that names no language is listed under this code. */
const UNKNOWN = 'und';

const languageRow = (language: string) => `${NAV.language}:${language}`;
const moreRow = (language: string) => `${NAV.allLanguages}:${language}`;

/** A drill-in screen: a language's tracks and sources, or the languages with neither. */
type Screen =
  | { kind: 'language'; language: string }
  | { kind: 'more'; languages: readonly string[] };

/** A channel count as its speaker layout ("5.1"); other counts as a number of channels. */
function channelLayout(channels: number | null | undefined): string | null {
  if (!channels) return null;
  const layouts: Record<number, string> = { 1: '1.0', 2: '2.0', 6: '5.1', 8: '7.1' };
  return layouts[channels] ?? translate('audio.channels', { count: channels });
}

/** The language a track is listed under. */
const trackLanguage = (language: string | null | undefined) => {
  const code = mediaLanguage(language);
  return !code || code === UNKNOWN ? UNKNOWN : code;
};

const nameOf = (language: string) =>
  language === UNKNOWN ? translate('audio.unknownLanguage') : languageName(language);

/**
 * What a track or source is, after its name: Original or Dubbed (when the title's language is
 * known) and the channel layout, e.g. "Track 1 · Original (5.1)".
 */
function audioLabel(
  name: string,
  language: string,
  channels: number | null | undefined,
  originalLanguage: string | null | undefined
): string {
  const original = mediaLanguage(originalLanguage);
  const kind =
    language !== UNKNOWN && original
      ? language === original
        ? translate('audio.original')
        : translate('audio.dubbed')
      : null;
  const layout = channelLayout(channels);
  return `${[name, kind].filter(Boolean).join(' · ')}${layout ? ` (${layout})` : ''}`;
}

/** The languages a source plays in: its file's tracks once probed, else its release name's. */
function languagesOf(source: AudioSourceDto): string[] {
  const probed = (source.audioTracks ?? []).flatMap(track => mediaLanguage(track.language) ?? []);
  return [...new Set(probed.length ? probed : source.releaseLanguages)];
}

/**
 * Whether the source's file is known not to play here in `language`: probed, with tracks in it,
 * none of which the server can deliver to this player.
 */
function cannotPlayIn(source: AudioSourceDto, language: string): boolean {
  const inLanguage = (source.audioTracks ?? []).filter(
    track => trackLanguage(track.language) === language
  );
  return inLanguage.length > 0 && inLanguage.every(track => track.playsHere === false);
}

/** The size of a file, in the units people read sizes in. */
function sizeText(bytes: number, locale: string): string {
  const gigabytes = bytes / 1024 ** 3;
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  return gigabytes >= 1
    ? `${format.format(gigabytes)} GB`
    : `${format.format(bytes / 1024 ** 2)} MB`;
}

export interface AudioMenuProps {
  /** The trigger's navigation ID in the player's controls row. */
  navId?: string;
  /** The panel opened or closed (the player keeps its controls up, and loads the sources). */
  onOpenChange?: (open: boolean) => void;
  /** The player, which the sheet covers the end of (also in full screen). */
  container?: HTMLElement | null;
  /**
   * Names the playing file (its title and source): the track last used in each language is
   * remembered for it alone.
   */
  fileKey?: string;
  /** The playing file's audio tracks; unknown until its delivery is. */
  tracks?: AudioTrack[];
  selectedTrackIndex?: number;
  onSelectTrack?: (index: number) => void;
  /** The language the title was made in, so tracks read as Original or Dubbed. */
  originalLanguage?: string | null;
  /** The profile's audio language for this title (ISO 639-1), listed first. */
  defaultLanguage?: string;
  /** The title's known sources; undefined while they load. */
  sources?: AudioSourceDto[];
  sourcesFailed?: boolean;
  /** The source playing now, left out of the alternatives. */
  currentSourceId?: number;
  /**
   * The playing session: a switch ends once another one plays, also when that is the same source
   * again (the chosen one could not play, and the player went back to it).
   */
  playbackId?: string;
  searching?: boolean;
  searchFailed?: boolean;
  /**
   * Looks for the title's sources in a language (ISO 639-1), adding them to `sources`. Resolves
   * true once the search answered.
   */
  onSearch: (language: string) => Promise<boolean> | void;
  /** Plays another source, with its audio in `language`. */
  onPlaySource: (sourceId: number, language: string) => void;
  /**
   * The playing synced track (laid in from another release) is out of sync: reported, and its
   * own release plays instead.
   */
  onReportOutOfSync?: (track: AudioTrack) => void;
}

/**
 * Audio: an IconButton in the player's controls row opening a modal side sheet over the player
 * (`container`), its full height. The main screen lists every language the title can be heard
 * in: the playing file's tracks and the other sources. A language row plays the language (its
 * last used track, else its first, else its first other source) and, to its right, opens the
 * language: its tracks, its other sources and a search for more. More languages lists the
 * languages with neither, each searched for on a press; one with sources then works like a row
 * of the main screen, and is listed there. Back returns to the screen before, then closes.
 */
export function AudioMenu({
  navId,
  onOpenChange,
  container,
  fileKey,
  tracks = [],
  selectedTrackIndex,
  onSelectTrack,
  originalLanguage,
  defaultLanguage,
  sources,
  sourcesFailed = false,
  currentSourceId,
  playbackId,
  searching = false,
  searchFailed = false,
  onSearch,
  onPlaySource,
  onReportOutOfSync,
}: AudioMenuProps) {
  const t = useT();
  const navigation = useOptionalNavigation();
  const [open, setOpen] = useState(false);
  const [screens, setScreens] = useState<Screen[]>([]);
  /**
   * The language last searched for, and those whose search answered since the panel opened: only
   * those can say nothing was found (a failed search stays one to try again).
   */
  const [searchedLanguage, setSearchedLanguage] = useState<string | null>(null);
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

  // The file's tracks and the other sources, by language
  const tracksIn = new Map<string, AudioTrack[]>();
  for (const track of tracks) {
    const language = trackLanguage(track.language);
    tracksIn.set(language, [...(tracksIn.get(language) ?? []), track]);
  }
  const alternatives = (sources ?? []).filter(source => source.id !== currentSourceId);
  const sourcesIn = new Map<string, AudioSourceDto[]>();
  for (const source of alternatives)
    for (const language of languagesOf(source))
      sourcesIn.set(language, [...(sourcesIn.get(language) ?? []), source]);
  // Sources known not to play here go last: a language plays its first source
  for (const [language, list] of sourcesIn)
    sourcesIn.set(language, [
      ...list.filter(source => !cannotPlayIn(source, language)),
      ...list.filter(source => cannotPlayIn(source, language)),
    ]);
  const available = (language: string) =>
    (tracksIn.get(language)?.length ?? 0) + (sourcesIn.get(language)?.length ?? 0);

  const selectedTrack = tracks.find(track => track.index === selectedTrackIndex);
  const playing = selectedTrack ? trackLanguage(selectedTrack.language) : null;
  const profileDefault = mediaLanguage(defaultLanguage);

  /** The track last played in each language of this file, chosen again when its language is. */
  const lastTrack = useRef({ fileKey, tracks: new Map<string, number>() });
  if (lastTrack.current.fileKey !== fileKey) lastTrack.current = { fileKey, tracks: new Map() };
  useEffect(() => {
    if (selectedTrack && playing) lastTrack.current.tracks.set(playing, selectedTrack.index);
  }, [selectedTrack, playing, fileKey]);

  /**
   * The source asked for, shown as switching while its session is requested: until another
   * session plays, whether that source or one played instead.
   */
  const [switching, setSwitching] = useState<{
    to: number;
    language: string;
    from: number | undefined;
    fromPlayback: string | undefined;
  } | null>(null);
  useEffect(() => {
    if (switching && (switching.from !== currentSourceId || switching.fromPlayback !== playbackId))
      setSwitching(null);
  }, [currentSourceId, playbackId, switching]);
  const playSource = (source: AudioSourceDto, language: string) => {
    if (switching?.to === source.id && switching.language === language) return;
    setSwitching({ to: source.id, language, from: currentSourceId, fromPlayback: playbackId });
    onPlaySource(source.id, language);
  };

  // A screen opens on its choices; coming back from it lands on the part that opened it
  const returnTo = useRef<{ id: string; part?: string }[]>([]);
  const screen = screens.length ? screens[screens.length - 1] : null;
  const depth = screens.length;
  const previousDepth = useRef(0);
  useEffect(() => {
    const deeper = depth > previousDepth.current;
    previousDepth.current = depth;
    if (deeper && screen) {
      if (screen.kind === 'more') navigation?.focus(NAV.allLanguages);
      else navigation?.focus(tracksIn.has(screen.language) ? NAV.tracks : NAV.back);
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

  /** The track a language plays: its last used one in this file, else its first. */
  const trackFor = (language: string) => {
    const inFile = tracksIn.get(language);
    const last = lastTrack.current.tracks.get(language);
    return inFile?.find(track => track.index === last) ?? inFile?.[0];
  };

  /**
   * Plays the language: its last used track, else its first, else its first other source. The
   * menu closes: the choice is made (a language's own screen picks a track or source instead).
   */
  const chooseLanguage = (language: string) => {
    setOpen(false);
    if (playing === language) return;
    const track = trackFor(language);
    if (track) {
      onSelectTrack?.(track.index);
      return;
    }
    const source = sourcesIn.get(language)?.[0];
    if (source) playSource(source, language);
  };
  const search = (language: string) => {
    if (searching) return;
    setSearchedLanguage(language);
    setSearched(current => {
      const next = new Set(current);
      next.delete(language);
      return next;
    });
    const current = opening.current;
    // A search that throws or rejects failed: it stays one to try again
    void new Promise<boolean | void>(resolve => resolve(onSearch(language)))
      .catch(() => false)
      .then(answered => {
        if (answered && opening.current === current)
          setSearched(searched => new Set(searched).add(language));
      });
  };
  const searchingIn = (language: string) => searching && searchedLanguage === language;

  /** A language that can be played: plays it, and opens it to the right. */
  const playableRow = (language: string, rowId: string) => {
    const inFile = tracksIn.get(language)?.length ?? 0;
    const elsewhere = sourcesIn.get(language)?.length ?? 0;
    return (
      <SplitRow
        key={language}
        navId={rowId}
        kind="radio"
        label={nameOf(language)}
        suffix={t('audio.count', { count: inFile + elsewhere })}
        description={[
          inFile ? t('audio.trackCount', { count: inFile }) : null,
          elsewhere ? t('audio.sourceCount', { count: elsewhere }) : null,
        ]
          .filter(Boolean)
          .join(', ')}
        detail={
          switching?.language === language
            ? t('audio.switching')
            : playing !== language && trackFor(language)?.switchesInPlace
              ? t('audio.inPlace')
              : undefined
        }
        checked={playing === language}
        onActivate={() => chooseLanguage(language)}
        onOpen={() => push({ kind: 'language', language }, rowId, 'open')}
        openLabel={t('audio.languageOptions', { language: nameOf(language) })}
      />
    );
  };

  const locale = t('meta.locale');
  const languages = [...new Set([...tracksIn.keys(), ...sourcesIn.keys()])].sort(
    (left, right) =>
      Number(right === profileDefault) - Number(left === profileDefault) ||
      Number(right === playing) - Number(left === playing) ||
      Number(left === UNKNOWN) - Number(right === UNKNOWN) ||
      nameOf(left).localeCompare(nameOf(right), locale)
  );
  const withNothing = () =>
    MEDIA_LANGUAGES.filter(language => !available(language)).sort(
      (left, right) =>
        Number(right === profileDefault) - Number(left === profileDefault) ||
        languageName(left).localeCompare(languageName(right), locale)
    );

  const failures = (
    <>
      {sourcesFailed && <Text tone="secondary">{t('audio.loadFailed')}</Text>}
      {searchFailed && (
        <Text tone="secondary" role="status">
          {t('audio.searchFailed')}
        </Text>
      )}
    </>
  );

  const mainScreen = (
    <div className={styles.part}>
      {languages.length > 0 && (
        <FocusGroup id={NAV.language} layout="vertical">
          <SplitRows radio label={t('audio.language')}>
            {languages.map(language => playableRow(language, languageRow(language)))}
          </SplitRows>
        </FocusGroup>
      )}
      {!tracks.length && <Text tone="secondary">{t('audio.noTracks')}</Text>}
      <List>
        <ListItem
          navId={NAV.moreLanguages}
          title={t('audio.moreLanguages')}
          metadata={<ChevronRightIcon aria-hidden="true" />}
          onClick={() => push({ kind: 'more', languages: withNothing() }, NAV.moreLanguages)}
        />
      </List>
      {failures}
    </div>
  );

  const trackOption = (track: AudioTrack): RadioOption => ({
    value: String(track.index),
    label: audioLabel(
      t('audio.track', { number: track.index + 1 }),
      trackLanguage(track.language),
      track.channels,
      originalLanguage
    ),
    description: track.title ?? undefined,
    metadata: track.synced ? (
      <Badge icon={<SyncedIcon />} accessibleLabel={t('audio.synced')}>
        {t('audio.syncedBadge')}
      </Badge>
    ) : track.switchesInPlace ? (
      <Badge icon={<InstantIcon />} accessibleLabel={t('audio.inPlace')}>
        {t('audio.inPlaceBadge')}
      </Badge>
    ) : undefined,
  });

  const sourceRow = (source: AudioSourceDto, language: string) => {
    const track = source.audioTracks?.find(item => mediaLanguage(item.language) === language);
    return (
      <ListItem
        key={source.id}
        navId={NAV.source(source.id)}
        leading={<PlayIcon aria-hidden="true" />}
        title={[qualityLabel(source.quality), sourceLabel(source.sourceType)]
          .filter(Boolean)
          .join(' · ')}
        description={[
          audioLabel(nameOf(language), language, track?.channels, originalLanguage),
          source.videoCodec?.toLowerCase().replace('_10bit', ' 10-bit'),
          sizeText(source.size, locale),
          cannotPlayIn(source, language) && t('audio.cannotPlayHere'),
        ]
          .filter(Boolean)
          .join(' · ')}
        metadata={
          switching?.to === source.id ? (
            t('audio.switching')
          ) : source.transport === 'http' ? (
            // A direct link has no swarm: its stored 0/0 would read as a dead torrent
            <Badge icon={<DirectIcon />} accessibleLabel={t('audio.direct')}>
              {t('audio.directBadge')}
            </Badge>
          ) : (
            <PeerCounts seeders={source.broadcasters} leechers={source.watchers} />
          )
        }
        onClick={() => playSource(source, language)}
      />
    );
  };

  const languageScreen = (language: string) => {
    const inFile = tracksIn.get(language) ?? [];
    const elsewhere = sourcesIn.get(language) ?? [];
    const busy = searchingIn(language);
    return (
      <>
        {inFile.length > 0 && (
          <div className={styles.part}>
            <RadioGroup
              navId={NAV.tracks}
              appearance="rows"
              label={t('audio.tracks')}
              hideLabel
              options={inFile.map(trackOption)}
              value={
                selectedTrack && inFile.includes(selectedTrack) ? String(selectedTrack.index) : null
              }
              onChange={value => onSelectTrack?.(Number(value))}
            />
            {selectedTrack?.synced &&
              selectedTrack.syncedFrom &&
              inFile.includes(selectedTrack) &&
              onReportOutOfSync && (
                <div className={styles.online}>
                  <Text tone="secondary">{t('audio.outOfSyncNote')}</Text>
                  <Button
                    navId={NAV.outOfSync}
                    onClick={() => {
                      onReportOutOfSync(selectedTrack);
                      setOpen(false);
                    }}
                  >
                    {t('audio.reportOutOfSync')}
                  </Button>
                </div>
              )}
          </div>
        )}
        <section className={styles.part} aria-label={t('audio.otherSources')}>
          <div className={styles.partHeading}>
            <span className={styles.partTitle}>{t('audio.otherSources')}</span>
          </div>
          {elsewhere.length > 0 && (
            <List>{elsewhere.map(source => sourceRow(source, language))}</List>
          )}
          <div className={styles.online}>
            {language !== UNKNOWN && (
              <Button
                navId={NAV.search}
                icon={<SearchIcon />}
                loading={busy}
                onClick={() => search(language)}
              >
                {busy ? t('audio.searching') : t('audio.searchSources')}
              </Button>
            )}
            {!elsewhere.length && sources && !busy && (
              <Text tone="secondary">
                {searched.has(language) ? t('audio.noneFound') : t('audio.noSources')}
              </Text>
            )}
            {failures}
          </div>
        </section>
      </>
    );
  };

  const moreScreen = (moreLanguages: readonly string[]) => (
    <>
      <FocusGroup id={NAV.allLanguages} layout="vertical">
        {/* A choice once a language has sources; only searches before that */}
        <SplitRows
          radio={moreLanguages.some(language => available(language) > 0)}
          label={t('audio.moreLanguages')}
        >
          {moreLanguages.map(language => {
            const rowId = moreRow(language);
            if (available(language)) return playableRow(language, rowId);
            const busy = searchingIn(language);
            const noneFound = searched.has(language) && !busy;
            return (
              <SplitRow
                key={language}
                navId={rowId}
                kind="action"
                icon={<SearchIcon />}
                label={languageName(language)}
                description={
                  busy ? t('audio.searching') : noneFound ? undefined : t('audio.searchSources')
                }
                detail={noneFound ? t('audio.noneFound') : undefined}
                busy={busy}
                onActivate={() => search(language)}
              />
            );
          })}
        </SplitRows>
      </FocusGroup>
      {(sourcesFailed || searchFailed) && <div className={styles.note}>{failures}</div>}
    </>
  );

  const screenTitle = (current: Screen) =>
    current.kind === 'more' ? t('audio.moreLanguages') : nameOf(current.language);

  return (
    <Popover
      open={open}
      onDismiss={() => (screen ? back() : setOpen(false))}
      modality="modal"
      title={screen ? screenTitle(screen) : t('audio.panelTitle')}
      hideTitle
      placement="sheet"
      container={container}
      initialNavId={languages.length ? NAV.language : NAV.moreLanguages}
      align="end"
      size="lg"
      trigger={props => (
        <IconButton
          {...props}
          navId={navId}
          size="lg"
          label={t('audio.trigger')}
          icon={<HeadphonesIcon />}
          selected={open}
          onClick={() => setOpen(value => !value)}
        />
      )}
    >
      <SheetHeader
        icon={<HeadphonesIcon />}
        title={t('audio.panelTitle')}
        closeLabel={t('audio.close')}
        closeNavId={NAV.close}
        onClose={() => setOpen(false)}
      />
      <div className={styles.body}>
        <ScrollArea label={t('audio.panelTitle')}>
          {screen ? (
            <>
              <ViewHeading
                title={screenTitle(screen)}
                backLabel={t('audio.back')}
                backNavId={NAV.back}
                onBack={back}
              />
              {screen.kind === 'more'
                ? moreScreen(screen.languages)
                : languageScreen(screen.language)}
            </>
          ) : (
            mainScreen
          )}
        </ScrollArea>
      </div>
    </Popover>
  );
}
