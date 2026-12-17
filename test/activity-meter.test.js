'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ActivityMeter, resolveTask, summarize } = require('../electron/activity-meter');

const PATTERN = '\\b[A-Z][A-Z0-9]{1,9}-\\d{1,6}\\b';
const T0 = Date.parse('2026-12-17T09:00:00Z');
const MIN = 60_000;

/**
 * A morning, sampled every 15 seconds. `plan(minute)` says what the machine
 * looked like in that minute: { touch: bool, focused, sessions, locked, paused }.
 */
function run(minutes, plan) {
  const out = [];
  const meter = new ActivityMeter({ ticketPattern: () => PATTERN, emit: (m) => out.push(m) });
  let lastTouch = T0 - 1000;
  for (let i = 0; i < minutes; i++) {
    const p = plan(i) ?? {};
    if (p.asleep) continue;
    for (let s = 0; s < 4; s++) {
      const at = T0 + i * MIN + s * 15_000 + 1000;
      if (p.touch) lastTouch = at;
      meter.sample({ at, idleSeconds: (at - lastTouch) / 1000, focused: p.focused !== false, locked: p.locked, paused: p.paused, sessions: p.sessions ?? [] });
    }
  }
  meter.flush(T0 + minutes * MIN + 20 * MIN);
  return out;
}

const api = { id: 's1', kind: 'claude', repo: 'kubrik/api', branch: 'feature/KBK-12-login', title: 'login', lastWorkedAt: T0 };
const busy = (s) => ({ ...s, busy: true });
const human = (out) => out.filter((m) => m.human).length;
const agent = (out) => out.reduce((n, m) => n + m.agents.length, 0);

test('Claude works 40 minutes while the person is at lunch: agent time yes, human time no', () => {
  const out = run(50, (i) => (i < 5 ? { touch: true, sessions: [api] } : i < 45 ? { sessions: [busy(api)] } : { sessions: [api] }));
  assert.equal(human(out), 5, 'only the minutes before leaving');
  assert.equal(agent(out), 40);
  assert.ok(out.filter((m) => m.agents.length).every((m) => m.agents[0].task === 'KBK-12'), 'agent minutes go to the session\'s task');
});

test('reading code for 8 minutes without touching anything counts whole, on the task in focus', () => {
  const out = run(20, (i) => ({ touch: i < 2 || i >= 10, sessions: [api] }));
  assert.equal(human(out), 20);
  assert.equal(out.filter((m) => m.state === 'idle').length, 8);
  assert.ok(out.every((m) => m.task === 'KBK-12' && m.from === 'branch'));
});

test('a gap of 15 minutes or more counts none of it, the first minutes after leaving included', () => {
  const out = run(30, (i) => ({ touch: i < 3 || i >= 25, sessions: [api] }));
  assert.equal(human(out), 3 + 5);
});

test('another app: the first 15 minutes go to the last session\'s task, the rest to no task', () => {
  const out = run(25, (i) => (i < 2 ? { touch: true, sessions: [api] } : { touch: true, focused: false, sessions: [api] }));
  const elsewhere = out.filter((m) => m.state === 'elsewhere');
  assert.equal(elsewhere.length, 23);
  assert.equal(elsewhere.filter((m) => m.task === 'KBK-12').length, 15);
  assert.equal(elsewhere.filter((m) => m.task === null).length, 8, 'for the person to place when they review');
  assert.equal(human(out), 25);
});

test('the branch changes mid-session: the task changes from that minute, earlier minutes stay', () => {
  const out = run(10, (i) => ({ touch: true, sessions: [{ ...api, branch: i < 4 ? 'feature/KBK-12-login' : 'feature/KBK-30-totals' }] }));
  assert.deepEqual(out.map((m) => m.task), [...Array(4).fill('KBK-12'), ...Array(6).fill('KBK-30')]);
});

test('paused, nothing is measured; suspended, nothing counts; a locked screen is away', () => {
  assert.equal(run(10, () => ({ touch: true, paused: true, sessions: [busy(api)] })).length, 0);
  const slept = run(30, (i) => (i < 3 ? { touch: true, sessions: [api] } : i < 27 ? { asleep: true } : { touch: true, sessions: [api] }));
  assert.equal(human(slept), 6);
  const locked = run(20, (i) => ({ touch: i < 2, locked: i >= 2, sessions: [api] }));
  assert.equal(human(locked), 2);
});

test('a task comes from the link first, then the branch, the title, the latest commit; personal tasks too', () => {
  assert.deepEqual(resolveTask({ link: 't-7', branch: 'feature/KBK-1' }, PATTERN), { task: 'T-7', from: 'link' });
  assert.deepEqual(resolveTask({ branch: 'feature/kbk-12-login', title: 'KBK-99' }, PATTERN), { task: 'KBK-12', from: 'branch' });
  assert.deepEqual(resolveTask({ branch: 'main', title: 'T-42 personal' }, PATTERN), { task: 'T-42', from: 'title' });
  assert.deepEqual(resolveTask({ branch: 'main', title: 'zsh', subject: 'Fix KBK-3 totals' }, PATTERN), { task: 'KBK-3', from: 'commit' });
  assert.deepEqual(resolveTask({ branch: 'main', title: 'utf-8 notes' }, PATTERN), { task: null, from: null });
  assert.deepEqual(resolveTask({ branch: 'feature/KBK-1-and-KBK-2' }, PATTERN).task, 'KBK-1', 'the first one in the branch wins');
});

test('a day adds up human and agent time by task, with no task kept apart', () => {
  const day = summarize([
    { human: true, task: 'KBK-12', from: 'branch', agents: [{ task: 'KBK-12' }, { task: 'KBK-30' }] },
    { human: true, task: null, agents: [] },
    { human: false, task: null, agents: [{ task: 'KBK-30' }] },
  ]);
  assert.equal(day.human, 2);
  assert.equal(day.agent, 3);
  assert.deepEqual(day.tasks.map((t) => [t.task, t.human, t.agent]), [['KBK-12', 1, 1], ['KBK-30', 0, 2], [null, 1, 0]]);
});

test('the minutes of the last week stay on this machine until the server has them, and older ones go', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { ActivityStore, localDay } = require('../electron/activity-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
  let now = T0;
  const store = new ActivityStore(dir, { now: () => now });
  try {
    for (let i = 0; i < 5; i++) store.append({ m: T0 + i * MIN, human: true, task: 'KBK-12', agents: [] });
    store.append({ m: T0 + 4 * MIN, human: true, task: 'KBK-30', agents: [] });
    assert.equal(store.day(localDay(T0)).length, 5, 'a minute written twice counts once');
    assert.equal(store.day(localDay(T0)).at(-1).task, 'KBK-30', 'the last one written wins');
    assert.equal(store.unsent().length, 5);
    store.markSent(T0 + 2 * MIN);
    assert.deepEqual(store.unsent().map((m) => m.m), [T0 + 3 * MIN, T0 + 4 * MIN]);
    now = T0 + 9 * 86_400_000;
    store.prune();
    assert.deepEqual(store.days(), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
