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
function fake({ refuse = [] } = {}) {
  const calls = [];
  const engine = {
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
  assert.deepEqual(calls.map((c) => c[1]), [10, 12], '#11 is not attempted');
  assert.equal(calls[0][2], 'SQUASH', 'the strategy last chosen');
  assert.equal(calls[0][3], 'sha10', 'merged at the commit known');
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
