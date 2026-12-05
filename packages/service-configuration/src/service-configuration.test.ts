import assert from 'node:assert/strict';
import test from 'node:test';

import type { ServiceConfigSchema } from '@miauwatch/contract';

import {
  isAllowedProviderUrl,
  isPublicConfigUrl,
  ServiceConfiguration,
} from './service-configuration.js';

const schema: ServiceConfigSchema = {
  groups: [
    {
      id: 'PROVIDER',
      name: 'Provider',
      description: 'Configuration test fixture',
      variables: [
        {
          key: 'API_URL',
          description: 'Provider URL',
          required: false,
          inputType: 'text',
          defaultValue: 'https://default.example',
        },
        {
          key: 'API_TOKEN',
          description: 'Provider token',
          required: true,
          inputType: 'password',
          secret: true,
        },
      ],
    },
  ],
};

test('tests complete snapshots without changing active in-memory configuration', async () => {
  const config = new ServiceConfiguration({ schema });
  config.registerProber({ test: async () => ({ success: true, message: 'ok' }) });

  const result = await config.test({ API_URL: 'https://test.example', API_TOKEN: 'candidate' });

  assert.equal(result.success, true);
  assert.equal(result.mode, 'live');
  assert.equal(config.resolve('API_TOKEN'), '');
  assert.equal(config.state, 'standby');
});

test('activates backend snapshots in memory and becomes ready', async () => {
  const config = new ServiceConfiguration({ schema });
  config.registerProber({
    test: async () => ({ success: true, message: 'tested' }),
    activate: async () => ({ success: true, message: 'activated' }),
  });

  const result = await config.applyRemote({ API_URL: 'https://api.example', API_TOKEN: 'secret' });

  assert.deepEqual(result, {
    success: true,
    activated: true,
    test: { success: true, mode: 'live', message: 'activated' },
  });
  assert.equal(config.resolve('API_TOKEN'), 'secret');
  assert.equal(config.ready, true);
});

test('clears active values and returns to standby for rollback to an unconfigured state', async () => {
  const config = new ServiceConfiguration({ schema });
  config.registerProber({
    test: async () => ({ success: true, message: 'tested' }),
    activate: async () => ({ success: true, message: 'activated' }),
  });
  await config.applyRemote({ API_URL: 'https://api.example', API_TOKEN: 'secret' });

  assert.deepEqual(await config.clearRemote(), { success: true, activated: false });
  assert.deepEqual(config.values, {});
  assert.equal(config.state, 'standby');
});

test('retains the previous active snapshot when a candidate activation fails', async () => {
  const config = new ServiceConfiguration({ schema });
  config.registerProber({
    test: async () => ({ success: true, message: 'tested' }),
    activate: async values =>
      values.API_TOKEN === 'bad-token'
        ? { success: false, message: 'rejected' }
        : { success: true, message: 'activated' },
  });

  await config.applyRemote({ API_URL: 'https://api.example', API_TOKEN: 'good-token' });
  const rejected = await config.applyRemote({
    API_URL: 'https://api.example',
    API_TOKEN: 'bad-token',
  });

  assert.equal(rejected.success, false);
  assert.equal(config.resolve('API_TOKEN'), 'good-token');
  assert.equal(config.state, 'ready');
});

test('rejects missing required configuration before probing', async () => {
  const config = new ServiceConfiguration({ schema });
  const probe = { test: async () => ({ success: true, message: 'ok' }) };
  config.registerProber(probe);

  const result = await config.applyRemote({ API_URL: 'https://api.example' });

  assert.equal(result.success, false);
  assert.deepEqual(result.test?.invalidKeys, ['API_TOKEN']);
});

test('config URL guard allows https and loopback http but rejects internal destinations', () => {
  for (const value of [
    'https://api.example/v3',
    'http://127.0.0.1:8080/api',
    'http://localhost:8191',
    'http://[::1]:8191',
  ])
    assert.equal(isPublicConfigUrl(value), true, value);
  for (const value of [
    'http://api.example',
    'https://127.0.0.1/secret',
    'https://10.0.0.5',
    'https://172.16.0.1',
    'https://192.168.1.1',
    'https://169.254.169.254/latest/meta-data',
    'https://metadata.google.internal/',
    'https://[fc00::1]/',
    'https://[::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://localhost/',
    'ftp://api.example',
    'not a url',
  ])
    assert.equal(isPublicConfigUrl(value), false, value);
});

test('provider URL guard only accepts internal mocks with the explicit E2E opt-in', () => {
  assert.equal(isAllowedProviderUrl('https://api.example/v3'), true);
  assert.equal(isAllowedProviderUrl('http://127.0.0.1:9117'), false);
  assert.equal(isAllowedProviderUrl('http://tmdb-mock/3'), false);
  process.env.MIAUWATCH_ALLOW_INTERNAL_PROVIDER_URLS = 'true';
  try {
    assert.equal(isAllowedProviderUrl('http://tmdb-mock/3'), true);
    assert.equal(isAllowedProviderUrl('http://127.0.0.1:9117'), true);
    assert.equal(isAllowedProviderUrl('ftp://tmdb-mock/3'), false);
  } finally {
    delete process.env.MIAUWATCH_ALLOW_INTERNAL_PROVIDER_URLS;
  }
});

test('marks URL config values pointing at internal hosts as invalid', () => {
  const config = new ServiceConfiguration({ schema });

  assert.deepEqual(config.validate({ API_URL: 'https://api.example' }), []);
  assert.deepEqual(config.validate({ API_URL: 'http://127.0.0.2/token' }), ['API_URL']);
  assert.deepEqual(config.validate({ API_URL: 'http://192.168.0.10' }), ['API_URL']);
  assert.deepEqual(config.validate({ API_URL: 'https://metadata.google.internal' }), ['API_URL']);
});
