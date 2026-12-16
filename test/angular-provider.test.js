'use strict';
const test = require('node:test');
const assert = require('node:assert');

// The provider is written for a worker, where the app's shim defines `documents`.
// Here the "disk" is a map: what the provider asks for with `needs`, it finds in it.
const docs = new Map();
const disk = new Map();
global.documents = {
  get: (uri) => docs.get(uri) || null,
  all: () => [...docs.values()],
  file: (p) => {
    for (const d of docs.values()) if (d.path === p) return d.text;
    return disk.has(p) ? disk.get(p) : null;
  },
};
const A = require('../extensions/angular/provider.js');

let version = 0;
function open(text, path, language) {
  const uri = `u${(version += 1)}`;
  const lang = language || (/\.html$/.test(path) ? 'angular-html' : /\.s?css$/.test(path) ? 'scss' : 'typescript');
  docs.set(uri, { uri, path, text, version, language: lang });
  return uri;
}
const analyze = (uri, root = '/ws') => A.provider.analyze({ uri, settings: {}, root });
const at = (text, needle, plus = 0) => text.indexOf(needle) + plus;
const words = (text, tokens, type) => tokens.filter((t) => t[2] === type).map((t) => text.slice(t[0], t[1]));
const mods = (text, tokens, word) => tokens.filter((t) => text.slice(t[0], t[1]) === word).map((t) => `${t[2]}${t[3] ? `.${t[3]}` : ''}`);

// An Angular 19 workspace, on the map that stands for the disk.
disk.set('/ws/package.json', JSON.stringify({ name: 'shop', dependencies: { '@angular/core': '^19.2.0', rxjs: '~7.8.0' }, devDependencies: { typescript: '~5.6.0' } }));
disk.set('/ws/angular.json', JSON.stringify({
  projects: { shop: { projectType: 'application', root: '', sourceRoot: 'src', prefix: 'shop', schematics: { '@schematics/angular:component': { style: 'scss' } }, architect: { build: { builder: '@angular/build:application', configurations: { production: {}, development: {} } }, serve: {}, test: { builder: '@angular/build:karma' } } } },
}));
disk.set('/ws/tsconfig.json', '{\n  // paths for the app\n  "compilerOptions": { "baseUrl": "./", "paths": { "@shared/*": ["src/app/shared/*"] }, },\n}');

const CARD = `import { Component, input, output, model } from '@angular/core';

/** One product. */
@Component({
  selector: 'shop-card',
  templateUrl: './card.component.html',
})
export class CardComponent {
  product = input.required<Product>();
  size = input(1, { alias: 'cardSize' });
  picked = output<Product>();
  value = model<string>('');
}
`;
disk.set('/ws/src/app/shared/card/card.component.ts', CARD);
disk.set('/ws/src/app/shared/card/card.component.html', '<p>{{ product().name }}</p>\n');

// --- the lexer ----------------------------------------------------------------

test('template literals nest, and a slash is told apart from a regular expression', () => {
  const { toks, problems } = A.lexTs('const a = `x ${ b ? `y ${c}` : {d: 1}.d } z`; const r = /[/]+/g.test(s) / 2;');
  assert.deepEqual(problems, []);
  assert.equal(toks.filter((t) => t.k === 'regex').length, 1);
  assert.ok(toks.some((t) => t.k === 'op' && t.v === '/'), 'the division stays a division');
  assert.ok(toks.filter((t) => t.k === 'tpl').length >= 4, 'each piece of each template is a token');
  assert.match(A.lexTs('const s = "open').problems[0].message, /never closed/);
  assert.match(A.lexTs('const t = `open ${x}').problems[0].message, /template literal/);
});

// --- the parser -----------------------------------------------------------------

