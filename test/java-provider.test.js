'use strict';
const test = require('node:test');
const assert = require('node:assert');

// The provider is written for a worker, where the app's shim defines `documents`.
const docs = new Map();
global.documents = { get: (uri) => docs.get(uri) || null, all: () => [...docs.values()] };
const J = require('../extensions/java/provider.js');

let version = 0;
function open(text, path = '/repo/app/src/main/java/com/acme/Demo.java') {
  const uri = `u${(version += 1)}`;
  docs.set(uri, { uri, path, text, version });
  return uri;
}
const errors = (model) => model.diagnostics.filter((d) => d.severity === 'error');
const at = (text, needle, plus = 0) => text.indexOf(needle) + plus;

// --- lexing -----------------------------------------------------------------

test('the lexer knows the literal forms of modern Java', () => {
  const { tokens, errors: lexErrors } = J.lex('var a = 0x1F_FFL + 0b1010 + 1_000.5e-3f + .5d + \'\\n\';\nString t = """\n  hi "there"\n  """;');
  assert.deepEqual(lexErrors, []);
  const kinds = tokens.map((t) => t.k);
  assert.ok(kinds.includes('tb'), 'a text block is one token');
  assert.deepEqual(tokens.filter((t) => t.k === 'num').map((t) => t.v), ['0x1F_FFL', '0b1010', '1_000.5e-3f', '.5d']);
});

test('non-sealed is one keyword, and unclosed things are reported', () => {
  const { tokens } = J.lex('public non-sealed class A {}');
  assert.ok(tokens.some((t) => t.k === 'kw' && t.v === 'non-sealed'));
  assert.match(J.lex('String s = "open').errors[0].message, /Unclosed string/);
  assert.match(J.lex('/* never closed').errors[0].message, /Unclosed comment/);
  assert.match(J.lex('var t = """\n never').errors[0].message, /Unclosed text block/);
});

// --- parsing: declarations ---------------------------------------------------

test('records, sealed interfaces, enums and annotation types become an outline', () => {
  const text = `package com.acme;

public sealed interface Shape permits Circle, Square {
    double area();
}

record Circle(double r) implements Shape {
    Circle {
        if (r < 0) throw new IllegalArgumentException();
    }
    public double area() { return Math.PI * r * r; }
}

enum Square implements Shape { ONE, TWO; public double area() { return 1; } }

@interface Marker { String value() default ""; }
`;
  const model = J.parse(text, '/x/src/main/java/com/acme/Shape.java').run({});
  assert.deepEqual(errors(model), []);
  assert.deepEqual(model.symbols.map((s) => `${s.kind} ${s.name}`), ['interface Shape', 'record Circle', 'enum Square', 'annotation Marker']);
  const circle = model.symbols[1];
  assert.deepEqual(circle.children.map((c) => `${c.kind} ${c.name}`), ['field r', 'constructor Circle', 'method area']);
  assert.deepEqual(model.symbols[2].children.map((c) => c.name), ['ONE', 'TWO', 'area']);
});

test('a Java 25 compact source file has an implicit class with its main', () => {
  const text = 'import module java.base;\n\nvoid main() {\n    IO.println("hi");\n}\n\nString greet(String who) { return "hi " + who; }\n';
  const model = J.parse(text, '/x/Hello.java').run({});
  assert.deepEqual(errors(model), []);
  assert.equal(model.implicitClass, true);
  assert.deepEqual(model.symbols[0].children.map((c) => c.name), ['main', 'greet']);
  assert.equal(model.imports[0].isModule, true);
});

test('module-info is read as a module declaration', () => {
  const text = 'open module com.acme.app {\n    requires transitive java.sql;\n    exports com.acme.api to com.acme.web;\n    provides com.acme.Spi with com.acme.Impl;\n}\n';
  const model = J.parse(text, '/x/src/main/java/module-info.java').run({});
  assert.deepEqual(errors(model), []);
  assert.equal(model.module.name, 'com.acme.app');
  assert.equal(model.module.open, true);
  assert.equal(model.symbols[0].children.length, 3);
});

