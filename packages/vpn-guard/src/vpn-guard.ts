import { existsSync } from 'node:fs';
import { connect } from 'node:net';

import type { ConfigVariable } from '@miauwatch/contract';

/**
 * What a service reports in its status (`details.vpn`): `disabled` when its check is turned off,
 * otherwise the result of the last check.
 */
export type VpnState = 'disabled' | 'protected' | 'unprotected';

export interface VpnGuardSettings {
  /** The check is turned off: the connection counts as protected. */
  disabled: boolean;
  /** Comma-separated public IPs that count as protected (a VPN NordVPN does not recognise). */
  knownVpnIps: string;
}

/**
 * Whether gluetun owns this process's network: `healthy` (its tunnel is up), `unhealthy` (down: its
 * firewall blocks everything) or `absent`.
 */
export type GluetunState = 'healthy' | 'unhealthy' | 'absent';

export interface VpnGuardOptions {
  /** Read on every check, so configuration changes apply without a new guard. */
  settings: () => VpnGuardSettings;
  /** Fetches and parses JSON. Defaults to `fetch`; services pass their own HTTP client. */
  fetchJson?: (url: string, init: { signal?: AbortSignal }) => Promise<unknown>;
  now?: () => number;
  /** How long the default `fetchJson` waits for NordVPN before the check counts as failed. */
  timeoutMs?: number;
  /** Detects gluetun in front of this process. Defaults to `detectGluetun`. */
  gluetun?: (signal?: AbortSignal) => Promise<GluetunState>;
  /** Whether gluetun's tunnel carries traffic. Defaults to `tunnelCarriesTraffic`. */
  reachable?: () => Promise<boolean>;
}

export const NORDVPN_INSIGHTS_URL = 'https://api.nordvpn.com/v1/helpers/ips/insights';

/** A protected result is trusted for five minutes; a failure is retried after 30 seconds. */
const PROTECTED_TTL_MS = 300_000;
const UNPROTECTED_TTL_MS = 30_000;
/**
 * Gluetun's answer is trusted for five seconds either way: its health server is local and cheap,
 * and its tunnel can drop for half a minute while it reconnects.
 */
const GLUETUN_TTL_MS = 5_000;
/** How often `watch` checks by default; cached results make most of these checks free. */
const WATCH_INTERVAL_MS = 5_000;

const DEFAULT_TIMEOUT_MS = 10_000;

/** How long a tunnel found to carry traffic is taken to still do. */
const TUNNEL_TTL_MS = 10_000;
/** Checks in a row that must get no answer before the tunnel counts as down. */
const TUNNEL_FAILURES = 2;
const TUNNEL_TIMEOUT_MS = 3_000;
/** Public resolvers, by address so no DNS is needed; gluetun checks its own health on them too. */
const TUNNEL_TARGETS = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];

/**
 * Gluetun's health server, on its loopback address by default (`HEALTH_SERVER_ADDRESS`): only a
 * process sharing gluetun's network (`network_mode: service:<gluetun>`) can reach it.
 */
export const GLUETUN_HEALTH_URL = 'http://127.0.0.1:9999/';
const GLUETUN_TIMEOUT_MS = 2_000;

/** The files Docker and Podman create at a container's root. */
const CONTAINER_MARKERS = ['/.dockerenv', '/run/.containerenv'];

/**
 * Asks gluetun's health server whether its tunnel is up: 200 healthy, 500 unhealthy, anything else
 * (nothing listening, a timeout) absent. Only inside a container, where the loopback address is the
 * container's own (or gluetun's, when shared): on a bare host another program listening on 9999
 * could pass for gluetun and turn the check off.
 */
export async function detectGluetun(
  signal?: AbortSignal,
  {
    url = GLUETUN_HEALTH_URL,
    inContainer = () => CONTAINER_MARKERS.some(marker => existsSync(marker)),
  }: { url?: string; inContainer?: () => boolean } = {}
): Promise<GluetunState> {
  if (!inContainer()) return 'absent';
  const timeout = AbortSignal.timeout(GLUETUN_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    await response.body?.cancel();
    if (response.status === 200) return 'healthy';
    if (response.status === 500) return 'unhealthy';
    return 'absent';
  } catch {
    signal?.throwIfAborted();
    return 'absent';
  }
}

