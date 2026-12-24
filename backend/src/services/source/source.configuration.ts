import { randomBytes } from 'crypto';

import type { ConfigService } from '@mytypes/configuration';
import { serviceConfiguration, transforms, variable } from '@utils/config';

/**
 * Sources per movie or episode that keep their torrent file when unset, by the title's level:
 * someone is watching it, nobody started it but someone may, or nobody is likely to.
 */
export const DEFAULT_SOURCE_FILES = { engaged: 4, notStarted: 2, unlikely: 1 } as const;

export type SourceFileCounts = { -readonly [Level in keyof typeof DEFAULT_SOURCE_FILES]: number };

/** The configured number of files each title level keeps. */
export const sourceFileCounts = (config?: Pick<ConfigService, 'get'>): SourceFileCounts => ({
  engaged: config?.get('SOURCE_FILES_ENGAGED') ?? DEFAULT_SOURCE_FILES.engaged,
  notStarted: config?.get('SOURCE_FILES_NOT_STARTED') ?? DEFAULT_SOURCE_FILES.notStarted,
  unlikely: config?.get('SOURCE_FILES_UNLIKELY') ?? DEFAULT_SOURCE_FILES.unlikely,
});

const filesVariable = (description: string, defaultValue: number) =>
  variable({
    description: `${description}. Other sources fetch theirs again when playback reaches them`,
    required: false,
    advanced: true,
    defaultValue: String(defaultValue),
    example: String(defaultValue),
    transform: transforms.number({ min: 0, integer: true }),
  });

export const sourceConfigurationDefinition = serviceConfiguration({
  name: 'Source Service',
  description: 'Torrent source discovery, scoring, and source-metadata processing settings',
  variables: {
    SOURCE_SECURITY_KEY: variable({
      description: 'Base64 AES-256 encryption key for source metadata identifiers',
      example: 'dGhpc19pc19hX3NhbXBsZV8yNTZfYml0X2tleQ==',
      defaultValue: () => randomBytes(32).toString('base64'),
      skipUserInteraction: true,
      required: true,
    }),
    SOURCE_FILES_ENGAGED: filesVariable(
      'How many sources keep their torrent file, best ranked first, for movies and episodes someone is watching (played in the last 30 days, and the next episodes of a show being watched)',
      DEFAULT_SOURCE_FILES.engaged
    ),
    SOURCE_FILES_NOT_STARTED: filesVariable(
      'How many sources keep their torrent file, best ranked first, for movies and episodes nobody started but someone may (in a list, the later episodes of a show someone watches, titles left unfinished more than 30 days ago)',
      DEFAULT_SOURCE_FILES.notStarted
    ),
    SOURCE_FILES_UNLIKELY: filesVariable(
      'How many sources keep their torrent file, best ranked first, for every other movie and episode, finished ones included',
      DEFAULT_SOURCE_FILES.unlikely
    ),
    DUPLICATE_DOWNLOAD_GRACE: variable({
      description:
        'How long a second download of a movie or episode that has a complete one waits unused before it is deleted; each title keeps the copy played last',
      required: false,
      advanced: true,
      defaultValue: '3d',
      example: '3d',
      transform: transforms.time(['h', 'd']),
    }),
    DOWNLOAD_ABANDONED_AFTER: variable({
      description:
        'How long a download waits, with nobody playing or starting any of its titles, before it is deleted; downloads on a watchlist stay',
      required: false,
      advanced: true,
      defaultValue: '14d',
      example: '14d',
      transform: transforms.time(['h', 'd']),
    }),
    WATCH_ONCE_ABANDONED_HOURS: variable({
      description:
        'Hours without a new grant or progress update before watch-once media is reclaimed',
      required: false,
      advanced: true,
      defaultValue: '48',
      example: '48',
      transform: transforms.number({ min: 1 }),
    }),
    SOURCE_PREFER_HTTP: variable({
      label: 'Prefer HTTP sources',
      description:
        'Prefer direct streams over torrents for compatible releases in the requested language. Keep torrents available as a fallback. Allowed transports still apply.',
      defaultValue: 'false',
      required: false,
      transform: transforms.boolean(),
    }),
    SOURCE_ALLOWED_TRANSPORTS: variable({
      label: 'Allowed transports',
      description:
        'The transports this server may search for and offer: http-only asks for and offers HTTP sources only (torrent is fully off), torrent-only torrent sources only. All (the default, also when unset) allows both.',
      options: {
        all: 'All transports: torrent and http sources',
        'http-only': 'HTTP only: HTTP sources, no torrent connections',
        'torrent-only': 'Torrent only: torrent sources, no http sources',
      },
      defaultValue: 'all',
      required: false,
      transform: transforms.enum({ values: ['all', 'http-only', 'torrent-only'] as const }),
    }),
    LEAK_TOLERANCE: variable({
      description: 'How long before an episode airs to begin searching for sources',
      required: false,
      defaultValue: '0d',
      example: '2d',
      transform: transforms.time(['s', 'm', 'h', 'd']),
    }),
  },
});
