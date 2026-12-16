const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const git = require('../electron/review-git.js');

const ReviewGit = git.ReviewGit ?? git.default ?? Object.values(git).find((one) => typeof one === 'function' && /class/.test(String(one)));

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-sync-'));
  const run = (args, env = {}) => execFileSync('git', args, { cwd: dir, env: { ...process.env, ...env }, stdio: 'pipe' }).toString().trim();
  run(['init', '-q', '-b', 'develop']);
  run(['config', 'user.email', 't@t']);
  run(['config', 'user.name', 't']);
  const commit = (file, env) => {
    fs.writeFileSync(path.join(dir, file), file);
    run(['add', file]);
    run(['commit', '-qm', file], env);
  };
  return { dir, run, commit };
}

test('says whether a branch took its target in by a merge, a rebase, or not at all', async () => {
  const { dir, run, commit } = repo();
  commit('a');
  run(['checkout', '-qb', 'feat']);
  const old = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00', GIT_COMMITTER_DATE: '2026-01-01T00:00:00' };
  commit('f', old);
  run(['checkout', '-q', 'develop']);
  commit('b');
  run(['branch', 'merged', 'feat']);
  run(['checkout', '-q', 'merged']);
  run(['merge', '-q', '--no-edit', 'develop']);
  run(['checkout', '-qb', 'rebased', 'feat']);
  run(['rebase', '-q', 'develop']);
  run(['checkout', '-q', 'develop']);

  const g = new ReviewGit();
  assert.equal((await g.syncState(dir, 'feat', 'develop')).how, 'branched');
  const merged = await g.syncState(dir, 'merged', 'develop');
  assert.equal(merged.how, 'merged');
  assert.equal(merged.sha, run(['rev-parse', 'merged']));
  assert.equal((await g.syncState(dir, 'rebased', 'develop')).how, 'rebased');
  assert.equal(await g.behindCount(dir, 'merged', 'develop'), 0);
  assert.equal(await g.behindCount(dir, 'feat', 'develop'), 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a merge of something other than the target is not "merged the target in"', async () => {
  const { dir, run, commit } = repo();
  commit('a');
  run(['checkout', '-qb', 'side']);
  commit('s');
  run(['checkout', '-q', 'develop']);
  run(['checkout', '-qb', 'feat']);
  commit('f');
  run(['merge', '-q', '--no-edit', 'side']);
  run(['checkout', '-q', 'develop']);
  const g = new ReviewGit();
  assert.notEqual((await g.syncState(dir, 'feat', 'develop')).how, 'merged');
  fs.rmSync(dir, { recursive: true, force: true });
});
