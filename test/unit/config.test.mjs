import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULTS, keyHint, parseConfig } from '../../service/config.js';

const KEY = 'sk_0123456789abcdef';

test('network defaults apply when settings are unset or empty', () => {
  const testnet = parseConfig({ API_KEY: KEY, NETWORK: 'testnet' }, 'logs').config;
  assert.deepEqual(
    { countMax: testnet.countMax, countMin: testnet.countMin, intervalSec: testnet.intervalSec },
    DEFAULTS.testnet,
  );
  assert.equal(testnet.gatewayUrl, 'https://gateway.testnet2.unicity.network');
  assert.equal(testnet.logDir, 'logs');
  assert.equal(testnet.retentionDays, 14);

  // compose passes `${VAR:-}`: empty strings must mean "default", not 0.
  const mainnet = parseConfig({ API_KEY: KEY, COUNT_MAX: '', COUNT_MIN: ' ', INTERVAL_SEC: '', LOG_DIR: '', LOG_RETENTION_DAYS: '', NETWORK: 'mainnet' }, 'logs').config;
  assert.deepEqual({ countMax: mainnet.countMax, countMin: mainnet.countMin, intervalSec: mainnet.intervalSec }, DEFAULTS.mainnet);
  assert.equal(mainnet.gatewayUrl, 'https://gateway.mainnet.unicity.network');
  assert.equal(mainnet.logDir, 'logs');
});

test('explicit settings are used as given', () => {
  const { config } = parseConfig({ API_KEY: ` ${KEY} `, COUNT_MAX: '9', COUNT_MIN: '4', INTERVAL_SEC: '0.25', LOG_DIR: '/logs', LOG_RETENTION_DAYS: '3', NETWORK: 'testnet' }, 'logs');
  assert.deepEqual(config, {
    apiKey: KEY,
    countMax: 9,
    countMin: 4,
    gatewayUrl: 'https://gateway.testnet2.unicity.network',
    intervalSec: 0.25,
    logDir: '/logs',
    network: 'testnet',
    retentionDays: 3,
  });
});

test('a lower count of 0 is allowed, so some sends carry nothing', () => {
  const { config } = parseConfig({ API_KEY: KEY, COUNT_MAX: '3', COUNT_MIN: '0', NETWORK: 'testnet' }, 'logs');
  assert.equal(config.countMin, 0);
  assert.equal(config.countMax, 3);
});

test('a missing or blank key means not running, and names the .env variable', () => {
  for (const API_KEY of [undefined, '', '   ']) {
    const result = parseConfig({ API_KEY, NETWORK: 'mainnet' }, 'logs');
    assert.equal(result.config, undefined);
    assert.equal(result.network, 'mainnet');
    assert.match(result.problem, /no API key.*MAINNET_API_KEY/);
  }
});

test('an unknown network is refused', () => {
  for (const NETWORK of [undefined, '', 'devnet', 'toString']) {
    const result = parseConfig({ API_KEY: KEY, NETWORK }, 'logs');
    assert.equal(result.config, undefined);
    assert.equal(result.network, undefined);
    assert.match(result.problem, /NETWORK must be testnet or mainnet/);
  }
});

test('invalid settings are refused with the page limits', () => {
  const cases = [
    [{ INTERVAL_SEC: '0.01' }, /INTERVAL_SEC/],
    [{ INTERVAL_SEC: 'fast' }, /INTERVAL_SEC/],
    [{ COUNT_MIN: '-1' }, /COUNT_MIN/],
    [{ COUNT_MIN: '1.5' }, /COUNT_MIN/],
    [{ COUNT_MAX: '2', COUNT_MIN: '3' }, /COUNT_MAX/],
    [{ COUNT_MAX: '0', COUNT_MIN: '0' }, /COUNT_MAX/],
    [{ COUNT_MAX: '10001' }, /COUNT_MAX/],
    [{ LOG_RETENTION_DAYS: '0' }, /LOG_RETENTION_DAYS/],
    [{ LOG_RETENTION_DAYS: '7.5' }, /LOG_RETENTION_DAYS/],
  ];
  for (const [env, pattern] of cases) {
    const result = parseConfig({ API_KEY: KEY, NETWORK: 'testnet', ...env }, 'logs');
    assert.equal(result.config, undefined, JSON.stringify(env));
    assert.match(result.problem, pattern);
    assert.doesNotMatch(result.problem, new RegExp(KEY), 'the key never appears in a message');
  }
});

test('the key hint shows only the last 4 characters', () => {
  assert.equal(keyHint(KEY), '…cdef');
  assert.equal(keyHint('short'), '(short key)');
});
