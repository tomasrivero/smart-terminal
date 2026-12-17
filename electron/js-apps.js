'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const angular = require('./angular-workspace');

/*
 * JavaScript and TypeScript applications, run the way the Spring Boot
 * extension runs Java ones: found in the folder, started with their own
 * package manager, their console kept by the app — close the panel and they
 * keep running — the port they took read from what they print, and stopped
 * with their whole process tree.
 *
 * What is found, in a folder:
 *  - an Angular workspace's applications: `ng serve --project <name>`;
 *  - the scripts of each package.json that run something — start, dev, serve,
 *    preview, watch, and their `:something` variants — and, offered under
 *    "+", every other script;
 *  - a Node application: package.json's `main` or `bin`, or a server file
 *    (server.js, index.js, app.js, main.ts…) — run with node, or tsx for
 *    TypeScript.
 * Every command is an argv, never a line for a shell, and every name in it
 * comes from the folder's own files, checked.
 */

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.angular', '.nx', 'coverage', 'tmp', '.next', '.nuxt', '.turbo', '.cache']);
const RUNNABLE = /^(start|dev|serve|preview|watch)(?::[\w.-]+)?$/;
const NAME = /^[\w:.@/-]{1,80}$/;
const ENTRY_FILES = ['server.js', 'server.mjs', 'server.ts', 'index.js', 'index.mjs', 'index.ts', 'app.js', 'app.ts', 'main.js', 'main.ts', 'src/server.ts', 'src/index.ts', 'src/main.ts', 'src/server.js', 'src/index.js'];
const MAX_LINES = 5000;
const MAX_LINE = 64 * 1024;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Every package.json under the folder, a few levels down, never inside node_modules. */
function packageDirs(root, { depth = 4, limit = 60 } = {}) {
  const out = [];
  const queue = [{ dir: root, level: 0 }];
  while (queue.length && out.length < limit) {
    const { dir, level } = queue.shift();
    if (exists(path.join(dir, 'package.json'))) out.push(dir);
    if (level >= depth) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP.has(entry.name) && !entry.name.startsWith('.')) queue.push({ dir: path.join(dir, entry.name), level: level + 1 });
    }
  }
  return out;
}

const hasDep = (pkg, name) => Boolean(pkg?.dependencies?.[name] || pkg?.devDependencies?.[name]);

/** What a package's script line runs, in a word, for the list: vite, next, nest, ng, node… */
function toolOf(line) {
  const first = String(line ?? '').trim().split(/\s+/)[0] ?? '';
  return /^(vite|next|nuxt|nest|ng|nx|node|tsx|ts-node|nodemon|webpack|react-scripts|astro|remix|svelte-kit|parcel|vue-cli-service|expo|electron|esbuild|turbo)$/.test(first) ? first : '';
}

/**
 * The applications in a folder: `[{ id, kind, name, dir, packageManager, ... }]`.
 * `id` is stable — the folder and what is run there — so a run configuration
 * and a run find their application again.
 */
function discover(root) {
  const apps = [];
  const others = [];
  const seenAngular = new Set();
  for (const dir of packageDirs(root)) {
    const pkg = readJson(path.join(dir, 'package.json'));
    if (!pkg) continue;
    const pm = angular.packageManagerOf(dir, pkg, null);
    const name = String(pkg.name ?? path.basename(dir));
    // An Angular workspace: each application is served on its own.
    if (exists(path.join(dir, 'angular.json')) && !seenAngular.has(dir)) {
      seenAngular.add(dir);
      const ws = angular.read({ root: dir });
      for (const project of (ws.projects ?? []).filter((p) => p.type === 'application')) {
        const serve = project.targets.find((t) => t.name === 'serve');
        if (!serve || !NAME.test(project.name)) continue;
        apps.push({ id: `${dir}#ng:${project.name}`, kind: 'angular', name: project.name, dir, packageManager: pm, project: project.name, configurations: serve.configurations, port: serve.port ?? 4200, package: name, version: ws.version || null, localCli: ws.localCli });
      }
    }
    const scripts = Object.entries(pkg.scripts ?? {}).filter(([script, line]) => NAME.test(script) && typeof line === 'string');
    for (const [script, line] of scripts) {
      // An Angular app's `start` is its `ng serve`: listed once, as Angular.
      if (/^ng serve\b/.test(line.trim()) && apps.some((a) => a.kind === 'angular' && a.dir === dir)) continue;
      const entry = { id: `${dir}#npm:${script}`, kind: 'npm', name: script, dir, packageManager: pm, script, line: line.slice(0, 300), tool: toolOf(line), package: name };
      if (RUNNABLE.test(script)) apps.push(entry);
      else others.push(entry);
    }
    // A Node application with no script to start it: its own entry file.
    if (!scripts.some(([script]) => RUNNABLE.test(script))) {
      const declared = typeof pkg.main === 'string' ? pkg.main : typeof pkg.bin === 'string' ? pkg.bin : null;
      const file = [declared, ...ENTRY_FILES].filter(Boolean).find((one) => /\.(c|m)?[jt]s$/.test(one) && exists(path.join(dir, one)));
      if (file && !hasDep(pkg, '@angular/core')) {
        apps.push({ id: `${dir}#node:${file}`, kind: 'node', name, dir, packageManager: pm, file, typescript: /\.[cm]?ts$/.test(file), package: name });
      }
    }
  }
  return { ok: true, apps, others };
}