test('patterns, switch expressions, lambdas and generics parse without complaint', () => {
  const text = `package com.acme;

import java.util.*;
import java.util.function.Function;

class Demo<T extends Comparable<? super T>> {
    private final Map<String, List<Integer>> index = new HashMap<String, List<Integer>>();

    <R> R apply(Function<? super T, ? extends R> f, T value) { return f.apply(value); }

    String describe(Object o) {
        return switch (o) {
            case Integer i when i > 10 -> "big " + i;
            case Point(var x, int y) -> "point " + x + y;
            case String s -> {
                var t = s.strip();
                yield t;
            }
            case null, default -> "other";
        };
    }

    void run(List<String> names) {
        names.forEach(n -> System.out.println(n));
        Runnable r = () -> { int _ = 0; };
        if (index instanceof Map<?, ?> m && !m.isEmpty()) {
            for (var e : m.entrySet()) { }
        }
        outer:
        for (int i = 0, j = 10; i < j; i++, j--) {
            if (i == 3) continue outer;
        }
        int[] arr = new int[] {1, 2, 3};
        String text = """
            {"json": true}
            """;
    }

    record Point(int x, int y) {}
}
`;
  const model = J.parse(text, '/x/src/main/java/com/acme/Demo.java').run({});
  assert.deepEqual(errors(model), []);
  // the lambda parameter and the pattern bindings are declarations of their own
  const semAt = (needle) => {
    const offset = text.indexOf(needle);
    const index = model.toks.findIndex((t) => t.s === offset);
    return model.sem[index]?.[0];
  };
  assert.equal(semAt('n -> System'), 'parameter');
  assert.equal(semAt('index instanceof'), 'property');
  assert.equal(semAt('T value'), 'typeParameter');
  assert.equal(semAt('i when'), 'variable');
  assert.equal(semAt('Point(var x'), 'record');
});

// --- diagnostics --------------------------------------------------------------

test('a missing semicolon, a stray bracket and a missing return type are errors', () => {
  const text = 'package com.acme;\n\nclass Demo {\n    void run() {\n        int a = 1\n        call(a);\n    }\n    foo() { }\n}\n}\n';
  const model = J.parse(text, '/x/src/main/java/com/acme/Demo.java').run({});
  const messages = errors(model).map((d) => d.message);
  assert.ok(messages.includes("';' expected"), messages.join(' | '));
  assert.ok(messages.includes('Invalid method declaration; return type required'));
  assert.ok(messages.some((m) => m.startsWith("Unexpected '}'")));
});

test('a call or a declaration left open at the end of a block is reported', () => {
  const text = 'class A {\n    void f() {\n        run(a, b)\n        String unused = "x"\n    }\n}\n';
  const lines = errors(J.parse(text, '/x/A.java').run({})).map((d) => text.slice(0, d.from).split('\n').length);
  assert.deepEqual(lines, [3, 4]);
});

test('braceless if bodies and chained calls on the next line are not missing semicolons', () => {
  const text = 'class A {\n    void run(boolean x) {\n        if (x)\n            go();\n        else\n            stop();\n        list.stream()\n            .map(s -> s)\n            .toList();\n    }\n}\n';
  assert.deepEqual(errors(J.parse(text, '/x/A.java').run({})), []);
});

test('the file and the package have to match the class and the folder', () => {
  const text = 'package com.wrong;\n\npublic class Other {}\n';
  const model = J.parse(text, '/repo/src/main/java/com/acme/Demo.java').run({});
  const all = model.diagnostics.map((d) => d.message);
  assert.ok(all.some((m) => /should be declared in a file named 'Other.java'/.test(m)));
  assert.ok(all.some((m) => /does not correspond to the file path 'com.acme'/.test(m)));
});

test('unused and duplicate imports are warnings; one used only in JavaDoc is used', () => {
  const text = 'import java.util.List;\nimport java.util.Map;\nimport java.util.Map;\nimport java.time.Instant;\n\n/** See {@link Instant}. */\nclass A { List<String> a; }\n';
  const warnings = J.parse(text, '/x/A.java').run({}).diagnostics.filter((d) => d.severity === 'warning').map((d) => d.message);
  assert.ok(warnings.includes("Unused import 'java.util.Map'"));
  assert.ok(warnings.includes('Duplicate import'));
  assert.ok(!warnings.some((m) => m.includes('Instant')));
  assert.ok(!warnings.some((m) => m.includes('java.util.List')));
});

