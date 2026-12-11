import { randomBytes } from 'crypto';

import { serviceConfiguration, transforms, variable } from '@utils/config';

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
    DOWNLOAD_ALL_SOURCE_FILES: variable({
      description:
        'Reserved for future source metadata processing: download files for all sources instead of only the top 2 per media. This setting currently has no effect.',
      booleanStateDescriptions: {
        true: 'Download metadata for all sources',
        false: 'Download metadata only for the top 2 sources',
      },
      example: 'false',
      defaultValue: 'false',
      required: false,
      transform: transforms.boolean(),
    }),
    SOURCE_ALLOWED_TRANSPORTS: variable({
      label: 'Allowed transports',
      description:
        'Server-wide ceiling on the transports searches and offers may use, whatever a viewer’s playback mode says: streaming-only asks for and offers HTTP sources only, torrent-only torrent sources only. All (the default, also when unset) leaves each viewer’s mode in charge, and background searches asking for both.',
      options: {
        all: 'All transports: each viewer’s playback mode decides',
        'streaming-only': 'Streaming only: HTTP sources, whatever a viewer prefers',
        'torrent-only': 'Torrent only: torrent sources, whatever a viewer prefers',
      },
      defaultValue: 'all',
      required: false,
      transform: transforms.enum({ values: ['all', 'streaming-only', 'torrent-only'] as const }),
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
