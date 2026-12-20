import type { MessageSection } from '../types';

/** The player's audio panel: the file's tracks and sources in other languages. */
export const audio = {
  'audio.trigger': 'Audio',
  'audio.panelTitle': 'Audio',
  'audio.close': 'Close',
  'audio.language': 'Audio language',
  'audio.original': 'Original',
  'audio.dubbed': 'Dubbed',
  'audio.track': 'Track {number}',
  'audio.channels': '{count} channels',
  'audio.moreLanguages': 'More languages',
  'audio.noTracks': 'The audio tracks are known once the video starts.',
  'audio.searching': 'Searching…',
  'audio.searchFailed': "Couldn't search for sources. Try again later.",
  'audio.loadFailed': "Couldn't load this title's sources.",
  'audio.switching': 'Switching source…',
  'audio.cannotPlayHere': "Can't play on this device",
  'audio.inPlace': 'Switches instantly, without reloading',
  'audio.inPlaceBadge': 'Instant',
  'audio.back': 'Back',
  'audio.count': '({count})',
  'audio.trackCount': {
    one: '{count} track in this video',
    other: '{count} tracks in this video',
  },
  'audio.sourceCount': {
    one: '{count} other source',
    other: '{count} other sources',
  },
  'audio.languageOptions': '{language} tracks and sources',
  'audio.tracks': 'Audio tracks',
  'audio.otherSources': 'Other sources',
  'audio.searchSources': 'Search for sources',
  'audio.noSources': 'No other sources in this language yet.',
  'audio.noneFound': 'No sources found in this language.',
  'audio.unknownLanguage': 'Unknown language',
} satisfies MessageSection;
