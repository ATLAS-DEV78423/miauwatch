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
