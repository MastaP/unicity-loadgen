import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DRAIN_MS, KEY_RECHECK_MS, PROBLEM_LINES_PER_MINUTE, RATE_LIMIT_QUIET_MS, Service, SHARD_RETRY_MS } from '../../service/service.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
/** A whole UTC minute, so minute lines fall at T0 + k·60 s. */
const T0 = 60_000 * 29_500_000;
const ACCEPTED = { accepted: true, httpStatus: 200, kind: 'ok', ms: 10, remaining: 1234, status: 'SUCCESS' };

/**
 * A service on a fake clock with a scripted gateway.
 */
function harness({ submit, poll, fetchShards, config } = {}) {
  const clock = { t: T0 };
  const lines = [];
  const submits = [];
  const exits = [];
  let n = 0;
  const service = new Service({
    config: { apiKey: 'sk_test_0123456789', countMax: 1, countMin: 1, gatewayUrl: 'https://gw.example', intervalMaxSec: 1, intervalMinSec: 1, logDir: '-', network: 'testnet', retentionDays: 14, ...config },
    onExit: (code) => exits.push(code),
    transport: {
      build: async () => {
        n++;
        return { params: '00', shard: '0', stateId: n.toString(16).padStart(64, '0') };
      },
      fetchShards: fetchShards ?? (async () => ({ mode: 'bft-shard', prefixes: ['0', '1'] })),
      now: () => clock.t,
      poll: async (stateId) => (poll ? poll(stateId, clock.t) : { included: true, kind: 'ok', ms: 5, shard: '0' }),
      submit: async (commitment, signal) => {
        submits.push(clock.t);
        return submit ? submit(clock.t, commitment, signal) : ACCEPTED;
      },
    },
    write: (now, message) => lines.push({ at: now - T0, message }),
  });
  const advance = async (ms, step = 100) => {
    const to = clock.t + ms;
    while (clock.t < to) {
      clock.t = Math.min(to, clock.t + step);
      service.tick(clock.t);
      await flush();
    }
  };
  const start = async () => {
    service.start(clock.t);
    await flush();
    await flush();
  };
  const matching = (pattern) => lines.filter((l) => pattern.test(l.message));
  return { advance, clock, exits, lines, matching, service, start, submits };
}

