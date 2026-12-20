import { serviceConfiguration, transforms, variable } from '@utils/config';

/**
 * Playback preparation settings. The torrent engine's settings (limits, trackers, download path,
 * storage budget) belong to the media-load service, under the same keys.
 */
export const playbackConfigurationDefinition = serviceConfiguration({
  name: 'Download',
  description: 'Playback preparation: warmup buffer, video conversion and diagnostics',
  variables: {
    VIDEO_CONVERSION: variable({
      label: 'Video conversion',
      description:
        'When to convert video a client cannot decode (H.265 it cannot play or remux, 10-bit H.264 such as Hi10P anime releases) to H.264 in real time, at most 1080p and 30 fps. Automatic first plays another source that needs no conversion, when a comparable one is available, and converts only when the server has CPU to spare, at 720p when 1080p does not fit. Unset, it is automatic, or always when the older CONVERT_H265_TO_H264 is on.',
      options: {
        auto: 'Automatic: when no other source fits and the CPU has room',
        always: 'Always, whatever the server load',
        never: 'Never: another source is played instead, when there is one',
      },
      required: false,
      transform: transforms.enum({ values: ['auto', 'always', 'never'] as const }),
    }),
    CONVERT_H265_TO_H264: variable({
      label: 'Always convert H.265 and 10-bit H.264 (older setting)',
      description:
        'Older form of VIDEO_CONVERSION: on means always convert. Used only while VIDEO_CONVERSION is unset.',
      defaultValue: 'false',
      required: false,
      advanced: true,
      transform: transforms.boolean(),
    }),
    COLLECT_DIAGNOSTICS: variable({
      label: 'Collect diagnostics',
      description:
        'Record how each Watch, preload, next episode and watchlist download found and started its source (searches, choices, downloads), for the Diagnostics page. Applies at once; what was recorded is kept for 30 days.',
      booleanStateDescriptions: {
        true: 'Source journeys recorded',
        false: 'Nothing recorded',
      },
      required: false,
      defaultValue: 'false',
      example: 'true',
      transform: transforms.boolean(),
    }),
    PRELOAD_WARM_TARGET: variable({
      description: 'Amount of the beginning of a video to download before torrent warmup is ready',
      label: 'Torrent warmup buffer',
      example: '64MB',
      defaultValue: '64MB',
      required: true,
      transform: transforms.size(),
    }),
  },
});
