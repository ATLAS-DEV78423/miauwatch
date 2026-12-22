import type { MessageSection } from '../types';

/** The profile menu and the Preferences page. */
export const preferences = {
  'profileMenu.label': 'Profile',
  'profileMenu.session': 'Session',
  'profileMenu.watchingNow': 'Watching now',
  'profileMenu.switch': 'Switch profile',
  'profileMenu.edit': 'Edit profile',
  'profileMenu.preferences': 'Preferences',
  'profileMenu.logout': 'Sign out',
  'preferences.title': 'Preferences',
  'preferences.description': 'Language preferences for {name} on all devices.',
  'preferences.back': 'Back to Home',
  'preferences.interface': 'Interface',
  'preferences.interfaceLanguage': 'Interface language',
  'preferences.interfaceLanguageDescription': 'Menus, buttons and messages.',
  'preferences.watchOnce': 'Watch-once downloads',
  'preferences.watchOnceDescription':
    'Download the whole file before playing and delete it when playback finishes.',
  'preferences.sourceStats': 'Live source details',
  'preferences.sourceStatsDescription':
    "While a video plays, show its source's seeders, leechers and download and upload speeds above the seek bar.",
  'preferences.dualSource': 'Search for better video quality',
  'preferences.dualSourceDescription':
    'When you choose audio other than the original, search in the background for a sharper copy of the film and switch to it with your audio synced.',
  'preferences.playback': 'Playback',
  'preferences.maxVideoQuality': 'Highest picture quality',
  'preferences.maxVideoQualityDescription':
    'Sources above it play only when there is nothing else, and the search for better video quality stops there.',
  'preferences.anyQuality': 'Any',
  'preferences.maxBitrate': 'Highest bitrate',
  'preferences.maxBitrateDescription':
    "What your connection keeps up with: sources above it play only when there is nothing else. Replaces the device's own limit.",
  'preferences.deviceBitrate': "Device's own",
  'preferences.megabits': '{value} Mbit/s',
  'preferences.audio': 'Audio',
  'preferences.subtitles': 'Subtitles',
  'preferences.moviesAndShows': 'Movies and TV shows',
  'preferences.anime': 'Anime',
  'preferences.audioDescription':
    'Playback starts in this language when an audio track is available.',
  'preferences.animeAudioDescription': 'Choose a different audio language for anime.',
  'preferences.subtitlesDescription':
    'Miauwatch looks for subtitles in this language first and offers them below the progress bar.',
  'preferences.autoSubtitles': 'Automatic subtitles',
  'preferences.autoSubtitlesDescription':
    'Subtitles in your subtitle language turn on when a title starts, unless you changed them for that title.',
  'preferences.animeSubtitlesDescription': 'Choose a different subtitle language for anime.',
  'preferences.deviceLanguage': 'Device language ({language})',
  'preferences.sameAsMovies': 'Same as movies and TV shows',
  'preferences.original': 'Original language',
  'preferences.saving': 'Saving…',
  'preferences.saved': 'Preferences saved',
  'preferences.saveFailed': "Couldn't save your preferences. Try again.",
} satisfies MessageSection;
