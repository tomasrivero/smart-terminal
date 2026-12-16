'use strict';

/**
 * Background Tasks: builds run by the app, with their progress, the way an
 * IDE runs Build Module or a Maven sync and shows a bar for it in the corner.
 *
 * A build asked for from a menu used to be typed into the terminal under the
 * folder, which runs it but cannot say how far along it is. Here the build is
 * a process the app owns: its output is read as it comes, the reactor's
 * "Building x [3/14]" lines become a fraction, the plugin goal being run
 * becomes the stage, and the end says whether it worked. Several run at once;
 * each can be cancelled; the last lines of each are kept to look at.
 *
 * Only the build tools run here. What reaches this is a tool name and its
 * words, checked by the renderer's `buildCommand` and checked again here.
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

const TOOLS = new Set(['mvn', 'gradle']);
/** Lines kept per task; a build prints tens of thousands. */
const KEEP = 600;
/** A finished task stays listed this long, then goes. */
const LINGER_MS = 5 * 60_000;

/** What a line of Maven or Gradle output says about where the build is. */
function readProgress(task, raw) {
  const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  let m;
  // Maven 3.x: "[INFO] Building timelog-ms 2.1.0                                [3/14]"
  if ((m = /\[INFO\] Building (.+?)\s+\S*\s+\[(\d+)\/(\d+)\]\s*$/.exec(line))) {
    task.module = m[1].trim();
    task.done = Number(m[2]) - 1;
    task.total = Number(m[3]);
    return true;
  }
  // Maven, a single module: "[INFO] Building timelog-ms 2.1.0"
  if ((m = /\[INFO\] Building ([\w.-]+) [\w.-]+\s*$/.exec(line)) && !task.total) {
    task.module = m[1];
    return true;
  }
  // "[INFO] --- compiler:3.13.0:compile (default-compile) @ timelog-ms ---"
  if ((m = /\[INFO\] --- ([\w.-]+):(?:[\w.-]+:)?([\w.-]+) (?:\(([^)]*)\) )?@ ([\w.-]+) ---/.exec(line))) {
    task.stage = `${m[1]}:${m[2]} @ ${m[4]}`;
    return true;
  }
  if (/\[INFO\] BUILD SUCCESS/.test(line)) {
    task.result = 'success';
    if (task.total) task.done = task.total;
    return true;
  }
  if (/\[INFO\] BUILD FAILURE|\[ERROR\] BUILD FAILURE/.test(line)) {
    task.result = 'failure';
    return true;
  }
  if ((m = /^\[ERROR\] (.+)$/.exec(line)) && !task.error) {
    task.error = m[1].slice(0, 300);
    return false;
  }
  // Gradle: "> Task :app:compileJava"
  if ((m = /^> Task (:\S+)/.exec(line))) {
    task.stage = m[1];
    task.done = (task.done ?? 0) + 1;
    return true;
  }
  if (/^BUILD SUCCESSFUL/.test(line)) {
    task.result = 'success';
    return true;
  }
  if (/^BUILD FAILED/.test(line)) {
    task.result = 'failure';
    return true;
  }
  return false;
}

class BuildTasks {
  constructor({ environment, onChange }) {
    this.environment = environment;
    this.onChange = onChange;
    this.tasks = new Map();
  }

  /** What every task is now, newest first, without their output. */
  list() {
    return [...this.tasks.values()].sort((a, b) => b.startedAt - a.startedAt).map((task) => this.summary(task));
  }

  summary(task) {
    return {
      id: task.id,
      title: task.title,
      command: task.command,
      cwd: task.cwd,
      status: task.status,
      module: task.module ?? null,
      stage: task.stage ?? null,
      done: task.done ?? 0,
      total: task.total ?? 0,
      result: task.result ?? null,
      error: task.error ?? null,
      exitCode: task.exitCode ?? null,
      startedAt: task.startedAt,
      endedAt: task.endedAt ?? null,
      reload: task.reload === true,
    };
  }

