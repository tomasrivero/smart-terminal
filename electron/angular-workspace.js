'use strict';

/**
 * Reading an Angular workspace, for the Angular panel.
 *
 * What the panel shows is what `ng` would run: the projects of angular.json
 * (or of an Nx workspace's project.json files), each with its targets — serve,
 * build, test, lint, e2e, whatever a builder added — and their configurations,
 * plus the package.json scripts beside them and the package manager the
 * lockfile names. Reading only: nothing here runs anything. A target runs in a
 * real terminal the app opens, from a command line the app writes.
 */

const fs = require('node:fs');
const path = require('node:path');

/** JSON with comments and trailing commas, the way angular.json and tsconfig.json are written. */
function parseJsonc(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    // the forgiving read below
  }
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    out += c;
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null;
    return parseJsonc(fs.readFileSync(file, 'utf8'));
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

/** The folder of the workspace: the nearest one at or above `dir` with angular.json, nx.json, or an Angular package.json. */
function findWorkspace(dir) {
  let at = path.resolve(String(dir ?? ''));
  for (let i = 0; i < 12; i += 1) {
    if (exists(path.join(at, 'angular.json'))) return { root: at, kind: 'cli' };
    if (exists(path.join(at, 'nx.json'))) return { root: at, kind: 'nx' };
    const pkg = readJson(path.join(at, 'package.json'));
    if (pkg && (pkg.dependencies?.['@angular/core'] || pkg.devDependencies?.['@angular/core'])) return { root: at, kind: 'app' };
    const up = path.dirname(at);
    if (up === at) break;
    at = up;
  }
  return null;
}

/** Which package manager the workspace uses: what package.json says, else the lockfile. */
function packageManagerOf(root, pkg, ws) {
  const declared = String(pkg?.packageManager ?? ws?.cli?.packageManager ?? '').split('@')[0];
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(declared)) return declared;
  if (exists(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (exists(path.join(root, 'yarn.lock'))) return 'yarn';
  if (exists(path.join(root, 'bun.lockb')) || exists(path.join(root, 'bun.lock'))) return 'bun';
  return 'npm';
}

/** One project's targets, as the panel lists them. */
function targetsOf(targets) {
  return Object.entries(targets ?? {})
    .filter(([name, t]) => /^[A-Za-z0-9][\w:.-]*$/.test(name) && t && typeof t === 'object')
    .map(([name, t]) => ({
      name,
      builder: String(t.builder ?? t.executor ?? ''),
      configurations: Object.keys(t.configurations ?? {}).filter((c) => /^[A-Za-z0-9][\w.-]*$/.test(c)),
      defaultConfiguration: typeof t.defaultConfiguration === 'string' ? t.defaultConfiguration : '',
      port: Number(t.options?.port) || null,
    }));
}

/** Every project.json under the root, for an Nx workspace: bounded, and never inside node_modules. */
function nxProjects(root) {
  const out = [];
  const skip = new Set(['node_modules', '.git', 'dist', '.angular', '.nx', 'tmp', 'coverage']);
  const queue = [''];
  let seen = 0;
  while (queue.length && seen < 4000 && out.length < 300) {
    const rel = queue.shift();
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (entry.isDirectory()) {
        if (!skip.has(entry.name) && !entry.name.startsWith('.') && rel.split('/').length < 5) queue.push(rel ? `${rel}/${entry.name}` : entry.name);
      } else if (entry.name === 'project.json') {
        const json = readJson(path.join(root, rel, entry.name));
        if (json) out.push({ rel, json });
      }
    }
  }
  return out;
}

/**
 * The workspace the folder is in, read fresh.
 *
 * `{ ok, root, kind, packageManager, version, projects: [{ name, type, root,
 * sourceRoot, prefix, targets }], scripts, localCli }` — or `{ ok: true,
 * root: null }` when there is no Angular here.
 */
function read({ root: dir } = {}) {
  const at = String(dir ?? '');
  if (!at || !exists(at)) return { ok: false, error: `The folder ${at || '(none)'} is not there any more.` };
  const found = findWorkspace(at);
  if (!found) return { ok: true, root: null };
  const { root, kind } = found;
  const pkg = readJson(path.join(root, 'package.json')) ?? {};
  const ws = kind === 'cli' ? readJson(path.join(root, 'angular.json')) : null;
  const projects = [];
  if (ws?.projects && typeof ws.projects === 'object') {
    for (const [name, p] of Object.entries(ws.projects)) {
      if (!p || typeof p !== 'object') continue;
      projects.push({
        name,
        type: p.projectType === 'library' ? 'library' : 'application',
        root: String(p.root ?? ''),
        sourceRoot: String(p.sourceRoot ?? ''),
        prefix: String(p.prefix ?? ''),
        targets: targetsOf(p.architect ?? p.targets),
      });
    }
  }
  if (kind === 'nx') {
    for (const { rel, json } of nxProjects(root)) {
      projects.push({
        name: String(json.name ?? path.basename(rel) ?? 'app'),
        type: json.projectType === 'library' ? 'library' : 'application',
        root: rel,
        sourceRoot: String(json.sourceRoot ?? ''),
        prefix: String(json.prefix ?? ''),
        targets: targetsOf(json.targets),
      });
    }
  }
  const scripts = Object.entries(pkg.scripts ?? {})
    .filter(([name, line]) => /^[\w:.@/-]+$/.test(name) && typeof line === 'string')
    .map(([name, line]) => ({ name, line: line.slice(0, 300) }));
  const version = String(pkg.dependencies?.['@angular/core'] ?? pkg.devDependencies?.['@angular/core'] ?? '').replace(/^[^\d]*/, '');
  return {
    ok: true,
    root,
    kind,
    name: String(pkg.name ?? path.basename(root)),
    packageManager: packageManagerOf(root, pkg, ws),
    version,
    projects,
    scripts,
    localCli: exists(path.join(root, 'node_modules', '.bin', 'ng')),
    localNx: exists(path.join(root, 'node_modules', '.bin', 'nx')),
    installed: exists(path.join(root, 'node_modules')),
  };
}

module.exports = { read, findWorkspace, parseJsonc, targetsOf, packageManagerOf };
