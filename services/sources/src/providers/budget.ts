import type { Store } from '../db/store';
import type { HttpClient } from '../http/http-client';
import type { Provider } from './types';

/** Charge live tests, fresh searches and renewals for each wire request. */
export function providerHttp(
  http: HttpClient,
  store: Store,
  provider: Provider,
  signal: AbortSignal,
  purpose: 'interactive' | 'background'
): HttpClient {
  const scoped = Object.create(http) as HttpClient;
  scoped.request = (url, options = {}) =>
    http.request(url, {
      ...options,
      ...provider.rate,
      signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
      beforeRequest: () => {
        signal.throwIfAborted();
        store.reserve(provider.id, provider.rate.dailyBudget, purpose);
      },
      maxRateWaitMs: purpose === 'interactive' ? 1000 : 0,
    });
  return scoped;
}
