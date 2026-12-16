'use strict';

/*
 * The code of a class that is not in the project: what ⌘-click on `Integer` or
 * on a Spring annotation opens, the way IntelliJ does.
 *
 * In order, the first that answers:
 *   1. the JDK's own sources (`lib/src.zip`, which every JDK ships);
 *   2. the dependency's `-sources.jar`, when Maven has downloaded it;
 *   3. the class itself, read with `javap` and written back as Java: its
 *      declaration, fields and method signatures, with bodies left out and a
 *      note saying so — what IntelliJ shows before sources are downloaded.
 *
 * The dependencies are the module's classpath: the file a Spring Boot run
 * already wrote (`target/smart-terminal.classpath`), or Maven asked for it
 * offline. What is found is written under the app's data folder, read-only,
 * and opened from there like any file.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const run = (cmd, args, options = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: options.timeout ?? 60000, ...options }, (error, stdout, stderr) =>
      resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error }),
    );
  });

const NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/;

class LibrarySources {
  constructor({ dataDir, env = async () => process.env, javaHome = null }) {
    this.outDir = path.join(dataDir, 'library-sources');
    this.env = env;
    this.javaHomeFixed = javaHome;
    this.zipIndex = new Map(); // zip/jar → Set of entries
    this.classpaths = new Map(); // module dir → { at, jars }
    this.origins = new Map(); // a written file → the module it was opened from
    this.opened = new Map(); // module|names → the answer, so hovering the same name does not read the archive again
    this.pending = new Map(); // what is being worked out now: asked twice, done once
    this.byTail = new Map(); // src.zip → Map of "java/util/Map.java" and its tail → entry
  }

  /** The same work asked for at once is done once. */
  once(key, work) {
    if (this.pending.has(key)) return this.pending.get(key);
    const promise = Promise.resolve()
      .then(work)
      .finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  async javaHome() {
    if (this.javaHomeFixed) return this.javaHomeFixed;
    const env = await this.env();
    if (env.JAVA_HOME && fs.existsSync(path.join(env.JAVA_HOME, 'lib', 'src.zip'))) return env.JAVA_HOME;
    if (fs.existsSync('/usr/libexec/java_home')) {
      const answer = await run('/usr/libexec/java_home', [], { timeout: 5000 });
      const home = answer.stdout.trim();
      if (answer.ok && home) return home;
    }
    return env.JAVA_HOME || null;
  }

  async entries(archive) {
    if (this.zipIndex.has(archive)) return this.zipIndex.get(archive);
    return this.once(`entries:${archive}`, async () => {
      const answer = await run('unzip', ['-Z1', archive], { timeout: 20000 });
      const set = new Set(answer.ok ? answer.stdout.split('\n').filter(Boolean) : []);
      // A failure (a timeout, no unzip) is not remembered: the next look tries again.
      if (answer.ok) this.zipIndex.set(archive, set);
      return set;
    });
  }

  /** src.zip's entries by their package path (`java/util/Map.java`), its modules' folders left out. */
  async tails(archive) {
    if (this.byTail.has(archive)) return this.byTail.get(archive);
    const entries = await this.entries(archive);
    const map = new Map();
    for (const entry of entries) {
      if (!entry.endsWith('.java')) continue;
      map.set(entry, entry);
      // `java.base/java/util/Map.java` is found by `java/util/Map.java`.
      const slash = entry.indexOf('/');
      if (slash > 0 && entry.slice(0, slash).includes('.')) map.set(entry.slice(slash + 1), entry);
    }
    if (entries.size) this.byTail.set(archive, map);
    return map;
  }

  /** The module a file belongs to: the nearest folder above it with a pom.xml. */
  moduleOf(file) {
    if (this.origins.has(file)) return this.origins.get(file);
    let dir = path.dirname(file);
    while (dir && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'pom.xml'))) return dir;
      dir = path.dirname(dir);
    }
    return null;
  }

  async classpath(moduleDir) {
    if (!moduleDir) return [];
    return this.once(`classpath:${moduleDir}`, () => this.readClasspath(moduleDir));
  }

  async readClasspath(moduleDir) {
    const pom = path.join(moduleDir, 'pom.xml');
    const stamp = fs.existsSync(pom) ? fs.statSync(pom).mtimeMs : 0;
    const written = path.join(moduleDir, 'target', 'smart-terminal.classpath');
    const writtenAt = fs.existsSync(written) ? fs.statSync(written).mtimeMs : 0;
    const held = this.classpaths.get(moduleDir);
    // Kept while neither the pom nor the classpath a build leaves changed — and an empty answer not at all, so building once is enough.
    if (held && held.stamp === stamp && held.writtenAt === writtenAt && held.jars.length) return held.jars;
    let text = '';
    if (fs.existsSync(written) && fs.statSync(written).mtimeMs >= stamp) text = fs.readFileSync(written, 'utf8');
    if (!text) {
      const out = path.join(os.tmpdir(), `st-classpath-${process.pid}-${Date.now()}.txt`);
      const wrapper = path.join(moduleDir, 'mvnw');
      const mvn = fs.existsSync(wrapper) ? wrapper : 'mvn';
      // Offline: what is already in ~/.m2 is what there is to read.
      const answer = await run(mvn, ['-o', '-q', '-B', 'dependency:build-classpath', `-Dmdep.outputFile=${out}`], {
        cwd: moduleDir,
        env: await this.env(),
        timeout: 120000,
      });
      if (answer.ok && fs.existsSync(out)) {
        text = fs.readFileSync(out, 'utf8');
        fs.rmSync(out, { force: true });
      }
    }
    const jars = text
      .split(path.delimiter)
      .map((one) => one.trim())
      .filter((one) => one.endsWith('.jar') && fs.existsSync(one));
    this.classpaths.set(moduleDir, { stamp, writtenAt, jars });
    return jars;
  }

  write(parts, text, origin) {
    const file = path.join(this.outDir, ...parts);
    // Already written with this very text: left as it is.
    if (fs.existsSync(file)) {
      try {
        if (fs.readFileSync(file, 'utf8') === text) {
          if (origin) this.origins.set(file, origin);
          return file;
        }
      } catch {
        // Unreadable: written again below.
      }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
    fs.writeFileSync(file, text);
    // Read-only: a library is looked at, not edited.
    fs.chmodSync(file, 0o444);
    if (origin) this.origins.set(file, origin);
    return file;
  }

  /** The outermost class of a name: `java.util.Map.Entry` lives in `java/util/Map.java`. */
  static topLevel(name) {
    // `java.lang.Thread$State` is in Thread.java.
    const parts = name.split('$')[0].split('.');
    const at = parts.findIndex((part) => /^[A-Z]/.test(part));
    return at < 0 ? name : parts.slice(0, at + 1).join('.');
  }

  /**
   * Open the first of `names` that exists outside the project. `from` is the
   * file the click was in, whose module's dependencies are looked through.
   */
  async open({ names, from }) {
    const wanted = [...new Set((names || []).filter((name) => typeof name === 'string' && NAME.test(name)).map(LibrarySources.topLevel))];
    if (!wanted.length) return { ok: false, error: 'No class name to look for.' };
    const moduleKey = from ? this.moduleOf(from) ?? '' : '';
    const key = `${moduleKey}|${wanted.join(',')}`;
    const kept = this.opened.get(key);
    if (kept && fs.existsSync(kept.path)) return kept;
    const answer = await this.once(`open:${key}`, () => this.find(wanted, from));
    if (answer.ok) {
      this.opened.set(key, answer);
      // A few hundred names at most: the oldest goes first.
      if (this.opened.size > 400) this.opened.delete(this.opened.keys().next().value);
    }
    return answer;
  }

  async find(wanted, from) {

    // 1. The JDK.
    const home = await this.javaHome();
    const srcZip = home ? path.join(home, 'lib', 'src.zip') : null;
    if (srcZip && fs.existsSync(srcZip)) {
      const tails = await this.tails(srcZip);
      for (const name of wanted) {
        const tail = `${name.replace(/\./g, '/')}.java`;
        const entry = tails.get(tail);
        if (!entry) continue;
        const answer = await run('unzip', ['-p', srcZip, entry], { timeout: 20000 });
        if (!answer.ok) continue;
        // macOS keeps a JDK in …/<name>/Contents/Home; elsewhere the home folder is the name.
        const jdk = (/[\\/]Contents[\\/]Home[\\/]?$/.test(home) ? path.basename(path.resolve(home, '..', '..')) : path.basename(home)) || 'jdk';
        const file = this.write(['jdk', jdk, ...entry.split('/')], answer.stdout, null);
        return { ok: true, path: file, kind: 'source', origin: `JDK · ${jdk}`, name };
      }
    }

    // 2 and 3. The module's dependencies.
    const moduleDir = from ? this.moduleOf(from) : null;
    const jars = await this.classpath(moduleDir);
    for (const name of wanted) {
      const classEntry = `${name.replace(/\./g, '/')}.class`;
      for (const jar of jars) {
        const entries = await this.entries(jar);
        if (!entries.has(classEntry)) continue;
        const base = path.basename(jar, '.jar');
        const sources = jar.replace(/\.jar$/, '-sources.jar');
        if (fs.existsSync(sources)) {
          const sourceEntry = `${name.replace(/\./g, '/')}.java`;
          const answer = await run('unzip', ['-p', sources, sourceEntry], { timeout: 20000 });
          if (answer.ok && answer.stdout) {
            const file = this.write(['maven', base, ...sourceEntry.split('/')], answer.stdout, moduleDir);
            return { ok: true, path: file, kind: 'source', origin: base, name };
          }
        }
        const javap = home && fs.existsSync(path.join(home, 'bin', 'javap')) ? path.join(home, 'bin', 'javap') : 'javap';
        const answer = await run(javap, ['-p', '-constants', '-cp', jar, name], { env: await this.env(), timeout: 30000 });
        if (!answer.ok) continue;
        const text = javapToJava(answer.stdout, { name, jar: base });
        const file = this.write(['maven', base, ...`${name.replace(/\./g, '/')}.java`.split('/')], text, moduleDir);
        return { ok: true, path: file, kind: 'decompiled', origin: base, name };
      }
    }
    if (!moduleDir && !srcZip) return { ok: false, error: 'No JDK sources and no Maven module to look in.' };
    return {
      ok: false,
      error: jars.length
        ? `${wanted[0]} is not in the JDK or in this module's dependencies.`
        : `${wanted[0]} is not in the JDK, and this module's dependencies could not be read (build it once, or run Maven › Sync).`,
    };
  }
}

