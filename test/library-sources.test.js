const test = require('node:test');
const assert = require('node:assert');
const { javapToJava, topLevelCommas, LibrarySources } = require('../electron/library-sources.js');

test('javap listing written back as Java', () => {
  const listing = [
    'Compiled from "Thing.java"',
    'public class org.acme.Thing extends org.acme.Base implements java.lang.Comparable<org.acme.Thing> {',
    '  public static final int MAX;',
    '  public org.acme.Thing(java.lang.String, java.util.Map<java.lang.String, java.lang.Integer>);',
    '  public abstract void go() throws java.io.IOException;',
    '  public java.util.List<java.lang.String> names();',
    '}',
  ].join('\n');
  const text = javapToJava(listing, { name: 'org.acme.Thing', jar: 'acme-1.0' });
  assert.match(text, /^package org\.acme;$/m);
  assert.match(text, /^import java\.util\.Map;$/m);
  assert.match(text, /public class Thing extends Base implements Comparable<Thing> \{/);
  assert.match(text, /public Thing\(String arg0, Map<String, Integer> arg1\) \{ \/\* compiled code \*\/ \}/);
  assert.match(text, /public abstract void go\(\) throws IOException;/);
  assert.match(text, /public List<String> names\(\) \{ \/\* compiled code \*\/ \}/);
});

test('an annotation is written as one', () => {
  const listing = ['public interface org.acme.Tag extends java.lang.annotation.Annotation {', '  public abstract java.lang.String value();', '}'].join('\n');
  const text = javapToJava(listing, { name: 'org.acme.Tag', jar: 'acme' });
  assert.match(text, /public @interface Tag \{/);
  assert.match(text, /^ {4}String value\(\);$/m);
});

test('commas inside generics are not parameters', () => {
  assert.deepEqual(topLevelCommas('java.util.Map<K, V>, int'), ['java.util.Map<K, V>', 'int']);
  assert.equal(LibrarySources.topLevel('java.util.Map.Entry'), 'java.util.Map');
});
