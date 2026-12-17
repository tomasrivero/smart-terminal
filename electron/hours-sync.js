'use strict';

/**
 * A person's week of measured time, made into hours in Timelogbook's draft —
 * only when they review it and press load. Never the week sent on its own:
 * what this writes is the draft in Log hours, which nobody else sees, and the
 * person sends it from there.
 *
 * Steps:
 *  1. Each day's human minutes by task, as measured (My activity).
 *  2. Minutes with no task are placed by the person: on a task, or left out.
 *  3. Each task is resolved to its project and timesheet: a project task
 *     (KBK-12) through tasks_get_task and me_list_timesheets; a personal task
 *     (T-7) has no project, so the person picks the timesheet once and it is
 *     remembered for next time. A project with more than one timesheet and no
 *     primary one is the person's to pick, too.
 *  4. One me_save_hours_draft per timesheet, the days named in H:MM, split by
 *     task where the tasks are the project's own.
 *  5. What Timelogbook said, per timesheet: loaded, loaded with warnings, or
 *     refused (a locked or approved day, a closed project, more than 24 hours).
 */

/** Minutes as Timelogbook writes hours: "H:MM". */
function hm(minutes) {
  const m = Math.max(0, Math.round(minutes));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

const isPersonal = (task) => /^T-\d+$/i.test(String(task));

/** The Monday-to-Sunday week of a date, as YYYY-MM-DD strings. */
function weekOf(day) {
  const d = new Date(`${day}T12:00:00Z`);
  const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000);
  return Array.from({ length: 7 }, (_, i) => new Date(monday.getTime() + i * 86_400_000).toISOString().slice(0, 10));
}

/**
 * The week as minutes by day and task, with the person's placements applied.
 * @param days     [{ day, task|null, human }] as the server or the meter counts them
 * @param placed   { 'YYYY-MM-DD': 'KBK-12' | '' } where the minutes with no task go ('' = left out)
 */
function weekMinutes(days, placed = {}) {
  const byDay = {};
  const unplaced = [];
  for (const row of days) {
    if (!row.human) continue;
    let task = row.task ? String(row.task).toUpperCase() : null;
    if (!task) {
      const to = placed[row.day];
      if (to === undefined) { unplaced.push({ day: row.day, minutes: row.human }); continue; }
      if (!to) continue;
      task = String(to).toUpperCase();
    }
    byDay[row.day] ??= {};
    byDay[row.day][task] = (byDay[row.day][task] ?? 0) + row.human;
  }
  return { byDay, unplaced };
}

/**
 * What to load: one entry per timesheet, its days in H:MM, split by the
 * project's own tasks. Tasks with no timesheet yet are named, not loaded.
 */
function planLoads(byDay, targets) {
  const loads = new Map();
  const missing = new Set();
  for (const [day, tasks] of Object.entries(byDay)) {
    for (const [task, minutes] of Object.entries(tasks)) {
      const t = targets[task];
      if (!t) { missing.add(task); continue; }
      const key = `${t.projectId}/${t.timesheetId}`;
      if (!loads.has(key)) loads.set(key, { projectId: t.projectId, timesheetId: t.timesheetId, name: t.name ?? '', minutes: {} });
      const load = loads.get(key);
      load.minutes[day] ??= {};
      load.minutes[day][task] = (load.minutes[day][task] ?? 0) + minutes;
    }
  }
  return {
    loads: [...loads.values()].map((l) => ({
      projectId: l.projectId,
      timesheetId: l.timesheetId,
      name: l.name,
      days: Object.fromEntries(Object.entries(l.minutes).map(([day, tasks]) => {
        const project = Object.entries(tasks).filter(([task]) => !isPersonal(task));
        const total = Object.values(tasks).reduce((a, b) => a + b, 0);
        // Split only when every minute of the day is on one of the project's tasks.
        const split = project.length && project.length === Object.keys(tasks).length;
        return [day, split ? { time: hm(total), tasks: project.map(([key, m]) => ({ key, time: hm(m) })) } : { time: hm(total) }];
      })),
    })),
    missing: [...missing],
  };
}

/** The text of a tool's answer, as JSON when it is JSON. */
function answerOf(result) {
  const text = (result?.content ?? []).map((c) => c.text ?? '').join('');
  if (result?.isError) {
    const error = new Error(text || 'Timelogbook refused it.');
    error.refused = true;
    throw error;
  }
  try { return JSON.parse(text); } catch { return { text }; }
}

/**
 * Each task's project and timesheet, through the MCP, plus what the person
 * picked before. What cannot be decided comes back as a question.
 * @param mcp (app, tool, args) => tool result
 */
async function resolveTargets(tasks, { mcp, date, remembered = {} }) {
  const targets = {};
  const questions = [];
  let listed = null;
  const timesheets = async () => {
    if (!listed) {
      // Every page: a person on many projects has more than one.
      listed = [];
      for (let page = 0; page < 20; page++) {
        const answer = answerOf(await mcp('me', 'me_list_timesheets', { date, page, size: 50 }));
        listed.push(...(answer.items ?? []));
        if (!answer.page?.hasMore) break;
      }
    }
    return listed;
  };
  const options = (projects) => projects.flatMap((p) => (p.timesheets ?? []).map((t) => ({ projectId: p.projectId, project: p.project ?? '', timesheetId: t.timesheetId, name: t.name ?? '' })));
  for (const task of tasks) {
    if (remembered[task]) { targets[task] = remembered[task]; continue; }
    if (isPersonal(task)) {
      questions.push({ task, why: 'A personal task has no project: pick the timesheet it goes on.', options: options(await timesheets()) });
      continue;
    }
    let found;
    try {
      found = answerOf(await mcp('tasks', 'tasks_get_task', { key: task }));
    } catch (error) {
      questions.push({ task, why: `Timelogbook has no task ${task} you can see (${error.message}). Place its time on another task, or leave it out.`, options: [] });
      continue;
    }
    const projectId = found.projectId ?? null;
    const project = (await timesheets()).find((p) => p.projectId === projectId);
    if (!project || !(project.timesheets ?? []).length) {
      questions.push({ task, why: `${task} is in a project you cannot log hours on (no open timesheet of yours there).`, options: [] });
      continue;
    }
    const primary = project.timesheets.find((t) => t.primary) ?? (project.timesheets.length === 1 ? project.timesheets[0] : null);
    if (primary) targets[task] = { projectId, timesheetId: primary.timesheetId, name: `${project.project ?? ''} · ${primary.name ?? ''}` };
    else questions.push({ task, why: `${project.project ?? 'Its project'} has more than one timesheet: pick one.`, options: options([project]) });
  }
  return { targets, questions };
}

/** Load each timesheet's days into the draft; what Timelogbook said, per timesheet. */
async function loadDrafts(loads, { mcp, date }) {
  const results = [];
  for (const load of loads) {
    try {
      const answer = answerOf(await mcp('me', 'me_save_hours_draft', { date, projectId: load.projectId, timesheetId: load.timesheetId, days: load.days }));
      const warnings = [].concat(answer.warnings ?? []).map((w) => (typeof w === 'string' ? w : w.message ?? JSON.stringify(w)));
      const skipped = [].concat(answer.skipped ?? []).map((s) => (typeof s === 'string' ? s : s.date ?? JSON.stringify(s)));
      results.push({ ...load, status: warnings.length || skipped.length ? 'warnings' : 'loaded', warnings, skipped });
    } catch (error) {
      results.push({ ...load, status: 'refused', error: error.message });
    }
  }
  return results;
}

module.exports = { hm, weekOf, weekMinutes, planLoads, resolveTargets, loadDrafts, answerOf, isPersonal };
