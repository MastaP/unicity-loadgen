import { LoadRun, randomInt } from '../src/engine.js';
import { keyHint } from './config.js';

/** Wait before asking for the shard configuration again after a failure. */
export const SHARD_RETRY_MS = 30_000;
/** Wait after a rejected key (401) or expired subscription (402) before trying again. */
export const KEY_RECHECK_MS = 5 * 60_000;
/** On SIGTERM/SIGINT, how long proofs already due may still arrive before they are dropped. */
export const DRAIN_MS = 10_000;
/** Rate limiting counts as over after this long without a 429. */
export const RATE_LIMIT_QUIET_MS = 30_000;
/** Individual problem lines (proof timeouts, failed requests…) written per minute; the rest are counted. */
export const PROBLEM_LINES_PER_MINUTE = 10;

const MINUTE_MS = 60_000;
const FATAL_KINDS = new Set(['expired', 'unauthorized']);
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };

/**
 * Short name for a submission outcome other than acceptance.
 *
 * @param {object} event
 * @returns {string}
 */
function outcomeLabel(event) {
  if (event.kind === 'ok') {
    return event.status;
  }
  if (event.kind === 'http') {
    return `http ${event.httpStatus}`;
  }
  return event.kind;
}

/**
 * @param {Map<string, number>} map
 * @param {string} key
 */
function increment(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/**
 * @param {Map<string, number>} map
 * @returns {number}
 */
function sum(map) {
  let n = 0;
  for (const v of map.values()) {
    n += v;
  }
  return n;
}

/**
 * @param {Map<string, number>} map
 * @returns {string} e.g. "network 2, http 500 1"
 */
function breakdown(map) {
  return [...map].map(([label, n]) => `${label} ${n}`).join(', ');
}

/**
 * @param {number} ms
 * @returns {string}
 */
function secs(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * @param {number} ms
 * @returns {string} e.g. "2d 03:04:05"
 */
function duration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86_400);
  const hms = [Math.floor(total / 3600) % 24, Math.floor(total / 60) % 60, total % 60].map((n) => String(n).padStart(2, '0')).join(':');
  return days > 0 ? `${days}d ${hms}` : hms;
}

/**
 * @param {number[]} values Sorted ascending, non-empty.
 * @param {number} p
 * @returns {number}
 */
function percentile(values, p) {
  return values[Math.min(values.length - 1, Math.max(0, Math.ceil((p / 100) * values.length) - 1))];
}

/**
 * @param {string|undefined} stateId
 * @returns {string}
 */
function shortState(stateId) {
  return stateId ? `0x${stateId.slice(0, 12)}…` : '?';
}

function newTally() {
  return { abandoned: 0, accepted: 0, errors: new Map(), included: 0, latencies: [], limited: 0, mismatches: 0, proofErrors: 0, sent: 0, suppressed: 0, timeouts: 0, written: 0 };
}

/**
 * The unattended load generator: keeps a `LoadRun` going (period 0), pauses
 * and re-checks after a rejected key, and turns what happens into log lines.
 * Driven by `tick(now)` every few tens of milliseconds; every decision is made
 * against that `now`, so tests drive it with a fake clock.
 *
 * States: shards (waiting for the shard configuration) → running ⇄ paused (key
 * rejected) → stopping → exited.
 */
export class Service {
  /**
   * @param {object} options
   * @param {object} options.config From `parseConfig`.
   * @param {object} options.transport `{ build, submit(commitment, signal), poll(stateId, signal), fetchShards(), now() }`.
   * @param {(now: number, message: string) => void} options.write Writes one log line.
   * @param {(code: number) => void} options.onExit Called once, when the service has stopped.
   */
  constructor({ config, transport, write, onExit }) {
    this.config = config;
    this.transport = transport;
    this.write = write;
    this.onExit = onExit;

    this.state = 'idle';
    this.startedAt = null;
    this.allShards = [];
    this.fetching = false;
    this.nextShardTryAt = 0;
    this.run = null;
    this.resumeAt = null;
    this.abandonAt = null;
    this.stopReason = null;
    this.exitCode = 0;

    /** Sends finished by earlier runs, so send numbers keep counting across runs. */
    this.sendsBefore = 0;
    this.sendOffset = 0;
    /** Sends whose submissions are not all answered yet. @type {Map<number, object>} */
    this.sends = new Map();
    /** Set when the current run met a 401/402; holds its label. */
    this.fatalSeen = null;
    /** Reason the key was last rejected, while it still is. */
    this.keyRejected = null;
    /** After a rejected key: send one probe commitment at a time, nothing else, until one is accepted. */
    this.probing = false;
    this.probeInFlight = false;
    this.nextProbeAt = 0;
    /** @type {{mode: string, since: number, count: number}|null} */
    this.limited = null;
    this.lastLimitedAt = 0;
    this.lastRemaining = null;

    this.minute = 0;
    this.tally = newTally();
    this.totals = newTally();
  }