  output(id) {
    const task = this.tasks.get(String(id));
    return task ? task.lines.slice() : [];
  }

  async start({ tool, args, cwd, title, reload = false, wrapper = false }) {
    if (!TOOLS.has(tool)) throw new Error('Only Maven and Gradle run as background tasks');
    if (!Array.isArray(args) || args.some((word) => typeof word !== 'string')) throw new Error('A build needs its words');
    const dir = path.resolve(String(cwd ?? ''));
    if (!fs.existsSync(dir)) throw new Error('That folder is not there');
    // One build at a time per project: a second one in the same folder cleans what the first is compiling against.
    const busy = [...this.tasks.values()].find((other) => other.status === 'running' && other.cwd === dir);
    if (busy) throw new Error(`"${busy.title}" is still building this project. Wait for it, or stop it, first.`);
    const env = await this.environment();
    const executable = wrapper ? path.join(dir, tool === 'mvn' ? 'mvnw' : 'gradlew') : tool;
    const id = randomUUID();
    const task = {
      id,
      title: String(title || `${tool} ${args.filter((a) => !a.startsWith('-')).join(' ')}`).slice(0, 80),
      command: [tool, ...args].join(' '),
      cwd: dir,
      status: 'running',
      startedAt: Date.now(),
      lines: [],
      reload,
      child: null,
    };
    this.tasks.set(id, task);
    const child = spawn(executable, args, {
      cwd: dir,
      env: { ...env, MAVEN_OPTS: env.MAVEN_OPTS ?? '', TERM: 'dumb' },
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    task.child = child;
    let pending = '';
    let timer = null;
    const flush = () => {
      timer = null;
      this.onChange(this.summary(task));
    };
    const take = (chunk) => {
      pending += chunk.toString();
      const parts = pending.split(/\r?\n/);
      pending = parts.pop() ?? '';
      let moved = false;
      for (const line of parts) {
        task.lines.push(line);
        if (readProgress(task, line)) moved = true;
      }
      if (task.lines.length > KEEP) task.lines.splice(0, task.lines.length - KEEP);
      // Told at most a few times a second: a build prints far faster than a bar can move.
      if (moved && !timer) timer = setTimeout(flush, 120);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (error) => {
      task.status = 'failed';
      task.error = error.code === 'ENOENT' ? `${tool} is not on this machine's PATH` : String(error.message ?? error);
      task.endedAt = Date.now();
      this.finish(task);
    });
    child.on('close', (code) => {
      if (pending) task.lines.push(pending);
      task.exitCode = code;
      if (task.status === 'running') task.status = code === 0 ? 'done' : task.cancelled ? 'cancelled' : 'failed';
      task.endedAt = Date.now();
      this.finish(task);
    });
    this.onChange(this.summary(task));
    return this.summary(task);
  }

  finish(task) {
    task.child = null;
    this.onChange(this.summary(task));
    setTimeout(() => {
      const still = this.tasks.get(task.id);
      if (still && still.status !== 'running') {
        this.tasks.delete(task.id);
        this.onChange({ id: task.id, gone: true });
      }
    }, LINGER_MS).unref?.();
  }

  cancel(id) {
    const task = this.tasks.get(String(id));
    if (!task || !task.child) return false;
    task.cancelled = true;
    task.status = 'cancelled';
    try {
      if (process.platform !== 'win32' && task.child.pid) process.kill(-task.child.pid, 'SIGTERM');
      else task.child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    this.onChange(this.summary(task));
    return true;
  }

  dismiss(id) {
    const task = this.tasks.get(String(id));
    if (!task || task.status === 'running') return false;
    this.tasks.delete(task.id);
    this.onChange({ id: task.id, gone: true });
    return true;
  }

  /** Every running build stopped: the app is quitting. */
  stopAll() {
    for (const task of this.tasks.values()) if (task.child) this.cancel(task.id);
  }
}

module.exports = { BuildTasks, readProgress };
