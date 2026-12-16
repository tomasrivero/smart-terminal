const test = require('node:test');
const assert = require('node:assert');
const { parseFrames, parseLocals, parseDump, PROMPT, STOP } = require('../electron/java-debugger.js');

test('jdb: a stop, its prompt, the stack and the variables', () => {
  const hit = STOP.exec('Breakpoint hit: "thread=http-nio-8010-exec-1", com.acme.Api.overview(), line=45 bci=0');
  assert.deepEqual(hit.slice(1, 6), ['Breakpoint hit', 'http-nio-8010-exec-1', 'com.acme.Api', 'overview', '45']);
  assert.equal(PROMPT.exec('...\nhttp-nio-8010-exec-1[1] ')[1], 'http-nio-8010-exec-1[1] ');
  assert.equal(PROMPT.exec('Initializing jdb ...\n> ')[1], '> ');
  assert.deepEqual(parseFrames('  [1] com.acme.Api.overview (Api.java:45)\n  [2] jdk.internal.reflect.X.invoke (Native Method)'), [
    { index: 1, className: 'com.acme.Api', method: 'overview', file: 'Api.java', line: 45 },
    { index: 2, className: 'jdk.internal.reflect.X', method: 'invoke', file: 'Native Method', line: null },
  ]);
  assert.deepEqual(parseLocals('Method arguments:\ntoken = instance of com.acme.Token(id=12)\nLocal variables:\nn = 3').variables, [
    { name: 'token', value: 'instance of com.acme.Token(id=12)', kind: 'argument' },
    { name: 'n', value: '3', kind: 'local' },
  ]);
  assert.deepEqual(parseDump('token = {\n    com.acme.Token.id: "12"\n    com.acme.Token.user: null\n}'), [
    { name: 'id', value: '"12"' },
    { name: 'user', value: 'null' },
  ]);
});

test('classAt: the class of a line, nested ones as the JVM names them', () => {
  const { provider } = require('../extensions/java/provider.js');
  const text = 'package a.b;\n\npublic class O {\n  int x;\n  void f() {\n    int y = 1;\n  }\n  static class In {\n    void g() {\n      int z;\n    }\n  }\n}\n';
  assert.deepEqual(provider.classAt({ path: 'O.java', text, lines: [4, 6, 10] }), ['a.b.O', 'a.b.O', 'a.b.O$In']);
});
