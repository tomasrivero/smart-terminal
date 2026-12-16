'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const W = require('../electron/angular-workspace.js');
const { probe } = require('../electron/lang-files.js');
const { workbenchContributions } = require('../electron/extensions.js');
const H = require('../.test-build/lib/extensionHost');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'angular-ws-'));
function put(rel, text = '') {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
}

put('shop/angular.json', `{
  // the CLI writes no comments, people do
  "cli": { "packageManager": "pnpm" },
  "projects": {
    "shop": { "projectType": "application", "root": "", "sourceRoot": "src", "prefix": "shop",
      "architect": { "build": { "builder": "@angular/build:application", "configurations": { "production": {}, "development": {} }, "defaultConfiguration": "production" },
                     "serve": { "options": { "port": 4300 } }, "test": {} } },
    "ui": { "projectType": "library", "root": "projects/ui", "architect": { "build": { "builder": "@angular/build:ng-packagr" } } },
  },
}`);
put('shop/package.json', JSON.stringify({ name: 'shop', dependencies: { '@angular/core': '^19.1.0' }, scripts: { start: 'ng serve', 'e2e:ci': 'playwright test', 'bad name;rm': 'x' } }));
put('shop/src/app/app.component.ts', 'x');
put('nx/nx.json', '{}');
put('nx/package.json', JSON.stringify({ devDependencies: { '@angular/core': '20.0.0' } }));
put('nx/yarn.lock', '');
put('nx/apps/admin/project.json', JSON.stringify({ name: 'admin', projectType: 'application', targets: { serve: { executor: '@nx/angular:dev-server' }, lint: {} } }));
put('plain/package.json', JSON.stringify({ dependencies: { react: '19' } }));

test('an Angular CLI workspace is read from a folder inside it: projects, targets, configurations, scripts', () => {
  const ws = W.read({ root: path.join(root, 'shop/src/app') });
  assert.equal(ws.root, path.join(root, 'shop'));
  assert.equal(ws.kind, 'cli');
  assert.equal(ws.packageManager, 'pnpm', 'angular.json says so');
  assert.equal(ws.version, '19.1.0');
  assert.deepEqual(ws.projects.map((p) => `${p.name}:${p.type}`), ['shop:application', 'ui:library']);
  const build = ws.projects[0].targets.find((t) => t.name === 'build');
  assert.deepEqual(build.configurations, ['production', 'development']);
  assert.equal(build.defaultConfiguration, 'production');
  assert.equal(ws.projects[0].targets.find((t) => t.name === 'serve').port, 4300);
  assert.deepEqual(ws.scripts.map((s) => s.name), ['start', 'e2e:ci'], 'a script name a shell would read as two is left out');
});

test('an Nx workspace lists its project.json projects, and the lockfile names the package manager', () => {
  const ws = W.read({ root: path.join(root, 'nx/apps/admin') });
  assert.equal(ws.kind, 'nx');
  assert.equal(ws.packageManager, 'yarn');
  assert.deepEqual(ws.projects.map((p) => p.name), ['admin']);
  assert.deepEqual(ws.projects[0].targets.map((t) => t.name), ['serve', 'lint']);
});

test('a folder with no Angular says so, and a missing folder is an error', () => {
  assert.equal(W.read({ root: path.join(root, 'plain') }).root, null);
  assert.equal(W.read({ root: path.join(root, 'gone') }).ok, false);
});

test('the command for a target is written from names, with the package manager the workspace uses', () => {
  const shop = path.join(root, 'shop');
  assert.equal(H.buildCommand({ tool: 'ng', root: shop, packageManager: 'npm', project: 'shop', target: 'serve', configuration: 'development', goals: [], extra: ['--open', '--port=4300'] }).command,
    'npx ng serve shop --configuration=development --open --port=4300');
  assert.equal(H.buildCommand({ tool: 'ng', root: shop, packageManager: 'pnpm', project: 'shop', target: 'storybook', goals: [] }).command, 'pnpm ng run shop:storybook');
  assert.equal(H.buildCommand({ tool: 'ng', root: shop, packageManager: 'yarn', nx: true, project: 'admin', target: 'build', configuration: 'production', goals: [] }).command, 'yarn nx run admin:build:production');
  assert.equal(H.buildCommand({ tool: 'script', root: shop, packageManager: 'bun', script: 'e2e:ci', goals: [] }).command, 'bun run e2e:ci');
  assert.equal(H.buildCommand({ tool: 'ng', root: shop, packageManager: 'npm', project: 'shop', target: 'test', goals: [], extra: ['--port', '9876'] }).command, 'npx ng test shop --port=9876');
});

