'use strict';

/*
 * How long conversations are kept.
 *
 * Kept forever, they were the heaviest thing the app owns: on a real machine
 * 1.6 GB of database and 11 GB of saved copies, after four months. With a limit
 * set, what is older than it goes — the rows of each conversation, the search
 * index with them, and the saved copy of any session that has not been written
 * to since.
 *
 * The work is on a worker thread with its own connection. A first pass over a
 * database that kept everything is hundreds of thousands of rows and takes
 * minutes; each batch is capped by the text it carries (what the search index
 * has to read back to forget it), so the lock the main process may wait on is
 * short, and there is a pause between batches for its writes to go through.
 *
 * The file does not shrink by itself. Once, on the way out of the app, the
 * database is rebuilt with incremental vacuum on; from then on each pass gives
 * the freed pages back a few at a time.
 */

const fs = require('node:fs');
const path = require('node:path');

const DAY = 24 * 60 * 60 * 1000;

/** The choices offered; anything else between 1 and 3650 is a custom limit. */
const PRESETS = [30, 60, 90, 180];

/** A limit in days, or null for keeping everything. */
function normalizeDays(value) {
  const days = Math.round(Number(value));
  if (!Number.isFinite(days) || days <= 0) return null;
  return Math.min(days, 3650);
}

/** The text one batch may carry, in bytes. */
const BATCH_BYTES = 512 * 1024;
const BATCH_ROWS = 400;

/**
 * Drop one batch of a session's rows older than the cutoff. Answers how many
 * went. Always at least one row, so a single huge row cannot stall the pass.
 */
function pruneBatch(db, sessionId, cutoff, { bytes = BATCH_BYTES, rows = BATCH_ROWS } = {}) {
  const candidates = db
    .prepare('SELECT id, LENGTH(text) AS n FROM transcript_chunks WHERE session_id = ? AND at < ? LIMIT ?')
    .all(sessionId, cutoff, rows);
  if (!candidates.length) return 0;
  const ids = [];
  let carried = 0;
  for (const row of candidates) {
    if (ids.length && carried + (row.n ?? 0) > bytes) break;
    ids.push(row.id);
    carried += row.n ?? 0;
  }
  const drop = db.prepare('DELETE FROM transcript_chunks WHERE id = ?');
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const id of ids) drop.run(id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return ids.length;
}

function recount(db, sessionId) {
  db.prepare('UPDATE sessions SET transcript_bytes = (SELECT COALESCE(SUM(LENGTH(text)), 0) FROM transcript_chunks WHERE session_id = ?) WHERE id = ?').run(sessionId, sessionId);
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One whole pass on a connection of its own. `between` is the pause after each
 * batch; tests pass 0.
 */
async function prune(db, cutoff, { between = 25 } = {}) {
  const sessions = db.prepare('SELECT DISTINCT session_id AS id FROM transcript_chunks').all().map((row) => row.id);
  let removed = 0;
  /*
   * The search index merges its segments as rows come and go, and a merge
   * landing inside a batch held the lock for most of a second. Off while the
   * rows go, then merged in small steps, then back on: measured on a real
   * database, batches over 150 ms went from 46 to 7, and the merge after is
   * steps of 40 ms.
   */
  const fts = (command) => {
    try {
      db.exec(`INSERT INTO transcript_fts(transcript_fts, rank) VALUES(${command})`);
      return true;
    } catch {
      return false;
    }
  };
  fts("'automerge', 0");
  try {
    for (const sessionId of sessions) {
      let here = 0;
      for (;;) {
        const n = pruneBatch(db, sessionId, cutoff);
        if (!n) break;
        here += n;
        if (between) await pause(between);
      }
      if (here) {
        recount(db, sessionId);
        removed += here;
      }
    }
    if (removed) {
      for (let step = 0; step < 5000; step += 1) {
        const before = Number(db.prepare('SELECT total_changes() AS c').get().c);
        if (!fts("'merge', 200")) break;
        const after = Number(db.prepare('SELECT total_changes() AS c').get().c);
        if (after - before < 2) break;
        if (between) await pause(between);
      }
    }
  } finally {
    fts("'automerge', 4");
  }
  // Pages given back to the disk, a few at a time — only once the file is in incremental mode.
  let incremental = false;
  try {
    incremental = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum) === 2;
    if (incremental) {
      for (;;) {
        const free = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count) || 0;
        if (!free) break;
        db.exec('PRAGMA incremental_vacuum(512)');
        if (between) await pause(between);
      }
    }
  } catch {
    /* the space is reused by what is written next either way */
  }
  return { removed, incremental };
}

/** The newest write in a saved copy's folder, in ms. */
function newestIn(dir) {
  let newest = 0;
  const walk = (at) => {
    let entries;
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        try {
          newest = Math.max(newest, fs.statSync(full).mtimeMs);
        } catch {
          /* gone mid-walk */
        }
      }
    }
  };
  walk(dir);
  return newest;
}