test('settings can switch diagnostics off', () => {
  const text = 'import java.util.Map;\nclass A { void f() { int a = 1\n int b = 2; } }\n';
  const model = J.parse(text, '/x/A.java').run({ missingSemicolon: false, unusedImports: false });
  assert.equal(model.diagnostics.length, 0);
});

// --- the provider's answers ----------------------------------------------------

test('analyze answers with semantic tokens, symbols, diagnostics and folding', () => {
  const text = 'package com.acme;\n\nimport java.util.List;\nimport java.util.Map;\n\n/** Doc. @since 1 */\nclass Demo {\n    static final int MAX = 3;\n    private List<String> names;\n    void add(String name) {\n        names.add(name);\n    }\n}\n';
  const uri = open(text);
  const result = J.provider.analyze({ uri });
  const typeOf = (needle, from = 0) => result.tokens.find((t) => t[0] === text.indexOf(needle, from))?.[2];
  assert.equal(typeOf('MAX'), 'constant');
  assert.equal(typeOf('names;'), 'property');
  assert.equal(typeOf('name)'), 'parameter');
  assert.equal(typeOf('add(String'), 'method');
  assert.equal(typeOf('@since'), 'docTag');
  assert.ok(result.folding.some((f) => f.kind === 'imports'));
  assert.equal(result.symbols[0].name, 'Demo');
});

test('definition goes to a local declaration, or names the other file', () => {
  const text = 'package com.acme;\n\nimport com.acme.model.Invoice;\n\nclass Demo {\n    private int count;\n    void run(Invoice invoice) {\n        count++;\n        Helper.go();\n    }\n}\n';
  const uri = open(text);
  const local = J.provider.definition({ uri, offset: at(text, 'count++') });
  assert.deepEqual(local, { from: at(text, 'count;'), to: at(text, 'count;') + 5 });
  const imported = J.provider.definition({ uri, offset: at(text, 'Invoice invoice') + 2 });
  assert.equal(imported.external.names[0], 'com.acme.model.Invoice');
  const samePackage = J.provider.definition({ uri, offset: at(text, 'Helper') + 1 });
  assert.ok(samePackage.external.names.includes('com.acme.Helper'));
  assert.deepEqual(J.provider.locate({ names: ['com.acme.model.Invoice', 'com.acme.Outer.Inner'] }), ['com/acme/model/Invoice.java', 'com/acme/Outer.java']);
});

test('references find every use and mark writes', () => {
  const text = 'class A {\n    void f() {\n        int total = 0;\n        total += 2;\n        g(total);\n    }\n}\n';
  const uri = open(text, '/x/A.java');
  const refs = J.provider.references({ uri, offset: at(text, 'total +=') });
  assert.equal(refs.length, 3);
  assert.deepEqual(refs.map((r) => r.write), [true, true, false]);
});

test('completion offers what is in scope, keywords and templates', () => {
  const text = 'class A {\n    private String label;\n    void f(int count) {\n        int total = 0;\n        \n    }\n}\n';
  const uri = open(text, '/x/A.java');
  const offset = at(text, '        \n') + 8;
  const labels = J.provider.complete({ uri, offset }).items.map((i) => i.label);
  for (const want of ['total', 'count', 'label', 'f', 'sout', 'fori', 'return', 'String']) assert.ok(labels.includes(want), want);
  const doc = 'class A {\n    int size;\n    void f() { this. }\n}\n';
  const member = J.provider.complete({ uri: open(doc, '/x/A.java'), offset: at(doc, 'this.') + 5 }).items.map((i) => i.label);
  assert.ok(member.includes('size') && member.includes('f'));
});

test('hover shows the declaration and its JavaDoc', () => {
  const text = 'class A {\n    /**\n     * Adds them.\n     * @param a the first\n     * @return the sum\n     */\n    int add(int a, int b) { return a + b; }\n    int g() { return add(1, 2); }\n}\n';
  const uri = open(text, '/x/A.java');
  const hover = J.provider.hover({ uri, offset: at(text, 'add(1') + 1 });
  assert.match(hover.signature, /int add\(int a, int b\)/);
  assert.match(hover.doc, /Adds them\./);
  assert.match(hover.doc, /\*\*Param\*\* `a` — the first/);
  assert.match(hover.doc, /\*\*Returns\*\* the sum/);
});