test('logs a start line, the shards, one line per send once all its answers are in, and a minute line', async () => {
  const h = harness({ config: { countMax: 3, countMin: 3 } });
  await h.start();
  assert.match(h.lines[0].message, /^start: https:\/\/gw\.example · 3–3 every 1s · key …6789$/);
  assert.doesNotMatch(h.lines[0].message, /sk_test/, 'never the whole key');
  assert.equal(h.lines[1].message, 'shards: 2 (0 1)');
  await h.advance(60_000);
  const sends = h.matching(/^send #/);
  assert.equal(sends.length, 61, 'sends at 0 s … 60 s');
  assert.equal(sends[0].message, 'send #1: 3 sent → 3 accepted');
  assert.equal(sends[60].message, 'send #61: 3 sent → 3 accepted');
  const minute = h.matching(/^minute: /);
  assert.equal(minute.length, 1);
  assert.equal(minute[0].at, 60_000);
  // The minute line comes first at 60 s: sends 1–60, and the proofs of all but the last.
  assert.match(minute[0].message, /^minute: sent 180 · accepted 180 · included 177 · 429 0 · errors 0 · proof timeouts 0 · proof p50 1\.0s p95 1\.0s · quota 1,234$/);
});

test('with a lower count of 0, some sends carry nothing and leave no line', async () => {
  const h = harness({ config: { countMax: 1, countMin: 0 } });
  await h.start();
  await h.advance(200_000, 1000);
  const ticks = 201;
  assert.ok(h.submits.length > ticks * 0.3 && h.submits.length < ticks * 0.7, `about half the sends are empty (${h.submits.length} of ${ticks})`);
  const sends = h.matching(/^send #/);
  assert.equal(sends.length, h.submits.length, 'one line per send that carried a commitment');
  assert.deepEqual(sends.map((l) => Number(/#(\d+)/.exec(l.message)[1])), sends.map((_, i) => i + 1), 'numbered without gaps');
  assert.equal(h.matching(/0 sent/).length, 0);
});

test('with a gap range, sends come at random gaps inside it, about the mean apart', async () => {
  const h = harness({ config: { intervalMaxSec: 2, intervalMinSec: 0 } });
  await h.start();
  assert.match(h.lines[0].message, / · 1–1 every 0–2s · /);
  await h.advance(400_000, 20);
  const gaps = h.submits.slice(1).map((t, i) => t - h.submits[i]);
  assert.ok(gaps.length > 300 && gaps.length < 500, `about one send per second on average (${gaps.length} in 400 s)`);
  assert.ok(Math.max(...gaps) <= 2000 + 20, 'never longer than the longest gap (plus one tick)');
  assert.ok(gaps.filter((g) => g < 300).length > 0.05 * gaps.length, 'short gaps happen');
  assert.ok(gaps.filter((g) => g > 1700).length > 0.05 * gaps.length, 'long gaps happen');
});

test('a minute with no activity writes no minute line', async () => {
  const h = harness({ fetchShards: () => new Promise(() => {}) });
  await h.start();
  await h.advance(180_000, 1000);
  assert.deepEqual(h.matching(/^minute: /), []);
});

test('a failed shard configuration is retried every 30 s, and sending starts once it loads', async () => {
  let calls = 0;
  const h = harness({
    fetchShards: async () => {
      calls++;
      if (calls < 3) {
        throw new Error('GET /config/shards answered 502');
      }
      return { mode: 'bft-shard', prefixes: ['0', '1'] };
    },
  });
  await h.start();
  await h.advance(2 * SHARD_RETRY_MS - 100);
  assert.equal(calls, 2);
  assert.deepEqual(h.submits, []);
  assert.deepEqual(h.matching(/^shard config failed/).map((l) => l.message), [
    'shard config failed: GET /config/shards answered 502; retrying in 30.0s',
    'shard config failed: GET /config/shards answered 502; retrying in 30.0s',
  ]);
  await h.advance(200);
  assert.equal(calls, 3);
  assert.equal(h.submits.length, 1, 'sends start with the shard list');
});

test('rate limiting is logged when it starts, when it turns to blocked, and when it is over', async () => {
  const h = harness({
    submit: (t) => {
      const s = t - T0;
      if (s >= 2000 && s < 6000) {
        return { blocked: false, httpStatus: 429, kind: 'rate-limited', ms: 3, retryAfter: 5, retryAfterRaw: '5' };
      }
      if (s >= 6000 && s < 8000) {
        return { blocked: true, httpStatus: 429, kind: 'rate-limited', ms: 3, retryAfter: null, retryAfterRaw: null };
      }
      return ACCEPTED;
    },
  });
  await h.start();
  await h.advance(8000 + RATE_LIMIT_QUIET_MS + 1000);
  assert.deepEqual(
    h.matching(/^rate limit/).map((l) => [l.at, l.message]),
    [
      [2000, 'rate limited: 429, Retry-After 5s (throttled)'],
      [6000, 'rate limited: 429 without Retry-After (key blocked)'],
      [7000 + RATE_LIMIT_QUIET_MS, 'rate limiting over: 6 rejected with 429 in 00:00:05'],
    ],
  );
  assert.equal(h.matching(/^send #3: 1 sent → 1 rate-limited$/).length, 1);
});

test('a rejected key pauses sending and re-checks every 5 minutes with one commitment until it works', async () => {
  let rejected = true;
  const h = harness({
    config: { countMax: 3, countMin: 3 },
    submit: () => (rejected ? { detail: 'unknown key', httpStatus: 401, kind: 'unauthorized', ms: 4 } : ACCEPTED),
  });
  await h.start();
  await h.advance(1000);
  assert.equal(h.submits.length, 3, 'the first send, then nothing');
  assert.deepEqual(h.matching(/^(send|key)/).map((l) => l.message), [
    'send #1: 3 sent → 3 errors (unauthorized 3)',
    'key rejected (401): sending paused; checking again every 5 min',
  ]);

  await h.advance(KEY_RECHECK_MS);
  assert.equal(h.submits.length, 4, 'one commitment per re-check');
  assert.equal(h.matching(/^key still rejected \(401\); next check in 5 min$/).length, 1);
  assert.equal(h.matching(/^send #2: 1 sent → 1 error \(unauthorized 1\)$/).length, 1, 'send numbers carry on across runs');
  assert.equal(h.matching(/^submit failed/).length, 0, '401s are not repeated as problem lines');

  rejected = false;
  await h.advance(KEY_RECHECK_MS);
  assert.equal(h.matching(/^key accepted again: sending resumed$/).length, 1);
  assert.equal(h.matching(/^send #3: 1 sent → 1 accepted$/).length, 1);
  const before = h.submits.length;
  await h.advance(3000);
  assert.equal(h.submits.length, before + 9, 'back to full sends');
});

test('a re-check sends nothing more until its probe is answered, and an inconclusive probe waits 5 minutes', async () => {
  let mode = 'rejected';
  let release = null;
  const h = harness({
    config: { countMax: 3, countMin: 3 },
    submit: () => {
      if (mode === 'rejected') {
        return { detail: '', httpStatus: 401, kind: 'unauthorized', ms: 4 };
      }
      if (mode === 'slow') {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      return mode === 'overloaded' ? { detail: '', httpStatus: 503, kind: 'overloaded', ms: 4, retryAfter: 1, retryAfterRaw: '1' } : ACCEPTED;
    },
  });
  await h.start();
  await h.advance(500);
  assert.equal(h.submits.length, 3);

  mode = 'slow';
  await h.advance(KEY_RECHECK_MS + 5000);
  assert.equal(h.submits.length, 4, 'one probe; no full sends while it is unanswered');

  mode = 'overloaded';
  release({ detail: '', httpStatus: 503, kind: 'overloaded', ms: 4, retryAfter: 1, retryAfterRaw: '1' });
  await flush();
  await h.advance(KEY_RECHECK_MS - 1000);
  assert.equal(h.submits.length, 4, 'nothing until the next check is due');
  assert.equal(h.matching(/^key check inconclusive \(overloaded\); next check in 5 min$/).length, 1);

  await h.advance(1500);
  assert.equal(h.submits.length, 5, 'the next probe, 5 minutes after the inconclusive one');
  assert.equal(h.matching(/^key check inconclusive/).length, 2, 'that one was inconclusive too');

  mode = 'accepted';
  await h.advance(KEY_RECHECK_MS - 2000);
  assert.equal(h.submits.length, 5);
  await h.advance(2000);
  assert.equal(h.submits.length, 6, 'third probe');
  assert.equal(h.matching(/^key accepted again: sending resumed$/).length, 1);
  const before = h.submits.length;
  await h.advance(2000);
  assert.equal(h.submits.length, before + 6, 'full sends once a probe is accepted');
  assert.deepEqual(
    h.matching(/^send #/).slice(0, 4).map((l) => l.message.replace(/ →.*/, '')),
    ['send #1: 3 sent', 'send #2: 1 sent', 'send #3: 1 sent', 'send #4: 1 sent'],
    'probes are numbered as sends; the empty ones in between are not',
  );
});

test('submissions cancelled at shutdown are counted and shown as dropped', async () => {
  const h = harness({
    submit: (t, commitment, signal) =>
      t - T0 < 2000
        ? ACCEPTED
        : new Promise((resolve) => signal.addEventListener('abort', () => resolve({ kind: 'aborted', ms: 1 }))),
  });
  await h.start();
  await h.advance(3000);
  h.service.terminate(h.clock.t, 'SIGTERM');
  await h.advance(DRAIN_MS + 200);
  assert.deepEqual(h.exits, [143]);
  assert.deepEqual(h.matching(/^send #[34]:/).map((l) => l.message), ['send #3: 1 sent → 1 dropped', 'send #4: 1 sent → 1 dropped']);
  assert.match(h.matching(/^stop: /)[0].message, /sent 4 · accepted 2 · included 2 · .* dropped 2/);
});

test('an expired subscription is reported as such', async () => {
  const h = harness({ submit: () => ({ detail: '', httpStatus: 402, kind: 'expired', ms: 4 }) });
  await h.start();
  await h.advance(500);
  assert.equal(h.matching(/^key rejected \(402 subscription expired\)/).length, 1);
});

test('SIGTERM stops sending, lets due proofs arrive, then exits 143 with totals', async () => {
  const h = harness({ poll: (stateId, t) => ({ included: t - T0 >= 5500, kind: 'ok', ms: 5, shard: '0' }) });
  await h.start();
  await h.advance(4000);
  h.service.terminate(h.clock.t, 'SIGTERM');
  const sent = h.submits.length;
  await h.advance(3000);
  assert.equal(h.submits.length, sent, 'nothing sent after the signal');
  assert.deepEqual(h.exits, [143]);
  const stop = h.matching(/^stop: /);
  assert.equal(stop.length, 1);
  assert.match(stop[0].message, /^stop: SIGTERM · ran 00:00:06 · sent 5 · accepted 5 · included 5 · 429 0 · errors 0 · proof timeouts 0 · quota 1,234$/);
});

test('proofs still missing after the drain are dropped; a second signal drops them at once', async () => {
  const never = () => ({ included: false, kind: 'ok', ms: 5, shard: '0' });
  const h = harness({ poll: never });
  await h.start();
  await h.advance(3000);
  h.service.terminate(h.clock.t, 'SIGINT');
  await h.advance(DRAIN_MS - 200);
  assert.deepEqual(h.exits, [], 'still draining');
  await h.advance(400);
  assert.deepEqual(h.exits, [130]);
  assert.match(h.matching(/^stop: /)[0].message, /^stop: SIGINT · .* dropped 4/);

  const h2 = harness({ poll: never });
  await h2.start();
  await h2.advance(3000);
  h2.service.terminate(h2.clock.t, 'SIGTERM');
  h2.service.terminate(h2.clock.t, 'SIGTERM');
  await h2.advance(100);
  assert.deepEqual(h2.exits, [143]);
});

test('a signal while a rejected key drains its run still gives proofs the drain time', async () => {
  let n = 0;
  const h = harness({
    poll: (stateId, t) => ({ included: t - T0 >= 4500, kind: 'ok', ms: 5, shard: '0' }),
    submit: () => (++n === 1 ? ACCEPTED : { detail: '', httpStatus: 401, kind: 'unauthorized', ms: 4 }),
  });
  await h.start();
  await h.advance(1500);
  assert.equal(h.service.run.phase, 'draining', 'the 401 stopped the run; the first proof is still due');
  h.service.terminate(h.clock.t, 'SIGTERM');
  await h.advance(2000);
  assert.deepEqual(h.exits, [], 'not dropped at once');
  await h.advance(2000);
  assert.deepEqual(h.exits, [143]);
  assert.match(h.matching(/^stop: /)[0].message, /accepted 1 · included 1 /);
});

test('a signal while paused or waiting for shards exits at once', async () => {
  const h = harness({ fetchShards: () => new Promise(() => {}) });
  await h.start();
  h.service.terminate(h.clock.t, 'SIGTERM');
  assert.deepEqual(h.exits, [143]);
  h.service.terminate(h.clock.t, 'SIGTERM');
  assert.deepEqual(h.exits, [143], 'exits once');

  const h2 = harness({ submit: () => ({ detail: '', httpStatus: 401, kind: 'unauthorized', ms: 4 }) });
  await h2.start();
  await h2.advance(1000);
  h2.service.terminate(h2.clock.t, 'SIGTERM');
  assert.deepEqual(h2.exits, [143]);
});

test('problem lines are capped per minute; the minute line counts the rest', async () => {
  const h = harness({ config: { countMax: 3, countMin: 3 }, submit: () => ({ detail: 'fetch failed', kind: 'network', ms: 30_000 }) });
  await h.start();
  await h.advance(60_000);
  const problems = h.matching(/^submit failed/);
  assert.equal(problems.filter((l) => l.at < 60_000).length, PROBLEM_LINES_PER_MINUTE);
  assert.equal(problems.filter((l) => l.at >= 60_000).length, 3, 'the next minute has its own allowance');
  assert.match(problems[0].message, /^submit failed: #1 shard 0 state 0x000000000000…: network \(fetch failed\)$/);
  assert.match(h.matching(/^minute: /)[0].message, /errors 180 \(network 180\) .* 170 problem lines not shown/);
  assert.equal(h.matching(/^send #1: 3 sent → 3 errors \(network 3\)$/).length, 1);
});

test('proof timeouts and shard mismatches get their own lines', async () => {
  let polls = 0;
  const h = harness({
    poll: () => {
      polls++;
      return polls === 1 ? { included: true, kind: 'ok', ms: 5, shard: '1' } : { included: false, kind: 'ok', ms: 5, shard: '0' };
    },
  });
  await h.start();
  await h.advance(62_000);
  assert.match(h.matching(/^shard mismatch/)[0].message, /^shard mismatch: #1 built for shard 0, proof from shard 1, state 0x/);
  assert.match(h.matching(/^proof timeout/)[0].message, /^proof timeout: #2 shard 0 state 0x/);
});
