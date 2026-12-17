const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { SessionServer, exposed, MAX_NAME } = require('../electron/session-mcp');

const text = (body) => ({ content: [{ type: 'text', text: body }] });

test('one server carries every part: the sessions keep their names, the others are prefixed, calls go to their own part', async () => {
  const out = [];
  let jenkinsOn = false;
  const calls = [];
  const sources = [
    { key: 'sessions', prefix: '', static: [{ name: 'send_message', inputSchema: {} }], call: async (name) => { calls.push(['sessions', name]); return text('sent'); }, about: null },
    { key: 'review', prefix: 'review', static: [{ name: 'peers', inputSchema: {} }], call: async (name) => { calls.push(['review', name]); return text('peers'); }, about: 'bus' },
    { key: 'jenkins', prefix: 'jenkins', available: async () => ({ tools: jenkinsOn ? ['builds'] : [], message: null }), list: (names) => names.map((name) => ({ name, inputSchema: {} })), call: async (name) => { calls.push(['jenkins', name]); return text('builds'); }, about: 'jenkins' },
  ];
  const server = new SessionServer({ write: (m) => out.push(m), sources, pollMs: 20 });
  await server.handle({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(out[0].result.serverInfo.name, 'smart-terminal');
  assert.match(out[0].result.instructions, /bus/);
  await server.handle({ id: 2, method: 'tools/list' });
  assert.deepEqual(out[1].result.tools.map((t) => t.name), ['send_message', 'review_peers']);
  await server.handle({ id: 3, method: 'tools/call', params: { name: 'review_peers', arguments: {} } });
  assert.deepEqual(calls.pop(), ['review', 'peers'], 'the part is called by its own name');
  // Jenkins connected while the session runs: the list changes and the session is told.
  jenkinsOn = true;
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(out.some((m) => m.method === 'notifications/tools/list_changed'));
  await server.handle({ id: 4, method: 'tools/call', params: { name: 'jenkins_builds', arguments: {} } });
  assert.deepEqual(calls.pop(), ['jenkins', 'builds']);
  await server.handle({ id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  assert.equal(out[out.length - 1].result.isError, true);
  clearInterval(server.timer);
});

test('a name the prefix would take past the limit is shortened, the same way every time', () => {
  const long = 'acc_' + 'x'.repeat(60);
  const one = exposed('kos', long);
  assert.ok(one.length <= MAX_NAME);
  assert.equal(one, exposed('kos', long));
  assert.equal(exposed('jenkins', 'builds'), 'jenkins_builds');
  assert.equal(exposed('', 'send_message'), 'send_message');
});

test('the real script starts with every part and lists the sessions and the bus tools, with no app behind it', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'electron', 'session-mcp.js')], { env: { ...process.env, SMART_TERMINAL_BRIDGE: '', SMART_TERMINAL_SESSION_ID: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  child.stdout.on('data', (chunk) => lines.push(...String(chunk).split('\n').filter(Boolean)));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  for (let i = 0; i < 100 && lines.length < 2; i += 1) await new Promise((r) => setTimeout(r, 50));
  child.kill();
  const list = JSON.parse(lines.find((l) => JSON.parse(l).id === 2));
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes('send_message') && names.includes('list_sessions'), 'the sessions keep their names');
  assert.ok(names.includes('review_peers') && names.includes('review_claim'), 'the bus is prefixed');
  assert.ok(!names.some((n) => n.startsWith('jenkins_')), 'nothing connected: no Jenkins tools');
});
