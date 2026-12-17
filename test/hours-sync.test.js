'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { hm, weekOf, weekMinutes, planLoads, resolveTargets, loadDrafts } = require('../electron/hours-sync');

const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const refused = (text) => ({ isError: true, content: [{ type: 'text', text }] });

test('hours are written H:MM, and a week goes Monday to Sunday', () => {
  assert.equal(hm(0), '0:00');
  assert.equal(hm(95), '1:35');
  assert.equal(hm(480.4), '8:00');
  assert.deepEqual(weekOf('2026-12-17'), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
});

test('minutes with no task wait for the person, who places them on a task or leaves them out', () => {
  const days = [
    { day: '2026-12-14', task: 'KBK-12', human: 300 },
    { day: '2026-12-14', task: null, human: 40 },
    { day: '2026-12-15', task: null, human: 20 },
    { day: '2026-12-15', task: 'KBK-12', human: 10, agent: 50 },
    { day: '2026-12-16', task: 'KBK-30', human: 0, agent: 90 },
  ];
  const first = weekMinutes(days);
  assert.deepEqual(first.unplaced, [{ day: '2026-12-14', minutes: 40 }, { day: '2026-12-15', minutes: 20 }]);
  const placed = weekMinutes(days, { '2026-12-14': 'kbk-30', '2026-12-15': '' });
  assert.deepEqual(placed.unplaced, []);
  assert.deepEqual(placed.byDay, { '2026-12-14': { 'KBK-12': 300, 'KBK-30': 40 }, '2026-12-15': { 'KBK-12': 10 } }, 'agent time is not hours; left out is left out');
});

test('one load per timesheet, each day split by the project\'s own tasks', () => {
  const targets = {
    'KBK-12': { projectId: 'p1', timesheetId: 't1' },
    'KBK-30': { projectId: 'p1', timesheetId: 't1' },
    'T-7': { projectId: 'p2', timesheetId: 't2' },
  };
  const { loads, missing } = planLoads({ '2026-12-14': { 'KBK-12': 300, 'KBK-30': 40, 'T-7': 30, 'OPS-1': 15 } }, targets);
  assert.deepEqual(missing, ['OPS-1']);
  const p1 = loads.find((l) => l.projectId === 'p1');
  assert.deepEqual(p1.days, { '2026-12-14': { time: '5:40', tasks: [{ key: 'KBK-12', time: '5:00' }, { key: 'KBK-30', time: '0:40' }] } });
  assert.deepEqual(loads.find((l) => l.projectId === 'p2').days, { '2026-12-14': { time: '0:30' } }, 'a personal task is not split');
});

test('tasks are resolved to their project\'s timesheet; a personal task, an unknown task and two timesheets are asked', async () => {
  const projects = [
    { projectId: 'p1', project: 'Timelog', timesheets: [{ timesheetId: 't1', name: 'Dev', primary: true }, { timesheetId: 't1b', name: 'Support' }] },
    { projectId: 'p3', project: 'Billing', timesheets: [{ timesheetId: 't3', name: 'A' }, { timesheetId: 't3b', name: 'B' }] },
  ];
  const calls = [];
  const mcp = async (app, tool, args) => {
    calls.push([app, tool, args]);
    if (tool === 'me_list_timesheets') return ok(args.page === 0 ? { items: [projects[0]], page: { hasMore: true } } : { items: [projects[1]], page: { hasMore: false } });
    if (tool === 'tasks_get_task') return args.key === 'KBK-12' ? ok({ key: 'KBK-12', projectId: 'p1' }) : args.key === 'BIL-2' ? ok({ projectId: 'p3' }) : refused('No such task.');
    throw new Error(tool);
  };
  const { targets, questions } = await resolveTargets(['KBK-12', 'T-7', 'NOPE-1', 'BIL-2', 'KBK-99'], { mcp, date: '2026-12-14', remembered: { 'KBK-99': { projectId: 'p1', timesheetId: 't1b' } } });
  assert.deepEqual(targets['KBK-12'], { projectId: 'p1', timesheetId: 't1', name: 'Timelog · Dev' }, 'the primary timesheet');
  assert.deepEqual(targets['KBK-99'], { projectId: 'p1', timesheetId: 't1b' }, 'what the person picked before');
  assert.deepEqual(questions.map((q) => q.task), ['T-7', 'NOPE-1', 'BIL-2']);
  assert.equal(questions[0].options.length, 4, 'a personal task can go on any of their timesheets');
  assert.equal(questions[2].options.length, 2);
  assert.equal(calls.filter((c) => c[1] === 'me_list_timesheets').length, 2, 'every page, once');
});

test('loading says what Timelogbook did with each timesheet: loaded, with warnings, or refused', async () => {
  const mcp = async (_app, _tool, args) => (args.timesheetId === 't1' ? ok({ ok: true })
    : args.timesheetId === 't2' ? ok({ warnings: ['2026-12-14 is a holiday'] }) : refused('That day is already approved.'));
  const results = await loadDrafts([
    { projectId: 'p1', timesheetId: 't1', days: { '2026-12-14': { time: '1:00' } } },
    { projectId: 'p2', timesheetId: 't2', days: { '2026-12-14': { time: '1:00' } } },
    { projectId: 'p3', timesheetId: 't3', days: { '2026-12-14': { time: '1:00' } } },
  ], { mcp, date: '2026-12-14' });
  assert.deepEqual(results.map((r) => r.status), ['loaded', 'warnings', 'refused']);
  assert.match(results[2].error, /already approved/);
});
