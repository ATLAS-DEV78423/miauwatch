// Stand-in for frontend/src/shared/config/constants.ts: the TV build's values, with the server
// from res/config.txt (host.config) instead of the TV's storage. Only what the demo's modules import.
declare const host: { config(key: string): string | null };

export const builtForTizen = true;
export const API_URL: string = host.config('server') ?? '';
export const API_CREDENTIALS: RequestCredentials = 'omit';
export const IS_TIZEN = true;
export const IS_TV = true;
export const IS_SLOW_DEVICE = true;

export function webAppOrigin(): string {
  return new URL(API_URL).origin;
}
