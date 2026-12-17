const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { projectRepos, pomModules, gradleModules } = require('../electron/project-repos');
const git = require('../electron/git');

test('a pom names its modules, profiles included, comments left out', () => {
  const pom = '<project><modules><module>../agent-ms</module><!-- <module>old</module> --></modules><profiles><profile><modules><module> extra </module></modules></profile></profiles></project>';
  assert.deepEqual(pomModules(pom), ['../agent-ms', 'extra']);
});

test('settings.gradle includes and included builds', () => {
  assert.deepEqual(gradleModules("include ':app', ':lib:core'\n// include ':gone'\nincludeBuild '../shared'"), ['app', 'lib/core', '../shared']);
});

test('the repositories of a build pom that lists siblings, each once, by name', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prepos-'));
  const mk = (name, pom) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    if (pom) fs.writeFileSync(path.join(dir, 'pom.xml'), pom);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    return dir;
  };
  const build = mk('build', '<project><modules><module>../b-ms</module><module>../a-ms</module><module>inner</module><module>../missing</module></modules></project>');
  fs.mkdirSync(path.join(build, 'inner'));
  fs.writeFileSync(path.join(build, 'inner', 'pom.xml'), '<project/>');
  mk('a-ms', '<project><modules><module>../c-ms</module></modules></project>');
  mk('b-ms', '<project/>');
  mk('c-ms', null);
  const repos = await projectRepos(build, git.repoRoot);
  assert.deepEqual(repos.map((r) => r.name), ['a-ms', 'b-ms', 'build', 'c-ms']);
  fs.rmSync(base, { recursive: true, force: true });
});
