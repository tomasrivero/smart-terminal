'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WeekReview } = require('../electron/week-review');

function org(answers, state = {}) {
  const calls = [];
  return {
    calls,
    state: { token: 'enc', user: { id: 'u1' }, policy: { timelogbookApi: 'https://api.tlb.example/api' }, ...state },
    token: () => 'device-token',
    noticeNeeded: () => false,
    save(patch) { Object.assign(this.state, patch); },
    async call(method, route, { body } = {}) {
      calls.push({ method, route, body });
      const a = answers[`${method} ${route.split('?')[0]}`];
      if (!a) throw Object.assign(new Error(`no ${route}`), { status: 404 });
      return typeof a === 'function' ? a(body) : a;
    },
  };
}
const ok = (v) => ({ ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(v) }] } }) });

test('the week is loaded into the draft with the person\'s own sign-in, recorded, and not asked about again', async () => {
  const mcpCalls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    mcpCalls.push([url, init.headers.Authorization, body.params.name, body.params.arguments]);
    if (body.params.name === 'me_list_timesheets') return ok({ items: [{ projectId: 'p1', project: 'Timelog', timesheets: [{ timesheetId: 't1', name: 'Dev', primary: true }] }] });
    if (body.params.name === 'tasks_get_task') return ok({ key: 'KBK-12', projectId: 'p1' });
    if (body.params.name === 'me_save_hours_draft') return ok({ ok: true });
    throw new Error(body.params.name);
  };
  const o = org({
    'GET /api/app/activity': { ok: true, days: [{ day: '2026-12-14', task: 'KBK-12', human: 300, agent: 60 }, { day: '2026-12-15', task: null, human: 30, agent: 0 }] },
    'POST /api/app/timelogbook/token': { ok: true, accessToken: 'at-1' },
    'POST /api/app/syncs': { ok: true },
  });
  const w = new WeekReview({ org: o, fetch, now: () => Date.parse('2026-12-18T18:00:00') });
  const first = await w.review({ day: '2026-12-16' });
  assert.equal(first.monday, '2026-12-14');
  assert.deepEqual(first.unplaced, [{ day: '2026-12-15', minutes: 30 }]);
  await assert.rejects(w.load({ day: '2026-12-16' }), /no task yet/);

  const done = await w.load({ day: '2026-12-16', placed: { '2026-12-15': 'KBK-12' } });
  assert.deepEqual(done.results.map((r) => r.status), ['loaded']);
  const save = mcpCalls.find((c) => c[2] === 'me_save_hours_draft');
  assert.equal(save[0], 'https://api.tlb.example/api/agent/mcp/v1/me');
  assert.equal(save[1], 'Bearer at-1', 'the access token the company server handed out, never an API key');
  assert.deepEqual(save[3], { date: '2026-12-14', projectId: 'p1', timesheetId: 't1', days: { '2026-12-14': { time: '5:00', tasks: [{ key: 'KBK-12', time: '5:00' }] }, '2026-12-15': { time: '0:30', tasks: [{ key: 'KBK-12', time: '0:30' }] } } });
  const sync = o.calls.find((c) => c.route === '/api/app/syncs');
  assert.equal(sync.body.week, '2026-12-14');
  assert.equal(sync.body.result[0].minutes, 330);
  assert.ok(o.state.loadedWeeks['2026-12-14']);
  assert.equal(w.remind(), null, 'a loaded week is not reminded about');
});

test('a personal task asks for its timesheet once, and the pick is remembered', async () => {
  const fetch = async (url, init) => {
    const name = JSON.parse(init.body).params.name;
    if (name === 'me_list_timesheets') return ok({ items: [{ projectId: 'p2', project: 'Internal', timesheets: [{ timesheetId: 't2', name: 'Ops' }, { timesheetId: 't3', name: 'Other' }] }] });
    return ok({ ok: true });
  };
  const o = org({ 'GET /api/app/activity': { ok: true, days: [{ day: '2026-12-14', task: 'T-7', human: 60 }] }, 'POST /api/app/timelogbook/token': { ok: true, accessToken: 'at' }, 'POST /api/app/syncs': { ok: true } });
  const w = new WeekReview({ org: o, fetch });
  const asked = await w.load({ day: '2026-12-14' });
  assert.equal(asked.ok, false);
  assert.equal(asked.questions[0].task, 'T-7');
  const done = await w.load({ day: '2026-12-14', picks: { 'T-7': { projectId: 'p2', timesheetId: 't2' } } });
  assert.equal(done.results[0].timesheetId, 't2');
  assert.deepEqual(o.state.hoursTargets['T-7'], { projectId: 'p2', timesheetId: 't2' });
});

test('Friday after five and Monday after ten remind about a week not loaded, once a day', () => {
  const told = [];
  const o = org({});
  let now = Date.parse('2026-12-18T17:30:00');
  const w = new WeekReview({ org: o, notify: (t) => told.push(t), now: () => now });
  assert.equal(w.remind(), '2026-12-14');
  assert.equal(w.remind(), null, 'once a day');
  now = Date.parse('2026-12-21T09:00:00');
  assert.equal(w.remind(), null, 'not before ten');
  now = Date.parse('2026-12-21T10:30:00');
  assert.equal(w.remind(), '2026-12-14', 'Monday: the week before');
  assert.equal(told.length, 2);
});