test('anything that is not a name or an allowed flag is refused', () => {
  const shop = path.join(root, 'shop');
  const run = (extra) => H.buildCommand(Object.assign({ tool: 'ng', root: shop, packageManager: 'npm', project: 'shop', target: 'serve', goals: [] }, extra));
  assert.throws(() => run({ project: 'shop; rm -rf ~' }), /not a project name/);
  assert.throws(() => run({ target: '$(id)' }), /not a target/);
  assert.throws(() => run({ configuration: 'a b' }), /not a configuration/);
  assert.throws(() => run({ extra: ['--output-path=/etc'] }), /not a flag a panel may pass/);
  assert.throws(() => run({ extra: ['--host=evil.example'] }), /needs a value/);
  assert.throws(() => run({ packageManager: 'sh' }), /not a package manager/);
  assert.throws(() => run({ dir: path.join(root, 'nx') }), /not inside the project/);
  assert.throws(() => H.buildCommand({ tool: 'script', root: shop, script: 'x && y', goals: [] }), /not a script name/);
});

test('a deploy is asked about first; a serve is not', () => {
  assert.match(H.needsConsent('build.run', { tool: 'ng', target: 'deploy', project: 'shop' }), /^Run ng deploy shop\?/);
  assert.match(H.needsConsent('build.run', { tool: 'script', script: 'publish', packageManager: 'npm' }), /npm run publish/);
  assert.equal(H.needsConsent('build.run', { tool: 'ng', target: 'serve', project: 'shop' }), null);
  assert.equal(H.route('build.angular'), 'build');
});

test('a marker can ask what its file says: a package.json that depends on Angular', async () => {
  const dirs = [path.join(root, 'shop'), path.join(root, 'plain')];
  const found = await probe(dirs, ['package.json', 'angular.json'], [{ file: 'package.json', contains: '"@angular/core"' }]);
  assert.ok(found[dirs[0]].includes('package.json?"@angular/core"'));
  assert.ok(found[dirs[0]].includes('angular.json'));
  assert.ok(found[dirs[1]].includes('package.json'));
  assert.ok(!found[dirs[1]].includes('package.json?"@angular/core"'));
});

test('markers with content, by priority, and nesting rules are taken from the manifest and checked', () => {
  const w = workbenchContributions([{
    id: 'ng', enabled: true, contributes: { explorer: {
      markers: [{ file: 'package.json', contains: '"@angular/core"', label: 'Angular', priority: -1 }, { file: 'angular.json', label: 'CLI', priority: 5 }, { file: 'x', contains: '(' }],
      nesting: [{ parent: '^(.+)\\.ts$', children: ['$1.html', '../escape.ts'], setting: 'explorer.group' }, { parent: '(', children: ['a'] }],
    } },
  }]);
  assert.deepEqual(w.markers.map((m) => m.file), ['angular.json', 'package.json'], 'sorted by priority, and a bad pattern dropped');
  assert.equal(w.nesting.length, 1);
  assert.deepEqual(w.nesting[0].children, ['$1.html'], 'a child is a name, never a path');
});

test('the Angular extension ships as a manifest the app accepts', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../extensions/angular/extension.json'), 'utf8'));
  const w = workbenchContributions([{ id: 'angular', enabled: true, builtIn: true, contributes: manifest.contributes }]);
  assert.deepEqual(manifest.contributes.languages.map((l) => l.id), ['typescript', 'angular-html', 'scss', 'css']);
  assert.ok(manifest.contributes.languages.every((l) => l.provider === 'provider.js'), 'one provider, one worker');
  assert.deepEqual(w.views.map((v) => v.id), ['ng-project', 'ng-components', 'ng-routes']);
  assert.equal(w.codeThemes.length, 3);
  for (const menu of w.menus) for (const icon of [menu.icon].filter(Boolean)) assert.ok(w.icons[icon], `${menu.id} has its icon`);
  for (const theme of w.codeThemes) assert.ok(theme.tokens['tag.component'] && theme.tokens['keyword.block'], `${theme.id} styles Angular's own elements`);
  // a folder is an Angular project for what identifies one, not for having a package.json
  const pf = w.projectFiles.find((x) => x.language === 'typescript');
  assert.deepEqual(pf.detect.map((d) => d.file), ['angular.json', 'package.json', 'project.json']);
  assert.equal(pf.detect[1].contains, '"@angular/core"');
});
