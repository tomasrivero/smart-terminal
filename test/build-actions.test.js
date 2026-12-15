'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { resolveBuild, artifactIdOf, modulesOf } = require('../.test-build/lib/languages/buildActions.js');
const { buildCommand } = require('../.test-build/lib/extensionHost.js');

const action = (build) => ({ build: { tool: 'maven', extra: [], fromReactor: true, alsoMake: true, reload: false, ...build } });
const rootPom = '<project><artifactId>timelog-build</artifactId><modules><module>../common</module><!-- <module>../old</module> --><module>../rtimelog-ms</module></modules></project>';
const pom = (id) => `<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><artifactId>${id}</artifactId><dependencies><dependency><artifactId>x</artifactId></dependency></dependencies></project>`;

test('a module the opened pom aggregates from beside it is built from that reactor', () => {
  const run = resolveBuild(action({ goals: ['compile'] }), { dir: '/ws/rtimelog-ms', root: '/ws/build', pom: pom('rtimelog-ms'), rootPom });
  assert.deepEqual(run, { tool: 'maven', root: '/ws/build', dir: '/ws/build', goals: ['compile'], extra: ['-B', '-pl', ':rtimelog-ms', '-am'], reload: false });
  const line = buildCommand({ tool: 'maven', root: run.root, dir: run.dir, goals: run.goals, extra: run.extra });
  assert.equal(line.command, 'mvn compile -B -pl :rtimelog-ms -am');
  assert.equal(line.cwd, '/ws/build');
});

test('a module that is not in the reactor, or a commented-out one, is built in its own folder', () => {
  const run = resolveBuild(action({ goals: ['test'], alsoMake: false }), { dir: '/ws/old', root: '/ws/build', pom: pom('old'), rootPom });
  assert.equal(run.dir, '/ws/old');
  assert.deepEqual(run.extra, ['-B']);
  assert.deepEqual(modulesOf(rootPom, '/ws/build'), ['/ws/common', '/ws/rtimelog-ms']);
});

test('the artifact is the module own, not its parent or a dependency', () => {
  assert.equal(artifactIdOf(pom('billingms')), 'billingms');
  assert.match(resolveBuild(action({ goals: ['compile'] }), { dir: '/ws/x', root: '/ws/build' }).error, /no pom/);
});
