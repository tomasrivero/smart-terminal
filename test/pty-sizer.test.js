'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PtySizer } = require('../electron/pty-sizer');

/** A taker as Remote and Org are: it says it drives before it resizes, and stops before it gives back. */
function taker(sizer) {
  const driven = new Set();
  return {
    drives: (ptyId) => driven.has(ptyId),
    take(ptyId, cols, rows) { driven.add(ptyId); sizer.from(this, ptyId, cols, rows); },
    giveBack(ptyId, cols, rows) { driven.delete(ptyId); sizer.from(this, ptyId, cols, rows); },
    dropSilently(ptyId) { driven.delete(ptyId); },
  };
}

test('the latest to take a session has its size; giving it back returns the one before, then the app', () => {
  const applied = [];
  const sizer = new PtySizer((id, cols, rows) => applied.push([id, cols, rows]));
  const phone = taker(sizer);
  const browser = taker(sizer);
  sizer.app('p1', 120, 40);
  phone.take('p1', 46, 25);
  browser.take('p1', 90, 30);
  sizer.app('p1', 130, 42);
  assert.deepEqual(applied.at(-1), ['p1', 90, 30], 'the app waits while someone has it');
  // The phone lets go with the size it remembers for the app; the browser still has it.
  const before = applied.length;
  phone.giveBack('p1', 120, 40);
  assert.equal(applied.length, before, 'nothing changes for the one still looking');
  browser.giveBack('p1', 120, 40);
  assert.deepEqual(applied.at(-1), ['p1', 130, 42], 'the app\'s latest size, not an old one');
});

test('giving it back while another took it later returns the later one\'s size', () => {
  const applied = [];
  const sizer = new PtySizer((id, cols, rows) => applied.push([id, cols, rows]));
  const phone = taker(sizer);
  const browser = taker(sizer);
  sizer.app('p1', 120, 40);
  phone.take('p1', 46, 25);
  browser.take('p1', 90, 30);
  browser.giveBack('p1', 120, 40);
  assert.deepEqual(applied.at(-1), ['p1', 46, 25]);
});

test('a taker that let go without saying so does not keep the app from sizing the session', () => {
  const applied = [];
  const sizer = new PtySizer((id, cols, rows) => applied.push([id, cols, rows]));
  const phone = taker(sizer);
  phone.take('p1', 46, 25);
  phone.dropSilently('p1');
  sizer.app('p1', 100, 30);
  assert.deepEqual(applied.at(-1), ['p1', 100, 30]);
});
