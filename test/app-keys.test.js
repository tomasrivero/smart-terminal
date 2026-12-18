'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { keyBelongsToApp } = require('../.test-build/lib/appKeys.js');

const key = (key, mods = {}, altGraph = false) => ({ key, ctrlKey: false, shiftKey: false, altKey: false, ...mods, getModifierState: (m) => m === 'AltGraph' && altGraph });

test('AltGr on Windows (Ctrl+Alt) still types its symbol in the terminal', () => {
  for (const symbol of ['@', '#', '[', ']', '{', '}', '\\', '|', '€']) {
    assert.strictEqual(keyBelongsToApp(key(symbol, { ctrlKey: true, altKey: true })), false, symbol);
  }
  assert.strictEqual(keyBelongsToApp(key('q', { ctrlKey: true, altKey: true }, true)), false, 'AltGraph flagged');
});

test('the app keeps its own Ctrl+Alt, Ctrl+Shift, Ctrl+Tab and Alt+digit keys', () => {
  for (const k of ['w', 'M', '0', 'ArrowLeft', 'Enter']) assert.strictEqual(keyBelongsToApp(key(k, { ctrlKey: true, altKey: true })), true, k);
  assert.strictEqual(keyBelongsToApp(key('T', { ctrlKey: true, shiftKey: true })), true);
  assert.strictEqual(keyBelongsToApp(key('Tab', { ctrlKey: true })), true);
  assert.strictEqual(keyBelongsToApp(key('3', { altKey: true })), true);
});

test('plain typing and the shell\'s Ctrl+letter stay with the terminal', () => {
  assert.strictEqual(keyBelongsToApp(key('a')), false);
  assert.strictEqual(keyBelongsToApp(key('d', { ctrlKey: true })), false);
  assert.strictEqual(keyBelongsToApp(key('ArrowLeft', { ctrlKey: true, shiftKey: true })), false);
});
