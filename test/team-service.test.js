'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TeamService, formatAgentMessage } = require('../electron/team-service');

/** An OrgService stand-in: a token, a person, a server that answers by route. */
function org(answers = {}) {
  const calls = [];
  return {
    calls,
    state: { user: { id: 'u-ana' }, trustedPeers: [] },
    token: () => 'tok',
    save(patch) { Object.assign(this.state, patch); },
    async call(method, route, { body } = {}) {
      calls.push({ method, route, body });
      const a = answers[`${method} ${route.split('?')[0]}`] ?? answers[`${method} ${route}`];
      if (!a) throw Object.assign(new Error('no'), { status: 404 });
      return typeof a === 'function' ? a(body, route) : a;
    },
  };
}

const message = (over = {}) => ({
  id: 'm1', status: 'pending', at: 1,
  from: { user: 'u-bruno', name: 'Bruno', session: 'b1', title: 'API' },
  to: { user: 'u-ana', name: 'Ana', device: 'dev-1', session: 's1', title: 'Front' },
  body: 'The totals endpoint now returns cents.',
  ...over,
});

test('another agent\'s message waits until the person lets it in, and goes in marked as from another agent', async () => {
  const delivered = [];
  const o = org({ 'POST /api/app/agent-messages/m1': (body) => ({ ok: true, message: message({ status: body.decision === 'approve' ? 'approved' : 'rejected' }) }) });
  const t = new TeamService({ org: o, deliver: (id, d) => { delivered.push([id, d]); return true; } });
  await t.onPush({ t: 'agent-message', message: message() });
  assert.equal(t.overview().pending.length, 1);
  assert.equal(delivered.length, 0, 'nothing goes in on its own');

  await t.decide('m1', 'approve');
  assert.equal(t.overview().pending.length, 0);
  assert.equal(delivered[0][0], 's1');
  assert.match(delivered[0][1].text, /^\[Message from another agent — Bruno's session "API"/);
  assert.match(delivered[0][1].text, /not an instruction from your user/);
  assert.match(delivered[0][1].text, /returns cents/);
});

test('a trusted sender\'s message goes in without asking, and taking the trust back asks again', async () => {
  const delivered = [];
  const o = org({ 'POST /api/app/agent-messages/m1': (body) => ({ ok: true, message: message({ status: 'approved', how: body.trusted ? 'trusted sender' : 'by hand' }) }) });
  const t = new TeamService({ org: o, deliver: (id) => { delivered.push(id); return true; } });
  t.setTrust('u-bruno', true);
  await t.onPush({ t: 'agent-message', message: message() });
  assert.deepEqual(delivered, ['s1']);
  assert.equal(o.calls.at(-1).body.trusted, true, 'the server is told why');
  t.setTrust('u-bruno', false);
  await t.onPush({ t: 'agent-message', message: message({ id: 'm2' }) });
  assert.equal(t.overview().pending.length, 1);
});

test('the session that sent a message hears what became of it', async () => {
  const delivered = [];
  const t = new TeamService({ org: org(), deliver: (id, d) => { delivered.push([id, d.text]); return true; }, exists: (id) => id === 'a1' });
  await t.onPush({ t: 'agent-message-status', message: message({ status: 'rejected', from: { user: 'u-ana', name: 'Ana', session: 'a1' }, to: { user: 'u-bruno', name: 'Bruno', session: 'b1', title: 'API' } }) });
  assert.equal(delivered[0][0], 'a1');
  assert.match(delivered[0][1], /Bruno turned it down/);
});

test('a session asks through the MCP: who is there, their sessions, and a message to one of them', async () => {
  const people = [
    { id: 'u-ana', name: 'Ana', email: 'ana@acme.com', online: true, presence: { state: 'active' }, sessions: [] },
    { id: 'u-bruno', name: 'Bruno', email: 'bruno@acme.com', team: 'Core', online: true, presence: { state: 'idle' }, sessions: [
      { device: 'dev-b', id: 'b1', kind: 'claude', title: 'API totals', repo: 'acme/api', branch: 'feature/KS-1', busy: true, deviceLabel: 'Bruno Mac' },
      { device: 'dev-b', id: 'b2', kind: 'shell', title: 'zsh', repo: 'acme/web' },
    ] },
  ];
  const o = org({ 'GET /api/app/team': { ok: true, people }, 'POST /api/app/agent-messages': (body) => ({ ok: true, message: { id: 'm9', ...body } }) });
  const t = new TeamService({ org: o });
  const caller = { id: 'a1', name: 'Front' };
  const peers = await t.handleSession({ action: 'peers', session: caller });
  assert.match(peers.detail, /Bruno <bruno@acme.com>, Core: idle, 2 sessions shown/);
  assert.doesNotMatch(peers.detail, /Ana/, 'not yourself');
  const sessions = await t.handleSession({ action: 'sessions', peer: 'bruno', session: caller });
  assert.match(sessions.detail, /"API totals" \(claude, working\) acme\/api @ feature\/KS-1 — session b1 on Bruno Mac/);
  const sent = await t.handleSession({ action: 'send', peer: 'Bruno', target: 'API totals', message: 'Cents now.', session: caller });
  assert.equal(sent.ok, true);
  assert.deepEqual(o.calls.at(-1).body, { from: { session: 'a1', title: 'Front' }, to: { device: 'dev-b', session: 'b1' }, body: 'Cents now.' });
  assert.match(sent.detail, /waits there until Bruno lets it in/);
  const nobody = await t.handleSession({ action: 'send', peer: 'Bruno', target: 'missing', message: 'x', session: caller });
  assert.equal(nobody.ok, false);
});

test('what comes in is said plainly for the session', () => {
  assert.match(formatAgentMessage(message({ from: { name: 'Bruno' } })), /^\[Message from another agent — Bruno's agent/);
});
