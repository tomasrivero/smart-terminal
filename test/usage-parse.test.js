const test = require('node:test');
const assert = require('node:assert/strict');
const { parseUsage } = require('../electron/usage.js');

test('reads the week with parts between "used" and "resets" (CLI late 2026)', () => {
  const out = parseUsage(`You are currently using your subscription to power your Claude Code usage

Current week (all models): 6% used · day 2 of 7 · resets Dec 21 at 5pm (America/Edmonton)
Current week (Fable): 0% used · resets Dec 21 at 5pm (America/Edmonton)

Last 24h · 1033 requests · 107 sessions
  59%  Start fresh when you switch tasks · run /clear
  Top skills: /a 1%`);
  assert.deepEqual(out.week, { percentUsed: 6, resets: 'Dec 21 at 5pm (America/Edmonton)', model: 'all models' });
  assert.equal(out.perModel[0].model, 'Fable');
  assert.equal(out.windows[0].behaviours[0].percent, 59);
  assert.equal(out.windows[0].behaviours[0].what, 'Start fresh when you switch tasks · run /clear');
});

test('still reads the earlier format', () => {
  const out = parseUsage(`Current session: 12% used · resets 3pm (America/Edmonton)
Current week (all models): 45% used · resets Aug 31 at 5pm (America/Edmonton)
Last 7d · 10 requests · 2 sessions
  93% of your usage was at >150k context`);
  assert.deepEqual(out.session, { percentUsed: 12, resets: '3pm (America/Edmonton)' });
  assert.equal(out.week.percentUsed, 45);
  assert.equal(out.windows[0].behaviours[0].what, 'was at >150k context');
});

test('a limit line with nothing after "used"', () => {
  assert.deepEqual(parseUsage('Current week (Opus): 45% used').perModel[0], { percentUsed: 45, resets: null, model: 'Opus' });
});
