import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

const DAY_MS = 86_400_000;

/**
 * Remove a file that a concurrent cleanup may already have removed.
 *
 * @param {string} path
 */
function removeFile(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

/**
 * @param {number} ms
 * @returns {string} UTC date, YYYY-MM-DD.
 */
export function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * One log file per network per UTC day: `<network>-YYYY-MM-DD.log`. Earlier
 * days are gzipped to `.log.gz`; files dated before the retention window are
 * deleted. Several writers may share the folder; each only touches the files
 * of its own network.
 *
 * Writes are synchronous, so a line is with the OS before `write` returns and
 * nothing is lost when the process exits right after.
 */
export class DailyLog {
  /**
   * @param {object} options
   * @param {string} options.dir
   * @param {string} options.network
   * @param {number} options.retentionDays Days of files kept, today included.
   * @param {(message: string) => void} options.onError Told about failed file operations (once per failure streak for writes).
   */
  constructor({ dir, network, retentionDays, onError }) {
    this.dir = dir;
    this.network = network;
    this.retentionDays = retentionDays;
    this.onError = onError;
    this.fd = null;
    this.date = null;
    this.writeFailing = false;
    /** @type {Set<Promise<void>>} */
    this.background = new Set();
    this.pattern = new RegExp(`^${network}-(\\d{4}-\\d{2}-\\d{2})\\.log(\\.gz)?(\\.tmp)?$`);
  }

  /**
   * Open today's file, then (in the background) delete expired files and
   * compress earlier days left uncompressed.
   *
   * @param {number} now
   * @throws {Error} When the folder cannot be written.
   */
  open(now) {
    mkdirSync(this.dir, { recursive: true });
    this.openDay(utcDate(now));
    this.track(this.maintain(now));
  }

  /**
   * @param {string} date
   */
  openDay(date) {
    this.fd = openSync(this.pathFor(date), 'a');
    this.date = date;
  }

  /**
   * @param {string} date
   * @param {string} [suffix]
   * @returns {string}
   */
  pathFor(date, suffix = '') {
    return join(this.dir, `${this.network}-${date}.log${suffix}`);
  }

  /**
   * Append one line (a newline is added), switching files first when `now`
   * falls on a later UTC day than the open file. A clock stepping back never
   * switches back to an earlier file.
   *
   * @param {number} now
   * @param {string} line
   */
  write(now, line) {
    const date = utcDate(now);
    try {
      if (this.date !== null && date > this.date) {
        this.rotate(date, now);
      } else if (this.fd === null) {
        this.openDay(this.date ?? date);
      }
      writeSync(this.fd, `${line}\n`);
      if (this.writeFailing) {
        this.writeFailing = false;
        this.onError('log file writable again');
      }
    } catch (error) {
      if (!this.writeFailing) {
        this.writeFailing = true;
        this.onError(`cannot write the log file: ${error.message}`);
        // A full disk or inode table is the likely cause, and expired files are
        // what this writer may free; the next line then tries again.
        try {
          this.expire(now);
        } catch (cleanup) {
          this.onError(`log retention failed: ${cleanup.message}`);
        }
      }
      // Reopen on the next line: the descriptor may be what failed.
      this.closeFd();
    }
  }

  /**
   * @param {string} date
   * @param {number} now
   */
  rotate(date, now) {
    const previous = this.date;
    this.closeFd();
    // If this throws, `date` still names the previous day and the next line tries again.
    this.openDay(date);
    this.track(this.expireThenCompress(now, [previous]));
  }

  /**
   * Retention first and regardless of what compression does: on a full disk,
   * deleting expired files is what frees the space compression needs.
   *
   * @param {number} now
   * @param {string[]} dates Days to compress afterwards.
   */
  async expireThenCompress(now, dates) {
    try {
      this.expire(now);
    } catch (error) {
      this.onError(`log retention failed: ${error.message}`);
    }
    for (const date of dates) {
      await this.compress(date);
    }
  }

  closeFd() {
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        // Already unusable; nothing more to do with it.
      }
      this.fd = null;
    }
  }

  /**
   * @param {Promise<void>} promise
   */
  track(promise) {
    const tracked = promise.catch((error) => this.onError(`log maintenance failed: ${error.message}`));
    this.background.add(tracked);
    tracked.finally(() => this.background.delete(tracked));
  }

  /**
   * @param {number} now
   */
  async maintain(now) {
    const today = utcDate(now);
    const leftovers = [];
    for (const file of readdirSync(this.dir)) {
      const match = this.pattern.exec(file);
      if (!match) {
        continue;
      }
      const [, date, gz, tmp] = match;
      if (date >= today) {
        // Today's file, or a rotation after startup that is still compressing.
        continue;
      }
      if (tmp) {
        // A compression that never finished; the .log it came from is still there.
        removeFile(join(this.dir, file));
      } else if (!gz) {
        leftovers.push(date);
      }
    }
    await this.expireThenCompress(now, leftovers);
  }

  /**
   * Gzip one day's file to `.log.gz` (through a temporary name, so a crash
   * never leaves a truncated `.gz` that looks complete), then remove it.
   *
   * @param {string} date
   */
  async compress(date) {
    const source = this.pathFor(date);
    if (!existsSync(source)) {
      // Already gone: deleted by retention just before.
      return;
    }
    const temporary = this.pathFor(date, '.gz.tmp');
    try {
      await pipeline(createReadStream(source), createGzip(), createWriteStream(temporary));
    } catch (error) {
      removeFile(temporary);
      throw error;
    }
    renameSync(temporary, this.pathFor(date, '.gz'));
    removeFile(source);
  }

  /**
   * Delete this network's files dated before the retention window: today and
   * the `retentionDays - 1` days before it are kept.
   *
   * @param {number} now
   */
  expire(now) {
    const oldestKept = utcDate(now - (this.retentionDays - 1) * DAY_MS);
    for (const file of readdirSync(this.dir)) {
      const match = this.pattern.exec(file);
      if (match && match[1] < oldestKept && match[1] !== this.date) {
        removeFile(join(this.dir, file));
      }
    }
  }

  /**
   * Close the file and wait for compression or cleanup still running.
   */
  async close() {
    this.closeFd();
    await Promise.all([...this.background]);
  }
}
