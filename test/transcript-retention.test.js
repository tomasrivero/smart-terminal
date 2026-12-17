'use strict';

/**
 * How long conversations are kept: what is older than the limit goes — the
 * rows, their search entries, the saved copies nobody is writing to — and the
 * rest, and the sizes, come out exactly right. Needs `node:sqlite` (Node 22+).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {
  sqlite = null;
}
const skip = sqlite ? false : 'node:sqlite needs Node 22 or newer';
const { Database } = sqlite ? require('../electron/database') : {};
const R = require('../electron/transcript-retention');

const DAY = R.DAY;
const now = Date.now();
const row = (text, at) => ({ at, role: 'assistant', text });

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-retention-'));
  const db = new Database(path.join(dir, 't.db'));
  for (const id of ['old', 'mixed', 'new']) db.openSession({ id, profileId: 'p', profileName: 'Default', kind: 'claude', title: id, startCwd: '/tmp', startedAt: 1 });
  db.ingestTranscript('old', [row('zebra ancient one', now - 100 * DAY), row('x'.repeat(4000), now - 90 * DAY)], { from: 0 });
  db.ingestTranscript('mixed', [row('zebra from long ago', now - 45 * DAY), row('giraffe recent', now - 2 * DAY)], { from: 0 });
  db.ingestTranscript('new', [row('giraffe today', now)], { from: 0 });
  return { dir, db };
}

const count = (db, id) => db.db.prepare('SELECT COUNT(*) AS n FROM transcript_chunks WHERE session_id = ?').get(id).n;
const size = (db, id) => db.db.prepare('SELECT transcript_bytes AS n FROM sessions WHERE id = ?').get(id).n;
const sum = (db, id) => db.db.prepare('SELECT COALESCE(SUM(LENGTH(text)), 0) AS n FROM transcript_chunks WHERE session_id = ?').get(id).n;
const found = (db, word) => db.db.prepare('SELECT COUNT(*) AS n FROM transcript_fts WHERE transcript_fts MATCH ?').get(word).n;

test('what is older than the limit goes, with its search entries; the sizes match what is left', { skip }, async () => {
  const { dir, db } = fixture();
  assert.equal(found(db, 'zebra'), 2);
  const out = await R.prune(db.db, now - 30 * DAY, { between: 0 });
  assert.equal(out.removed, 3);
  assert.deepEqual([count(db, 'old'), count(db, 'mixed'), count(db, 'new')], [0, 1, 1]);
  assert.equal(found(db, 'zebra'), 0, 'the search index forgot them');
  assert.equal(found(db, 'giraffe'), 2, 'and kept the rest');
  for (const id of ['old', 'mixed', 'new']) assert.equal(size(db, id), sum(db, id), id);
  // Searching still works after the merge, and the index is back to merging by itself.
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM transcript_fts WHERE transcript_fts MATCH 'giraffe'").get().n, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a batch never carries more text than its cap, but always at least one row', { skip }, () => {
  const { dir, db } = fixture();
  assert.equal(R.pruneBatch(db.db, 'old', now, { bytes: 10 }), 1, 'one row, even over the cap');
  assert.equal(R.pruneBatch(db.db, 'old', now, { bytes: 10 }), 1);
  assert.equal(R.pruneBatch(db.db, 'old', now, { bytes: 10 }), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('saved copies untouched since the limit go, unless their session is open', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-copies-'));
  const make = (id, age) => {
    fs.mkdirSync(path.join(root, id));
    const file = path.join(root, id, 'c.jsonl');
    fs.writeFileSync(file, '{}');
    const when = new Date(now - age);
    fs.utimesSync(file, when, when);
  };
  make('stale', 60 * DAY);
  make('fresh', 1 * DAY);
  make('open', 60 * DAY);
  assert.equal(R.pruneSnapshots(root, now - 30 * DAY, ['open']), 1);
  assert.deepEqual(fs.readdirSync(root).sort(), ['fresh', 'open']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a limit is whole days between 1 and ten years; anything else keeps everything', () => {
  assert.equal(R.normalizeDays(30), 30);
  assert.equal(R.normalizeDays('45'), 45);
  assert.equal(R.normalizeDays(0), null);
  assert.equal(R.normalizeDays(null), null);
  assert.equal(R.normalizeDays('abc'), null);
  assert.equal(R.normalizeDays(99999), 3650);
});

test('the pass runs on a worker, and the file is rebuilt once on the way out', { skip }, async () => {
  const { dir, db } = fixture();
  db.close();
  const retention = new R.TranscriptRetention({ file: path.join(dir, 't.db'), snapshotRoot: null });
  retention.days = 30;
  const result = await retention.run();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.removed, 3);
  assert.equal(retention.compactOnQuit, true);
  assert.equal(retention.compactNow(), true);
  const after = new sqlite.DatabaseSync(path.join(dir, 't.db'));
  assert.equal(after.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2, 'incremental from now on');
  after.close();
  // The next pass gives space back itself, and there is nothing left to rebuild.
  const again = await retention.run();
  assert.equal(again.incremental, true);
  assert.equal(retention.compactOnQuit, false);
  retention.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
