'use strict';

/*
 * A pull request merged on the forge is merged here.
 *
 * It left the open list, and "closed" was all that said: it was stored as
 * declined, a guess, and stayed declined until somebody pressed Search
 * history — Luciano's board showed every merged pull request of a repository
 * as Declined. How each one ended is read now, and a guess an older build made
 * is mended the first time the repository is read.
 */

const test = require('node:test');
const assert = require('node:assert');
const { skip, setup } = require('./review-engine-helpers');

const settle = () => new Promise((r) => setTimeout(r, 50));

test('one that left the open list is merged when the forge says merged, and declined only when it says declined', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  forgeState.prs.push({ ...forgeState.prs[0], id: 8, title: 'Second', sourceBranch: 'other' });
  await service.call('refreshPrs', { repoId: repo.id, force: true });
  await settle();
  assert.equal(service.store.pr(repo.id, 7).state, 'OPEN');
  forgeState.prs[0].state = 'MERGED';
  forgeState.prs[1].state = 'DECLINED';
  await service.call('refreshPrs', { repoId: repo.id, force: true });
  await settle();
  assert.equal(service.store.pr(repo.id, 7).state, 'MERGED');
  assert.equal(service.store.pr(repo.id, 8).state, 'DECLINED');
});

test('a merged one an older build guessed as declined is mended on the first read after the app starts', { skip }, async () => {
  const { service, repo, forgeState } = setup([]);
  forgeState.prs[0].state = 'MERGED';
  service.store.upsertPr(repo.id, { ...forgeState.prs[0], state: 'DECLINED' });
  forgeState.prs.push({ ...forgeState.prs[0], id: 9, title: 'Still open', state: 'OPEN', sourceBranch: 'x' });
  await service.call('refreshPrs', { repoId: repo.id, force: true });
  await settle();
  assert.equal(service.store.pr(repo.id, 7).state, 'MERGED');
});