  /**
   * @param {number} now
   */
  start(now) {
    const c = this.config;
    this.startedAt = now;
    this.minute = Math.floor(now / MINUTE_MS);
    const gap = c.intervalMinSec === c.intervalMaxSec ? `${c.intervalMinSec}s` : `${c.intervalMinSec}–${c.intervalMaxSec}s`;
    this.write(now, `start: ${c.gatewayUrl} · ${c.countMin}–${c.countMax} every ${gap} · key ${keyHint(c.apiKey)}`);
    this.state = 'shards';
    this.nextShardTryAt = now;
    this.tick(now);
  }

  /**
   * @param {number} now
   */
  tick(now) {
    this.rollMinute(now);
    if (this.state === 'shards' && !this.fetching && now >= this.nextShardTryAt) {
      this.loadShards();
    } else if (this.state === 'paused' && now >= this.resumeAt) {
      this.startRun(now, true);
    } else if (this.state === 'running' || this.state === 'stopping') {
      this.run.tick(now);
      // The tick may have ended the run (and with it, while stopping, the service).
      if (this.state === 'stopping' && this.run.phase !== 'done' && now >= this.abandonAt) {
        this.run.abandon(now);
      }
    }
    if (this.limited && now - this.lastLimitedAt >= RATE_LIMIT_QUIET_MS) {
      this.write(now, `rate limiting over: ${this.limited.count} rejected with 429 in ${duration(this.lastLimitedAt - this.limited.since)}`);
      this.limited = null;
    }
  }

  /**
   * First signal: stop sending, give proofs already due `DRAIN_MS`, then stop.
   * A second signal drops what is still under way at once.
   *
   * @param {number} now
   * @param {string} signal
   */
  terminate(now, signal) {
    if (this.state === 'exited') {
      return;
    }
    if (this.state === 'stopping') {
      if (this.run && this.run.phase !== 'done') {
        this.run.abandon(now);
      }
      return;
    }
    this.exitCode = EXIT_CODES[signal] ?? 143;
    this.stopReason = signal;
    const wasRunning = this.state === 'running';
    this.state = 'stopping';
    if (wasRunning) {
      this.write(now, `${signal}: stopping; proofs already due get ${secs(DRAIN_MS)}`);
      this.abandonAt = now + DRAIN_MS;
      // A run already draining (after a 401) keeps draining until abandonAt;
      // stopping it again would drop its proofs at once.
      if (this.run.phase === 'running') {
        // Ends the run at once when nothing is under way; onRunDone then finishes.
        this.run.stop(now, signal);
      }
    } else {
      this.finish(now);
    }
  }

  async loadShards() {
    this.fetching = true;
    let result = null;
    let failure = null;
    try {
      result = await this.transport.fetchShards();
    } catch (error) {
      failure = error;
    }
    this.fetching = false;
    const now = this.transport.now();
    if (this.state !== 'shards') {
      return;
    }
    if (failure) {
      this.write(now, `shard config failed: ${String(failure?.message ?? failure)}; retrying in ${secs(SHARD_RETRY_MS)}`);
      this.nextShardTryAt = now + SHARD_RETRY_MS;
      return;
    }
    this.allShards = result.prefixes;
    this.write(
      now,
      result.prefixes.length > 0
        ? `shards: ${result.prefixes.length} (${result.prefixes.join(' ')})`
        : `shards: none listed (mode ${result.mode}); shards not tracked`,
    );
    this.startRun(now, false);
  }

  /**
   * @param {number} now
   * @param {boolean} recheck After a rejected key: probe with single commitments until one is accepted.
   */
  startRun(now, recheck) {
    const { countMax, countMin, intervalMaxSec, intervalMinSec } = this.config;
    this.probing = recheck;
    this.probeInFlight = false;
    this.nextProbeAt = now;
    const run = new LoadRun({
      allShards: this.allShards,
      intervalMaxMs: intervalMaxSec * 1000,
      intervalMinMs: intervalMinSec * 1000,
      max: countMax,
      min: countMin,
      onEvent: (event) => {
        if (this.run === run) {
          this.onEvent(event);
        }
      },
      onPhase: () => {
        if (this.run === run && run.phase === 'done') {
          this.onRunDone(run);
        }
      },
      periodMs: 0,
      pickCount: () => this.pickCount(countMin, countMax),
      targets: [],
      transport: { build: this.transport.build, now: this.transport.now, poll: this.transport.poll, submit: this.transport.submit },
    });
    this.run = run;
    this.sendOffset = this.sendsBefore;
    this.fatalSeen = null;
    this.state = 'running';
    run.start(now);
  }