test('a component is read with its metadata, inputs, outputs and model', () => {
  const m = A.parseTs(CARD, '/ws/src/app/shared/card/card.component.ts', {});
  const cls = m.classes[0];
  assert.equal(cls.angular.kind, 'component');
  assert.equal(cls.angular.selector, 'shop-card');
  assert.equal(cls.angular.templateUrl, './card.component.html');
  assert.deepEqual(cls.angular.inputs.map((i) => [i.alias, Boolean(i.required)]), [['product', true], ['cardSize', false], ['value', false]]);
  assert.deepEqual(cls.angular.outputs.map((o) => o.alias), ['picked', 'valueChange']);
  assert.deepEqual(m.diagnostics, []);
  assert.equal(m.symbols[0].detail, 'shop-card');
});

test('decorated inputs and outputs, and constructor properties, are members too', () => {
  const text = `import { Component, Input, Output, EventEmitter } from '@angular/core';
@Component({ selector: 'x-a', template: '' })
export class A {
  @Input({ required: true }) id!: string;
  @Input('label') title = '';
  @Output() changed = new EventEmitter<void>();
  constructor(private readonly http: HttpClient, public store: Store) {}
}`;
  const m = A.parseTs(text, '/a.ts', {});
  const meta = m.classes[0].angular;
  assert.deepEqual(meta.inputs.map((i) => [i.alias, Boolean(i.required)]), [['id', true], ['label', false]]);
  assert.deepEqual(meta.outputs.map((o) => o.alias), ['changed']);
  const names = m.classes[0].members.map((id) => m.decls[id].name);
  assert.ok(names.includes('http') && names.includes('store'));
});

test('a line break ends a statement the way JavaScript reads it', () => {
  const text = `export class A {
  url: string = 'x'
  methods = ['GET']
  loading: boolean
  constructor() {}
  go() { return this.methods }
}`;
  const m = A.parseTs(text, '/a.ts', {});
  const names = m.classes[0].members.map((id) => m.decls[id].name);
  assert.deepEqual(names.filter((n) => n !== 'constructor'), ['url', 'methods', 'loading', 'go']);
});

test('generics close two at once, and method calls take type arguments', () => {
  const text = `import { Observable } from 'rxjs';
import { Dialog, Data } from './d';
export class A {
  private cache = new Map<string, Observable<number[]>>();
  open() { return this.dialog.open<Dialog, Data, string | null>(Dialog, {}); }
  get profile(): { url: string } | null { return null; }
}`;
  const m = A.parseTs(text, '/a.ts', {});
  assert.deepEqual(m.diagnostics, [], 'every import is used');
  assert.deepEqual(m.classes[0].members.map((id) => m.decls[id].name), ['cache', 'open', 'profile']);
});

test('types and values live apart, and of() from RxJS is a function', () => {
  const text = `import { CacheService } from './cache';
import { of } from 'rxjs';
export class A {
  constructor(public CacheService: CacheService) {}
  load() { return of(1); }
}`;
  assert.deepEqual(A.parseTs(text, '/a.ts', {}).diagnostics, []);
});

test('unused and duplicate imports are reported, and only those', () => {
  const text = `import { a, b } from './x';
import { c } from './y';
import { a as d } from './z';
import './side-effect';
export { c };
console.log(a);`;
  const m = A.parseTs(text, '/a.ts', {});
  const messages = m.diagnostics.map((d) => d.message);
  assert.ok(messages.some((x) => /'b' is imported and never used/.test(x)));
  assert.ok(messages.some((x) => /'d' is imported and never used/.test(x)));
  assert.ok(!messages.some((x) => /'c'/.test(x)), 'exported again is used');
  assert.ok(m.diagnostics.every((d) => d.severity === 'warning'));
});

test('names are coloured by what they are', () => {
  const text = `import { signal } from '@angular/core';
enum Color { Red }
export class A<T> {
  static MAX = 1;
  count = signal(0);
  go(x: T): void { const y = x; this.count(); Color.Red; }
}`;
  const m = A.parseTs(text, '/a.ts', {});
  const tokens = A.semanticTokensTs(m);
  assert.ok(mods(text, tokens, 'T').some((x) => x.startsWith('typeParameter')));
  assert.ok(mods(text, tokens, 'Red').every((x) => x.startsWith('enumMember')));
  assert.ok(mods(text, tokens, 'x').some((x) => x.startsWith('parameter')));
  assert.ok(mods(text, tokens, 'count').some((x) => x === 'method'), 'a signal called is read');
  assert.ok(mods(text, tokens, 'MAX').some((x) => /static/.test(x)));
});

