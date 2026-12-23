// Export only the main function
export { type AnimeRelease, namesOtherTitle, parseAnimeRelease } from './core/anime-release';
export { extractSourceMetadata } from './core/extractor';

// Export all types
export { RELEASE_LANGUAGE_CODES, releaseLanguageCode } from './release-language';
export * from './types';

// Utility functions
export { calculateApproximateBitrate, detectAudioCodecFromChannels } from './utils';
