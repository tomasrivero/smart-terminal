'use strict';

/**
 * Review my week: the person's measured time, placed and resolved, then
 * loaded into Timelogbook's draft when they press load — with their own
 * sign-in, through Timelogbook's agent MCP. Nothing reaches Timelogbook before.
 *
 * Reminders: Friday from 17:00 for the week that is ending, Monday from 10:00
 * for the one before, once a day, only while that week is not loaded.
 */
const { weekOf, weekMinutes, planLoads, resolveTargets, loadDrafts } = require('./hours-sync');
const { mcpUrl } = require('./timelogbook-service');

const TARGETS = 'hoursTargets';
const LOADED = 'loadedWeeks';

const dayOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

class WeekReview {
  /**
   * @param org          the OrgService
   * @param localDays    (from, to) => [{ day, task, human, agent }]: this machine's own count, when the server cannot say
   * @param defaultBase  () => the Timelogbook address set in its extension, if any
   */
  constructor({ org, localDays = () => [], defaultBase = () => '', fetch = globalThis.fetch, notify = () => {}, now = Date.now, log = () => {} }) {
    Object.assign(this, { org, localDays, defaultBase, fetch, notify, now, log });
    this.reminded = '';
  }

  base() {
    return String(this.org.state.policy?.timelogbookApi || this.defaultBase() || '').replace(/\/+$/, '');
  }

  /** One tool of Timelogbook's MCP, as this person, with an access token the company's server hands out. */
  async mcp(app, tool, args) {
    const base = this.base();
    if (!base) throw new Error('Nobody set where Timelogbook is: your company\'s administrator sets it in the server\'s settings.');
    const token = this.org.token();
    if (!token) throw new Error('Sign in to your company first.');
    const { accessToken } = await this.org.call('POST', '/api/app/timelogbook/token', { token, body: {} });
    const res = await this.fetch(mcpUrl(base, app), {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: tool, arguments: args } }),
      redirect: 'error',
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text.replace(/^data:\s*/m, '')); } catch { json = null; }
    if (!res.ok) throw new Error(json?.message || `Timelogbook answered ${res.status}.`);
    if (json?.error) throw new Error(json.error.message || 'Timelogbook refused it.');
    return json?.result ?? {};
  }

  /** The week's days by task: the server's count across computers, or this one's. */
  async week(day) {
    const days = weekOf(day);
    const token = this.org.token();
    let rows = null;
    let source = 'server';
    if (token) {
      try {
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        rows = (await this.org.call('GET', `/api/app/activity?from=${days[0]}&to=${days[6]}&tz=${encodeURIComponent(zone)}`, { token })).days;
      } catch (error) {
        this.log(`week: the server's count is not there (${error.message}); this computer's instead`);
      }
    }
    if (!rows) { rows = this.localDays(days[0], days[6]); source = 'this computer'; }
    return { monday: days[0], days, rows, source };
  }

  /** What the panel shows: minutes by day and task, what has no task, and whether the week was loaded. */
  async review({ day, placed = {} } = {}) {
    const w = await this.week(day ?? dayOf(new Date(this.now())));
    const { byDay, unplaced } = weekMinutes(w.rows, placed);
    const agent = w.rows.reduce((n, r) => n + (Number(r.agent) || 0), 0);
    return { ok: true, monday: w.monday, days: w.days, source: w.source, byDay, unplaced, agent, loadedAt: this.org.state[LOADED]?.[w.monday] ?? null };
  }

  /** Each task's timesheet, and the questions the person has to answer before loading. */
  async resolve({ day, placed = {} }) {
    const r = await this.review({ day, placed });
    const tasks = [...new Set(Object.values(r.byDay).flatMap((t) => Object.keys(t)))];
    const { targets, questions } = await resolveTargets(tasks, { mcp: (a, t, x) => this.mcp(a, t, x), date: r.monday, remembered: this.org.state[TARGETS] ?? {} });
    const { loads } = planLoads(r.byDay, targets);
    return { ...r, targets, questions, loads };
  }

  /**
   * Load the week into the draft. `picks` answers the questions ({ task: { projectId, timesheetId } });
   * they are remembered for next time.
   */
  async load({ day, placed = {}, picks = {} }) {
    if (Object.keys(picks).length) this.org.save({ [TARGETS]: { ...(this.org.state[TARGETS] ?? {}), ...picks } });
    const r = await this.resolve({ day, placed });
    if (r.unplaced.length) throw new Error('Some time has no task yet: place it, or leave it out, before loading.');
    if (r.questions.length) return { ...r, ok: false, error: 'A few tasks need a timesheet first.' };
    if (!r.loads.length) throw new Error('Nothing to load this week.');
    const results = await loadDrafts(r.loads, { mcp: (a, t, x) => this.mcp(a, t, x), date: r.monday });
    const minutesOf = (l) => Object.values(r.byDay).reduce((n, tasks) => n + Object.entries(tasks).filter(([t]) => r.targets[t]?.timesheetId === l.timesheetId && r.targets[t]?.projectId === l.projectId).reduce((a, [, m]) => a + m, 0), 0);
    const result = results.map((x) => ({ ...x, minutes: minutesOf(x) }));
    const token = this.org.token();
    await this.org.call('POST', '/api/app/syncs', { token, body: { week: r.monday, result } }).catch((error) => this.log(`syncs: ${error.message}`));
    if (result.some((x) => x.status !== 'refused')) this.org.save({ [LOADED]: { ...(this.org.state[LOADED] ?? {}), [r.monday]: this.now() } });
    return { ok: true, monday: r.monday, results: result };
  }

  /** Called every few minutes: Friday after 17:00, Monday after 10:00, while the week is not loaded. */
  remind() {
    if (!this.org.token() || this.org.noticeNeeded?.()) return null;
    const now = new Date(this.now());
    const today = dayOf(now);
    if (this.reminded === today) return null;
    let monday = null;
    if (now.getDay() === 5 && now.getHours() >= 17) monday = weekOf(today)[0];
    if (now.getDay() === 1 && now.getHours() >= 10) monday = weekOf(dayOf(new Date(this.now() - 3 * 86_400_000)))[0];
    if (!monday || this.org.state[LOADED]?.[monday]) return null;
    this.reminded = today;
    this.notify('Review your week', now.getDay() === 5 ? 'Your hours of this week are ready to review and load into Timelogbook.' : 'Last week\'s hours are not loaded into Timelogbook yet.');
    return monday;
  }
}

module.exports = { WeekReview };