/** Saved copies not written to since the cutoff, except those of the sessions named. */
function pruneSnapshots(root, cutoff, keepIds = []) {
  const keep = new Set(keepIds);
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || keep.has(entry.name)) continue;
    const dir = path.join(root, entry.name);
    const newest = newestIn(dir);
    if (newest && newest >= cutoff) continue;
    fs.rmSync(dir, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/*
 * Inside the worker: one pass per message, answered with what it did.
 */
const { parentPort, isMainThread } = require('node:worker_threads');

if (!isMainThread && parentPort) {
  parentPort.on('message', async (message) => {
    if (message?.type !== 'prune') return;
    let db = null;
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(message.file);
      db.exec('PRAGMA busy_timeout = 5000');
      const { removed, incremental } = await prune(db, message.cutoff);
      const copies = message.snapshotRoot ? pruneSnapshots(message.snapshotRoot, message.cutoff, message.keepIds) : 0;
      parentPort.postMessage({ ok: true, removed, copies, incremental });
    } catch (error) {
      parentPort.postMessage({ ok: false, error: String(error?.message ?? error) });
    } finally {
      try {
        db?.close();
      } catch {
        /* closing either way */
      }
    }
  });
}

/**
 * The main process's side: when to run a pass, and the one rebuild on quit.
 */
class TranscriptRetention {
  /**
   * @param {object} deps
   * @param {string} deps.file the database file
   * @param {string} deps.snapshotRoot where saved copies are
   * @param {() => string[]} deps.liveIds sessions whose copies must stay
   * @param {(result: object) => void} [deps.done] after each pass
   */
  constructor({ file, snapshotRoot, liveIds = () => [], done = () => {}, workerFile = __filename, everyMs = 6 * 60 * 60 * 1000 }) {
    this.file = file;
    this.snapshotRoot = snapshotRoot;
    this.liveIds = liveIds;
    this.done = done;
    this.workerFile = workerFile;
    this.everyMs = everyMs;
    this.days = null;
    this.running = null;
    this.timer = null;
    this.soon = null;
    /** Rows went and the file is not in incremental mode yet: rebuild it on the way out. */
    this.compactOnQuit = false;
    this.last = null;
  }

  /** A new limit, from the settings: a pass a few seconds later, so typing a number is not a pass per key. */
  setDays(value) {
    const days = normalizeDays(value);
    const changed = days !== this.days;
    this.days = days;
    clearTimeout(this.soon);
    if (!days) {
      clearInterval(this.timer);
      this.timer = null;
      return;
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.run(), this.everyMs);
      this.timer.unref?.();
    }
    if (changed) {
      this.soon = setTimeout(() => this.run(), 4000);
      this.soon.unref?.();
    }
  }

  /** One pass now, unless one is already going. */
  run() {
    if (!this.days || this.running) return this.running;
    const cutoff = Date.now() - this.days * DAY;
    const { Worker } = require('node:worker_threads');
    this.running = new Promise((resolve) => {
      let worker;
      try {
        worker = new Worker(this.workerFile);
        this.worker = worker;
      } catch (error) {
        resolve({ ok: false, error: String(error?.message ?? error) });
        return;
      }
      const finish = (result) => {
        this.worker = null;
        worker.terminate().catch(() => {});
        resolve(result);
      };
      worker.once('message', finish);
      worker.once('error', (error) => finish({ ok: false, error: String(error?.message ?? error) }));
      worker.once('exit', () => finish({ ok: false, error: 'stopped' }));
      worker.postMessage({ type: 'prune', file: this.file, cutoff, snapshotRoot: this.snapshotRoot, keepIds: this.liveIds() });
    }).then((result) => {
      this.running = null;
      this.last = { ...result, at: Date.now(), days: this.days };
      if (result.ok && result.removed && !result.incremental) this.compactOnQuit = true;
      try {
        this.done(this.last);
      } catch {
        /* a listener's problem is not the pass's */
      }
      return this.last;
    });
    return this.running;
  }

  /** On the way out: no new pass, and one in the middle stops (its batch rolls back; the next pass carries on). */
  stop() {
    clearInterval(this.timer);
    clearTimeout(this.soon);
    this.timer = null;
    this.worker?.terminate().catch(() => {});
    this.worker = null;
  }

  /**
   * The one rebuild, after the main connection is closed and every window is
   * gone: incremental vacuum on, and the space back. Seconds on a large file,
   * once; never again after, because the passes give pages back themselves.
   */
  compactNow() {
    if (!this.compactOnQuit) return false;
    this.compactOnQuit = false;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(this.file);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      return true;
    } finally {
      db.close();
    }
  }
}

module.exports = { TranscriptRetention, prune, pruneBatch, pruneSnapshots, normalizeDays, PRESETS, DAY };
