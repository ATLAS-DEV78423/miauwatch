import { builtForTizen } from '@shared/config/constants';

/**
 * Where to find Stremio addons that find torrents; null in the TV build, where a link would leave
 * the app for a page the remote can't use.
 */
export const STREMIO_ADDONS_URL: string | null = builtForTizen
  ? null
  : 'https://stremio-addons.net/addons?categories=torrents&sort=popular';
