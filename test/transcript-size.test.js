'use strict';

/**
 * A conversation's size, kept as it grows rather than summed again.
 *
 * Every write used to re-sum the length of every chunk of the conversation —
 * 26 ms for a 25 MB session, on the main thread, for every session that said
 * anything, every eight seconds. It moves by what a write adds, less what a
 * replaced row held, and has to come out exactly as the full sum would.
 * Needs `node:sqlite` (Node 22+) and skips itself without it.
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

const full = (db, id) => db.db.prepare('SELECT COALESCE(SUM(LENGTH(text)), 0) AS n FROM transcript_chunks WHERE session_id = ?').get(id).n;
const kept = (db, id) => db.db.prepare('SELECT transcript_bytes AS n FROM sessions WHERE id = ?').get(id).n;
const row = (text, at = 1) => ({ at, role: 'assistant', text });

test('the size moves by what is written, and matches the full sum through appends and replacements', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-size-'));
  const db = new Database(path.join(dir, 't.db'));
  db.openSession({ id: 's', profileId: 'p', profileName: 'Default', kind: 'claude', title: 's', startCwd: '/tmp', startedAt: 1 });
  db.ingestTranscript('s', [row('hello'), row('ñandú 🦩'), row('x'.repeat(5000))], { from: 0 });
  assert.equal(kept(db, 's'), full(db, 's'));
  // The next tick offers the tail again with two new rows: only those are written.
  db.ingestTranscript('s', [row('x'.repeat(5000)), row('more'), row('and more')], { from: 2 });
  assert.equal(kept(db, 's'), full(db, 's'));
  // A conversation offered again from the start (after a reset of its offset): same rows, same size.
  db.ingestTranscript('s', [row('hello'), row('ñandú 🦩'), row('x'.repeat(5000)), row('more'), row('and more')], { from: 0 });
  assert.equal(kept(db, 's'), full(db, 's'));
  assert.ok(kept(db, 's') > 5000, 'the long row is counted once');
  fs.rmSync(dir, { recursive: true, force: true });
});
