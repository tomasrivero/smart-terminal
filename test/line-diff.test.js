const test = require('node:test');
const assert = require('node:assert/strict');
const { chunksOf, mapLine, revertChange, wordChanges } = require('../.test-build/lib/lineDiff.js');

const apply = (text, change) => text.slice(0, change.from) + change.insert + text.slice(change.to);

const HEAD = ['a', 'common', 'mongo', 'gateway', 'agent', '<!--', 'x', '-->', 'end'].join('\n');
const NOW = ['a', 'common', 'reactive', 'mongo', 'gateway', 'agent', 'rtimelog', 'rprojects', '<!--', 'x', '-->', 'end'].join('\n');

test('a line added and two more added are two chunks, with nothing on the left', () => {
  const chunks = chunksOf(HEAD, NOW);
  assert.deepEqual(chunks, [
    { aFrom: 2, aTo: 2, bFrom: 2, bTo: 3 },
    { aFrom: 5, aTo: 5, bFrom: 6, bTo: 8 },
  ]);
});

test('» takes each kind of change back exactly', () => {
  for (const [left, right] of [
    [HEAD, NOW],
    ['a\nb\nc', 'a\nB\nc'], // changed
    ['a\nb\nc', 'a\nc'], // deleted in the middle
    ['a\nb\nc', 'a\nb'], // deleted at the end
    ['a\nb', 'a\nb\nc'], // added at the end
    ['a\nb', 'x\na\nb'], // added at the start
    ['', 'a'], // a new file
  ]) {
    let now = right;
    // Taken back one by one, last first, the right side ends as the left.
    for (const chunk of [...chunksOf(left, right)].reverse()) now = apply(now, revertChange(now, left, chunk));
    assert.equal(now, left, `${JSON.stringify(left)} ← ${JSON.stringify(right)}`);
  }
});

test('ignoring whitespace makes an indentation change no difference', () => {
  assert.equal(chunksOf('a\n  b', 'a\n    b').length, 1);
  assert.equal(chunksOf('a\n  b', 'a\n    b', 'trim').length, 0);
  assert.equal(chunksOf('a\nb c', 'a\nbc', 'whitespace').length, 0);
  assert.equal(chunksOf('a\nb', 'a\n\nb', 'blank').length, 0);
});

test('the words that changed inside a changed line', () => {
  const { del, add } = wordChanges('<version>4.1.1</version>', '<version>4.2.0</version>');
  assert.ok(del.length && add.length);
  assert.equal('<version>4.2.0</version>'.slice(add[0][0], add[add.length - 1][1]).includes('2'), true);
});

test('scrolling: a line faces the line across the changes before it', () => {
  const chunks = chunksOf(HEAD, NOW);
  assert.equal(mapLine(chunks, 0, 'left'), 0);
  assert.equal(mapLine(chunks, 3, 'left'), 4);
  assert.equal(mapLine(chunks, 8, 'left'), 11);
  assert.equal(mapLine(chunks, 11, 'right'), 8);
});