/** The argv that runs an application, with its configuration: `{ command, args, cwd, title }`. */
function plan(app, config = {}) {
  const pm = ['npm', 'pnpm', 'yarn', 'bun'].includes(app.packageManager) ? app.packageManager : 'npm';
  const extra = splitArgs(config.args ?? '');
  if (app.kind === 'angular') {
    const port = Number(config.port) > 0 && Number(config.port) < 65536 ? ['--port', String(Number(config.port))] : [];
    const configuration = config.configuration && /^[\w.-]+$/.test(config.configuration) ? ['--configuration', config.configuration] : [];
    const runner = pm === 'npm' ? ['npx', ['ng']] : pm === 'yarn' ? ['yarn', ['ng']] : pm === 'pnpm' ? ['pnpm', ['exec', 'ng']] : ['bunx', ['ng']];
    return { command: runner[0], args: [...runner[1], 'serve', '--project', app.project, ...port, ...configuration, ...extra], cwd: app.dir, title: `ng serve ${app.project}` };
  }
  if (app.kind === 'npm') {
    const run = pm === 'yarn' ? ['yarn', [app.script]] : [pm, ['run', app.script]];
    return { command: run[0], args: [...run[1], ...(extra.length ? (pm === 'yarn' ? extra : ['--', ...extra]) : [])], cwd: app.dir, title: `${pm} run ${app.script}` };
  }
  if (app.kind === 'node') {
    if (app.typescript) return { command: 'npx', args: ['--yes', 'tsx', app.file, ...extra], cwd: app.dir, title: `tsx ${app.file}` };
    return { command: 'node', args: [app.file, ...extra], cwd: app.dir, title: `node ${app.file}` };
  }
  throw new Error('Not something this knows how to run.');
}

/** Arguments typed in one box, split the way a shell would, quotes kept together; nothing is ever expanded. */
function splitArgs(text) {
  const out = [];
  let current = '';
  let quote = null;
  let any = false;
  for (const ch of String(text ?? '').slice(0, 2000)) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      any = true;
    } else if (/\s/.test(ch)) {
      if (current || any) out.push(current);
      current = '';
      any = false;
    } else current += ch;
  }
  if (current || any) out.push(current);
  return out;
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
const stripAnsi = (text) => String(text ?? '').replace(ANSI, '');

/** The port a dev server says it took: Angular, Vite, Next, Nest, Express and the like. */
function portFrom(line) {
  const text = stripAnsi(line);
  const url = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w.-]+):(\d{2,5})/.exec(text);
  if (url) return { port: Number(url[1]), scheme: /https:/.test(url[0]) ? 'https' : 'http' };
  const words = /(?:listening|running|started|server|ready)[^\n]{0,40}?\bport\s*[:=]?\s*(\d{2,5})\b/i.exec(text) || /\bport\s+(\d{2,5})\b/i.exec(text);
  if (words) return { port: Number(words[1]), scheme: 'http' };
  return null;
}

/** Whether a line says the server is up: compiled, ready, listening. */
const READY = /(compiled successfully|ready in|ready on|server started|listening on|local:\s+https?:|nest application successfully started|watching for file changes|application bundle generation complete|\bstarted server on\b)/i;
const FAILED = /(error:|failed to compile|err!|cannot find module|eaddrinuse|exception)/i;