  /**
   * Commitments for the next send: the configured range, or while probing a
   * rejected key one probe when due and none otherwise.
   *
   * @param {number} countMin
   * @param {number} countMax
   * @returns {number}
   */
  pickCount(countMin, countMax) {
    if (!this.probing) {
      return randomInt(countMin, countMax);
    }
    if (this.probeInFlight || this.transport.now() < this.nextProbeAt) {
      return 0;
    }
    this.probeInFlight = true;
    return 1;
  }

  /**
   * @param {LoadRun} run
   */
  onRunDone(run) {
    const now = run.endedAt;
    this.sendsBefore = this.sendOffset + run.sendCount;
    for (const [send, group] of this.sends) {
      this.writeSend(now, send, group);
    }
    this.sends.clear();

    if (this.state === 'stopping') {
      this.finish(now);
      return;
    }
    this.run = null;
    if (this.fatalSeen) {
      const again = this.keyRejected !== null;
      this.keyRejected = this.fatalSeen;
      this.write(
        now,
        again
          ? `key still rejected (${this.fatalSeen}); next check in ${KEY_RECHECK_MS / 60_000} min`
          : `key rejected (${this.fatalSeen}): sending paused; checking again every ${KEY_RECHECK_MS / 60_000} min`,
      );
      this.state = 'paused';
      this.resumeAt = now + KEY_RECHECK_MS;
      return;
    }
    // A period-0 run only ends on a stop; restart after a pause rather than spin if that ever changes.
    this.write(now, `run ended (${run.stopReason}); starting again in ${secs(SHARD_RETRY_MS)}`);
    this.state = 'paused';
    this.resumeAt = now + SHARD_RETRY_MS;
  }

  /**
   * @param {object} event From the run.
   */
  onEvent(event) {
    const now = event.at;
    const t = this.tally;
    if (event.op === 'submit') {
      this.onSubmit(event);
    } else if (event.kind === 'included') {
      t.included++;
      t.latencies.push(event.ms);
      if (event.shard !== null && event.proofShard !== undefined && event.proofShard !== event.shard) {
        t.mismatches++;
        this.problem(now, `shard mismatch: #${event.seq} built for shard ${event.shard}, proof from shard ${event.proofShard}, state ${shortState(event.stateId)}`);
      }
    } else if (event.kind === 'proof-timeout') {
      t.timeouts++;
      this.problem(now, `proof timeout: #${event.seq} shard ${event.shard ?? '?'} state ${shortState(event.stateId)}`);
    } else if (event.op === 'proof') {
      t.proofErrors++;
      this.problem(now, `proof request failed: #${event.seq} shard ${event.shard ?? '?'} state ${shortState(event.stateId)}: ${outcomeLabel(event)}${event.detail ? ` (${event.detail})` : ''}`);
    } else if (event.kind === 'abandoned') {
      t.abandoned++;
    }
  }

  /**
   * @param {object} event A submit event.
   */
  onSubmit(event) {
    const now = event.at;
    const t = this.tally;
    t.sent++;
    if (event.remaining != null) {
      this.lastRemaining = event.remaining;
    }
    const send = this.sendOffset + event.send;
    let group = this.sends.get(send);
    if (!group) {
      group = { accepted: 0, answered: 0, dropped: 0, errors: new Map(), limited: 0, size: event.sendSize };
      this.sends.set(send, group);
    }
    group.answered++;

    if (event.kind === 'abandoned') {
      // Cancelled by a stop before the gateway answered.
      t.abandoned++;
      group.dropped++;
    } else if (event.kind === 'ok' && event.accepted) {
      t.accepted++;
      group.accepted++;
      if (this.keyRejected) {
        this.write(now, 'key accepted again: sending resumed');
        this.keyRejected = null;
      }
      this.probing = false;
      this.probeInFlight = false;
    } else if (event.kind === 'rate-limited') {
      t.limited++;
      group.limited++;
      this.noteRateLimit(event);
    } else {
      const label = outcomeLabel(event);
      increment(t.errors, label);
      increment(group.errors, label);
      if (FATAL_KINDS.has(event.kind)) {
        this.fatalSeen = event.kind === 'unauthorized' ? '401' : '402 subscription expired';
      } else {
        this.problem(now, `submit failed: #${event.seq} shard ${event.shard ?? '?'} state ${shortState(event.stateId)}: ${label}${event.detail ? ` (${event.detail})` : ''}`);
      }
    }
    if (this.probing && this.probeInFlight && event.kind !== 'abandoned') {
      this.probeInFlight = false;
      if (!FATAL_KINDS.has(event.kind)) {
        // Neither accepted (that ended probing above) nor rejected: the key is still unproven.
        this.nextProbeAt = now + KEY_RECHECK_MS;
        this.write(now, `key check inconclusive (${outcomeLabel(event)}); next check in ${KEY_RECHECK_MS / 60_000} min`);
      }
    }

    if (group.answered === group.size) {
      this.writeSend(now, send, group);
      this.sends.delete(send);
    }
  }

