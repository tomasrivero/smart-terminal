'use strict';

/*
 * Project Structure, IntelliJ's ⌘; — kept per folder on this machine.
 *
 * What a person sets: the project's SDK (the JDK runs use when a service has
 * not chosen its own), a module's own SDK, the language level, and folders
 * marked as Sources, Test Sources, Resources, Test Resources or Excluded.
 * What is read from the build: the modules (each pom.xml under the folder),
 * the Java version each asks for, and their dependencies.
 *
 * Machine-local on purpose: JDK paths and folder paths are this machine's.
 */

const fs = require('fs');
const path = require('path');

const MARKS = new Set(['sources', 'tests', 'resources', 'test-resources', 'excluded']);
const SKIP = new Set(['node_modules', 'target', 'build', '.git', '.idea', '.gradle', 'out', 'dist']);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The parts of a pom.xml this needs, comments taken out first. */
function readPom(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const xml = text.replace(/<!--[\s\S]*?-->/g, '');
  const tag = (name, source = xml) => {
    const m = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(source);
    return m ? m[1] : null;
  };
  const withoutBlocks = xml.replace(/<parent>[\s\S]*?<\/parent>/, '').replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '').replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '').replace(/<build>[\s\S]*?<\/build>/g, '').replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
  const parentBlock = /<parent>([\s\S]*?)<\/parent>/.exec(xml)?.[1] ?? null;
  const properties = /<properties>([\s\S]*?)<\/properties>/.exec(xml)?.[1] ?? '';
  const javaVersion = tag('maven.compiler.release', properties) ?? tag('java.version', properties) ?? tag('maven.compiler.source', properties) ?? tag('maven.compiler.target', properties);
  const dependencies = [];
  const depsBlock = xml.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '');
  for (const block of depsBlock.match(/<dependency>[\s\S]*?<\/dependency>/g) ?? []) {
    dependencies.push({
      groupId: tag('groupId', block) ?? '',
      artifactId: tag('artifactId', block) ?? '',
      version: tag('version', block),
      scope: tag('scope', block) ?? 'compile',
    });
  }
  const modules = (/<modules>([\s\S]*?)<\/modules>/.exec(xml)?.[1] ?? '').match(/<module>\s*([^<]+?)\s*<\/module>/g)?.map((m) => m.replace(/<\/?module>/g, '').trim()) ?? [];
  return {
    groupId: tag('groupId', withoutBlocks) ?? (parentBlock ? tag('groupId', parentBlock) : null),
    artifactId: tag('artifactId', withoutBlocks),
    version: tag('version', withoutBlocks) ?? (parentBlock ? tag('version', parentBlock) : null),
    packaging: tag('packaging', withoutBlocks) ?? 'jar',
    parent: parentBlock ? `${tag('groupId', parentBlock) ?? ''}:${tag('artifactId', parentBlock) ?? ''}:${tag('version', parentBlock) ?? ''}` : null,
    javaVersion,
    dependencies,
    modules,
  };
}

/** A module's folders as Maven lays them out, the ones that exist. */
function conventionalRoots(dir) {
  const out = {};
  const add = (rel, mark) => {
    if (fs.existsSync(path.join(dir, rel))) out[rel] = mark;
  };
  add('src/main/java', 'sources');
  add('src/main/kotlin', 'sources');
  add('src/main/resources', 'resources');
  add('src/test/java', 'tests');
  add('src/test/kotlin', 'tests');
  add('src/test/resources', 'test-resources');
  add('target', 'excluded');
  return out;
}

