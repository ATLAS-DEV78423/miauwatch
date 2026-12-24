export {
  isInternalHost,
  publicAddress,
  type ResolveHost,
  resolveHost,
} from './public-destination.js';
export {
  detectGluetun,
  GLUETUN_HEALTH_URL,
  type GluetunState,
  NORDVPN_INSIGHTS_URL,
  tunnelCarriesTraffic,
  vpnConfigVariables,
  VpnGuard,
  type VpnGuardOptions,
  type VpnGuardSettings,
  vpnSettingsFrom,
  type VpnState,
} from './vpn-guard.js';
