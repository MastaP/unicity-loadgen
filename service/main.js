// Unattended load generator: `NETWORK=testnet API_KEY=… node service/main.js`.
// Exit codes: 0 = nothing to run (no key, bad settings, logs not writable), so
// a supervisor with restart-on-failure leaves it down; 130/143 = stopped by
// SIGINT/SIGTERM; 1 = crashed.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildCommitment } from '../src/commitment.js';
import { fetchShardConfig, pollInclusionProof, submitCommitment } from '../src/gateway.js';
import { keyHint, parseConfig } from './config.js';
import { DailyLog, utcDate } from './logfile.js';
import { Service } from './service.js';

const TICK_MS = 20;
const DEFAULT_LOG_DIR = 'logs';

/**
 * Time for every scheduling decision: monotonic, so a wall-clock step (NTP at
 * boot, a resumed VM) neither stalls the schedule nor bursts it. Log lines are
 * stamped with the wall clock instead.
 *
 * @returns {number}
 */
const monotonic = () => performance.timeOrigin + performance.now();

const parsed = parseConfig(process.env, DEFAULT_LOG_DIR);
const network = parsed.network ?? '-';
/** @type {DailyLog|null} */
let log = null;

/**
 * @param {number} now
 * @param {string} message
 * @returns {string}
 */
function format(now, message) {
  return `${new Date(now).toISOString()} ${network} ${message}`;
}

/**
 * A log line: to stdout, and to the day's file once it is open. Stamped with
 * the wall clock at the time of writing.
 *
 * @param {string} message
 */
function write(message) {
  const now = Date.now();
  // Backstop for the key echoed in some error detail: it never reaches stdout or the files.
  const key = parsed.config?.apiKey;
  const line = format(now, key ? message.replaceAll(key, keyHint(key)) : message);
  process.stdout.write(`${line}\n`);
  log?.write(now, line);
}

/**
 * Trouble with the log file itself: stdout only.
 *
 * @param {string} message
 */
function report(message) {
  process.stdout.write(`${format(Date.now(), message)}\n`);
}

if (!parsed.config) {
  const now = Date.now();
  const line = format(now, `not running: ${parsed.problem}`);
  process.stdout.write(`${line}\n`);
  if (parsed.network) {
    // Leave the reason where someone reading the files will look; best effort.
    try {
      appendFileSync(join(process.env.LOG_DIR?.trim() || DEFAULT_LOG_DIR, `${network}-${utcDate(now)}.log`), `${line}\n`);
    } catch {
      // Already reported on stdout.
    }
  }
  process.exit(0);
}

const config = parsed.config;
log = new DailyLog({ dir: config.logDir, network, onError: report, retentionDays: config.retentionDays });
try {
  log.open(Date.now());
} catch (error) {
  report(`not running: cannot write logs to ${config.logDir}: ${error.message}`);
  process.exit(0);
}

let timer = null;
const service = new Service({
  config,
  onExit: async (code) => {
    clearInterval(timer);
    await log.close();
    process.exit(code);
  },
  transport: {
    build: buildCommitment,
    fetchShards: () => fetchShardConfig(config.gatewayUrl),
    now: monotonic,
    poll: (stateId, signal) => pollInclusionProof(config.gatewayUrl, config.apiKey, stateId, signal),
    submit: (commitment, signal) => submitCommitment(config.gatewayUrl, config.apiKey, commitment, signal),
  },
  write: (now, message) => write(message),
});

const crash = (error) => {
  write(`crash: ${error?.stack ?? error}`);
  process.exit(1);
};
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => service.terminate(monotonic(), signal));
}

timer = setInterval(() => service.tick(monotonic()), TICK_MS);
service.start(monotonic());