class ProjectStructure {
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'project-structure.json');
    this.data = readJson(this.file) ?? { roots: {}, sdks: [] };
    this.data.roots ??= {};
    this.data.sdks ??= [];
    this.data.recents ??= [];
  }

  /** Open Recent: the projects opened (a build file), newest first, the ones still on disk. */
  recents() {
    return this.data.recents.filter((one) => fs.existsSync(one.file));
  }

  remember(file, name) {
    if (!file || !fs.existsSync(file)) return this.recents();
    const entry = { file, name: name || path.basename(path.dirname(file)), openedAt: Date.now() };
    this.data.recents = [entry, ...this.data.recents.filter((one) => one.file !== file)].slice(0, 20);
    this.save();
    return this.recents();
  }

  forget(file) {
    this.data.recents = this.data.recents.filter((one) => one.file !== file);
    this.save();
    return this.recents();
  }

  /** The build file a folder is a project of, if it has one. */
  buildFileIn(dir) {
    for (const name of ['pom.xml', 'build.gradle.kts', 'build.gradle', 'settings.gradle.kts', 'settings.gradle']) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return file;
    }
    return null;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  get(root) {
    const own = this.data.roots[root] ?? {};
    return { sdk: own.sdk ?? null, languageLevel: own.languageLevel ?? null, marks: own.marks ?? {}, moduleSdk: own.moduleSdk ?? {}, name: own.name ?? null };
  }

  set(root, patch) {
    const current = this.data.roots[root] ?? {};
    const next = { ...current };
    if ('sdk' in patch) next.sdk = typeof patch.sdk === 'string' && patch.sdk ? patch.sdk : null;
    if ('languageLevel' in patch) next.languageLevel = typeof patch.languageLevel === 'string' && patch.languageLevel ? patch.languageLevel : null;
    if ('name' in patch) next.name = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : null;
    if (patch.moduleSdk && typeof patch.moduleSdk === 'object') {
      next.moduleSdk = { ...(current.moduleSdk ?? {}) };
      for (const [mod, home] of Object.entries(patch.moduleSdk)) {
        if (typeof home === 'string' && home) next.moduleSdk[mod] = home;
        else delete next.moduleSdk[mod];
      }
    }
    if (patch.marks && typeof patch.marks === 'object') {
      next.marks = { ...(current.marks ?? {}) };
      for (const [rel, mark] of Object.entries(patch.marks)) {
        const clean = String(rel).replace(/^\/+|\/+$/g, '');
        if (!clean || clean.includes('..')) continue;
        if (mark && MARKS.has(mark)) next.marks[clean] = mark;
        else delete next.marks[clean];
      }
    }
    this.data.roots[root] = next;
    this.save();
    return this.get(root);
  }

  sdks() {
    return this.data.sdks;
  }

  addSdk(home, name) {
    if (!home || !fs.existsSync(path.join(home, 'bin', 'java'))) return { ok: false, error: 'No bin/java under that folder: it is not a JDK home.' };
    if (!this.data.sdks.some((one) => one.home === home)) this.data.sdks.push({ home, name: name || path.basename(home) });
    this.save();
    return { ok: true, sdks: this.data.sdks };
  }

  removeSdk(home) {
    this.data.sdks = this.data.sdks.filter((one) => one.home !== home);
    this.save();
    return { ok: true, sdks: this.data.sdks };
  }

  /** The modules under a folder: the folder's own pom and every pom up to three levels down. */
  modules(root) {
    const out = [];
    const visit = (dir, depth) => {
      const pom = path.join(dir, 'pom.xml');
      if (fs.existsSync(pom)) {
        const read = readPom(pom);
        if (read) out.push({ dir, relative: path.relative(root, dir) || '.', name: read.artifactId ?? path.basename(dir), ...read, roots: conventionalRoots(dir) });
      }
      if (depth >= 3) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
        visit(path.join(dir, entry.name), depth + 1);
      }
    };
    visit(root, 0);
    return out;
  }

  /** The JDK a run in `dir` should use: the module's own, else the project's, else none (the run decides). */
  sdkFor(root, dir) {
    const own = this.data.roots[root];
    if (!own) return null;
    const relative = path.relative(root, dir) || '.';
    return own.moduleSdk?.[relative] ?? own.sdk ?? null;
  }

  /** Every configured root that contains `dir`, the closest first. */
  rootOf(dir) {
    return Object.keys(this.data.roots)
      .filter((root) => dir === root || dir.startsWith(root + path.sep))
      .sort((a, b) => b.length - a.length)[0] ?? null;
  }
}

module.exports = { ProjectStructure, readPom, conventionalRoots };