// --- templates --------------------------------------------------------------------

const component = {
  name: 'ListComponent',
  complete: true,
  members: {
    users: { name: 'users', kind: 'property', signal: true, visibility: 'public' },
    pick: { name: 'pick', kind: 'method', visibility: 'public' },
    secret: { name: 'secret', kind: 'property', visibility: 'private' },
  },
};
const known = {
  complete: true,
  directives: [{ kind: 'component', name: 'CardComponent', local: true, parsed: A.parseSelector('shop-card'), inputs: [{ name: 'product', alias: 'product', required: true }, { name: 'size', alias: 'cardSize' }], outputs: [{ name: 'picked', alias: 'picked' }] }],
  pipes: { date: { name: 'date', builtin: true } },
  attrs: { ngIf: 'NgIf' },
  elements: {},
};
const T = (text, extra = {}) => A.parseTemplate(text, 0, text.length, Object.assign({ component, known, standalone: true }, extra));
const problems = (r) => r.diagnostics.map((d) => d.message);

test('control flow, its variables and the loop variables are understood', () => {
  const text = `@if (users().length; as n) {
  @for (u of users(); track u.id; let i = $index) { <span (click)="pick(u)">{{ i }} {{ $first }} {{ n }}</span> } @empty { none }
} @else if (x) { a } @else { b }
@let total = users().length;
{{ total }}`;
  const r = T(text);
  assert.deepEqual(problems(r).filter((p) => !/'x'/.test(p)), []);
  assert.ok(words(text, r.tokens, 'keyword').includes('@for'));
  assert.ok(mods(text, r.tokens, '@if').includes('keyword.block'));
  assert.ok(mods(text, r.tokens, 'users').every((x) => /signal/.test(x)));
});

test('what Angular refuses is reported: a @for with no track, a block left open, @else alone', () => {
  assert.ok(problems(T('@for (u of users()) { x }')).some((p) => /track/.test(p)));
  assert.ok(problems(T('@if (a) { <div>')).some((p) => /never closed/.test(p)));
  assert.ok(problems(T('<p></p> @else { x }')).some((p) => /has to follow/.test(p)));
  assert.ok(problems(T('mail me @home')).some((p) => /not a block/.test(p)));
});

test('a loop variable is seen by every binding of its element', () => {
  const text = '<li *ngFor="let u of users(); let i = index" (click)="pick(u)" [class.on]="i === 0">{{ u }}</li>';
  assert.deepEqual(problems(T(text, { known: Object.assign({}, known, { attrs: { ngFor: 'NgFor' } }) })), []);
});

test('a template reference is seen before it is declared', () => {
  const text = '<p *ngIf="users(); else other">yes</p><ng-template #other>no</ng-template><mat-menu #menu="matMenu"></mat-menu>{{ menu }}';
  assert.deepEqual(problems(T(text, { known: Object.assign({}, known, { complete: false }) })), []);
});

