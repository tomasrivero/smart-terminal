const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const git = require('../electron/git.js');

test('part of a file is staged as given, and the file on disk is left alone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-content-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
  run('init', '-q');
  run('config', 'user.email', 't@t');
  run('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'a\nb\n');
  fs.writeFileSync(path.join(dir, 'run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  run('add', '.');
  run('commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'a\nB\nc\n');

  assert.deepEqual(await git.stageContent(dir, { file: path.join(dir, 'f.txt'), text: 'a\nB\nb\n' }), { ok: true });
  assert.equal(run('show', ':f.txt'), 'a\nB\nb\n');
  assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'a\nB\nc\n');
  // An executable stays one.
  assert.deepEqual(await git.stageContent(dir, { file: 'run.sh', text: '#!/bin/sh\necho hi\n' }), { ok: true });
  assert.match(run('ls-files', '-s', 'run.sh'), /^100755 /);
  // Nothing outside the repository.
  assert.equal((await git.stageContent(dir, { file: '../escape.txt', text: 'x' })).ok, false);
  // And a file as HEAD has it, for the diff's left side.
  const head = await git.showFile(dir, { file: path.join(dir, 'f.txt') });
  assert.equal(head.text, 'a\nb\n');
  assert.equal((await git.showFile(dir, { file: 'nope.txt' })).missing, true);
});
