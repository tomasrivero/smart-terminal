'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { readProgress, BuildTasks } = require('../electron/build-tasks.js');

test('a Maven reactor build is read into a fraction, a stage and a result', () => {
  const task = {};
  readProgress(task, '[INFO] Building timelog-ms 2.1.0                                [3/14]');
  assert.deepEqual([task.module, task.done, task.total], ['timelog-ms', 2, 14]);
  readProgress(task, '\x1b[1;34m[INFO] --- compiler:3.13.0:compile (default-compile) @ timelog-ms ---');
  assert.equal(task.stage, 'compiler:compile @ timelog-ms');
  readProgress(task, '[INFO] BUILD SUCCESS');
  assert.equal(task.result, 'success');
  assert.equal(task.done, 14);
});

test('a failure keeps its first error, and Gradle tasks move a Gradle build along', () => {
  const task = {};
  readProgress(task, '[ERROR] Failed to execute goal on project x: Could not resolve dependencies');
  readProgress(task, '[INFO] BUILD FAILURE');
  assert.equal(task.result, 'failure');
  assert.match(task.error, /Could not resolve/);
  const gradle = {};
  readProgress(gradle, '> Task :app:compileJava');
  assert.equal(gradle.stage, ':app:compileJava');
});

test('only the build tools run as background tasks', async () => {
  const tasks = new BuildTasks({ environment: async () => process.env, onChange: () => {} });
  await assert.rejects(tasks.start({ tool: 'rm', args: ['-rf', '/'], cwd: '/tmp' }), /Only Maven and Gradle/);
  await assert.rejects(tasks.start({ tool: 'mvn', args: [1], cwd: '/tmp' }), /needs its words/);
});