/** Whether any of a few always-on hosts accepts a connection: nothing is sent to them. */
export async function tunnelCarriesTraffic({
  targets = TUNNEL_TARGETS,
  port = 443,
  timeoutMs = TUNNEL_TIMEOUT_MS,
}: { targets?: readonly string[]; port?: number; timeoutMs?: number } = {}): Promise<boolean> {
  const sockets = targets.map(host => connect({ host, port }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.any(
        sockets.map(
          socket =>
            new Promise<true>((resolve, reject) => {
              socket.once('connect', () => resolve(true));
              socket.on('error', reject);
            })
        )
      ).catch(() => false),
      new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
  }
}

/**
 * Plain `fetch`, bounded: a server that accepts the connection but never answers would otherwise
 * hold the check (and every status report waiting on it) until undici's own, much longer timeouts.
 */
const boundedFetchJson =
  (timeoutMs: number) =>
  async (url: string, init: { signal?: AbortSignal }): Promise<unknown> => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`${url} returned ${response.status}`);
    return response.json();
  };

/** Settles with `promise`, or rejects as soon as `signal` aborts. */
const abortable = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
};

/**
 * Whether this process's outbound connection goes through a VPN. Behind gluetun (its network
 * shared, as docker-compose.vpn.yml does) its health decides: gluetun's firewall drops everything
 * outside the tunnel, so a healthy gluetun is protected with any VPN provider, and NordVPN isn't
 * asked. Gluetun takes minutes to notice a VPN server that stopped answering, so a tunnel that
 * carried traffic and no longer does counts as unprotected as well: whatever waits for the network
 * waits, instead of taking every source for a dead one. Otherwise NordVPN's IP insights decide. Every service that reaches indexers, trackers or
 * peers runs its own guard, so the check follows the network the service actually uses, wherever
 * it is deployed.
 *
 * Fails closed: an error counts as unprotected, but a caller's cancellation is not cached.
 */
export class VpnGuard {
  private cached = { value: false, until: 0, knownVpnIps: '' };
  private checked = false;
  private inflight: { knownVpnIps: string; run: Promise<boolean> } | null = null;
  private readonly fetchJson: NonNullable<VpnGuardOptions['fetchJson']>;
  private readonly now: () => number;
  private readonly gluetun: NonNullable<VpnGuardOptions['gluetun']>;
  private readonly reachable: NonNullable<VpnGuardOptions['reachable']>;
  /** The tunnel's checks: `carried` once one passed, so hosts blocked for good never count. */
  private tunnel = { carried: false, failures: 0, until: 0 };