function signalGroup(child, signal) {
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      return;
    }
    if (child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

/** The runs the app has started: each one's process, console and where it stands. */
class Runs extends EventEmitter {
  constructor({ environment }) {
    super();
    this.environment = environment;
    this.byId = new Map();
    this.seq = 0;
  }

  list(root) {
    return [...this.byId.values()].filter((run) => !root || run.app.dir === root || run.app.dir.startsWith(`${root}/`) || root.startsWith(`${run.app.dir}/`)).map(summary);
  }

  output(id) {
    const run = this.byId.get(id);
    return run ? { lines: run.lines.slice(), done: Boolean(run.done) } : { lines: [], done: true };
  }

  async start(app, config = {}) {
    // One run of an application at a time: starting it again is Rerun.
    for (const run of this.byId.values()) if (run.app.id === app.id && !run.done) throw new Error(`${app.name} is already running.`);
    const step = plan(app, config);
    const env = { ...(await this.environment()), FORCE_COLOR: '1', ...(config.env && typeof config.env === 'object' ? sanitizeEnv(config.env) : {}) };
    if (Number(config.port) > 0 && app.kind !== 'angular') env.PORT = String(Number(config.port));
    const id = `js-${Date.now().toString(36)}-${(this.seq += 1)}`;
    const run = { id, app, config, title: step.title, command: [step.command, ...step.args].join(' '), startedAt: Date.now(), endedAt: null, status: 'starting', port: null, scheme: 'http', exitCode: null, done: false, lines: [], partial: '' };
    this.byId.set(id, run);
    let child;
    try {
      child = spawn(step.command, step.args, { cwd: step.cwd, env, detached: process.platform !== 'win32', shell: process.platform === 'win32', windowsHide: true });
    } catch (error) {
      run.status = 'failed';
      run.done = true;
      this.line(run, `[app] ${error.message}`);
      this.emit('state', summary(run));
      return summary(run);
    }
    run.child = child;
    this.line(run, `$ ${run.command}`);
    const take = (chunk) => this.chunk(run, String(chunk));
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (error) => {
      this.line(run, `[app] ${error.code === 'ENOENT' ? `${step.command} was not found: is Node installed, and on the PATH of a login shell?` : error.message}`);
    });
    child.on('close', (code, signal) => {
      if (run.partial) this.line(run, run.partial);
      run.partial = '';
      run.done = true;
      run.endedAt = Date.now();
      run.exitCode = code;
      run.status = run.stopping || signal ? 'stopped' : code === 0 ? 'exited' : 'failed';
      this.line(run, `[app] ${run.status === 'stopped' ? 'Stopped' : `Exited with code ${code}`}.`);
      this.emit('state', summary(run));
    });
    this.emit('state', summary(run));
    return summary(run);
  }

  chunk(run, text) {
    const parts = (run.partial + text).split(/\r?\n/);
    run.partial = parts.pop() ?? '';
    if (run.partial.length > MAX_LINE) {
      parts.push(run.partial);
      run.partial = '';
    }
    for (const line of parts) this.line(run, line);
  }

  line(run, raw) {
    const line = raw.length > MAX_LINE ? raw.slice(0, MAX_LINE) : raw;
    run.lines.push(line);
    if (run.lines.length > MAX_LINES) run.lines.splice(0, run.lines.length - MAX_LINES);
    this.emit('output', { id: run.id, line });
    if (run.done) return;
    const found = !run.port ? portFrom(line) : null;
    let changed = false;
    if (found) {
      run.port = found.port;
      run.scheme = found.scheme;
      changed = true;
    }
    if (run.status === 'starting' && (READY.test(stripAnsi(line)) || found)) {
      run.status = 'running';
      changed = true;
    } else if (run.status === 'running' && /failed to compile/i.test(stripAnsi(line))) {
      run.status = 'errors';
      changed = true;
    } else if (run.status === 'errors' && /compiled successfully|no errors/i.test(stripAnsi(line))) {
      run.status = 'running';
      changed = true;
    }
    if (changed) this.emit('state', summary(run));
  }

  stop(id) {
    const run = this.byId.get(id);
    if (!run || run.done || !run.child) return { ok: true };
    run.stopping = true;
    signalGroup(run.child, 'SIGTERM');
    setTimeout(() => {
      if (!run.done) signalGroup(run.child, 'SIGKILL');
    }, 5000).unref?.();
    return { ok: true };
  }

  forget(id) {
    const run = this.byId.get(id);
    if (run && !run.done) throw new Error('Stop it before it is forgotten.');
    this.byId.delete(id);
    this.emit('state', { id, gone: true });
    return { ok: true };
  }

  stopAll() {
    for (const run of this.byId.values()) if (!run.done && run.child) signalGroup(run.child, 'SIGTERM');
  }
}

/** Environment variables a run configuration may set: names as a shell writes them, values as text. */
function sanitizeEnv(vars) {
  const out = {};
  for (const [key, value] of Object.entries(vars ?? {})) if (/^[A-Za-z_][A-Za-z0-9_]{0,100}$/.test(key)) out[key] = String(value ?? '').slice(0, 4000);
  return out;
}

function summary(run) {
  return {
    id: run.id,
    appId: run.app.id,
    appName: run.app.name,
    kind: run.app.kind,
    dir: run.app.dir,
    title: run.title,
    command: run.command,
    status: run.status,
    port: run.port,
    scheme: run.scheme,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    exitCode: run.exitCode,
    done: run.done,
  };
}

/** Run configurations, per application id: port, arguments, environment, Angular configuration, and whether it is listed. */
class Configs {
  constructor(file) {
    this.file = file;
    this.all = readJson(file) ?? {};
  }
  get(id) {
    return this.all[id] ?? {};
  }
  forDirs(test) {
    return Object.fromEntries(Object.entries(this.all).filter(([id]) => test(id.split('#')[0])));
  }
  save(id, config) {
    const clean = {
      listed: Boolean(config.listed),
      port: Number(config.port) > 0 && Number(config.port) < 65536 ? Number(config.port) : null,
      args: String(config.args ?? '').slice(0, 2000),
      configuration: /^[\w.-]{0,60}$/.test(String(config.configuration ?? '')) ? String(config.configuration ?? '') : '',
      env: sanitizeEnv(config.env),
    };
    this.all[id] = clean;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.all, null, 2));
    } catch {
      /* kept in memory for this session all the same */
    }
    return clean;
  }
}

module.exports = { discover, plan, splitArgs, portFrom, toolOf, stripAnsi, Runs, Configs, summary, READY, FAILED, packageDirs };