/* --- javap's listing, written back as Java ------------------------------- */

/** Split on commas that are not inside <…>. */
function topLevelCommas(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '<') depth += 1;
    else if (c === '>') depth -= 1;
    else if (c === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = text.slice(start).trim();
  if (last) out.push(last);
  return out;
}

/** `java.lang.String` → `String`, and the rest kept for the imports. */
function shorten(text, pkg, imports) {
  return text.replace(/\b((?:[a-z_][\w$]*\.)+)([A-Z][\w$]*)/g, (whole, prefix, simple) => {
    const owner = prefix.slice(0, -1);
    if (owner === 'java.lang' || owner === pkg) return simple;
    imports.add(`${owner}.${simple}`);
    return simple;
  });
}

function javapToJava(listing, { name, jar }) {
  const lines = listing.split('\n');
  const pkg = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : '';
  const imports = new Set();
  const out = [];
  let source = '';
  let annotation = false;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const compiled = /^Compiled from "(.*)"/.exec(line);
    if (compiled) {
      source = compiled[1];
      continue;
    }
    if (/^\S.*\{$/.test(line)) {
      // The declaration: drop the package from its own name; an annotation is written as one.
      let decl = line.replace(`${name}`, name.split('.').pop());
      if (/\binterface\b/.test(decl) && /extends java\.lang\.annotation\.Annotation\s*\{$/.test(decl)) {
        decl = decl.replace(/\binterface\b/, '@interface').replace(/\s*extends java\.lang\.annotation\.Annotation/, '').replace(/\babstract\s+/, '');
        annotation = true;
      }
      out.push(shorten(decl, pkg, imports));
      out.push('');
      continue;
    }
    if (line === '}') {
      out.push('}');
      continue;
    }
    const member = line.trim();
    if (/^static \{\};$/.test(member)) continue;
    const method = /^(.*?)([\w$]+)\((.*)\)(\s+throws\s+.*)?;$/.exec(member);
    if (method) {
      const [, head, methodName, params, throwsPart = ''] = method;
      const simpleOwner = name.split('.').pop();
      const isConstructor = methodName === simpleOwner || `${pkg}.${methodName}` === name || methodName === name;
      const named = topLevelCommas(params).map((type, i) => `${type} arg${i}`);
      const shown = isConstructor ? simpleOwner : methodName;
      if (annotation) {
        // An annotation's elements: `String value();`, as written in source.
        out.push(`    ${shorten(`${head.replace(/\b(public|abstract)\s+/g, '')}${shown}()`, pkg, imports)};`);
        continue;
      }
      const abstract = /\babstract\b/.test(head) || (/\binterface\b/.test(out[0] ?? '') && !/\b(static|default)\b/.test(head));
      const body = abstract || /\bnative\b/.test(head) ? ';' : ' { /* compiled code */ }';
      out.push(`    ${shorten(`${head}${shown}(${named.join(', ')})${throwsPart}`, pkg, imports)}${body}`);
      continue;
    }
    out.push(`    ${shorten(member, pkg, imports)}`);
  }
  const header = [
    '//',
    `// Read from ${jar}.jar${source ? ` (compiled from ${source})` : ''}.`,
    '// No sources jar is downloaded, so this is the class as compiled: its fields and',
    '// signatures, without method bodies. Maven › Download Sources on the module, then',
    '// ⌘-click again, to see the real code.',
    '//',
    '',
  ];
  const head = [...header, ...(pkg ? [`package ${pkg};`, ''] : [])];
  const imported = [...imports].filter((one) => !one.startsWith(`${pkg}.`) || one.split('.').length - pkg.split('.').length > 1).sort();
  if (imported.length) head.push(...imported.map((one) => `import ${one};`), '');
  return `${head.join('\n')}${out.join('\n')}\n`;
}

module.exports = { LibrarySources, javapToJava, topLevelCommas };
