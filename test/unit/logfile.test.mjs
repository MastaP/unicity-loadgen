import assert from 'node:assert/strict';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gunzipSync } from 'node:zlib';

import { DailyLog, utcDate } from '../../service/logfile.js';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const dirs = [];

function freshDir() {
  const dir = mkdtempSync(join(tmpdir(), 'loadgen-log-'));
  dirs.push(dir);
  return dir;
}

function files(dir) {
  return readdirSync(dir).sort();
}

after(() => {
  for (const dir of dirs) {
    rmSync(dir, { force: true, recursive: true });
  }
});

test('lines go to the file of their UTC day', async () => {
  const dir = freshDir();
  const log = new DailyLog({ dir, network: 'testnet', onError: assert.fail, retentionDays: 14 });
  log.open(T0);
  log.write(T0, 'one');
  log.write(T0 + 1000, 'two');
  await log.close();
  assert.deepEqual(files(dir), ['testnet-2026-12-10.log']);
  assert.equal(readFileSync(join(dir, 'testnet-2026-12-10.log'), 'utf8'), 'one\ntwo\n');
});

test('the first line after UTC midnight starts a new file and the previous day is gzipped', async () => {
  const dir = freshDir();
  const log = new DailyLog({ dir, network: 'testnet', onError: assert.fail, retentionDays: 14 });
  const midnight = Date.UTC(2026, 11, 11);
  log.open(midnight - 2000);
  log.write(midnight - 1000, 'before');
  log.write(midnight, 'after');
  log.write(midnight - 500, 'clock stepped back');
  await log.close();
  assert.deepEqual(files(dir), ['testnet-2026-12-10.log.gz', 'testnet-2026-12-11.log']);
  assert.equal(gunzipSync(readFileSync(join(dir, 'testnet-2026-12-10.log.gz'))).toString(), 'before\n');
  assert.equal(readFileSync(join(dir, 'testnet-2026-12-11.log'), 'utf8'), 'after\nclock stepped back\n', 'never switches back to an earlier file');
});

test('startup deletes files outside the retention window and compresses earlier days left as .log', async () => {
  const dir = freshDir();
  const day = (offset) => utcDate(T0 + offset * DAY);
  // retentionDays 3: today and the two days before it are kept.
  writeFileSync(join(dir, `testnet-${day(-5)}.log.gz`), 'old');
  writeFileSync(join(dir, `testnet-${day(-3)}.log`), 'old');
  writeFileSync(join(dir, `testnet-${day(-2)}.log.gz`), 'kept');
  writeFileSync(join(dir, `testnet-${day(-1)}.log`), 'yesterday\n');
  writeFileSync(join(dir, `testnet-${day(-1)}.log.gz.tmp`), 'partial');
  writeFileSync(join(dir, `mainnet-${day(-9)}.log`), 'not ours');
  writeFileSync(join(dir, 'notes.txt'), 'not ours');

  const log = new DailyLog({ dir, network: 'testnet', onError: assert.fail, retentionDays: 3 });
  log.open(T0);
  await log.close();

  assert.deepEqual(files(dir), [`mainnet-${day(-9)}.log`, 'notes.txt', `testnet-${day(-2)}.log.gz`, `testnet-${day(-1)}.log.gz`, `testnet-${day(0)}.log`].sort());
  assert.equal(gunzipSync(readFileSync(join(dir, `testnet-${day(-1)}.log.gz`))).toString(), 'yesterday\n');
});

test('rotation also applies retention', async () => {
  const dir = freshDir();
  const log = new DailyLog({ dir, network: 'mainnet', onError: assert.fail, retentionDays: 1 });
  log.open(T0);
  log.write(T0, 'day one');
  await Promise.all([...log.background]);
  log.write(T0 + DAY, 'day two');
  await log.close();
  assert.deepEqual(files(dir), [`mainnet-${utcDate(T0 + DAY)}.log`], 'with 1 day kept, the previous day goes once rotated');
});

test('retention still runs when compressing the previous day fails, and no partial .gz is left', async () => {
  const dir = freshDir();
  const errors = [];
  const old = `testnet-${utcDate(T0 - 5 * DAY)}.log.gz`;
  writeFileSync(join(dir, old), 'expired');
  const log = new DailyLog({ dir, network: 'testnet', onError: (m) => errors.push(m), retentionDays: 3 });
  log.open(T0);
  await Promise.all([...log.background]);
  log.write(T0, 'day one');
  writeFileSync(join(dir, old), 'expired again'); // back, so the rotation has something to expire
  chmodSync(join(dir, `testnet-${utcDate(T0)}.log`), 0o000); // compression cannot read it
  log.write(T0 + DAY, 'day two');
  await log.close();
  chmodSync(join(dir, `testnet-${utcDate(T0)}.log`), 0o644);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /log maintenance failed/);
  assert.deepEqual(files(dir), [`testnet-${utcDate(T0)}.log`, `testnet-${utcDate(T0 + DAY)}.log`], 'expired file gone, no .gz.tmp left');
});

test('when the next day\'s file cannot be created, retention still runs and a later line recovers', async () => {
  const dir = freshDir();
  const errors = [];
  const log = new DailyLog({ dir, network: 'testnet', onError: (m) => errors.push(m), retentionDays: 2 });
  log.open(T0);
  await Promise.all([...log.background]);
  log.write(T0, 'day one');
  const expired = `testnet-${utcDate(T0 - 3 * DAY)}.log.gz`;
  writeFileSync(join(dir, expired), 'expired');
  const blocker = join(dir, `testnet-${utcDate(T0 + DAY)}.log`);
  mkdirSync(blocker); // opening the new day's file fails, as on a full disk
  log.write(T0 + DAY, 'lost');
  assert.match(errors[0], /cannot write the log file/);
  assert.equal(files(dir).includes(expired), false, 'retention ran despite the failed rotation');

  rmSync(blocker, { recursive: true });
  log.write(T0 + DAY, 'day two');
  await log.close();
  assert.equal(errors.at(-1), 'log file writable again');
  assert.deepEqual(files(dir), [`testnet-${utcDate(T0)}.log.gz`, `testnet-${utcDate(T0 + DAY)}.log`]);
  assert.equal(readFileSync(join(dir, `testnet-${utcDate(T0 + DAY)}.log`), 'utf8'), 'day two\n');
});

test('a failed write is reported once, and writing resumes on the next line', async () => {
  const dir = freshDir();
  const errors = [];
  const log = new DailyLog({ dir, network: 'testnet', onError: (m) => errors.push(m), retentionDays: 14 });
  log.open(T0);
  log.write(T0, 'one');
  closeSync(log.fd); // the descriptor goes bad under the writer
  log.write(T0, 'lost');
  log.write(T0, 'three');
  await log.close();
  assert.equal(errors.length, 2);
  assert.match(errors[0], /cannot write the log file/);
  assert.equal(errors[1], 'log file writable again');
  assert.equal(readFileSync(join(dir, 'testnet-2026-12-10.log'), 'utf8'), 'one\nthree\n');
});

test('opening a folder that cannot be written throws', () => {
  const dir = freshDir();
  writeFileSync(join(dir, 'file'), '');
  const log = new DailyLog({ dir: join(dir, 'file', 'logs'), network: 'testnet', onError: assert.fail, retentionDays: 14 });
  assert.throws(() => log.open(T0));
});
