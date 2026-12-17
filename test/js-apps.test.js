const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const js = require('../electron/js-apps');

function folder(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsapps-'));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof text === 'string' ? text : JSON.stringify(text));
  }
  return dir;
}

test('an Angular workspace: each application served on its own, its ng start not listed twice', () => {
  const dir = folder({
    'package.json': { name: 'shop', scripts: { start: 'ng serve', build: 'ng build', test: 'ng test' }, dependencies: { '@angular/core': '^17.0.0' } },
    'angular.json': { projects: { shop: { projectType: 'application', architect: { serve: { options: { port: 4300 }, configurations: { development: {} } } } }, ui: { projectType: 'library', architect: {} } } },
    'pnpm-lock.yaml': '',
  });
  const { apps, others } = js.discover(dir);
  assert.deepEqual(apps.map((a) => [a.kind, a.name]), [['angular', 'shop']]);
  assert.equal(apps[0].port, 4300);
  assert.equal(apps[0].packageManager, 'pnpm');
  assert.deepEqual(others.map((a) => a.name).sort(), ['build', 'test']);
  const step = js.plan(apps[0], { port: 4500, configuration: 'development' });
  assert.deepEqual([step.command, ...step.args], ['pnpm', 'exec', 'ng', 'serve', '--project', 'shop', '--port', '4500', '--configuration', 'development']);
});

test('npm scripts that run something are listed; a Node app with no start script runs its entry file', () => {
  const dir = folder({
    'web/package.json': { name: 'web', scripts: { dev: 'vite', 'start:prod': 'node dist/server.js', lint: 'eslint .' } },
    'api/package.json': { name: 'api', main: 'src/server.ts' },
    'api/src/server.ts': 'console.log(1)',
    'node_modules/x/package.json': { name: 'x', scripts: { start: 'nope' } },
  });
  const { apps } = js.discover(dir);
  const names = apps.map((a) => `${a.kind}:${a.name}`).sort();
  assert.deepEqual(names, ['node:api', 'npm:dev', 'npm:start:prod']);
  const vite = apps.find((a) => a.name === 'dev');
  assert.equal(vite.tool, 'vite');
  assert.deepEqual(js.plan(vite, { args: '--host 0.0.0.0' }).args, ['run', 'dev', '--', '--host', '0.0.0.0']);
  const api = apps.find((a) => a.kind === 'node');
  assert.deepEqual([js.plan(api).command, ...js.plan(api).args], ['npx', '--yes', 'tsx', 'src/server.ts']);
});

test('the port a dev server took, from what it prints', () => {
  assert.deepEqual(js.portFrom('  ➜  Local:   http://localhost:5173/'), { port: 5173, scheme: 'http' });
  assert.deepEqual(js.portFrom('** Angular Live Development Server is listening on localhost:4200, open your browser on http://localhost:4200/ **'), { port: 4200, scheme: 'http' });
  assert.deepEqual(js.portFrom('Server listening on port 3000'), { port: 3000, scheme: 'http' });
  assert.equal(js.portFrom('Compiled successfully.'), null);
});

test('arguments are split like a shell splits them, and never expanded', () => {
  assert.deepEqual(js.splitArgs(`--name "a b" --x='$(rm -rf /)' plain`), ['--name', 'a b', '--x=$(rm -rf /)', 'plain']);
});

test('a run: its console kept, its port and readiness read, stopped with its tree', async () => {
  const dir = folder({ 'package.json': { name: 'srv', main: 'index.js' }, 'index.js': "console.log('listening on port 3999'); setInterval(() => {}, 1000);" });
  const runs = new js.Runs({ environment: async () => process.env });
  const states = [];
  runs.on('state', (s) => states.push(s.status));
  const [app] = js.discover(dir).apps;
  const started = await runs.start(app, {});
  await assert.rejects(() => runs.start(app, {}), /already running/);
  for (let i = 0; i < 50 && runs.list(dir)[0].status !== 'running'; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.equal(runs.list(dir)[0].port, 3999);
  assert.equal(runs.list(dir)[0].status, 'running');
  runs.stop(started.id);
  for (let i = 0; i < 50 && !runs.list(dir)[0].done; i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.equal(runs.list(dir)[0].status, 'stopped');
  assert.ok(runs.output(started.id).lines.some((l) => /listening on port 3999/.test(l)));
});