// --- formatting -----------------------------------------------------------------

test('the formatter re-indents, spaces control statements, and is idempotent', () => {
  const messy = 'class A{\nvoid f(int x){\nif(x>1){\nfoo(1,2);\n}else{\nbar();\n}\nswitch (x) {\ncase 1:\ngo();\nbreak;\ndefault:\nstop();\n}\n}\n}\n';
  const out = J.format(messy, {});
  assert.equal(
    out,
    'class A {\n    void f(int x) {\n        if (x>1) {\n            foo(1, 2);\n        } else {\n            bar();\n        }\n        switch (x) {\n            case 1:\n                go();\n                break;\n            default:\n                stop();\n        }\n    }\n}\n',
  );
  assert.equal(J.format(out, {}), out);
});

test('the formatter keeps a file in its own indentation, and text blocks exactly', () => {
  const twoSpace = 'class A {\n  void f() {\n    var s = """\n        keep   this\n          as is\n        """;\n    call(a,\n        b);\n  }\n}\n';
  assert.equal(J.format(twoSpace, {}), twoSpace);
  assert.equal(J.format(twoSpace, { 'format.indentSize': 4 }).split('\n')[1], '    void f() {');
});

// --- the explorer ------------------------------------------------------------------

test('describe tells a record from an interface, a test, an exception and a main', () => {
  const kind = (path, text) => {
    const d = J.describe(path, text);
    return [d.icon, ...(d.badges ?? [])].join(' ');
  };
  assert.equal(kind('/p/src/main/java/a/P.java', 'package a; public record P(int x) {}'), 'java-record');
  assert.equal(kind('/p/src/main/java/a/S.java', 'package a; public interface S {}'), 'java-interface');
  assert.equal(kind('/p/src/main/java/a/B.java', 'package a; public abstract class B {}'), 'java-abstract');
  assert.equal(kind('/p/src/main/java/a/Oops.java', 'package a; public class Oops extends RuntimeException {}'), 'java-exception');
  assert.equal(kind('/p/src/test/java/a/BTest.java', 'package a; import org.junit.jupiter.api.Test; class BTest {}'), 'java-class test');
  assert.equal(kind('/p/src/main/java/a/App.java', 'package a; public class App { public static void main(String[] args) {} }'), 'java-class main');
  assert.equal(kind('/p/Hello.java', 'void main() { IO.println(1); }'), 'java-class main');
  assert.equal(J.describe('/p/src/main/java/module-info.java', 'module com.acme {}').icon, 'java-module');
});

test('a Maven multi-module project becomes packages and a project tree', () => {
  const files = [
    'pom.xml',
    'api/pom.xml',
    'api/src/main/java/com/acme/api/Client.java',
    'api/src/main/java/com/acme/api/model/Order.java',
    'api/src/test/java/com/acme/api/ClientTest.java',
    'api/src/main/resources/application.yml',
    'web/build.gradle.kts',
    'web/src/main/java/com/acme/web/App.java',
  ];
  const buildFiles = {
    'pom.xml': '<project><artifactId>acme</artifactId><version>1.0</version><modules><module>api</module></modules></project>',
    'api/pom.xml': '<project><parent><groupId>com.acme</groupId><version>1.0</version></parent><artifactId>acme-api</artifactId><dependencies><dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><scope>test</scope></dependency></dependencies></project>',
    'web/build.gradle.kts': 'dependencies {\n  implementation("org.springframework.boot:spring-boot-starter-web:3.4.0")\n}\n',
  };
  const result = J.project({ root: '/repo', files, buildFiles });
  const top = result.views.project[0];
  assert.equal(top.label, 'repo [acme]');
  const api = top.children.find((c) => c.label === 'api [acme-api]');
  assert.ok(api, 'the api module sits under the root module');
  assert.deepEqual(api.children.filter((c) => c.id.startsWith('root:')).map((c) => c.icon), ['source-root', 'resources-root', 'test-root']);
  const deps = api.children.find((c) => c.label === 'Dependencies');
  assert.equal(deps.children[0].label, 'org.junit.jupiter:junit-jupiter');
  const web = top.children.find((c) => c.label === 'web');
  assert.equal(web.icon, 'gradle-project');
  // packages: com.acme.api compacted into one row, model inside it
  const sources = result.views.packages.find((r) => r.id === 'pkgroot:api/src/main/java');
  assert.equal(sources.children[0].label, 'com.acme.api');
  assert.deepEqual(sources.children[0].children.map((c) => c.label), ['model', 'Client']);
  assert.ok(result.sourceRoots.some((r) => r.path === 'api/src/test/java' && r.kind === 'tests'));
});

