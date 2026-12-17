const test = require('node:test');
const assert = require('node:assert');
const docker = require('../electron/docker');

test('ports: the published ones, each once, IPv4 and IPv6 alike', () => {
  assert.deepEqual(docker.ports('0.0.0.0:52109->27017/tcp, :::52109->27017/tcp, 8080/tcp'), [{ host: 52109, container: 27017, proto: 'tcp' }]);
  assert.deepEqual(docker.ports(''), []);
});

test('health from the status words', () => {
  assert.equal(docker.health('Up 3 hours (healthy)'), 'healthy');
  assert.equal(docker.health('Up 2 seconds (health: starting)'), 'starting');
  assert.equal(docker.health('Up 1 minute'), null);
});

test('a container row: its compose project, dev container and Testcontainers marks', () => {
  const c = docker.container({ ID: 'abc', Names: 'shop-db-1', Image: 'postgres:15', State: 'running', Status: 'Up 1 hour (unhealthy)', Ports: '0.0.0.0:5432->5432/tcp', Labels: 'com.docker.compose.project=shop,com.docker.compose.service=db,org.testcontainers=true' });
  assert.equal(c.project, 'shop');
  assert.equal(c.service, 'db');
  assert.equal(c.health, 'unhealthy');
  assert.equal(c.testcontainers, true);
  assert.deepEqual(c.ports, [{ host: 5432, container: 5432, proto: 'tcp' }]);
});

test('nothing that looks like an option reaches docker', async () => {
  await assert.rejects(() => docker.inspect({ id: '--format={{.}}' }), /Not a container/);
  await assert.rejects(() => docker.containerAction({ id: '-f', action: 'remove' }), /Not a container/);
  assert.equal((await docker.containerAction({ id: 'abc', action: 'explode' })).ok, false);
  assert.equal((await docker.composeAction({ project: 'shop', action: 'up', configFiles: [] })).ok, false, 'up needs its files');
  assert.equal((await docker.prune({ what: 'everything' })).ok, false);
  assert.throws(() => docker.shellCommand({ id: 'x; rm -rf /' }), /Not a container/);
  assert.match(docker.shellCommand({ id: 'shop-db-1' }).command, /^docker exec -it shop-db-1 /);
});
