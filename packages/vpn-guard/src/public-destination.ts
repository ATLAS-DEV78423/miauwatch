import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * Checks that a URL from outside (a provider's link, an addon's stream) leaves for the public
 * internet, so it can't be used to reach the LAN, the Docker network or the host itself.
 */

export type ResolveHost = (hostname: string) => Promise<LookupAddress[]>;
export const resolveHost: ResolveHost = hostname => lookup(hostname, { all: true });

const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  privateAddresses.addSubnet(address, prefix, 'ipv4');
// IPv6 must be global unicast, excluding special-use and IPv4 transition ranges.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
privateAddresses.addSubnet('2001::', 23, 'ipv6');
privateAddresses.addSubnet('2001:db8::', 32, 'ipv6');
privateAddresses.addSubnet('2002::', 16, 'ipv6');

/** Whether a hostname or address names something that isn't on the public internet. */
export function isInternalHost(raw: string): boolean {
  const host = raw
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  const family = isIP(host);
  if (family === 6) return !globalV6.check(host, 'ipv6') || privateAddresses.check(host, 'ipv6');
  if (family === 4) return privateAddresses.check(host, 'ipv4');
  return !host.includes('.') || /\.(localhost|local|internal)$/.test(host);
}

const abortable = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    // Handled even when no one waits for it any more: a lookup failing later must not go unheard.
    promise.catch(() => undefined);
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });

/**
 * Resolves `url`'s host and returns one address to connect to, once every answer is public. Mixed
 * public and private answers are refused, so a rebinding name can't pick the private one later.
 */
export async function publicAddress(
  url: URL,
  resolve: ResolveHost,
  signal: AbortSignal
): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isInternalHost(host)) throw new Error('Provider URL targets an internal address');
  signal.throwIfAborted();
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await abortable(resolve(host), signal);
  if (
    !addresses.length ||
    addresses.some(({ address }) => !isIP(address) || isInternalHost(address))
  )
    throw new Error('Provider URL resolves to an internal or invalid address');
  return addresses[0]!.address;
}