  constructor(private readonly options: VpnGuardOptions) {
    this.fetchJson = options.fetchJson ?? boundedFetchJson(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.now = options.now ?? Date.now;
    this.gluetun = options.gluetun ?? detectGluetun;
    this.reachable = options.reachable ?? tunnelCarriesTraffic;
  }

  /** The last known state; `unprotected` until the first check completes. */
  get state(): VpnState {
    if (this.options.settings().disabled) return 'disabled';
    return this.checked && this.cached.value ? 'protected' : 'unprotected';
  }

  async isProtected(signal?: AbortSignal, settings?: VpnGuardSettings): Promise<boolean> {
    const { disabled, knownVpnIps } = settings ?? this.options.settings();
    if (disabled) return true;
    if (this.cached.until > this.now() && this.cached.knownVpnIps === knownVpnIps)
      return this.cached.value;
    // A check made with draft settings (a configuration test) must not decide the live state.
    if (settings) return (await this.check(knownVpnIps, false, signal)).value;
    // Live checks share one request, so status reports and `watch` never stack them up. It runs
    // without the caller's signal: a caller that gives up stops waiting, the check still finishes
    // and is cached, and a cancellation is never taken for a failed check.
    if (!this.inflight || this.inflight.knownVpnIps !== knownVpnIps) {
      const run = this.check(knownVpnIps, true).then(({ value, gluetun }) => {
        this.cached = {
          value,
          until:
            this.now() + (gluetun ? GLUETUN_TTL_MS : value ? PROTECTED_TTL_MS : UNPROTECTED_TTL_MS),
          knownVpnIps,
        };
        this.checked = true;
        return value;
      });
      const inflight = { knownVpnIps, run };
      this.inflight = inflight;
      void run.finally(() => {
        if (this.inflight === inflight) this.inflight = null;
      });
    }
    return signal ? abortable(this.inflight.run, signal) : this.inflight.run;
  }

  /**
   * Asks gluetun, then NordVPN when gluetun isn't there; an error counts as unprotected, the
   * caller's cancellation rejects. Only a `live` check counts towards the tunnel's state.
   */
  private async check(
    knownVpnIps: string,
    live: boolean,
    signal?: AbortSignal
  ): Promise<{ value: boolean; gluetun: boolean }> {
    let gluetun: GluetunState = 'absent';
    try {
      gluetun = await this.gluetun(signal);
    } catch {
      signal?.throwIfAborted();
    }
    if (gluetun !== 'absent')
      return { value: gluetun === 'healthy' && (await this.tunnelUp(live, signal)), gluetun: true };
    return { value: await this.checkNordVpn(knownVpnIps, signal), gluetun: false };
  }

  private async tunnelUp(live: boolean, signal?: AbortSignal): Promise<boolean> {
    if (this.tunnel.until > this.now()) return true;
    const probe = this.reachable();
    const reached = await (signal ? abortable(probe, signal) : probe).catch(() => {
      signal?.throwIfAborted();
      return false;
    });
    const tunnel = reached
      ? { carried: true, failures: 0, until: this.now() + TUNNEL_TTL_MS }
      : { ...this.tunnel, failures: this.tunnel.failures + 1 };
    if (live) this.tunnel = tunnel;
    return !tunnel.carried || tunnel.failures < TUNNEL_FAILURES;
  }

  private async checkNordVpn(knownVpnIps: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const data = (await this.fetchJson(NORDVPN_INSIGHTS_URL, { signal })) as {
        protected?: boolean;
        ip?: string;
      };
      return (
        data.protected === true ||
        knownVpnIps
          .split(',')
          .map(ip => ip.trim())
          .filter(Boolean)
          .includes(data.ip ?? '')
      );
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  /**
   * Checks every `intervalMs`, calling `onChange` whenever `state` changes, so a service can push
   * its status. The first check waits for the first interval: a service checks on its own when it
   * first reports. Returns a function that stops watching.
   */
  watch(onChange: (state: VpnState) => void, intervalMs = WATCH_INTERVAL_MS): () => void {
    let last = this.state;
    const check = () =>
      this.isProtected()
        .catch(() => false)
        .then(() => {
          const next = this.state;
          if (next !== last) {
            last = next;
            onChange(next);
          }
        });
    const timer = setInterval(() => void check(), intervalMs);
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  }
}

/** The settings of a service's guard, `<PREFIX>_DISABLE_VPN_CHECK` and `<PREFIX>_KNOWN_VPN_IPS`. */
export const vpnConfigVariables = (prefix: string): ConfigVariable[] => [
  {
    key: `${prefix}_DISABLE_VPN_CHECK`,
    description:
      'Allow running without a VPN: peers and sites see your real IP. Not needed behind gluetun, which is detected',
    defaultValue: 'false',
    required: false,
    inputType: 'boolean',
    booleanStateDescriptions: {
      true: 'VPN check disabled',
      false: 'Requires a VPN-protected connection',
    },
  },
  {
    key: `${prefix}_KNOWN_VPN_IPS`,
    description: 'Comma-separated public IPs that count as VPN-protected',
    defaultValue: '',
    required: false,
    advanced: true,
    inputType: 'text',
  },
];

/** Reads a guard's settings from a service's configuration values. */
export const vpnSettingsFrom = (
  prefix: string,
  value: (key: string) => string | undefined
): VpnGuardSettings => ({
  disabled: value(`${prefix}_DISABLE_VPN_CHECK`) === 'true',
  knownVpnIps: value(`${prefix}_KNOWN_VPN_IPS`) ?? '',
});
