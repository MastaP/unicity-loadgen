import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULTS, keyHint, parseConfig } from '../../service/config.js';

const KEY = 'sk_0123456789abcdef';

test('network defaults apply when settings are unset or empty', () => {
  const testnet = parseConfig({ API_KEY: KEY, NETWORK: 'testnet' }, 'logs').config;
  assert.deepEqual(
    { countMax: testnet.countMax, countMin: testnet.countMin, intervalMaxSec: testnet.intervalMaxSec, intervalMinSec: testnet.intervalMinSec },
    DEFAULTS.testnet,
  );
  assert.deepEqual([DEFAULTS.testnet.intervalMinSec, DEFAULTS.testnet.intervalMaxSec], [0, 2], 'random gaps averaging 1 s');
  assert.deepEqual([DEFAULTS.mainnet.intervalMinSec, DEFAULTS.mainnet.intervalMaxSec], [0, 20], 'random gaps averaging 10 s');
  assert.equal(testnet.gatewayUrl, 'https://gateway.testnet2.unicity.network');
  assert.equal(testnet.logDir, 'logs');
  assert.equal(testnet.retentionDays, 14);

  // compose passes `${VAR:-}`: empty strings must mean "default", not 0.
  const mainnet = parseConfig(
    { API_KEY: KEY, COUNT_MAX: '', COUNT_MIN: ' ', INTERVAL_MAX_SEC: '', INTERVAL_MIN_SEC: '', INTERVAL_SEC: '', LOG_DIR: '', LOG_RETENTION_DAYS: '', NETWORK: 'mainnet' },
    'logs',
  ).config;
  assert.deepEqual(
    { countMax: mainnet.countMax, countMin: mainnet.countMin, intervalMaxSec: mainnet.intervalMaxSec, intervalMinSec: mainnet.intervalMinSec },
    DEFAULTS.mainnet,
  );
  assert.equal(mainnet.gatewayUrl, 'https://gateway.mainnet.unicity.network');
  assert.equal(mainnet.logDir, 'logs');
});

test('explicit settings are used as given', () => {
  const { config } = parseConfig(
    { API_KEY: ` ${KEY} `, COUNT_MAX: '9', COUNT_MIN: '4', INTERVAL_MAX_SEC: '7.5', INTERVAL_MIN_SEC: '0.5', LOG_DIR: '/logs', LOG_RETENTION_DAYS: '3', NETWORK: 'testnet' },
    'logs',
  );
  assert.deepEqual(config, {
    apiKey: KEY,
    countMax: 9,
    countMin: 4,
    gatewayUrl: 'https://gateway.testnet2.unicity.network',
    intervalMaxSec: 7.5,
    intervalMinSec: 0.5,
    logDir: '/logs',
    network: 'testnet',
    retentionDays: 3,
  });
});

test('INTERVAL_SEC, the earlier fixed interval, sets both ends unless they are given', () => {
  const fixed = parseConfig({ API_KEY: KEY, INTERVAL_SEC: '3', NETWORK: 'testnet' }, 'logs').config;
  assert.deepEqual([fixed.intervalMinSec, fixed.intervalMaxSec], [3, 3]);
  const mixed = parseConfig({ API_KEY: KEY, INTERVAL_MIN_SEC: '1', INTERVAL_SEC: '3', NETWORK: 'testnet' }, 'logs').config;
  assert.deepEqual([mixed.intervalMinSec, mixed.intervalMaxSec], [1, 3]);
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
    [{ INTERVAL_SEC: '0.01' }, /^INTERVAL_SEC/],
    [{ INTERVAL_SEC: 'fast' }, /^INTERVAL_SEC/],
    [{ INTERVAL_MIN_SEC: '-1' }, /INTERVAL_MIN_SEC must/],
    [{ INTERVAL_MAX_SEC: '0' }, /INTERVAL_MAX_SEC must/],
    [{ INTERVAL_MAX_SEC: '1', INTERVAL_MIN_SEC: '2' }, /INTERVAL_MAX_SEC must/],
    [{ INTERVAL_MAX_SEC: 'slow' }, /INTERVAL_MAX_SEC must/],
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
