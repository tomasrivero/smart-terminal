'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { ReviewService } = require('../electron/review-service.js');

/*
 * Several pull requests at once: in the order sent, each reported on its own,
 * and a merge that waits for one that did not merge is skipped, not merged out
 * of order.
 */
function fake({ refuse = [], conflicts = {}, unknown = [] } = {}) {
  const calls = [];
  const engine = {
    requireRepo: () => ({ localPath: '/clone' }),
    checkConflicts: async (repoId, prId, { fetch }) => {
      calls.push(['check', prId, fetch]);
      if (unknown.includes(prId)) return null;
      return conflicts[prId] ?? [];
    },
    prOrThrow: (repoId, prId) => ({ id: prId, title: `PR ${prId}`, sourceBranch: `b${prId}`, targetBranch: 'develop', headSha: `sha${prId}` }),
    merge: async (repoId, prId, options) => {
      calls.push(['merge', prId, options.strategy, options.headSha]);
      if (refuse.includes(prId)) throw new Error('the build failed');
      return {};
    },
    publishAll: async (repoId, prId) => { calls.push(['publish', prId]); return { published: 2, errors: [] }; },
    stance: async (repoId, prId, how) => { calls.push([how, prId]); },
  };
  const self = Object.create(ReviewService.prototype);
  self.engine = engine;
  self.fixer = {};
  self.store = { prefs: () => ({ 'merge.strategy': 'SQUASH' }) };
  self.updateBranch = async (repoId, prId, { style }) => { calls.push(['update', prId, style]); return { message: 'ok' }; };
  return { verbs: ReviewService.prototype.verbs.call(self), calls };
}

test('merges go in the order sent, and one waiting on a refused merge is skipped', async () => {
  const { verbs, calls } = fake({ refuse: [10] });
  const r = await verbs.batchPrs({ op: 'merge', prs: [{ repoId: 'r', prId: 10 }, { repoId: 'r', prId: 11, after: [10] }, { repoId: 'r', prId: 12 }] });
  const merges = calls.filter((c) => c[0] === 'merge');
  assert.deepEqual(merges.map((c) => c[1]), [10, 12], '#11 is not attempted');
  assert.equal(merges[0][2], 'SQUASH', 'the strategy last chosen');
  assert.equal(merges[0][3], 'sha10', 'merged at the commit known');
  assert.deepEqual(calls.filter((c) => c[0] === 'check').map((c) => [c[1], c[2]]), [[10, true], [12, true]], 'each checked, fetched, right before');
  assert.equal(r.done, 1);
  assert.equal(r.failed, 1);
  assert.equal(r.skipped, 1);
  assert.match(r.results[1].error, /#10/);
});

test('publish, approve and update run on each, one at a time', async () => {
  const { verbs, calls } = fake();
  await verbs.batchPrs({ op: 'publish', prs: [{ repoId: 'r', prId: 1 }, { repoId: 'q', prId: 2 }] });
  await verbs.batchPrs({ op: 'approve', prs: [{ repoId: 'r', prId: 1 }] });
  await verbs.batchPrs({ op: 'update', style: 'rebase', prs: [{ repoId: 'r', prId: 1 }] });
  assert.deepEqual(calls, [['publish', 1], ['publish', 2], ['approve', 1], ['update', 1, 'rebase']]);
  await assert.rejects(verbs.batchPrs({ op: 'delete', prs: [{ repoId: 'r', prId: 1 }] }));
});

test('the panel can call it: the router lets it through', () => {
  const host = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'extensionHost.ts'), 'utf8');
  const panel = fs.readFileSync(path.join(__dirname, '..', 'extensions', 'code-review', 'panel.html'), 'utf8');
  assert.match(host, /'batchPrs'/);
  assert.match(panel, /call\('batchPrs'/);
});

test('one that conflicts by the time its turn comes is not merged, and the rest go on', async () => {
  const { verbs, calls } = fake({ conflicts: { 21: ['src/a.ts', 'src/b.ts'] } });
  const r = await verbs.batchPrs({ op: 'merge', prs: [{ repoId: 'r', prId: 20 }, { repoId: 'r', prId: 21 }, { repoId: 'r', prId: 22 }] });
  assert.deepEqual(calls.filter((c) => c[0] === 'merge').map((c) => c[1]), [20, 22]);
  assert.match(r.results[1].error, /conflicts with its target now that #20 went in \(2 files\)/);
  assert.equal(r.skipped, 1);
});

test('one touching the same lines as a pull request just merged is held, even if git would take it', async () => {
  const { verbs, calls } = fake();
  const r = await verbs.batchPrs({ op: 'merge', prs: [{ repoId: 'r', prId: 12 }, { repoId: 'r', prId: 13, after: [12], clashes: [12] }, { repoId: 'r', prId: 14 }] });
  assert.deepEqual(calls.filter((c) => c[0] === 'merge').map((c) => c[1]), [12, 14]);
  assert.match(r.results[1].error, /same lines as #12.*build passes/);
  // A clash with one not merged in this pass is only the conflict check's business.
  const again = fake();
  await again.verbs.batchPrs({ op: 'merge', prs: [{ repoId: 'r', prId: 13, clashes: [12] }] });
  assert.deepEqual(again.calls.filter((c) => c[0] === 'merge').map((c) => c[1]), [13]);
});

test('when it cannot be told whether it still merges cleanly, it is not merged', async () => {
  const { verbs, calls } = fake({ unknown: [30] });
  const r = await verbs.batchPrs({ op: 'merge', prs: [{ repoId: 'r', prId: 30 }] });
  assert.equal(calls.filter((c) => c[0] === 'merge').length, 0);
  assert.match(r.results[0].error, /could not check/);
});
