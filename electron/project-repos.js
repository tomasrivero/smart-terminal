'use strict';

const fs = require('fs');
const path = require('path');

/*
 * The git repositories a project is made of, the way IntelliJ finds them.
 *
 * A Maven project opened from a build pom often lists its modules beside it —
 * `<module>../agent-ms</module>` — and each of those is a checkout of its own.
 * IntelliJ shows them all in one branch widget and updates, fetches and pushes
 * them together. This reads the modules a pom (or a Gradle settings file)
 * names, a few levels down, and answers with the distinct repositories they
 * live in, by name.
 */

const MAX_DEPTH = 3;
const MAX_MODULES = 400;

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** The `<module>` entries of a pom, profiles included, comments left out. */
function pomModules(text) {
  const plain = String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  const re = /<module>\s*([^<]+?)\s*<\/module>/g;
  let match;
  while ((match = re.exec(plain))) out.push(match[1]);
  return out;
}

/** `include ':a', ':b:c'` and `includeBuild '../x'` in a settings.gradle(.kts). */
function gradleModules(text) {
  const plain = String(text ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const out = [];
  for (const line of plain.split('\n')) {
    const include = /^\s*include\s*\(?(.+?)\)?\s*$/.exec(line);
    const build = /^\s*includeBuild\s*\(?\s*['"]([^'"]+)['"]/.exec(line);
    if (build) out.push(build[1]);
    else if (include) {
      for (const one of include[1].matchAll(/['"]([^'"]+)['"]/g)) out.push(one[1].replace(/^:/, '').replace(/:/g, '/'));
    }
  }
  return out;
}

/** Every folder the project's build names, the project itself first. */
function moduleDirs(root) {
  const seen = new Set([root]);
  const order = [root];
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length && order.length < MAX_MODULES) {
    const { dir, depth } = queue.shift();
    if (depth >= MAX_DEPTH) continue;
    const pom = read(path.join(dir, 'pom.xml'));
    const gradle = read(path.join(dir, 'settings.gradle')) ?? read(path.join(dir, 'settings.gradle.kts'));
    const names = [...(pom ? pomModules(pom) : []), ...(gradle ? gradleModules(gradle) : [])];
    for (const name of names) {
      const full = path.resolve(dir, name);
      if (seen.has(full)) continue;
      let isDir = false;
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {}
      if (!isDir) continue;
      seen.add(full);
      order.push(full);
      queue.push({ dir: full, depth: depth + 1 });
    }
  }
  return order;
}

/**
 * The repositories, each once: `{ root, name }`. `repoRoot` answers the
 * top-level of the checkout a folder is in, or null outside one.
 */
async function projectRepos(root, repoRoot) {
  const dirs = moduleDirs(root);
  const roots = await Promise.all(dirs.map((dir) => repoRoot(dir).catch(() => null)));
  const unique = [...new Set(roots.filter(Boolean))];
  // By name, as IntelliJ lists them: the project's own checkout among the others.
  return unique.map((repo) => ({ root: repo, name: path.basename(repo) })).sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { projectRepos, moduleDirs, pomModules, gradleModules };
