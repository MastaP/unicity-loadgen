import { NETWORKS } from '../src/gateway.js';

/** Load settings used when the environment leaves them unset or empty. */
export const DEFAULTS = {
  mainnet: { countMax: 2, countMin: 1, intervalSec: 10 },
  testnet: { countMax: 5, countMin: 1, intervalSec: 1 },
};
export const DEFAULT_RETENTION_DAYS = 14;

/** Same limits as the page's form; counts are checked below (0 ≤ min ≤ max, 1 ≤ max). */
const MIN_INTERVAL_SEC = 0.05;
const MAX_COUNT = 10_000;

/**
 * @param {string|undefined} value
 * @returns {string}
 */
function text(value) {
  return (value ?? '').trim();
}

/**
 * Service settings from environment variables. Never throws: either `config`
 * or `problem` (why the service cannot run) is set. Empty values count as
 * unset, so compose can pass `${VAR:-}` straight through.
 *
 * @param {Record<string, string|undefined>} env
 * @param {string} defaultLogDir
 * @returns {{config?: object, problem?: string, network?: string}}
 */
export function parseConfig(env, defaultLogDir) {
  const network = text(env.NETWORK);
  if (!Object.hasOwn(NETWORKS, network)) {
    return { problem: `NETWORK must be testnet or mainnet, not "${network}"` };
  }
  const defaults = DEFAULTS[network];
  const apiKey = text(env.API_KEY);
  if (apiKey === '') {
    return { network, problem: `no API key (API_KEY; ${network.toUpperCase()}_API_KEY in .env for compose)` };
  }

  const number = (name, fallback) => (text(env[name]) === '' ? fallback : Number(text(env[name])));
  const intervalSec = number('INTERVAL_SEC', defaults.intervalSec);
  const countMin = number('COUNT_MIN', defaults.countMin);
  const countMax = number('COUNT_MAX', defaults.countMax);
  const retentionDays = number('LOG_RETENTION_DAYS', DEFAULT_RETENTION_DAYS);

  const problems = [];
  if (!Number.isFinite(intervalSec) || intervalSec < MIN_INTERVAL_SEC) {
    problems.push(`INTERVAL_SEC must be a number of seconds, at least ${MIN_INTERVAL_SEC}`);
  }
  // A minimum of 0 lets some sends carry nothing, at random; the maximum must allow some load.
  if (!Number.isInteger(countMin) || countMin < 0) {
    problems.push('COUNT_MIN must be a whole number, at least 0');
  }
  if (!Number.isInteger(countMax) || countMax < Math.max(countMin, 1) || countMax > MAX_COUNT) {
    problems.push(`COUNT_MAX must be a whole number, at least 1 and COUNT_MIN, at most ${MAX_COUNT.toLocaleString('en-US')}`);
  }
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    problems.push('LOG_RETENTION_DAYS must be a whole number, at least 1');
  }
  if (problems.length > 0) {
    return { network, problem: problems.join('; ') };
  }

  return {
    config: {
      apiKey,
      countMax,
      countMin,
      gatewayUrl: NETWORKS[network].url,
      intervalSec,
      logDir: text(env.LOG_DIR) || defaultLogDir,
      network,
      retentionDays,
    },
    network,
  };
}

/**
 * @param {string} apiKey
 * @returns {string} The key's last 4 characters, enough to tell keys apart in a log.
 */
export function keyHint(apiKey) {
  return apiKey.length > 8 ? `…${apiKey.slice(-4)}` : '(short key)';
}