  /**
   * @param {object} event A 429 submit event.
   */
  noteRateLimit(event) {
    const mode = event.blocked ? 'blocked' : 'throttled';
    this.lastLimitedAt = event.at;
    if (this.limited?.mode !== mode) {
      const retry = typeof event.retryAfter === 'number' ? `${event.retryAfter}s` : event.retryAfterRaw;
      this.write(event.at, mode === 'blocked' ? 'rate limited: 429 without Retry-After (key blocked)' : `rate limited: 429, Retry-After ${retry} (throttled)`);
      this.limited = { count: this.limited?.count ?? 0, mode, since: this.limited?.since ?? event.at };
    }
    this.limited.count++;
  }

  /**
   * @param {number} now
   * @param {number} send
   * @param {object} group
   */
  writeSend(now, send, group) {
    const parts = [];
    if (group.accepted > 0) {
      parts.push(`${group.accepted} accepted`);
    }
    if (group.limited > 0) {
      parts.push(`${group.limited} rate-limited`);
    }
    const errors = sum(group.errors);
    if (errors > 0) {
      parts.push(`${errors} ${errors === 1 ? 'error' : 'errors'} (${breakdown(group.errors)})`);
    }
    const dropped = group.dropped + group.size - group.answered;
    if (dropped > 0) {
      parts.push(`${dropped} dropped`);
    }
    this.write(now, `send #${send}: ${group.size} sent → ${parts.join(', ')}`);
  }

  /**
   * One line about one commitment, within the per-minute allowance.
   *
   * @param {number} now
   * @param {string} message
   */
  problem(now, message) {
    if (this.tally.written < PROBLEM_LINES_PER_MINUTE) {
      this.tally.written++;
      this.write(now, message);
    } else {
      this.tally.suppressed++;
    }
  }

  /**
   * @param {object} t
   * @param {boolean} withQuota
   * @returns {string}
   */
  summary(t, withQuota) {
    const errors = sum(t.errors);
    const parts = [`sent ${t.sent}`, `accepted ${t.accepted}`, `included ${t.included}`, `429 ${t.limited}`, `errors ${errors}${errors > 0 ? ` (${breakdown(t.errors)})` : ''}`, `proof timeouts ${t.timeouts}`];
    if (t.latencies.length > 0) {
      const sorted = [...t.latencies].sort((a, b) => a - b);
      parts.push(`proof p50 ${secs(percentile(sorted, 50))} p95 ${secs(percentile(sorted, 95))}`);
    }
    if (t.proofErrors > 0) {
      parts.push(`proof request errors ${t.proofErrors}`);
    }
    if (t.mismatches > 0) {
      parts.push(`shard mismatches ${t.mismatches}`);
    }
    if (t.abandoned > 0) {
      parts.push(`dropped ${t.abandoned}`);
    }
    if (t.suppressed > 0) {
      parts.push(`${t.suppressed} problem lines not shown`);
    }
    if (withQuota && this.lastRemaining !== null) {
      parts.push(`quota ${this.lastRemaining.toLocaleString('en-US')}`);
    }
    return parts.join(' · ');
  }

  /**
   * Write the finished minute's line (if anything happened in it) and fold it into the totals.
   *
   * @param {number} now
   */
  rollMinute(now) {
    const minute = Math.floor(now / MINUTE_MS);
    if (minute <= this.minute) {
      return;
    }
    const t = this.tally;
    if (t.sent + t.included + t.timeouts + t.proofErrors + t.abandoned > 0) {
      this.write(now, `minute: ${this.summary(t, true)}`);
    }
    this.foldIntoTotals();
    this.minute = minute;
  }

  foldIntoTotals() {
    const t = this.tally;
    const all = this.totals;
    for (const key of ['abandoned', 'accepted', 'included', 'limited', 'mismatches', 'proofErrors', 'sent', 'suppressed', 'timeouts']) {
      all[key] += t[key];
    }
    for (const [label, n] of t.errors) {
      all.errors.set(label, (all.errors.get(label) ?? 0) + n);
    }
    this.tally = newTally();
  }

  /**
   * @param {number} now
   */
  finish(now) {
    if (this.state === 'exited') {
      return;
    }
    this.state = 'exited';
    this.foldIntoTotals();
    this.write(now, `stop: ${this.stopReason} · ran ${duration(now - this.startedAt)} · ${this.summary(this.totals, true)}`);
    this.onExit(this.exitCode);
  }
}
