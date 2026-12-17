'use strict';

/**
 * How a person's working time is measured, minute by minute, on their own
 * machine. Pure: it is handed a sample every few seconds and says, for each
 * minute once it is settled, whether the person was working, on what, and
 * which of their Claude sessions were working.
 *
 * Two kinds of time, never mixed:
 *
 * - Human time: the person at the computer. A minute counts when they touched
 *   the mouse or the keyboard in it. A gap without touching anything counts
 *   whole if they come back within 15 minutes (reading code, thinking); if they
 *   do not, none of it counts (lunch, a meeting away from the desk). So a gap
 *   stays open, unsettled, until one or the other happens.
 * - Agent time: a Claude session working, whether or not anyone is there.
 *
 * Touching another app (a browser, Slack) counts too: for 15 minutes in a row
 * it goes to the task of the session last worked in, and after that to no task,
 * for the person to place when they review their week.
 *
 * Each minute's task, for the session in focus and for every working agent,
 * comes from, in this order: a task the session was linked to, its branch, its
 * title, the subject of its latest commit. Nothing matching: no task.
 *
 * Paused, nothing is measured. Suspended, no samples come, so nothing counts.
 */
const { ticketsIn } = require('./org-report');

const MINUTE = 60_000;
/** A gap longer than this was the person away: none of it counts. */
const AWAY_AFTER_MS = 15 * MINUTE;
/** Minutes in another app that still go to the last session's task. */
const ELSEWHERE_TASK_MINUTES = 15;
/** A personal task in Timelogbook: T-7. Project tasks follow the company's pattern. */
const PERSONAL = '\\bT-\\d{1,6}\\b';

const floorMinute = (t) => Math.floor(t / MINUTE) * MINUTE;

/** The task a session's minute goes to, and where it was found. */
function resolveTask(session, pattern) {
  if (!session) return { task: null, from: null };
  if (session.link) return { task: String(session.link).toUpperCase(), from: 'link' };
  const shape = pattern ? `(?:${pattern})|${PERSONAL}` : PERSONAL;
  for (const [from, text, anyCase] of [['branch', session.branch, true], ['title', session.title, false], ['commit', session.subject, false]]) {
    const [first] = ticketsIn([text], shape, { anyCase: anyCase ? [0] : [] });
    if (first) return { task: first, from };
  }
  return { task: null, from: null };
}

/** What a minute says about a session: where it is, never what it holds. */
const describe = (s) => (s ? { repo: s.repo ?? '', branch: s.branch ?? '', folder: s.folder ?? '' } : null);

class ActivityMeter {
  /**
   * @param ticketPattern () => string: the company's ticket pattern
   * @param emit (minute) => void: each minute once it is settled, in order
   */
  constructor({ ticketPattern = () => '', emit = () => {} } = {}) {
    this.ticketPattern = ticketPattern;
    this.emit = emit;
    /** The minute being sampled now. */
    this.current = null;
    /** Settled for agents, waiting on the person: minutes of a gap not yet decided. */
    this.gap = [];
    /** When they last touched anything, as far as the samples say. */
    this.lastInputAt = null;
    /** Minutes in a row spent in another app. */
    this.elsewhereRun = 0;
    /** The last session worked in, for minutes spent elsewhere. */
    this.lastSession = null;
  }