test('new files come from templates, in the package their folder implies', () => {
  const cls = J.newFile({ template: 'record', name: 'Point', dirRelative: '/repo/src/main/java/com/acme/geo' });
  assert.equal(cls.fileName, 'Point.java');
  assert.equal(cls.text, 'package com.acme.geo;\n\npublic record Point() {\n}\n');
  assert.deepEqual(J.newFile({ template: 'package', name: 'a.b.c' }), { folder: 'a/b/c' });
  assert.match(J.newFile({ template: 'class', name: 'class' }).error, /reserved/);
  assert.match(J.newFile({ template: 'class', name: '9lives' }).error, /not a valid Java identifier/);
});

test('it reads a sizeable file quickly enough to run on every pause in typing', () => {
  const body = Array.from({ length: 400 }, (_, i) => `    int m${i}(int a) {\n        var x = a + ${i};\n        return x * 2;\n    }\n`).join('\n');
  const text = `package a;\n\nclass Big {\n${body}}\n`;
  const started = Date.now();
  const model = J.parse(text, '/x/Big.java').run({});
  assert.deepEqual(errors(model), []);
  assert.ok(Date.now() - started < 400, `took ${Date.now() - started}ms`);
});

test('types: what a class diagram needs, nested types flattened', () => {
  const { provider } = require('../extensions/java/provider.js');
  const text = 'package a.b;\nimport x.y.Base;\npublic abstract class A<T> extends Base<T> implements Runnable, java.io.Serializable {\n  private int n;\n  protected A(int n) { this.n = n; }\n  public abstract void go(String s);\n  static class In implements Cloneable {}\n  enum E { ONE, TWO }\n}\n';
  const answer = provider.types({ path: 'A.java', text });
  assert.equal(answer.packageName, 'a.b');
  assert.ok(answer.imports.includes('x.y.Base'));
  const [a, inner, e] = answer.types;
  assert.equal(a.qualified, 'a.b.A');
  assert.deepEqual(a.extends, ['Base<T>']);
  assert.deepEqual(a.implements, ['Runnable', 'java.io.Serializable']);
  assert.deepEqual(a.modifiers, ['public', 'abstract']);
  assert.deepEqual(a.fields.map((f) => [f.name, f.type]), [['n', 'int']]);
  assert.deepEqual(a.methods.map((m) => [m.name, m.constructor]), [['A', true], ['go', false]]);
  assert.equal(inner.name, 'A.In');
  assert.equal(inner.outer, 'A');
  assert.deepEqual(inner.implements, ['Cloneable']);
  assert.deepEqual(e.constants, ['ONE', 'TWO']);
});

test('classify: what each usage of a name is, and where it sits', () => {
  const { provider } = require('../extensions/java/provider.js');
  const text = 'package a;\nimport x.Ov;\npublic class S { private Ov f; Ov make(Ov p) { Ov local = new Ov(); Ov.of(); // Ov\n return (Ov) p; } class K extends Ov {} }\n';
  const { packageName, usages } = provider.classify({ path: 'S.java', text, name: 'Ov' });
  assert.equal(packageName, 'a');
  assert.deepEqual(usages.map((u) => u.kind), [
    'Usage in import',
    'Field declaration',
    'Method return type',
    'Method parameter declaration',
    'Local variable declaration',
    'New instance creation',
    'Static member access',
    'Type cast',
    'Usage in extends/implements clause',
  ]);
  const made = usages.find((u) => u.kind === 'New instance creation');
  assert.equal(made.type, 'S');
  assert.equal(made.member, 'make(Ov)');
  assert.equal(usages.at(-1).type, 'S.K');
});
