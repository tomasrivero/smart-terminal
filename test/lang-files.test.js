'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { heads, probe, walk, locate } = require('../electron/lang-files.js');
const {
  languageRules,
  withLanguageSources,
  workbenchContributions,
  cleanIcon,
  readManifest,
} = require('../electron/extensions.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lang-files-'));
function put(rel, text = '') {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
}

put('pom.xml', '<project><artifactId>demo</artifactId></project>');
const app = put('src/main/java/com/acme/App.java', 'package com.acme;\npublic class App {}\n');
put('src/test/java/com/acme/AppTest.java', 'class AppTest {}');
put('target/classes/com/acme/App.class', 'binary');
put('node_modules/x/Y.java', 'class Y {}');
put('module/build.gradle.kts', 'plugins {}');

test('heads reads the opening of a file, and nothing when it has not changed', async () => {
  const [first] = await heads([{ path: app }]);
  assert.match(first.text, /public class App/);
  const [again] = await heads([{ path: app, mtimeMs: first.mtimeMs }]);
  assert.equal(again.same, true);
  assert.equal(again.text, undefined);
  const [missing] = await heads([{ path: path.join(root, 'nope.java') }]);
  assert.ok(missing.error);
  const [relative] = await heads([{ path: 'relative/Path.java' }]);
  assert.ok(relative.error, 'only full paths');
});

test('probe says which marker files each folder holds', async () => {
  const found = await probe([root, path.join(root, 'module'), path.join(root, 'src')], ['pom.xml', 'build.gradle.kts']);
  assert.deepEqual(found[root], ['pom.xml']);
  assert.deepEqual(found[path.join(root, 'module')], ['build.gradle.kts']);
  assert.deepEqual(found[path.join(root, 'src')], []);
});

test('walk lists sources and build files, skips build output, and reads what it is asked to', async () => {
  const result = await walk(root, { extensions: ['java'], names: ['pom.xml', 'build.gradle.kts'], read: ['pom.xml'] });
  assert.deepEqual(result.files.sort(), ['module/build.gradle.kts', 'pom.xml', 'src/main/java/com/acme/App.java', 'src/test/java/com/acme/AppTest.java']);
  assert.match(result.buildFiles['pom.xml'], /artifactId/);
  assert.equal(result.buildFiles['module/build.gradle.kts'], undefined);
  const capped = await walk(root, { extensions: ['java'], maxFiles: 1 });
  assert.equal(capped.files.length, 1);
  assert.equal(capped.cut, true);
});

test('locate finds a type by its path tail, main sources first', async () => {
  put('other/src/test/java/com/acme/App.java', 'class App {}');
  const found = await locate(root, ['com/acme/App.java']);
  assert.equal(found.paths[0], app);
  assert.equal(found.paths.length, 2);
});

// --- the manifest contract -------------------------------------------------------

test('the Java extension declares a language, a provider and its workbench data', () => {
  const manifest = readManifest(path.join(__dirname, '..', 'extensions', 'java'));
  const rows = [{ ...manifest, status: 'installed', enabled: true, builtIn: true }];
  const [java] = withLanguageSources(languageRules(rows));
  assert.equal(java.id, 'java');
  assert.deepEqual(java.extensions, ['java', 'jav']);
  assert.ok(java.source.includes('var provider'));
  assert.ok(java.capabilities.includes('semanticTokens'));
  const workbench = workbenchContributions(rows);
  assert.ok(workbench.icons['java-record']);
  assert.ok(workbench.folders.some((rule) => new RegExp(rule.match).test('app/src/main/java')));
  assert.equal(workbench.codeThemes.length, 4);
  assert.ok(workbench.menus.some((item) => item.id === 'java.new.record'));
  assert.equal(workbench.configuration[0].extension, 'java');
});

test('a disabled extension speaks no language and draws nothing', () => {
  const manifest = readManifest(path.join(__dirname, '..', 'extensions', 'java'));
  const rows = [{ ...manifest, status: 'installed', enabled: false, builtIn: true }];
  assert.deepEqual(languageRules(rows), []);
  assert.deepEqual(workbenchContributions(rows).icons, {});
});

test('what a manifest says is cleaned before it reaches the window', () => {
  assert.deepEqual(cleanIcon({ shape: 'circle', color: '#123456', letter: 'ABC', overlay: 'nope' }), { shape: 'circle', color: '#123456', letter: 'AB' });
  assert.equal(cleanIcon({ shape: 'svg', path: '<script>' }).path, undefined, 'only SVG path data');
  assert.equal(cleanIcon({ shape: 'x', color: 'red;background:url(x)' }).color, undefined);
  const rows = [{
    id: 'bad', name: 'Bad', version: '1.0.0', status: 'installed', enabled: true, builtIn: false, dir: root, permissions: [],
    contributes: {
      languages: [{ id: 'Bad Id', extensions: ['x'] }, { id: 'ok', extensions: ['.OK'], capabilities: ['format', 'launchMissiles'], provider: '../../etc/passwd' }],
      explorer: { folders: [{ match: '(', icon: 'x' }, { match: 'src$', icon: 'y' }] },
    },
  }];
  const langs = withLanguageSources(languageRules(rows));
  assert.deepEqual(langs.map((l) => l.id), ['ok']);
  assert.deepEqual(langs[0].extensions, ['ok']);
  assert.deepEqual(langs[0].capabilities, ['format']);
  assert.equal(langs[0].source, null);
  assert.match(langs[0].error, /outside the extension folder/);
  assert.deepEqual(workbenchContributions(rows).folders.map((f) => f.match), ['src$']);
});

test('a downloaded provider runs with the network shut', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lang-ext-'));
  fs.writeFileSync(path.join(dir, 'p.js'), 'var provider = {};');
  const rows = [{ id: 'dl', name: 'Dl', version: '1.0.0', status: 'installed', enabled: true, builtIn: false, dir, permissions: [], contributes: { languages: [{ id: 'dl', extensions: ['dl'], provider: 'p.js' }] } }];
  const [rule] = withLanguageSources(languageRules(rows));
  assert.match(rule.source, /an extension renderer has no network/);
});