  /**
   * One look at the machine.
   * @param at        when, in ms
   * @param idleSeconds how long since the mouse or the keyboard was touched
   * @param focused   whether Smart Terminal has the focus
   * @param locked    whether the screen is locked
   * @param paused    whether the person paused sharing
   * @param sessions  [{ id, kind, repo, branch, folder, title, subject, link, lastWorkedAt, busy }]
   */
  sample({ at, idleSeconds = 0, focused = false, locked = false, paused = false, sessions = [] }) {
    const minute = floorMinute(at);
    if (this.current && this.current.m !== minute) this.#close(this.current, at);
    if (paused) {
      // Nothing is measured while paused: what was open is dropped, not counted later.
      this.current = null;
      this.#settleGap(false);
      this.lastInputAt = null;
      this.elsewhereRun = 0;
      return;
    }
    if (!this.current || this.current.m !== minute) this.current = { m: minute, touched: false, inApp: false, focus: null, agents: new Map() };
    const c = this.current;
    const input = locked ? null : at - Math.max(0, Number(idleSeconds) || 0) * 1000;

    // A touch after a gap decides the gap: short, it counts; long, it does not.
    if (input != null && (this.lastInputAt == null || input > this.lastInputAt + 1000)) {
      if (this.gap.length) this.#settleGap(this.lastInputAt != null && input - this.lastInputAt < AWAY_AFTER_MS);
      this.lastInputAt = input;
    }
    if (input != null && input >= c.m) {
      c.touched = true;
      if (focused) c.inApp = true;
    }
    // The session in focus is the one worked in last.
    const worked = sessions.filter((s) => s.lastWorkedAt).sort((a, b) => b.lastWorkedAt - a.lastWorkedAt)[0] ?? null;
    if (worked) c.focus = worked;
    for (const s of sessions) if (s.kind === 'claude' && s.busy) c.agents.set(s.id, s);
    // Nobody back for 15 minutes: the gap is over, and none of it counted.
    if (this.gap.length && (this.lastInputAt == null || at - this.lastInputAt >= AWAY_AFTER_MS)) this.#settleGap(false);
  }

  /** Close whatever is open, as if the next sample came at `at` (the app quitting, a test). */
  flush(at) {
    if (this.current) this.#close(this.current, at);
    this.current = null;
    if (this.gap.length && (this.lastInputAt == null || at - this.lastInputAt >= AWAY_AFTER_MS)) this.#settleGap(false);
  }

  #close(c, at) {
    const pattern = this.ticketPattern();
    const agents = [...c.agents.values()].map((s) => ({ id: String(s.id), ...describe(s), ...resolveTask(s, pattern) }));
    if (c.touched && c.inApp) {
      this.elsewhereRun = 0;
      this.lastSession = c.focus ?? this.lastSession;
      return this.#out({ m: c.m, state: 'active', human: true, ...resolveTask(this.lastSession, pattern), session: describe(this.lastSession), agents });
    }
    if (c.touched) {
      this.elsewhereRun += 1;
      const toTask = this.elsewhereRun <= ELSEWHERE_TASK_MINUTES;
      const task = toTask ? resolveTask(this.lastSession, pattern) : { task: null, from: null };
      return this.#out({ m: c.m, state: 'elsewhere', human: true, ...task, session: toTask ? describe(this.lastSession) : null, agents });
    }
    // Not touched: part of a gap, decided later. What it would go to is known now.
    const focus = c.focus ?? this.lastSession;
    this.gap.push({ m: c.m, ...resolveTask(focus, pattern), session: describe(focus), agents });
    if (this.lastInputAt == null || at - this.lastInputAt >= AWAY_AFTER_MS) this.#settleGap(false);
  }

  #settleGap(counted) {
    const gap = this.gap;
    this.gap = [];
    for (const g of gap) {
      this.#out(counted
        ? { m: g.m, state: 'idle', human: true, task: g.task, from: g.from, session: g.session, agents: g.agents }
        : { m: g.m, state: 'away', human: false, task: null, from: null, session: null, agents: g.agents });
    }
  }

  #out(minute) {
    // An empty minute (nobody, no agent) says nothing worth keeping.
    if (!minute.human && !minute.agents.length) return;
    this.emit(minute);
  }
}

/** One day of settled minutes, as the person sees it: human and agent time, by task. */
function summarize(minutes) {
  const tasks = new Map();
  let human = 0;
  let agent = 0;
  const row = (task, from) => {
    const key = task ?? '';
    if (!tasks.has(key)) tasks.set(key, { task: task ?? null, from: from ?? null, human: 0, agent: 0 });
    return tasks.get(key);
  };
  for (const m of minutes) {
    if (m.human) {
      human += 1;
      row(m.task, m.from).human += 1;
    }
    for (const a of m.agents ?? []) {
      agent += 1;
      row(a.task, a.from).agent += 1;
    }
  }
  return {
    human,
    agent,
    tasks: [...tasks.values()].sort((a, b) => (b.human + b.agent) - (a.human + a.agent) || String(a.task).localeCompare(String(b.task))),
  };
}

module.exports = { ActivityMeter, resolveTask, summarize, MINUTE, AWAY_AFTER_MS, ELSEWHERE_TASK_MINUTES };
