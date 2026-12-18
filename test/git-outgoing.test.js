'use strict';

/** What Push would send: the commits not on the upstream yet, newest first, with their files counted. */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const git = require('../electron/git.js');

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' } }).toString();

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-outgoing-'));
  const remote = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  sh(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  sh(dir, 'clone', '-q', remote, work);
  sh(work, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n');
  sh(work, 'add', '.');
  sh(work, 'commit', '-q', '-m', 'first');
  sh(work, 'push', '-q', '-u', 'origin', 'main');
  return { dir, work };
}

test('the commits ahead of the upstream, newest first, with what each changed', async () => {
  const { dir, work } = repo();
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\ntwo\nthree\n');
  sh(work, 'commit', '-q', '-am', 'second');
  fs.writeFileSync(path.join(work, 'b.txt'), 'new\n');
  fs.writeFileSync(path.join(work, 'c.txt'), 'new\n');
  sh(work, 'add', '.');
  sh(work, 'commit', '-q', '-m', 'third: two files', '-m', 'With a body.');
  const out = await git.outgoing(work);
  assert.equal(out.ok, true);
  assert.equal(out.branch, 'main');
  assert.equal(out.upstream, 'origin/main');
  assert.deepEqual(out.commits.map((c) => c.subject), ['third: two files', 'second']);
  assert.deepEqual([out.commits[0].files, out.commits[0].added, out.commits[0].removed], [2, 2, 0]);
  assert.deepEqual([out.commits[1].files, out.commits[1].added], [1, 2]);
  assert.equal(out.commits[0].body, 'With a body.');
  assert.match(out.commits[0].sha, /^[0-9a-f]{40}$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a branch never pushed sends what no remote has', async () => {
  const { dir, work } = repo();
  sh(work, 'checkout', '-q', '-b', 'feat/x');
  fs.writeFileSync(path.join(work, 'd.txt'), 'x\n');
  sh(work, 'add', '.');
  sh(work, 'commit', '-q', '-m', 'only here');
  const out = await git.outgoing(work);
  assert.equal(out.upstream, null);
  assert.equal(out.remote, 'origin');
  assert.deepEqual(out.commits.map((c) => c.subject), ['only here']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('nothing ahead is an empty list', async () => {
  const { dir, work } = repo();
  const out = await git.outgoing(work);
  assert.deepEqual(out.commits, []);
  fs.rmSync(dir, { recursive: true, force: true });
});