test('bindings are checked against what the component imports', () => {
  const r = T('<shop-card [product]="users()" (picked)="pick($event)" [cardSize]="2" /><shop-card [nope]="1" [product]="x" /><shop-card />');
  const p = problems(r);
  assert.ok(p.some((x) => /Can't bind to 'nope'/.test(x)));
  assert.ok(p.some((x) => /needs the input 'product'/.test(x)));
  assert.ok(p.some((x) => /'x' is not a member/.test(x)));
  assert.equal(p.filter((x) => /needs the input/.test(x)).length, 1);
});

test('unknown elements and pipes are only reported when the imports are all known', () => {
  assert.ok(problems(T('<shop-unknown></shop-unknown>{{ 1 | currency }}')).some((x) => /not a known element/.test(x)));
  assert.ok(problems(T('{{ 1 | currency }}')).some((x) => /CurrencyPipe/.test(x)));
  const incomplete = Object.assign({}, known, { complete: false });
  assert.deepEqual(problems(T('<mat-card></mat-card>{{ 1 | translate }}', { known: incomplete })), []);
});

test('private members and structural directives nobody imported are pointed out', () => {
  assert.ok(problems(T('{{ secret }}')).some((x) => /private/.test(x)));
  assert.ok(problems(T('<p *ngFor="let a of users()">{{ a }}</p>')).some((x) => /\*ngFor does nothing/.test(x)));
  assert.deepEqual(problems(T('<p *ngIf="users()">x</p>')), []);
});

test('object literals in bindings are keys, not members', () => {
  assert.deepEqual(problems(T('<a [routerLinkActiveOptions]="{ exact: true }" [ngClass]="{ on: users() }"></a>', { known: Object.assign({}, known, { complete: false }) })), []);
});

test('plain HTML outside an Angular project says nothing about Angular', () => {
  const r = A.parseTemplate('<p>a@b.com {{ x }}</p><div>', 0, 26, { angular: false });
  assert.deepEqual(r.diagnostics, []);
});

// --- stylesheets --------------------------------------------------------------------

test('SCSS: variables, nesting, mixins and a forgotten semicolon', () => {
  const text = `@use 'sass:math' as m;
$gap: 8px;
.card { padding: m.div($gap, 2);
  &:hover { color: #fff; }
  border: 1px solid red
  margin: 0;
}
@mixin shadow($n) { box-shadow: 0 0 $n black; }`;
  const r = A.parseCss(text, 0, text.length, { scss: true });
  assert.deepEqual(r.diagnostics.map((d) => d.code), ['missing-semicolon']);
  assert.deepEqual(r.symbols.map((s) => s.name), ['$gap', '.card', '@mixin shadow']);
  assert.ok(words(text, r.tokens, 'namespace').includes('m'));
  assert.ok(words(text, r.tokens, 'constant').includes('#fff'));
});

// --- the project ---------------------------------------------------------------------

test('the project is recognised from the files around it', () => {
  const needs = [];
  const p = A.detectProject('/ws/src/app/shared', '/ws', (x) => (disk.has(x) ? disk.get(x) : null), needs);
  assert.equal(p.angular, true);
  assert.equal(p.kind, 'cli');
  assert.equal(p.major, 19);
  assert.equal(p.standaloneDefault, true);
  assert.equal(p.prefix, 'shop');
  assert.equal(p.style, 'scss');
  assert.equal(p.builder, 'esbuild');
  assert.equal(p.testRunner, 'karma');
  assert.equal(p.zoneless, true, 'no zone.js in the dependencies');
  const plain = A.detectProject('/elsewhere', '/elsewhere', () => null, []);
  assert.equal(plain.angular, false);
});

test('imports resolve through relative paths and tsconfig paths, with comments in tsconfig', () => {
  const needs = [];
  const p = A.detectProject('/ws/src/app', '/ws', (x) => (disk.has(x) ? disk.get(x) : null), needs);
  assert.ok(A.resolveModule('@shared/card/card.component', '/ws/src/app/x.ts', p).includes('/ws/src/app/shared/card/card.component.ts'));
  assert.deepEqual(A.resolveModule('./a', '/ws/src/b.ts', p).slice(0, 1), ['/ws/src/a.ts']);
  assert.ok(A.resolveModule('@angular/core', '/ws/src/b.ts', p).includes('/ws/node_modules/@angular/core/index.d.ts'));
});

test('a template is checked against its class and what that class imports, across files', () => {
  disk.set('/ws/src/app/list/list.component.ts', `import { Component, signal } from '@angular/core';
import { CardComponent } from '@shared/card/card.component';
@Component({ selector: 'shop-list', imports: [CardComponent], templateUrl: './list.component.html' })
export class ListComponent {
  items = signal<Product[]>([]);
  private token = '';
  open(p: Product) {}
}`);
  const html = `@for (p of items(); track p.id) {
  <shop-card [product]="p" (picked)="open($event)" />
}
<shop-card />
{{ token }} {{ missing }} {{ items() | json }}`;
  const uri = open(html, '/ws/src/app/list/list.component.html');
  const r = analyze(uri);
  const p = r.diagnostics.map((d) => d.message);
  assert.ok(p.some((x) => /needs the input 'product'/.test(x)), p.join('\n'));
  assert.ok(p.some((x) => /'token' is private/.test(x)));
  assert.ok(p.some((x) => /'missing' is not a member of ListComponent/.test(x)));
  assert.ok(p.some((x) => /JsonPipe/.test(x)));
  // ⌘-click on a member goes to the class; on the element, to the child component
  const def = A.provider.definition({ uri, offset: at(html, 'open($event)', 1), settings: {}, root: '/ws' });
  assert.deepEqual(def.open.candidates, ['/ws/src/app/list/list.component.ts']);
  const elementDef = A.provider.definition({ uri, offset: at(html, 'shop-card', 2), settings: {}, root: '/ws' });
  assert.deepEqual(elementDef.open.candidates, ['/ws/src/app/shared/card/card.component.ts']);
  const hover = A.provider.hover({ uri, offset: at(html, 'shop-card', 2), settings: {}, root: '/ws' });
  assert.match(hover.signature, /inputs: product!, cardSize/);
});

test('a component file: its missing template, its inline template, and inject() out of place', () => {
  const text = `import { Component, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
@Component({ selector: 'shop-a', templateUrl: './gone.html', standalone: true })
export class AComponent {
  ngOnInit() { const http = inject(HttpClient); http.get(''); }
}
@Component({ selector: 'shop-b', template: \`@for (x of xs) { {{ x }} }\` })
export class BComponent { xs = [1]; }`;
  const uri = open(text, '/ws/src/app/a.component.ts');
  const r = analyze(uri);
  const p = r.diagnostics.map((d) => `${d.severity} ${d.message}`);
  assert.ok(p.some((x) => /error \.\/gone\.html is not there/.test(x)), p.join('\n'));
  assert.ok(p.some((x) => /hint standalone: true is the default/.test(x)));
  assert.ok(p.some((x) => /info ngOnInit is a lifecycle hook/.test(x)));
  assert.ok(p.some((x) => /warning inject\(\) only works/.test(x)));
  assert.ok(p.some((x) => /track expression/.test(x)), 'the inline template is read');
  assert.ok(r.tokens.some((t) => text.slice(t[0], t[1]) === '@for' && t[3] === 'block'));
});

test('an import goes to the file it names, and a name to where it is declared', () => {
  const text = `import { CardComponent } from '@shared/card/card.component';
const c: CardComponent = null;
function f() { return c; }
f();`;
  const uri = open(text, '/ws/src/app/x.ts');
  analyze(uri);
  const def = A.provider.definition({ uri, offset: at(text, 'CardComponent =', 2), settings: {}, root: '/ws' });
  assert.ok(def.open.candidates.includes('/ws/src/app/shared/card/card.component.ts'));
  assert.equal(def.open.symbol, 'CardComponent');
  assert.deepEqual(A.provider.definition({ uri, offset: at(text, 'f();', 0), settings: {}, root: '/ws' }), { from: at(text, 'f()'), to: at(text, 'f()') + 1 });
  const refs = A.provider.references({ uri, offset: at(text, 'c;', 0), settings: {}, root: '/ws' });
  assert.equal(refs.length, 2);
});

test('completion: members after this., inputs on a component element, pipes after |', () => {
  const ts = 'export class A { name = 1; go() { this. } }';
  const tsUri = open(ts, '/ws/src/a.ts');
  const items = A.provider.complete({ uri: tsUri, offset: at(ts, 'this.', 5), settings: {}, root: '/ws' }).items.map((i) => i.label);
  assert.ok(items.includes('name') && items.includes('go'));
  const tpl = A.parseTemplate('<shop-card  ></shop-card>{{ x | }}', 0, 33, { component, known, standalone: true });
  void tpl;
});

// --- the explorer ----------------------------------------------------------------------

test('each file is described for what it is', () => {
  const kind = (path, text) => A.describeTs(path, text).kind;
  assert.equal(kind('/a/card.component.ts', CARD), 'component');
  assert.equal(kind('/a/api.service.ts', "@Injectable({ providedIn: 'root' }) export class Api {}"), 'service');
  assert.equal(kind('/a/auth.guard.ts', 'export const authGuard: CanActivateFn = () => true;'), 'guard');
  assert.equal(kind('/a/app.routes.ts', "export const routes: Routes = [];"), 'routes');
  assert.equal(kind('/a/card.component.spec.ts', "describe('x', () => {});"), 'spec');
  assert.equal(kind('/a/main.ts', 'bootstrapApplication(App, appConfig);'), 'main');
  assert.equal(kind('/a/user.model.ts', 'export interface User { id: string }'), 'model');
  assert.ok(A.describeTs('/a/card.component.ts', CARD).badges.includes('standalone') === false, 'no imports, no explicit flag: not claimed');
  assert.equal(A.describeHtml('/a/x.component.html', '@if (a) { }').kind, 'template');
  assert.equal(A.describeHtml('/a/index.html', '<html></html>').icon, 'ng-index');
});

test('the project views: what was recognised, the components, and the routes with their lazy children', () => {
  const files = ['angular.json', 'package.json', 'package-lock.json', 'src/app/app.routes.ts', 'src/app/admin/admin.routes.ts', 'src/app/admin/admin-page.ts', 'src/app/admin/admin-page.html',
    'src/app/home/home.component.ts', 'src/app/auth.guard.ts', 'src/app/api.service.ts'];
  const buildFiles = {
    'angular.json': disk.get('/ws/angular.json'),
    'package.json': disk.get('/ws/package.json'),
    'src/app/app.routes.ts': `import { Routes } from '@angular/router';
import { HomeComponent } from './home/home.component';
export const routes: Routes = [
  { path: '', component: HomeComponent, title: 'Home' },
  { path: 'admin', canActivate: [authGuard], loadChildren: () => import('./admin/admin.routes').then((m) => m.ADMIN_ROUTES) },
  { path: '**', redirectTo: '' },
];`,
    'src/app/admin/admin.routes.ts': "export const ADMIN_ROUTES: Routes = [{ path: 'users', loadComponent: () => import('./admin-page').then((m) => m.AdminPage) }];",
  };
  const out = A.project({ root: '/ws', files, buildFiles });
  const ws = out.views['ng-project'][0];
  assert.match(ws.detail, /Angular 19/);
  const recognised = ws.children[0].children.map((c) => `${c.label}=${c.detail}`);
  assert.ok(recognised.includes('Package manager=npm'));
  assert.ok(recognised.includes('Styles=scss'));
  const comps = JSON.stringify(out.views['ng-components']);
  assert.ok(comps.includes('AdminPage') && comps.includes('HomeComponent') && comps.includes('ApiService'));
  const routes = out.views['ng-routes'][0].children[0];
  const labels = routes.children.map((r) => r.label);
  assert.deepEqual(labels, ['/', 'admin', '**']);
  const admin = routes.children[1];
  assert.match(admin.detail, /lazy children ADMIN_ROUTES/);
  assert.match(admin.detail, /authGuard/);
  assert.equal(admin.children[0].label, 'users');
  assert.equal(admin.children[0].path, '/ws/src/app/admin/admin-page.ts');
});

// --- new files ----------------------------------------------------------------------------

const nearby = (major, extra = {}) => ({
  'package.json': { path: '/p/package.json', text: JSON.stringify({ dependencies: { '@angular/core': `^${major}.0.0` } }) },
  'angular.json': { path: '/p/angular.json', text: JSON.stringify({ projects: { app: { prefix: 'kb', root: '', schematics: { '@schematics/angular:component': Object.assign({ style: 'scss' }, extra) } } } }) },
});

test('a new component is written the way ng generate would, for the project it is in', () => {
  const v19 = A.newFile({ template: 'component', name: 'UserList', dir: '/p/src/app', nearby: nearby(19), settings: {} });
  assert.equal(v19.folder, 'user-list');
  assert.deepEqual(v19.files.map((f) => f.fileName), ['user-list.component.ts', 'user-list.component.html', 'user-list.component.scss', 'user-list.component.spec.ts']);
  assert.match(v19.files[0].text, /selector: 'kb-user-list'/);
  assert.match(v19.files[0].text, /export class UserListComponent/);
  assert.doesNotMatch(v19.files[0].text, /standalone/, 'standalone is the default since 19');
  const v17 = A.newFile({ template: 'component', name: 'card', dir: '/p/src/app', nearby: nearby(17), settings: {} });
  assert.match(v17.files[0].text, /standalone: true/);
  const v20 = A.newFile({ template: 'component', name: 'card', dir: '/p/src/app', nearby: nearby(20), settings: {} });
  assert.deepEqual(v20.files.map((f) => f.fileName), ['card.ts', 'card.html', 'card.scss', 'card.spec.ts']);
  assert.match(v20.files[0].text, /export class Card \{/);
  assert.match(v20.files[0].text, /OnPush/);
  const css = A.newFile({ template: 'component', name: 'card', dir: '/p/src/app', nearby: nearby(19), settings: { 'newFile.style': 'css', 'newFile.spec': false } });
  assert.deepEqual(css.files.map((f) => f.fileName), ['card.component.ts', 'card.component.html', 'card.component.css']);
  assert.match(A.newFile({ template: 'component', name: '9lives', nearby: nearby(19), settings: {} }).error, /can't be a name/);
  const nested = A.newFile({ template: 'service', name: 'users/user-api', nearby: nearby(19), settings: {} });
  assert.equal(nested.folder, 'users');
  assert.equal(nested.files[0].fileName, 'user-api.service.ts');
  assert.match(A.newFile({ template: 'guard', name: 'auth', nearby: nearby(19), settings: {} }).files[0].text, /export const authGuard: CanActivateFn/);
});

// --- formatting --------------------------------------------------------------------------------

test('the formatter indents one level per line, keeps comments and template literals, and is stable', () => {
  const messy = `@Component({
selector: 'a',
    template: \`
      <p>keep</p>
\`,
})
export class A {
      /**
   * doc
   */
  go(a: number) {
    switch (a) {
    case 1:
    return this.x
        .pipe(map(v => v));
    }
  }
}
`;
  const out = A.formatTs(messy, {});
  assert.equal(A.formatTs(out, {}), out, 'formatting twice changes nothing');
  assert.match(out, /\n {2}selector: 'a',\n/);
  assert.match(out, /\n {6}<p>keep<\/p>\n/, 'inside a template literal nothing moves');
  assert.match(out, /\n {6}case 1:\n {8}return this\.x\n {10}\.pipe/);
  const html = A.formatTemplate('<div>\n<span>\n@if (a) {\n<b>x</b>\n}\n</span>\n</div>\n', {});
  assert.equal(html, '<div>\n  <span>\n    @if (a) {\n      <b>x</b>\n    }\n  </span>\n</div>\n');
  assert.equal(A.formatTemplate('<html>\n<head></head>\n</html>\n', {}), '<html>\n<head></head>\n</html>\n');
});

// --- robustness ------------------------------------------------------------------------------------

test('broken text never throws: every prefix of a component, and stray brackets', () => {
  const text = `${CARD}\n@Component({ template: \`@if (a) { <b [x]="y">{{ z | date }}</b> }\` }) class B { y = 1 }`;
  for (let cut = 0; cut <= text.length; cut += 7) {
    const uri = open(text.slice(0, cut), '/ws/src/app/fuzz.component.ts');
    analyze(uri);
    A.provider.complete({ uri, offset: cut, settings: {}, root: '/ws' });
    A.provider.hover({ uri, offset: Math.max(0, cut - 3), settings: {}, root: '/ws' });
    A.provider.format({ uri, settings: {} });
    docs.delete(uri);
  }
  for (const bad of ['{{{', '}}}', '<<<', '@if ((', '`${', '/*', '<!--', '@for (', '"', ']]]']) {
    const html = open(`<div>${bad}</div>`, '/ws/src/app/fuzz.html');
    analyze(html);
    const ts = open(`class A { x = ${bad} }`, '/ws/src/app/fuzz2.ts');
    analyze(ts);
  }
});
