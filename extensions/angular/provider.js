/*
 * The Angular language provider: TypeScript, Angular templates, and the
 * stylesheets beside them, in one worker.
 *
 * Runs in a worker the app builds from a blob: no DOM, no modules, no disk.
 * The three languages of the extension share this file and so share the
 * worker: a template's analysis sees the component class it binds to, and the
 * class sees its template. What is not open is asked for by path ("needs" in
 * an analysis) and handed in by the app, read-only and bounded, through
 * `documents.file(path)`.
 *
 * What is here is a real front end: a lexer for the whole lexical grammar of
 * TypeScript (template literals nested to any depth, regular expressions told
 * apart from division, numeric separators, decorators), a tolerant structural
 * parser for modules, classes, interfaces, enums, type aliases, functions and
 * the Angular metadata in their decorators, a binder that resolves names
 * against the scope they were written in, an HTML tokenizer that knows
 * Angular's binding syntax and its control flow (@if, @for, @switch, @defer,
 * @let), and a stylesheet reader for CSS and SCSS.
 *
 * It recognises the project it is in by itself — an Angular CLI workspace, an
 * Nx one, an app with no angular.json, a library — and from that the Angular
 * version, standalone or NgModule, the builder, the test runner, the style
 * language, SSR, zoneless, the package manager and the selector prefix. Outside
 * an Angular project, .ts and .html files are read as plain TypeScript and HTML,
 * with none of Angular's warnings.
 *
 * What it cannot know is types: what a library exports, what an expression
 * evaluates to, what a base class declares. That is what the Angular language
 * service (and tsserver under it) adds.
 */

/* ------------------------------------------------------------------------ */
/* Small things                                                              */
/* ------------------------------------------------------------------------ */

function isIdStart(c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$' || c > '\u007f';
}
function isIdPart(c) {
  return isIdStart(c) || (c >= '0' && c <= '9');
}
function isDigit(c) {
  return c >= '0' && c <= '9';
}
function basename(p) {
  return String(p || '').split('/').pop() || '';
}
function dirname(p) {
  var s = String(p || '');
  var i = s.lastIndexOf('/');
  return i <= 0 ? (i === 0 ? '/' : '') : s.slice(0, i);
}
/** a/b/../c → a/c, keeping a leading slash. */
function normalise(p) {
  var abs = p.charAt(0) === '/';
  var out = [];
  p.split('/').forEach(function (part) {
    if (!part || part === '.') return;
    if (part === '..') { if (out.length) out.pop(); return; }
    out.push(part);
  });
  return (abs ? '/' : '') + out.join('/');
}
function join(dir, rel) {
  if (rel.charAt(0) === '/') return normalise(rel);
  return normalise(dir + '/' + rel);
}
function kebab(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}
function pascal(name) {
  return kebab(name).split(/[-.]/).filter(Boolean).map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join('');
}
function camel(name) {
  var p = pascal(name);
  return p.charAt(0).toLowerCase() + p.slice(1);
}
/** JSON with comments and trailing commas, the way tsconfig.json and angular.json are written. */
function parseJsonc(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    // fall through to the forgiving read
  }
  var out = '';
  var i = 0;
  var n = text.length;
  while (i < n) {
    var c = text[i];
    if (c === '"') {
      var j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      var end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    out += c;
    i += 1;
  }
  out = out.replace(/,(\s*[}\]])/g, '$1');
  try {
    return JSON.parse(out);
  } catch (e) {
    return null;
  }
}

/* ------------------------------------------------------------------------ */
/* TypeScript: the lexer                                                     */
/* ------------------------------------------------------------------------ */

var TS_KEYWORDS = new Set((
  'break case catch class const continue debugger default delete do else enum export extends false finally for ' +
  'function if import in instanceof new null return super switch this throw true try typeof var void while with ' +
  'as implements interface let package private protected public static yield any boolean constructor declare get ' +
  'module require number set string symbol type from of async await abstract readonly keyof unique infer is ' +
  'namespace never unknown bigint object override satisfies accessor undefined asserts out using'
).split(' '));
/** Keywords that are only keywords where the grammar wants one; elsewhere they are names. */
var TS_CONTEXTUAL = new Set((
  'as implements interface let package private protected public static any boolean constructor declare get module ' +
  'require number set string symbol type from of async await abstract readonly keyof unique infer is namespace never ' +
  'unknown bigint object override satisfies accessor undefined asserts out using'
).split(' '));
var TS_PRIMITIVES = new Set('any boolean number string symbol bigint object never unknown void undefined null'.split(' '));
var TS_MODIFIERS = new Set('public private protected static readonly abstract declare override async export default accessor'.split(' '));
var TS_OPERATORS = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
  '=', '<', '>', '!', '~', '?', ':', '+', '-', '*', '/', '%', '&', '|', '^', '@', '#',
];
var TS_PUNCT = '(){}[];,.';

/** After one of these, a slash starts a regular expression; after anything else it divides. */
function regexAllowedAfter(prev) {
  if (!prev) return true;
  if (prev.k === 'num' || prev.k === 'str' || prev.k === 'tpl' || prev.k === 'regex') return false;
  if (prev.k === 'id') return TS_KEYWORDS.has(prev.v) && !TS_CONTEXTUAL.has(prev.v) && !/^(this|super|null|true|false)$/.test(prev.v);
  if (prev.v === ')' || prev.v === ']' || prev.v === '}') return false;
  if (prev.v === '++' || prev.v === '--') return false;
  return true;
}

/**
 * Tokens of a TypeScript text. Each is { k, v, s, e } — kind, text, start, end.
 * Kinds: id, num, str, tpl (a piece of a template literal), regex, op, punct,
 * comment, doc, and `bad` for a character that has no place. Template literals
 * come as their pieces with the tokens of each `${…}` between them, so the
 * expressions inside are coloured and resolved like any other code.
 * `problems` collects what cannot be right whatever is typed next: an
 * unterminated string, comment or template.
 */
function lexTs(text, startAt, endAt) {
  var toks = [];
  var problems = [];
  var i = startAt || 0;
  var n = endAt === undefined ? text.length : endAt;
  // where we are inside template literals: each entry is the brace depth at which its ${ opened
  var tplStack = [];
  var braceDepth = 0;
  var prev = null;
  function push(k, s, e) {
    var t = { k: k, v: text.slice(s, e), s: s, e: e };
    toks.push(t);
    if (k !== 'comment' && k !== 'doc') prev = t;
    return t;
  }
  function readTemplate(from) {
    // from is just after ` or }
    var j = from;
    while (j < n) {
      var c = text[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '`') {
        push('tpl', from - 1, j + 1);
        return j + 1;
      }
      if (c === '$' && text[j + 1] === '{') {
        push('tpl', from - 1, j + 2);
        tplStack.push(braceDepth);
        return j + 2;
      }
      j += 1;
    }
    push('tpl', from - 1, n);
    problems.push({ from: from - 1, to: Math.min(n, from + 1), message: 'This template literal is never closed: a ` is missing.' });
    return n;
  }
  while (i < n) {
    var c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v' || c === ' ' || c === '﻿') {
      i += 1;
      continue;
    }
    var s = i;
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      push('comment', s, i);
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      var end = text.indexOf('*/', i + 2);
      var doc = text[i + 2] === '*' && text[i + 3] !== '/';
      if (end < 0 || end + 2 > n) {
        i = n;
        problems.push({ from: s, to: s + 2, message: 'This comment is never closed: */ is missing.' });
      } else i = end + 2;
      push(doc ? 'doc' : 'comment', s, i);
      continue;
    }
    if (c === '#' && i === 0 && text[1] === '!') {
      while (i < n && text[i] !== '\n') i += 1;
      push('comment', s, i);
      continue;
    }
    if (isIdStart(c) || (c === '#' && isIdStart(text[i + 1] || ''))) {
      i += 1;
      while (i < n && isIdPart(text[i])) i += 1;
      push('id', s, i);
      continue;
    }
    if (isDigit(c) || (c === '.' && isDigit(text[i + 1] || ''))) {
      if (c === '0' && /[xXbBoO]/.test(text[i + 1] || '')) {
        i += 2;
        while (i < n && /[0-9a-fA-F_]/.test(text[i])) i += 1;
      } else {
        while (i < n && /[0-9_]/.test(text[i])) i += 1;
        if (text[i] === '.' && text[i + 1] !== '.') {
          i += 1;
          while (i < n && /[0-9_]/.test(text[i])) i += 1;
        }
        if (/[eE]/.test(text[i] || '') && /[0-9+-]/.test(text[i + 1] || '')) {
          i += 2;
          while (i < n && /[0-9_]/.test(text[i])) i += 1;
        }
      }
      if (text[i] === 'n') i += 1;
      push('num', s, i);
      continue;
    }
    if (c === '"' || c === "'") {
      i += 1;
      var closed = false;
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === c) { i += 1; closed = true; break; }
        if (text[i] === '\n') break;
        i += 1;
      }
      if (!closed) problems.push({ from: s, to: Math.min(i, s + 1), message: 'This string is never closed.' });
      push('str', s, Math.min(i, n));
      continue;
    }
    if (c === '`') {
      i = readTemplate(i + 1);
      continue;
    }
    if (c === '}' && tplStack.length && tplStack[tplStack.length - 1] === braceDepth) {
      tplStack.pop();
      i = readTemplate(i + 1);
      continue;
    }
    if (c === '/' && regexAllowedAfter(prev)) {
      var j = i + 1;
      var inClass = false;
      var ok = false;
      while (j < n && text[j] !== '\n') {
        var d = text[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) { ok = true; break; }
        j += 1;
      }
      if (ok) {
        j += 1;
        while (j < n && /[a-z]/.test(text[j])) j += 1;
        i = j;
        push('regex', s, i);
        continue;
      }
    }
    if (TS_PUNCT.indexOf(c) >= 0) {
      if (c === '.' && text[i + 1] === '.' && text[i + 2] === '.') {
        i += 3;
        push('op', s, i);
        continue;
      }
      if (c === '{') braceDepth += 1;
      if (c === '}') braceDepth -= 1;
      i += 1;
      push('punct', s, i);
      continue;
    }
    var matched = null;
    for (var o = 0; o < TS_OPERATORS.length; o += 1) {
      var op = TS_OPERATORS[o];
      if (text.startsWith(op, i)) { matched = op; break; }
    }
    if (matched) {
      // `?.` before a digit is a conditional and a number: a ? .5 : 1
      if (matched === '?.' && isDigit(text[i + 2] || '')) matched = '?';
      i += matched.length;
      push('op', s, i);
      continue;
    }
    i += 1;
    push('bad', s, i);
  }
  return { toks: toks, problems: problems };
}

/** The value of a string token, quotes and escapes taken off. */
function stringValue(tok) {
  if (!tok) return '';
  var v = tok.v;
  if (tok.k === 'tpl') return v.replace(/^[`}]/, '').replace(/(`|\$\{)$/, '');
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'")) v = v.slice(1, v[v.length - 1] === v[0] ? -1 : undefined);
  return v.replace(/\\(.)/g, '$1');
}

/* ------------------------------------------------------------------------ */
/* TypeScript: structure, declarations and names                             */
/* ------------------------------------------------------------------------ */

/*
 * The parser walks the significant tokens once, with a stack of contexts for
 * what each bracket opened — a class body, an object literal, a parameter
 * list, a block, a type — and decides from that context what each name is: a
 * declaration, a use, a property, a type. Scopes are the token ranges of
 * blocks, functions and parameter lists; uses are resolved once every
 * declaration is known, so a function may be called above where it is written.
 *
 * It never gives up: an unexpected token is skipped, an unclosed bracket is
 * closed at the end of the file, and what was understood up to there is kept.
 */

var ANGULAR_DECORATORS = {
  Component: 'component', Directive: 'directive', Pipe: 'pipe', Injectable: 'service', NgModule: 'module',
};
var SIGNAL_FUNCTIONS = {
  input: 'input', output: 'output', model: 'model', signal: 'signal', computed: 'computed', linkedSignal: 'signal',
  viewChild: 'query', viewChildren: 'query', contentChild: 'query', contentChildren: 'query', inject: 'inject',
  resource: 'signal', httpResource: 'signal', toSignal: 'signal', effect: 'effect', outputFromObservable: 'output',
};
var LIFECYCLE = {
  ngOnChanges: 'OnChanges', ngOnInit: 'OnInit', ngDoCheck: 'DoCheck', ngAfterContentInit: 'AfterContentInit',
  ngAfterContentChecked: 'AfterContentChecked', ngAfterViewInit: 'AfterViewInit', ngAfterViewChecked: 'AfterViewChecked',
  ngOnDestroy: 'OnDestroy',
};

function parseTs(text, path, options) {
  var lexed = lexTs(text);
  var all = lexed.toks;
  var toks = [];
  var docBefore = [];
  var lastDoc = null;
  var comments = [];
  for (var a = 0; a < all.length; a += 1) {
    var t = all[a];
    if (t.k === 'doc') { lastDoc = t; comments.push(t); continue; }
    if (t.k === 'comment') { comments.push(t); continue; }
    docBefore.push(lastDoc);
    lastDoc = null;
    toks.push(t);
  }
  var n = toks.length;

  // brackets, matched once: match[i] is the index of the partner, or -1
  var match = new Array(n);
  var stack = [];
  var diagnostics = [];
  for (var b = 0; b < n; b += 1) {
    match[b] = -1;
    var v = toks[b].v;
    if (toks[b].k !== 'punct') continue;
    if (v === '(' || v === '[' || v === '{') stack.push(b);
    else if (v === ')' || v === ']' || v === '}') {
      var want = v === ')' ? '(' : v === ']' ? '[' : '{';
      // a stray closer: the nearest opener of its kind closes, the ones in between were never closed
      var k = stack.length - 1;
      while (k >= 0 && toks[stack[k]].v !== want) k -= 1;
      if (k < 0) {
        diagnostics.push({ from: toks[b].s, to: toks[b].e, severity: 'error', message: "Nothing is open for this '" + v + "' to close." });
        continue;
      }
      while (stack.length - 1 > k) {
        var lost = stack.pop();
        diagnostics.push({ from: toks[lost].s, to: toks[lost].e, severity: 'error', message: "This '" + toks[lost].v + "' is never closed." });
      }
      var open = stack.pop();
      match[open] = b;
      match[b] = open;
    }
  }
  while (stack.length) {
    var un = stack.pop();
    diagnostics.push({ from: toks[un].s, to: toks[un].e, severity: 'error', message: "This '" + toks[un].v + "' is never closed." });
  }
  lexed.problems.forEach(function (p) { diagnostics.push({ from: p.from, to: p.to, severity: 'error', message: p.message }); });

  var model = {
    path: path || '',
    text: text,
    toks: toks,
    match: match,
    decls: [],
    scopes: [{ id: 0, parent: -1, from: 0, to: text.length, kind: 'module', names: Object.create(null) }],
    refs: Object.create(null), // token index → decl id
    sem: Object.create(null), // token index → [type, modifiers]
    roles: Object.create(null), // token index → 'ref' | 'type' | 'this-member' | 'property' | 'decl'
    tokScope: Object.create(null),
    imports: [],
    exports: Object.create(null),
    classes: [],
    symbols: [],
    diagnostics: diagnostics,
    folding: [],
    strings: [], // string tokens that name files: { tok, kind: 'module' | 'templateUrl' | 'styleUrl', value }
    comments: comments,
  };

  function declare(name, kind, tokIndex, scope, extra) {
    var tok = toks[tokIndex];
    var d = {
      id: model.decls.length,
      name: name,
      kind: kind,
      tok: tokIndex,
      from: tok ? tok.s : 0,
      to: tok ? tok.e : 0,
      scope: scope,
      doc: null,
    };
    if (extra) for (var key in extra) d[key] = extra[key];
    model.decls.push(d);
    var sc = model.scopes[scope];
    if (sc && !(name in sc.names)) sc.names[name] = d.id;
    if (tokIndex >= 0) {
      model.refs[tokIndex] = d.id;
      model.roles[tokIndex] = 'decl';
    }
    return d;
  }
  function newScope(parent, from, to, kind) {
    var sc = { id: model.scopes.length, parent: parent, from: from, to: to, kind: kind, names: Object.create(null) };
    model.scopes.push(sc);
    return sc.id;
  }
  function endOf(i) {
    return i >= 0 && i < n ? toks[i].e : text.length;
  }
  function isId(i) {
    return i >= 0 && i < n && toks[i].k === 'id';
  }
  function at(i, value) {
    return i >= 0 && i < n && toks[i].v === value && toks[i].k !== 'str';
  }
  function close(i) {
    return match[i] >= 0 ? match[i] : n;
  }
  function docFor(i) {
    // the doc comment of a declaration is before its first decorator or modifier
    return docBefore[i] || null;
  }

  /* --- types: every name inside is a use of a type --- */
  function typeRange(i, stopAt, scope) {
    // from i up to the first stop token at depth 0, or the end; names in it are types
    var depth = 0;
    var j = i;
    for (; j < n; j += 1) {
      var tk = toks[j];
      // a: string⏎ next = 1 — the line break ends the type
      if (depth === 0 && j > i && (tk.k === 'id' || tk.v === '@' || tk.v === '#') && text.slice(toks[j - 1].e, tk.s).indexOf('\n') >= 0 &&
        (toks[j - 1].k === 'id' || toks[j - 1].k === 'str' || toks[j - 1].k === 'num' || /^[)\]}>]$/.test(toks[j - 1].v)) &&
        !/^(extends|keyof|typeof|infer|is|as|satisfies)$/.test(tk.v)) break;
      if (tk.k === 'punct' || tk.k === 'op') {
        // { after : | & < , ( => opens an object type; after a type, it is the body that follows
        var objectType = tk.v === '{' && (j === i || /^(\||&|<|,|\(|=>|=|\?|:|\[|keyof|readonly)$/.test(toks[j - 1].v));
        if (depth === 0 && stopAt.indexOf(tk.v) >= 0 && !objectType) break;
        if (tk.v === '(' || tk.v === '[' || tk.v === '{') {
          if (tk.v === '{') {
            // an object type: its keys are properties
            var end = close(j);
            typeLiteral(j, end, scope);
            j = end;
            continue;
          }
          if (tk.v === '(') {
            // a function type's parameters: names are not types
            var endP = close(j);
            var arrow = endP < n && at(endP + 1, '=>');
            if (arrow) {
              var ps = newScope(scope, toks[j].s, endOf(endP), 'type');
              params(j, ps, null);
              j = endP;
              continue;
            }
          }
          depth += 1;
        } else if (tk.v === ')' || tk.v === ']' || tk.v === '}') {
          if (depth === 0) break;
          depth -= 1;
        } else if (tk.v === '<') depth += 1;
        else if (tk.v === '>' && depth > 0) depth -= 1;
        else if ((tk.v === '>>' || tk.v === '>>>') && depth > 0) {
          // A<B<C>> closes two at once; the last one may be the stop
          if (depth < tk.v.length && stopAt.indexOf('>') >= 0) break;
          depth = Math.max(0, depth - tk.v.length);
        } else if ((tk.v === '>=' || tk.v === '>>=') && depth > 0 && stopAt.indexOf('>') >= 0) break;
        else if (tk.v === '=>' && depth === 0 && stopAt.indexOf('=>') >= 0) break;
        continue;
      }
      if (tk.k === 'id') {
        if (j > i && (at(j - 1, '.'))) { model.roles[j] = 'type-member'; continue; }
        if (at(j + 1, ':') && (at(j - 1, '(') || at(j - 1, ','))) continue; // a labelled tuple member
        if (tk.v === 'typeof') {
          // typeof x: a value, not a type
          if (isId(j + 1)) { model.roles[j + 1] = 'ref'; model.tokScope[j + 1] = scope; j += 1; }
          continue;
        }
        if (tk.v === 'infer' && isId(j + 1)) {
          declare(toks[j + 1].v, 'typeParameter', j + 1, scope);
          j += 1;
          continue;
        }
        if (TS_KEYWORDS.has(tk.v) && !TS_PRIMITIVES.has(tk.v) && tk.v !== 'this') continue;
        model.roles[j] = 'type';
        model.tokScope[j] = scope;
      }
    }
    return j;
  }
  function typeLiteral(open, end, scope) {
    var j = open + 1;
    var ts = newScope(scope, toks[open].s, endOf(end), 'type');
    while (j < end) {
      var start = j;
      while (j < end && isId(j) && /^(readonly|get|set)$/.test(toks[j].v) && (isId(j + 1) || at(j + 1, '['))) j += 1;
      if (isId(j) || toks[j].k === 'str') {
        if (at(j + 1, ':') || at(j + 1, '?') || at(j + 1, '(') || at(j + 1, '<')) {
          if (isId(j)) model.roles[j] = 'prop-decl';
          j += 1;
          if (at(j, '?')) j += 1;
          if (at(j, '<')) j = typeParams(j, ts);
          if (at(j, '(')) { var pe = close(j); var ps = newScope(ts, toks[j].s, endOf(pe), 'type'); params(j, ps, null); j = pe + 1; }
          if (at(j, ':')) j = typeRange(j + 1, [';', ','], ts);
        } else j += 1;
      } else if (at(j, '[')) {
        // an index signature or a mapped type: [key: string]: T, [K in keyof T]: …
        var ce = close(j);
        if (isId(j + 1) && (at(j + 2, ':') || at(j + 2, 'in'))) {
          declare(toks[j + 1].v, at(j + 2, 'in') ? 'typeParameter' : 'parameter', j + 1, ts);
          typeRange(j + 3, [']'], ts);
        }
        j = ce + 1;
        if (at(j, '?')) j += 1;
        if (at(j, ':')) j = typeRange(j + 1, [';', ','], ts);
      } else if (at(j, '(') || at(j, '<')) {
        // a call signature
        if (at(j, '<')) j = typeParams(j, ts);
        if (at(j, '(')) { var cpe = close(j); params(j, newScope(ts, toks[j].s, endOf(cpe), 'type'), null); j = cpe + 1; }
        if (at(j, ':')) j = typeRange(j + 1, [';', ','], ts);
      } else j += 1;
      if (at(j, ';') || at(j, ',')) j += 1;
      if (j === start) j += 1;
    }
  }
  /** <T, U extends X = Y>: declares each, returns the index after >. */
  function typeParams(j, scope) {
    if (!at(j, '<')) return j;
    j += 1;
    var depth = 0;
    var expectName = true;
    while (j < n) {
      var tk = toks[j];
      if (tk.v === '>' && depth === 0) return j + 1;
      if (tk.v === '<' || tk.v === '(' || tk.v === '[' || tk.v === '{') depth += 1;
      else if ((tk.v === '>' || tk.v === ')' || tk.v === ']' || tk.v === '}') && depth > 0) depth -= 1;
      else if (tk.v === ',' && depth === 0) { expectName = true; j += 1; continue; }
      else if (tk.v === ';' || tk.v === '{' && depth === 0) return j;
      if (tk.k === 'id' && expectName && depth === 0 && !/^(in|out|const)$/.test(tk.v)) {
        declare(tk.v, 'typeParameter', j, scope);
        expectName = false;
      } else if (tk.k === 'id' && !expectName && !TS_KEYWORDS.has(tk.v)) {
        model.roles[j] = 'type';
        model.tokScope[j] = scope;
      }
      j += 1;
    }
    return j;
  }

  /* --- binding patterns: const { a, b: c, ...d } = …, [x, y] --- */
  function pattern(j, scope, kind, extra) {
    if (isId(j)) {
      declare(toks[j].v, kind, j, scope, extra);
      return j + 1;
    }
    if (at(j, '{') || at(j, '[')) {
      var end = close(j);
      var obj = at(j, '{');
      var k = j + 1;
      while (k < end) {
        if (at(k, '...')) { k += 1; continue; }
        if (at(k, ',')) { k += 1; continue; }
        if (obj && (isId(k) || toks[k].k === 'str') && at(k + 1, ':')) {
          if (isId(k)) model.roles[k] = 'property';
          k = pattern(k + 2, scope, kind, extra);
        } else if (at(k, '{') || at(k, '[') || isId(k)) {
          k = pattern(k, scope, kind, extra);
        } else k += 1;
        if (at(k, '=')) k = expression(k + 1, scope, [',', '}', ']'], end);
      }
      return end + 1;
    }
    return j + 1;
  }

  /* --- parameter lists --- */
  function params(open, scope, onParam) {
    var end = close(open);
    var j = open + 1;
    while (j < end) {
      var decorators = [];
      while (at(j, '@')) {
        var de = decorator(j, scope);
        decorators.push(de.info);
        j = de.next;
      }
      var mods = [];
      while (isId(j) && TS_MODIFIERS.has(toks[j].v) && (isId(j + 1) || at(j + 1, '{') || at(j + 1, '['))) {
        mods.push(toks[j].v);
        j += 1;
      }
      if (at(j, '...')) j += 1;
      var nameAt = j;
      if (isId(j) && toks[j].v === 'this' && at(j + 1, ':')) {
        j = typeRange(j + 2, [',', ')'], scope);
      } else {
        j = pattern(j, scope, 'parameter', { modifiers: mods });
        if (onParam && isId(nameAt)) onParam(nameAt, mods, decorators);
        if (at(j, '?')) j += 1;
        if (at(j, ':')) {
          var typeFrom = j + 1;
          j = typeRange(j + 1, [',', ')', '='], scope);
          var pd = model.refs[nameAt];
          if (pd !== undefined) model.decls[pd].type = text.slice(toks[typeFrom] ? toks[typeFrom].s : 0, toks[j - 1] ? toks[j - 1].e : 0).trim();
        }
        if (at(j, '=')) j = expression(j + 1, scope, [',', ')'], end);
      }
      while (j < end && !at(j, ',')) j += 1;
      j += 1;
    }
    return end + 1;
  }

  /* --- decorators: @Name, @Name(args), @a.b(args) --- */
  function decorator(j, scope) {
    // j is at '@'
    var k = j + 1;
    var name = '';
    var nameTok = -1;
    if (isId(k)) {
      nameTok = k;
      name = toks[k].v;
      model.roles[k] = 'decorator';
      model.tokScope[k] = scope;
      k += 1;
      while (at(k, '.') && isId(k + 1)) {
        model.roles[k + 1] = 'property';
        name = toks[k + 1].v;
        k += 2;
      }
    }
    var info = { name: name, tok: nameTok, args: null, argsFrom: -1, argsTo: -1, s: toks[j].s, e: endOf(k - 1) };
    if (at(k, '(')) {
      var end = close(k);
      info.argsFrom = k;
      info.argsTo = end;
      expression(k + 1, scope, [')'], end);
      info.e = endOf(end);
      k = end + 1;
    }
    return { next: k, info: info };
  }

  /* --- expressions --- */

  /** Whether the ( at j opens an arrow function's parameters. */
  function arrowAt(j) {
    if (!at(j, '(')) return false;
    var end = close(j);
    if (end >= n) return false;
    if (at(end + 1, '=>')) return true;
    if (at(end + 1, ':')) {
      // a return type: skip it to see whether => follows
      var depth = 0;
      for (var k = end + 2; k < n && k < end + 200; k += 1) {
        var v = toks[k].v;
        if (v === '(' || v === '[' || v === '{' || v === '<') depth += 1;
        else if (v === ')' || v === ']' || v === '}' || v === '>') { if (depth === 0) return false; depth -= 1; }
        else if (v === '=>' && depth === 0) return true;
        else if ((v === ';' || v === ',' || v === '=') && depth === 0) return false;
      }
    }
    return false;
  }

  /** A function: optional type parameters, parameters, return type, then a block or an expression. */
  function functionRest(j, scope, opts) {
    var fs = newScope(scope, toks[j] ? toks[j].s : text.length, text.length, 'function');
    if (at(j, '<')) j = typeParams(j, fs);
    var paramsAt = j;
    if (at(j, '(')) j = params(j, fs, opts && opts.onParam);
    else if (isId(j) && at(j + 1, '=>')) {
      declare(toks[j].v, 'parameter', j, fs);
      j += 1;
    }
    if (at(j, ':')) j = typeRange(j + 1, ['{', '=>', ';', ','], fs);
    if (at(j, '=>')) {
      j += 1;
      if (at(j, '{')) {
        var end = close(j);
        model.scopes[fs].to = endOf(end);
        block(j + 1, end, fs);
        return { next: end + 1, paramsAt: paramsAt, scope: fs };
      }
      var stop = (opts && opts.stop) || [',', ')', ';', ']', '}'];
      var next = expression(j, fs, stop, opts && opts.limit);
      model.scopes[fs].to = endOf(next - 1);
      return { next: next, paramsAt: paramsAt, scope: fs };
    }
    if (at(j, '{')) {
      var endB = close(j);
      model.scopes[fs].to = endOf(endB);
      block(j + 1, endB, fs);
      return { next: endB + 1, paramsAt: paramsAt, scope: fs, body: j };
    }
    model.scopes[fs].to = endOf(j - 1);
    return { next: j, paramsAt: paramsAt, scope: fs };
  }

  /**
   * An expression from j until a stop token at depth 0 (not consumed), or `limit`.
   * Returns the index of the stop token.
   */
  /** A line break JavaScript reads as a semicolon: the last token could end an expression and this one cannot go on with it. */
  function asiBefore(j, from) {
    if (j <= from || j >= n) return false;
    var prev = toks[j - 1];
    var cur = toks[j];
    if (text.slice(prev.e, cur.s).indexOf('\n') < 0) return false;
    var ends = prev.k === 'id' && (!TS_KEYWORDS.has(prev.v) || TS_CONTEXTUAL.has(prev.v) || /^(this|super|null|true|false|undefined)$/.test(prev.v)) ||
      prev.k === 'num' || prev.k === 'str' || prev.k === 'regex' || prev.k === 'tpl' && /`$/.test(prev.v) || prev.k === 'punct' && /[)\]}]/.test(prev.v) || prev.v === '++' || prev.v === '--';
    if (!ends) return false;
    if (cur.k === 'id') return !/^(in|instanceof|as|satisfies|of)$/.test(cur.v);
    if (cur.k === 'num' || cur.k === 'str' || cur.k === 'tpl' && /^`/.test(cur.v)) return true;
    if (cur.v === '@' || cur.v === '#' || cur.v === '++' || cur.v === '--' || cur.v === '!' || cur.v === '~') return true;
    return false;
  }

  function expression(j, scope, stop, limit) {
    var end = limit === undefined ? n : limit;
    var from = j;
    while (j < end) {
      var tk = toks[j];
      if ((tk.k === 'punct' || tk.k === 'op') && stop.indexOf(tk.v) >= 0) return j;
      if (tk.k === 'punct' && (tk.v === ')' || tk.v === ']' || tk.v === '}')) return j;
      if (stop.indexOf(';') >= 0 && asiBefore(j, from)) return j;
      if (tk.k === 'id') {
        var v = tk.v;
        if (v === 'function' && !at(j - 1, '.')) {
          var k = j + 1;
          if (at(k, '*')) k += 1;
          var fsName = isId(k) && !at(k + 1, '=>') ? k : -1;
          if (fsName >= 0) k += 1;
          var fr = functionRest(k, scope);
          if (fsName >= 0) declare(toks[fsName].v, 'function', fsName, fr.scope);
          j = fr.next;
          continue;
        }
        if (v === 'class' && !at(j - 1, '.')) {
          j = classDecl(j, scope, [], [], null);
          continue;
        }
        if (v === 'async' && !at(j - 1, '.') && (at(j + 1, '(') && arrowAt(j + 1) || isId(j + 1) && at(j + 2, '=>') || at(j + 1, 'function'))) {
          model.roles[j] = 'keyword';
          j += 1;
          continue;
        }
        if (at(j + 1, '=>') && !at(j - 1, '.')) {
          j = functionRest(j, scope, { stop: stop, limit: limit }).next;
          continue;
        }
        if ((v === 'as' || v === 'satisfies') && j > 0 && !at(j - 1, '.')) {
          model.roles[j] = 'keyword';
          if (isId(j + 1) && toks[j + 1].v === 'const') { model.roles[j + 1] = 'keyword'; j += 2; continue; }
          j = typeRange(j + 1, stop.concat([')', ']', '}', ',', ';', '=', '?', ':', '&&', '||', '??', '+', '-', '*', '/', '.']), scope);
          continue;
        }
        if (v === 'new' && !at(j - 1, '.')) {
          model.roles[j] = 'keyword';
          if (isId(j + 1)) model.roles[j + 1] = 'new';
          j += 1;
          continue;
        }
        if (at(j - 1, '.') || at(j - 1, '?.')) {
          var owner = j - 2;
          if (owner >= 0 && toks[owner].v === 'this') model.roles[j] = 'this-member';
          else model.roles[j] = model.roles[j] || 'property';
          model.tokScope[j] = scope;
          // a.open<A, B>(…): the angle brackets hold types
          if (at(j + 1, '<')) {
            var gp = genericCallEnd(j + 1);
            if (gp > 0) {
              typeRange(j + 2, ['>'], scope);
              j = gp;
              continue;
            }
          }
          j += 1;
          continue;
        }
        if (TS_KEYWORDS.has(v) && !TS_CONTEXTUAL.has(v)) {
          j += 1;
          continue;
        }
        if (TS_CONTEXTUAL.has(v) && /^(of|in|keyof|typeof|await|yield|is|infer)$/.test(v) && !(v === 'of' && (at(j + 1, '(') || at(j + 1, '<') || at(j + 1, ')') || at(j + 1, ',') || !(toks[j - 1] && (toks[j - 1].k === 'id' || /[\]}]/.test(toks[j - 1].v)))))) {
          model.roles[j] = 'keyword';
          j += 1;
          continue;
        }
        if (!model.roles[j]) model.roles[j] = 'ref';
        model.tokScope[j] = scope;
        // generic call: f<T>(…) — the angle brackets hold types
        if (at(j + 1, '<')) {
          var g = genericCallEnd(j + 1);
          if (g > 0) {
            typeRange(j + 2, ['>'], scope);
            j = g;
            continue;
          }
        }
        j += 1;
        continue;
      }
      if (tk.v === '(') {
        if (arrowAt(j)) {
          j = functionRest(j, scope, { stop: stop, limit: limit }).next;
          continue;
        }
        var ce = close(j);
        expression(j + 1, scope, [], ce);
        j = ce + 1;
        continue;
      }
      if (tk.v === '<' && arrowAt(j + 0) === false && isId(j + 1) && genericArrow(j)) {
        j = functionRest(j, scope, { stop: stop, limit: limit }).next;
        continue;
      }
      if (tk.v === '[') {
        var be = close(j);
        expression(j + 1, scope, [], be);
        j = be + 1;
        continue;
      }
      if (tk.v === '{') {
        var oe = close(j);
        objectLiteral(j, oe, scope);
        j = oe + 1;
        continue;
      }
      if (tk.v === '@') {
        j = decorator(j, scope).next;
        continue;
      }
      j += 1;
    }
    return j;
  }
  /** <T>(x: T) => … */
  function genericArrow(j) {
    var depth = 0;
    for (var k = j; k < n && k < j + 60; k += 1) {
      if (toks[k].v === '<') depth += 1;
      else if (toks[k].v === '>') { depth -= 1; if (depth === 0) return arrowAt(k + 1); }
      else if (toks[k].v === ';' || toks[k].v === '{') return false;
    }
    return false;
  }
  /** Where f<…>( ends, when the < after a name opens type arguments of a call; -1 when it is a comparison. */
  function genericCallEnd(j) {
    var depth = 0;
    for (var k = j; k < n && k < j + 80; k += 1) {
      var v = toks[k].v;
      if (v === '<') depth += 1;
      else if (v === '>') { depth -= 1; if (depth === 0) return at(k + 1, '(') || at(k + 1, '`') || toks[k + 1] && toks[k + 1].k === 'tpl' ? k + 1 : -1; }
      else if (v === '>>') { depth -= 2; if (depth <= 0) return depth === 0 && at(k + 1, '(') ? k + 1 : -1; }
      else if (v === ';' || v === '{' || v === '}' || v === '&&' || v === '||' || v === '==' || v === '===' || v === '!' || v === '=' || v === '?') return -1;
      else if (toks[k].k === 'num' || toks[k].k === 'str') return -1;
    }
    return -1;
  }
  function objectLiteral(open, end, scope) {
    var j = open + 1;
    while (j < end) {
      var start = j;
      if (at(j, '...')) { j = expression(j + 1, scope, [','], end); }
      else {
        var k = j;
        while (isId(k) && /^(get|set|async|static)$/.test(toks[k].v) && (isId(k + 1) || at(k + 1, '[') || toks[k + 1] && toks[k + 1].k === 'str')) k += 1;
        if (at(k, '*')) k += 1;
        var keyTok = k;
        var key = isId(k) || toks[k] && (toks[k].k === 'str' || toks[k].k === 'num');
        if (at(k, '[')) {
          var ke = close(k);
          expression(k + 1, scope, [], ke);
          k = ke;
          key = true;
        }
        if (key && at(k + 1, ':')) {
          if (isId(keyTok)) model.roles[keyTok] = 'key';
          j = expression(k + 2, scope, [','], end);
        } else if (key && (at(k + 1, '(') || at(k + 1, '<'))) {
          if (isId(keyTok)) model.roles[keyTok] = 'key-method';
          j = functionRest(k + 1, scope).next;
        } else if (isId(keyTok) && (at(k + 1, ',') || k + 1 >= end || at(k + 1, '='))) {
          // shorthand: { a } is { a: a }
          model.roles[keyTok] = 'ref';
          model.tokScope[keyTok] = scope;
          j = k + 1;
          if (at(j, '=')) j = expression(j + 1, scope, [','], end);
        } else {
          j = expression(j, scope, [','], end);
        }
      }
      if (at(j, ',')) j += 1;
      if (j === start) j += 1;
    }
  }

  /* --- statements --- */

  function block(j, end, scope) {
    while (j < end) {
      var before = j;
      j = statement(j, scope, end);
      if (j <= before) j = before + 1;
    }
  }

  function varDecl(j, scope, kind, end, exported, decorators) {
    // j after const/let/var
    var declKind = kind === 'const' ? 'constant' : 'variable';
    while (j < end) {
      var nameAt = j;
      j = pattern(j, scope, declKind, { exported: exported, keyword: kind, doc: docFor(nameAt - 1) });
      if (at(j, '!')) j += 1;
      var typeText = '';
      if (at(j, ':')) {
        var tf = j + 1;
        j = typeRange(j + 1, ['=', ',', ';'], scope);
        typeText = text.slice(toks[tf] ? toks[tf].s : 0, toks[j - 1] ? toks[j - 1].e : 0).trim();
      }
      var d = model.refs[nameAt] !== undefined ? model.decls[model.refs[nameAt]] : null;
      if (d) {
        d.type = typeText;
        d.declFrom = toks[nameAt].s;
      }
      if (at(j, '=')) {
        var initAt = j + 1;
        // a function or a class bound to a name is that function or class
        if (d && (at(initAt, '(') && arrowAt(initAt) || isId(initAt) && (toks[initAt].v === 'function' || at(initAt + 1, '=>') || toks[initAt].v === 'async'))) {
          d.kind = 'function';
          d.isArrow = true;
          d.paramsAt = at(initAt, '(') ? initAt : toks[initAt].v === 'async' && at(initAt + 1, '(') ? initAt + 1 : -1;
        }
        if (d && isId(initAt) && SIGNAL_FUNCTIONS[toks[initAt].v] && at(initAt + 1, '(')) d.signal = toks[initAt].v;
        if (d && isId(initAt)) d.init = toks[initAt].v;
        j = expression(initAt, scope, [',', ';'], end);
        if (d) d.declTo = endOf(j - 1);
      }
      if (at(j, ',')) { j += 1; continue; }
      break;
    }
    if (at(j, ';')) j += 1;
    return j;
  }

  function importDecl(j, end) {
    var startTok = j;
    j += 1;
    var imp = { names: [], from: '', fromTok: -1, typeOnly: false, s: toks[startTok].s, e: 0, sideEffect: false };
    if (isId(j) && toks[j].v === 'type' && !at(j + 1, ',') && !(isId(j + 1) && toks[j + 1].v === 'from')) { imp.typeOnly = true; model.roles[j] = 'keyword'; j += 1; }
    if (toks[j] && toks[j].k === 'str') {
      imp.sideEffect = true;
      imp.from = stringValue(toks[j]);
      imp.fromTok = j;
      model.strings.push({ tok: j, kind: 'module', value: imp.from });
      j += 1;
    } else {
      if (isId(j) && toks[j].v !== 'from') {
        var dd = declare(toks[j].v, 'import', j, 0, { imported: 'default', importInfo: imp });
        imp.names.push({ name: 'default', local: toks[j].v, decl: dd.id });
        j += 1;
        if (at(j, ',')) j += 1;
      }
      if (at(j, '*')) {
        j += 1;
        if (isId(j) && toks[j].v === 'as') { model.roles[j] = 'keyword'; j += 1; }
        if (isId(j)) {
          var nd = declare(toks[j].v, 'import', j, 0, { imported: '*', importInfo: imp, namespace: true });
          imp.names.push({ name: '*', local: toks[j].v, decl: nd.id });
          j += 1;
        }
      }
      if (at(j, '{')) {
        var ce = close(j);
        var k = j + 1;
        while (k < ce) {
          var typeOnly = false;
          if (isId(k) && toks[k].v === 'type' && (isId(k + 1) || toks[k + 1] && toks[k + 1].k === 'str') && !at(k + 1, ',') && !(isId(k + 1) && toks[k + 1].v === 'as' && !isId(k + 2))) { typeOnly = true; model.roles[k] = 'keyword'; k += 1; }
          if (isId(k) || toks[k] && toks[k].k === 'str') {
            var original = stringValue(toks[k]) || toks[k].v;
            var localAt = k;
            if (isId(k + 1) && toks[k + 1].v === 'as' && isId(k + 2)) {
              model.roles[k] = 'property';
              model.roles[k + 1] = 'keyword';
              localAt = k + 2;
              k += 3;
            } else k += 1;
            if (isId(localAt)) {
              var idd = declare(toks[localAt].v, 'import', localAt, 0, { imported: original, importInfo: imp, typeOnly: typeOnly || imp.typeOnly, originalTok: localAt === k - 1 && k - 3 >= 0 && model.roles[k - 3] === 'property' ? k - 3 : localAt });
              imp.names.push({ name: original, local: toks[localAt].v, decl: idd.id, typeOnly: typeOnly || imp.typeOnly });
            }
          } else k += 1;
          if (at(k, ',')) k += 1;
        }
        j = ce + 1;
      }
      if (isId(j) && toks[j].v === 'from') {
        model.roles[j] = 'keyword';
        j += 1;
        if (toks[j] && toks[j].k === 'str') {
          imp.from = stringValue(toks[j]);
          imp.fromTok = j;
          model.strings.push({ tok: j, kind: 'module', value: imp.from });
          j += 1;
        }
      }
    }
    // import attributes: with { type: 'json' }
    if (isId(j) && (toks[j].v === 'with' || toks[j].v === 'assert') && at(j + 1, '{')) j = close(j + 1) + 1;
    if (at(j, ';')) j += 1;
    imp.e = endOf(j - 1);
    model.imports.push(imp);
    return j;
  }

  function exportList(j, end) {
    // export { a, b as c } [from '…']
    var ce = close(j);
    var hasFrom = isId(ce + 1) && toks[ce + 1].v === 'from';
    var k = j + 1;
    while (k < ce) {
      if (isId(k) && toks[k].v === 'type' && isId(k + 1)) { model.roles[k] = 'keyword'; k += 1; }
      if (isId(k)) {
        if (!hasFrom) { model.roles[k] = 'ref'; model.tokScope[k] = 0; }
        else model.roles[k] = 'property';
        var exported = toks[k].v;
        if (isId(k + 1) && toks[k + 1].v === 'as' && isId(k + 2)) {
          model.roles[k + 1] = 'keyword';
          model.roles[k + 2] = 'property';
          exported = toks[k + 2].v;
          k += 2;
        }
        model.exports[exported] = toks[k].s;
      }
      k += 1;
    }
    j = ce + 1;
    if (hasFrom) {
      model.roles[j] = 'keyword';
      j += 1;
      if (toks[j] && toks[j].k === 'str') {
        model.strings.push({ tok: j, kind: 'module', value: stringValue(toks[j]) });
        j += 1;
      }
    }
    if (at(j, ';')) j += 1;
    return j;
  }

  function statement(j, scope, end) {
    if (j >= end) return end;
    var tk = toks[j];
    if (tk.k === 'punct') {
      if (tk.v === '{') {
        var ce = close(j);
        var bs = newScope(scope, tk.s, endOf(ce), 'block');
        block(j + 1, Math.min(ce, end), bs);
        return ce + 1;
      }
      if (tk.v === ';') return j + 1;
    }
    var decorators = [];
    var docAt = j;
    while (at(j, '@') && isId(j + 1) && !(toks[j + 1].v === 'interface')) {
      var de = decorator(j, scope);
      decorators.push(de.info);
      j = de.next;
    }
    var mods = [];
    var exported = false;
    var isDefault = false;
    while (isId(j) && (toks[j].v === 'export' || toks[j].v === 'declare' || toks[j].v === 'abstract' || toks[j].v === 'default' || toks[j].v === 'async' && isId(j + 1) && toks[j + 1].v === 'function')) {
      if (toks[j].v === 'export') {
        exported = true;
        if (at(j + 1, '{')) return exportList(j + 1, end);
        if (at(j + 1, '*')) {
          var k = j + 2;
          if (isId(k) && toks[k].v === 'as') { model.roles[k] = 'keyword'; k += 2; }
          if (isId(k) && toks[k].v === 'from') { model.roles[k] = 'keyword'; k += 1; }
          if (toks[k] && toks[k].k === 'str') { model.strings.push({ tok: k, kind: 'module', value: stringValue(toks[k]) }); k += 1; }
          if (at(k, ';')) k += 1;
          return k;
        }
        if (at(j + 1, '=')) return expression(j + 2, scope, [';'], end) + 1;
        if (isId(j + 1) && toks[j + 1].v === 'type' && at(j + 2, '{')) { model.roles[j + 1] = 'keyword'; return exportList(j + 2, end); }
      }
      if (toks[j].v === 'default') isDefault = true;
      model.roles[j] = 'keyword';
      mods.push(toks[j].v);
      j += 1;
    }
    while (at(j, '@') && isId(j + 1)) {
      var de2 = decorator(j, scope);
      decorators.push(de2.info);
      j = de2.next;
    }
    if (!isId(j)) {
      if (exported && isDefault) return expression(j, scope, [';'], end) + 1;
      var e = expression(j, scope, [';'], end);
      return at(e, ';') ? e + 1 : Math.max(e, j + 1);
    }
    var v = toks[j].v;
    var next = toks[j + 1];
    var nextIsName = next && next.k === 'id';
    if (v === 'import' && !at(j + 1, '(') && !at(j + 1, '.')) return importDecl(j, end);
    if (v === 'class') return classDecl(j, scope, decorators, mods, docAt, exported, isDefault);
    if ((v === 'interface') && nextIsName) return interfaceDecl(j, scope, exported, docAt);
    if (v === 'type' && nextIsName && (at(j + 2, '=') || at(j + 2, '<'))) return typeAlias(j, scope, exported, docAt);
    if (v === 'enum' && nextIsName || v === 'const' && next && next.v === 'enum') return enumDecl(v === 'const' ? j + 1 : j, scope, exported, docAt);
    if ((v === 'namespace' || v === 'module') && (nextIsName || next && next.k === 'str') && at(j + 2, '{') || v === 'global' && at(j + 1, '{')) {
      var bodyAt = v === 'global' ? j + 1 : j + 2;
      if (nextIsName && v !== 'global') declare(next.v, 'namespace', j + 1, scope, { exported: exported });
      var ns = newScope(scope, toks[bodyAt].s, endOf(close(bodyAt)), 'block');
      block(bodyAt + 1, close(bodyAt), ns);
      return close(bodyAt) + 1;
    }
    if (v === 'function') {
      var k2 = j + 1;
      if (at(k2, '*')) k2 += 1;
      var nameTok = isId(k2) ? k2 : -1;
      var fd = nameTok >= 0 ? declare(toks[nameTok].v, 'function', nameTok, scope, { exported: exported, doc: docFor(docAt), declFrom: toks[docAt].s, paramsAt: nameTok + 1 }) : null;
      var fr = functionRest(nameTok >= 0 ? nameTok + 1 : k2, scope);
      if (fd) {
        fd.paramsAt = fr.paramsAt;
        fd.declTo = endOf(fr.next - 1);
        fd.isDefault = isDefault;
      }
      return fr.next;
    }
    if ((v === 'const' || v === 'let' || v === 'var' || v === 'using') && (nextIsName || at(j + 1, '{') || at(j + 1, '['))) {
      model.roles[j] = 'keyword';
      return varDecl(j + 1, scope, v === 'using' ? 'const' : v, end, exported, decorators);
    }
    if (v === 'for' && at(j + 1, '(') || v === 'for' && isId(j + 1) && toks[j + 1].v === 'await' && at(j + 2, '(')) {
      var po = at(j + 1, '(') ? j + 1 : j + 2;
      var pe = close(po);
      var ls = newScope(scope, toks[po].s, text.length, 'block');
      var k3 = po + 1;
      if (isId(k3) && /^(const|let|var)$/.test(toks[k3].v)) {
        model.roles[k3] = 'keyword';
        k3 = pattern(k3 + 1, ls, toks[k3].v === 'const' ? 'constant' : 'variable');
        if (at(k3, ':')) k3 = typeRange(k3 + 1, ['=', 'of', 'in', ';'], ls);
      }
      expression(k3, ls, [], pe);
      var after = pe + 1;
      var stEnd = statement(after, ls, end);
      model.scopes[ls].to = endOf(stEnd - 1);
      return stEnd;
    }
    if (v === 'catch' && at(j + 1, '(')) {
      var cpe = close(j + 1);
      var cs = newScope(scope, toks[j + 1].s, text.length, 'block');
      var kk = pattern(j + 2, cs, 'parameter');
      if (at(kk, ':')) typeRange(kk + 1, [')'], cs);
      if (at(cpe + 1, '{')) {
        var cbe = close(cpe + 1);
        model.scopes[cs].to = endOf(cbe);
        block(cpe + 2, cbe, cs);
        return cbe + 1;
      }
      return cpe + 1;
    }
    if (/^(if|while|switch|with)$/.test(v) && at(j + 1, '(')) {
      var ie = close(j + 1);
      expression(j + 2, scope, [], ie);
      return ie + 1;
    }
    if (v === 'case' || v === 'default' && !exported) {
      var ce2 = expression(j + 1, scope, [':'], end);
      return at(ce2, ':') ? ce2 + 1 : ce2;
    }
    if (/^(else|do|try|finally)$/.test(v)) return j + 1;
    if (/^(return|throw|yield|await|break|continue|debugger)$/.test(v)) {
      if (v === 'break' || v === 'continue') {
        var k4 = j + 1;
        if (isId(k4) && toks[k4].s - toks[j].e < 3 && text.slice(toks[j].e, toks[k4].s).indexOf('\n') < 0) { model.roles[k4] = 'label'; k4 += 1; }
        return at(k4, ';') ? k4 + 1 : k4;
      }
      var re = expression(j + 1, scope, [';'], end);
      return at(re, ';') ? re + 1 : re;
    }
    if (nextIsName === false && at(j + 1, ':') && !TS_KEYWORDS.has(v)) {
      model.roles[j] = 'label';
      return j + 2;
    }
    if (exported && isDefault) {
      var de3 = expression(j, scope, [';'], end);
      return at(de3, ';') ? de3 + 1 : de3;
    }
    var ex = expression(j, scope, [';'], end);
    return at(ex, ';') ? ex + 1 : Math.max(ex, j + 1);
  }

  function interfaceDecl(j, scope, exported, docAt) {
    model.roles[j] = 'keyword';
    var d = declare(toks[j + 1].v, 'interface', j + 1, scope, { exported: exported, doc: docFor(docAt), declFrom: toks[docAt].s, members: [] });
    var is = newScope(scope, toks[j].s, text.length, 'type');
    var k = typeParams(j + 2, is);
    if (isId(k) && toks[k].v === 'extends') {
      model.roles[k] = 'keyword';
      k = typeRange(k + 1, ['{'], is);
    }
    if (at(k, '{')) {
      var end = close(k);
      model.scopes[is].to = endOf(end);
      members(k, end, is, d, true);
      d.declTo = endOf(end);
      return end + 1;
    }
    return k;
  }
  function typeAlias(j, scope, exported, docAt) {
    model.roles[j] = 'keyword';
    var d = declare(toks[j + 1].v, 'type', j + 1, scope, { exported: exported, doc: docFor(docAt), declFrom: toks[docAt].s });
    var ts = newScope(scope, toks[j].s, text.length, 'type');
    var k = typeParams(j + 2, ts);
    if (at(k, '=')) k = typeRange(k + 1, [';'], ts);
    // a type alias with no semicolon ends at the next line that starts a statement
    model.scopes[ts].to = endOf(k - 1);
    d.declTo = endOf(k - 1);
    d.type = text.slice(toks[Math.min(n - 1, j + 3)] ? toks[Math.min(n - 1, j + 3)].s : 0, endOf(k - 1)).trim();
    return at(k, ';') ? k + 1 : k;
  }
  function enumDecl(j, scope, exported, docAt) {
    model.roles[j] = 'keyword';
    if (j > 0 && toks[j - 1].v === 'const') model.roles[j - 1] = 'keyword';
    var d = declare(toks[j + 1].v, 'enum', j + 1, scope, { exported: exported, doc: docFor(docAt), declFrom: toks[docAt].s, members: [] });
    var k = j + 2;
    if (!at(k, '{')) return k;
    var end = close(k);
    var es = newScope(scope, toks[k].s, endOf(end), 'enum');
    var m = k + 1;
    while (m < end) {
      if (isId(m) || toks[m].k === 'str') {
        var md = declare(stringValue(toks[m]) || toks[m].v, 'enumMember', m, es, { parent: d.id, doc: docFor(m) });
        d.members.push(md.id);
        m += 1;
        if (at(m, '=')) m = expression(m + 1, es, [','], end);
      } else m += 1;
      if (at(m, ',')) m += 1;
    }
    d.declTo = endOf(end);
    return end + 1;
  }

  /**
   * A class: its decorators, heritage and members. Angular's metadata is read
   * from the decorators: what kind of thing the class is, its selector,
   * template, styles, imports, inputs and outputs.
   */
  function classDecl(j, scope, decorators, mods, docAt, exported, isDefault) {
    model.roles[j] = 'keyword';
    var k = j + 1;
    var d = null;
    var cs = newScope(scope, toks[j].s, text.length, 'class');
    if (isId(k) && !/^(extends|implements)$/.test(toks[k].v)) {
      d = declare(toks[k].v, 'class', k, scope, {
        exported: exported, isDefault: isDefault, doc: docFor(docAt === null ? j : docAt), declFrom: toks[docAt === null ? j : docAt].s,
        members: [], abstract: (mods || []).indexOf('abstract') >= 0, decorators: decorators || [],
      });
      k += 1;
    } else {
      d = declare('(anonymous class)', 'class', -1, scope, { members: [], decorators: decorators || [] });
    }
    k = typeParams(k, cs);
    var info = { decl: d, extendsName: '', implementsNames: [], scope: cs };
    while (isId(k) && (toks[k].v === 'extends' || toks[k].v === 'implements')) {
      var word = toks[k].v;
      model.roles[k] = 'keyword';
      var from = k + 1;
      var stop = typeRange(k + 1, ['{', 'implements'], cs);
      // extends takes an expression: its name is a value too
      for (var h = from; h < stop; h += 1) {
        if (toks[h].k !== 'id' || model.roles[h] !== 'type') continue;
        if (at(h - 1, '.')) continue;
        if (word === 'extends' && !info.extendsName) info.extendsName = toks[h].v;
        if (word === 'implements' && (at(h - 1, ',') || h === from)) info.implementsNames.push(toks[h].v);
      }
      k = stop;
    }
    d.extendsName = info.extendsName;
    d.implementsNames = info.implementsNames;
    if (!at(k, '{')) return k;
    var end = close(k);
    model.scopes[cs].to = endOf(end);
    d.bodyFrom = toks[k].s;
    d.declTo = endOf(end);
    members(k, end, cs, d, false);
    info.angular = angularMeta(d, decorators || []);
    d.angular = info.angular;
    model.classes.push(d);
    return end + 1;
  }

  /** The members of a class or an interface body between { and }. */
  function members(open, end, scope, owner, isInterface) {
    var j = open + 1;
    while (j < end) {
      var start = j;
      if (at(j, ';') || at(j, ',')) { j += 1; continue; }
      var docAt = j;
      var decorators = [];
      while (at(j, '@')) {
        var de = decorator(j, scope);
        decorators.push(de.info);
        j = de.next;
      }
      var mods = [];
      while (isId(j) && (TS_MODIFIERS.has(toks[j].v) || toks[j].v === 'get' || toks[j].v === 'set') &&
        (isId(j + 1) || at(j + 1, '[') || at(j + 1, '*') || toks[j + 1] && (toks[j + 1].k === 'str' || toks[j + 1].k === 'num')) &&
        !(at(j + 1, '(') || at(j + 1, ':') || at(j + 1, '=') || at(j + 1, '?'))) {
        mods.push(toks[j].v);
        model.roles[j] = 'keyword';
        j += 1;
      }
      if (at(j, '*')) j += 1;
      if (isId(j) && toks[j].v === 'static' && at(j + 1, '{')) {
        // a static initialisation block
        var se = close(j + 1);
        block(j + 2, se, newScope(scope, toks[j + 1].s, endOf(se), 'function'));
        j = se + 1;
        continue;
      }
      var nameTok = -1;
      var name = '';
      if (isId(j) || toks[j] && (toks[j].k === 'str' || toks[j].k === 'num')) {
        nameTok = j;
        name = toks[j].k === 'str' ? stringValue(toks[j]) : toks[j].v;
        j += 1;
      } else if (at(j, '[')) {
        var ce = close(j);
        // an index signature [key: string]: T, or a computed name [Symbol.iterator]()
        if (isId(j + 1) && at(j + 2, ':')) {
          var is = newScope(scope, toks[j].s, endOf(ce), 'type');
          declare(toks[j + 1].v, 'parameter', j + 1, is);
          typeRange(j + 3, [']'], is);
          j = ce + 1;
          if (at(j, ':')) j = typeRange(j + 1, [';', ',', '}'], scope);
          continue;
        }
        expression(j + 1, scope, [], ce);
        j = ce + 1;
        name = '[computed]';
      } else {
        j += 1;
        continue;
      }
      var optional = false;
      if (at(j, '?') || at(j, '!')) { optional = at(j, '?'); j += 1; }
      var isCtor = name === 'constructor' && at(j, '(');
      if (at(j, '(') || at(j, '<')) {
        var kind = isCtor ? 'constructor' : mods.indexOf('get') >= 0 || mods.indexOf('set') >= 0 ? 'property' : 'method';
        var md = declare(name, kind, nameTok, scope, {
          parent: owner.id, modifiers: mods, decorators: decorators, doc: docFor(docAt), declFrom: toks[docAt].s,
          isStatic: mods.indexOf('static') >= 0, visibility: visibilityOf(mods, name), accessor: mods.indexOf('get') >= 0 ? 'get' : mods.indexOf('set') >= 0 ? 'set' : '',
          optional: optional,
        });
        if (nameTok >= 0) model.roles[nameTok] = 'member-decl';
        if (!isCtor || nameTok >= 0) owner.members.push(md.id);
        if (isInterface) {
          var ms = newScope(scope, toks[j].s, text.length, 'type');
          if (at(j, '<')) j = typeParams(j, ms);
          md.paramsAt = j;
          if (at(j, '(')) j = params(j, ms, null);
          if (at(j, ':')) {
            var rt = j + 1;
            j = typeRange(j + 1, [';', ',', '}'], ms);
            md.type = text.slice(toks[rt] ? toks[rt].s : 0, endOf(j - 1)).trim();
          }
          model.scopes[ms].to = endOf(j - 1);
        } else {
          var fr = functionRest(j, scope, {
            onParam: isCtor ? function (pTok, pMods, pDecorators) {
              // constructor(private readonly http: HttpClient): a parameter that is also a property
              if (!pMods.some(function (m) { return /^(public|private|protected|readonly|override)$/.test(m); })) return;
              var pd = declare(toks[pTok].v, 'property', -1, scope, {
                parent: owner.id, modifiers: pMods, decorators: pDecorators, visibility: visibilityOf(pMods, toks[pTok].v),
                from: toks[pTok].s, to: toks[pTok].e, paramProperty: pTok,
              });
              owner.members.push(pd.id);
            } : null,
          });
          md.paramsAt = fr.paramsAt;
          // the return type, as written
          if (at(close(fr.paramsAt) + 1, ':')) {
            var rs = close(fr.paramsAt) + 2;
            var re = rs;
            while (re < n && !at(re, '{') && !at(re, ';') && re < fr.next) re += 1;
            md.type = text.slice(toks[rs] ? toks[rs].s : 0, endOf(re - 1)).trim();
          }
          j = fr.next;
          md.declTo = endOf(j - 1);
        }
        md.angular = memberAngular(md, decorators, null);
        continue;
      }
      // a property
      var pd2 = declare(name, 'property', nameTok, scope, {
        parent: owner.id, modifiers: mods, decorators: decorators, doc: docFor(docAt), declFrom: toks[docAt].s,
        isStatic: mods.indexOf('static') >= 0, visibility: visibilityOf(mods, name), readonly: mods.indexOf('readonly') >= 0, optional: optional,
      });
      if (nameTok >= 0) model.roles[nameTok] = 'member-decl';
      owner.members.push(pd2.id);
      if (at(j, ':')) {
        var tf = j + 1;
        j = typeRange(j + 1, ['=', ';', ',', '}'], scope);
        pd2.type = text.slice(toks[tf] ? toks[tf].s : 0, endOf(j - 1)).trim();
      }
      var initCall = null;
      if (at(j, '=')) {
        var ia = j + 1;
        if (at(ia, '(') && arrowAt(ia) || isId(ia) && (at(ia + 1, '=>') || toks[ia].v === 'async')) {
          pd2.kind = 'method';
          pd2.isArrow = true;
          pd2.paramsAt = at(ia, '(') ? ia : -1;
        }
        // input(), input.required<T>(), output(), model(), inject(X), signal(0)…
        if (isId(ia) && SIGNAL_FUNCTIONS[toks[ia].v]) {
          var fnName = toks[ia].v;
          var q = ia + 1;
          var required = false;
          if (at(q, '.') && isId(q + 1) && toks[q + 1].v === 'required') { required = true; q += 2; }
          var tArgs = '';
          if (at(q, '<')) {
            var ge = genericCallEnd(q);
            if (ge > 0) { tArgs = text.slice(toks[q + 1].s, toks[ge - 1].s).trim(); q = ge; }
          }
          if (at(q, '(')) initCall = { fn: fnName, required: required, typeArgs: tArgs, argsFrom: q, argsTo: close(q) };
        }
        var initFrom = ia;
        j = expression(ia, scope, [';', ','], end);
        pd2.initText = text.slice(toks[initFrom] ? toks[initFrom].s : 0, endOf(j - 1)).trim().slice(0, 200);
      }
      pd2.declTo = endOf(j - 1);
      pd2.angular = memberAngular(pd2, decorators, initCall);
      if (j === start) j += 1;
    }
  }

  function visibilityOf(mods, name) {
    if (name && name.charAt(0) === '#') return 'private';
    for (var i = 0; i < mods.length; i += 1) if (/^(public|private|protected)$/.test(mods[i])) return mods[i];
    return 'public';
  }

  /* --- Angular metadata --- */

  /** The keys of an object literal between { and }: key → { from, to } token indices of the value. */
  function objectKeys(open) {
    var out = Object.create(null);
    if (!at(open, '{')) return out;
    var end = close(open);
    var j = open + 1;
    while (j < end) {
      if ((isId(j) || toks[j].k === 'str') && at(j + 1, ':')) {
        var key = toks[j].k === 'str' ? stringValue(toks[j]) : toks[j].v;
        var vs = j + 2;
        var depth = 0;
        var k = vs;
        for (; k < end; k += 1) {
          var v = toks[k].v;
          if (toks[k].k === 'punct' && (v === '(' || v === '[' || v === '{')) depth += 1;
          else if (toks[k].k === 'punct' && (v === ')' || v === ']' || v === '}')) depth -= 1;
          else if (v === ',' && depth === 0) break;
        }
        out[key] = { from: vs, to: k - 1, keyTok: j };
        j = k + 1;
      } else if (isId(j) && (at(j + 1, ',') || j + 1 >= end)) {
        out[toks[j].v] = { from: j, to: j, keyTok: j, shorthand: true };
        j += 2;
      } else j += 1;
    }
    return out;
  }
  function valueString(range) {
    if (!range) return null;
    var t = toks[range.from];
    if (range.from === range.to && t && (t.k === 'str' || t.k === 'tpl' && /^`[\s\S]*`$/.test(t.v))) return stringValue(t);
    return null;
  }
  function valueStrings(range) {
    if (!range) return [];
    var one = valueString(range);
    if (one !== null) return [{ value: one, tok: range.from }];
    var out = [];
    if (at(range.from, '[')) for (var k = range.from + 1; k < range.to; k += 1) if (toks[k].k === 'str') out.push({ value: stringValue(toks[k]), tok: k });
    return out;
  }
  function valueNames(range) {
    var out = [];
    if (!range || !at(range.from, '[')) return out;
    for (var k = range.from + 1; k < range.to; k += 1) {
      if (isId(k) && !at(k - 1, '.') && !at(k + 1, '.') && (at(k - 1, '[') || at(k - 1, ',') || at(k - 1, '...'))) out.push({ name: toks[k].v, tok: k });
      if (isId(k) && at(k + 1, '.') && (at(k - 1, '[') || at(k - 1, ','))) out.push({ name: toks[k].v, tok: k, qualified: true });
    }
    return out;
  }
  function valueBool(range) {
    if (!range || range.from !== range.to) return null;
    var v = toks[range.from].v;
    return v === 'true' ? true : v === 'false' ? false : null;
  }
  function rangeText(range) {
    if (!range) return '';
    return text.slice(toks[range.from].s, toks[range.to] ? toks[range.to].e : toks[range.from].e).trim();
  }

  function angularMeta(d, decorators) {
    for (var i = 0; i < decorators.length; i += 1) {
      var dec = decorators[i];
      var kind = ANGULAR_DECORATORS[dec.name];
      if (!kind) continue;
      var keys = dec.argsFrom >= 0 ? objectKeys(dec.argsFrom + 1) : Object.create(null);
      var meta = { kind: kind, decorator: dec.name, keys: keys, inputs: [], outputs: [], decoratorTok: dec.tok };
      if (kind === 'component' || kind === 'directive') {
        meta.selector = valueString(keys.selector);
        meta.exportAs = valueString(keys.exportAs);
        meta.standalone = valueBool(keys.standalone);
        meta.imports = valueNames(keys.imports);
        meta.hostDirectives = valueNames(keys.hostDirectives);
        if (kind === 'component') {
          var tu = valueString(keys.templateUrl);
          if (tu !== null) {
            meta.templateUrl = tu;
            model.strings.push({ tok: keys.templateUrl.from, kind: 'templateUrl', value: tu });
          }
          if (keys.template) {
            var tt = toks[keys.template.from];
            if (keys.template.from === keys.template.to && tt && tt.k === 'tpl' && /^`[\s\S]*`$/.test(tt.v)) meta.template = { from: tt.s + 1, to: tt.e - 1 };
            else if (tt && tt.k === 'str') meta.template = { from: tt.s + 1, to: tt.e - 1 };
          }
          meta.styleUrls = valueStrings(keys.styleUrls).concat(valueStrings(keys.styleUrl));
          meta.styleUrls.forEach(function (s) { model.strings.push({ tok: s.tok, kind: 'styleUrl', value: s.value }); });
          meta.styles = [];
          if (keys.styles) {
            for (var s = keys.styles.from; s <= keys.styles.to; s += 1) {
              var st = toks[s];
              if (st && (st.k === 'tpl' && /^`[\s\S]*`$/.test(st.v) || st.k === 'str')) meta.styles.push({ from: st.s + 1, to: st.e - 1 });
            }
          }
          meta.onPush = /OnPush/.test(rangeText(keys.changeDetection));
          meta.encapsulation = rangeText(keys.encapsulation).replace(/^ViewEncapsulation\./, '');
          meta.schemas = rangeText(keys.schemas);
        }
        // inputs: ['a', 'b: alias'] in the decorator
        valueStrings(keys.inputs).forEach(function (s) {
          var parts = s.value.split(':');
          meta.inputs.push({ name: parts[0].trim(), alias: (parts[1] || parts[0]).trim(), tok: s.tok, from: toks[s.tok].s, to: toks[s.tok].e });
        });
        valueStrings(keys.outputs).forEach(function (s) {
          var parts = s.value.split(':');
          meta.outputs.push({ name: parts[0].trim(), alias: (parts[1] || parts[0]).trim(), tok: s.tok, from: toks[s.tok].s, to: toks[s.tok].e });
        });
        // and from the members
        d.members.forEach(function (id) {
          var m = model.decls[id];
          if (!m.angular) return;
          if (m.angular.input) meta.inputs.push({ name: m.name, alias: m.angular.alias || m.name, required: m.angular.required, member: id, type: m.angular.type, from: m.from, to: m.to });
          if (m.angular.output) meta.outputs.push({ name: m.name, alias: m.angular.alias || m.name, member: id, from: m.from, to: m.to });
          if (m.angular.model) {
            meta.inputs.push({ name: m.name, alias: m.angular.alias || m.name, required: m.angular.required, member: id, model: true, type: m.angular.type, from: m.from, to: m.to });
            meta.outputs.push({ name: m.name + 'Change', alias: (m.angular.alias || m.name) + 'Change', member: id, model: true, from: m.from, to: m.to });
          }
        });
      } else if (kind === 'pipe') {
        meta.pipeName = valueString(keys.name);
        meta.standalone = valueBool(keys.standalone);
        meta.pure = valueBool(keys.pure);
      } else if (kind === 'service') {
        meta.providedIn = valueString(keys.providedIn) || (keys.providedIn ? rangeText(keys.providedIn) : null);
      } else if (kind === 'module') {
        meta.declarations = valueNames(keys.declarations);
        meta.imports = valueNames(keys.imports);
        meta.exportsList = valueNames(keys.exports);
        meta.bootstrap = valueNames(keys.bootstrap);
      }
      return meta;
    }
    return null;
  }

  /** What Angular makes of a member: an input, an output, a model, a query, an injection, a signal. */
  function memberAngular(m, decorators, initCall) {
    var out = null;
    decorators.forEach(function (dec) {
      var aliasFrom = function () {
        if (dec.argsFrom < 0) return null;
        var t = toks[dec.argsFrom + 1];
        if (t && t.k === 'str') return stringValue(t);
        var keys = objectKeys(dec.argsFrom + 1);
        var al = valueString(keys.alias);
        if (keys.required && valueBool(keys.required)) (out = out || {}).required = true;
        return al;
      };
      if (dec.name === 'Input') { out = out || {}; out.input = true; out.decorated = true; out.alias = aliasFrom(); out.type = m.type || ''; }
      else if (dec.name === 'Output') { out = out || {}; out.output = true; out.decorated = true; out.alias = aliasFrom(); }
      else if (/^(ViewChild|ViewChildren|ContentChild|ContentChildren)$/.test(dec.name)) { out = out || {}; out.query = dec.name; }
      else if (dec.name === 'HostListener') { out = out || {}; out.hostListener = true; }
      else if (dec.name === 'HostBinding') { out = out || {}; out.hostBinding = true; }
    });
    if (initCall) {
      out = out || {};
      var kind = SIGNAL_FUNCTIONS[initCall.fn];
      out.fn = initCall.fn;
      if (kind === 'input') { out.input = true; out.signal = true; }
      if (kind === 'output') out.output = true;
      if (kind === 'model') { out.model = true; out.signal = true; }
      if (kind === 'signal' || kind === 'computed' || kind === 'query') out.signal = true;
      if (kind === 'inject') out.inject = true;
      out.required = out.required || initCall.required;
      out.type = initCall.typeArgs || '';
      // the alias: input(0, { alias: 'x' }) / input.required({ alias: 'x' })
      for (var k = initCall.argsFrom + 1; k < initCall.argsTo; k += 1) {
        if (isId(k) && toks[k].v === 'alias' && at(k + 1, ':') && toks[k + 2] && toks[k + 2].k === 'str') out.alias = stringValue(toks[k + 2]);
      }
      if (out.inject && isId(initCall.argsFrom + 1)) out.injects = toks[initCall.argsFrom + 1].v;
    }
    return out;
  }

  block(0, n, 0);

  /* --- resolve every use against the scope it was written in --- */
  function scopeAtOffset(offset) {
    var best = 0;
    for (var s = 1; s < model.scopes.length; s += 1) {
      var sc = model.scopes[s];
      if (sc.from <= offset && offset <= sc.to && (sc.to - sc.from) <= (model.scopes[best].to - model.scopes[best].from)) best = s;
    }
    return best;
  }
  model.scopeAtOffset = scopeAtOffset;
  function lookup(name, scope) {
    for (var s = scope; s >= 0; s = model.scopes[s].parent) {
      var sc = model.scopes[s];
      if (sc.kind === 'class') continue; // members are reached through this., not by bare name
      var id = sc.names[name];
      if (id !== undefined) return id;
    }
    return undefined;
  }
  model.lookup = lookup;
  var TYPE_KINDS = { class: 1, interface: 1, type: 1, enum: 1, typeParameter: 1, import: 1, namespace: 1 };
  /** A name in a type: types and values live apart, so `x: X` finds the type X even under a parameter X. */
  function lookupType(name, scope) {
    for (var s = scope; s >= 0; s = model.scopes[s].parent) {
      var sc = model.scopes[s];
      if (sc.kind === 'class') continue;
      var id = sc.names[name];
      if (id !== undefined && TYPE_KINDS[model.decls[id].kind]) return id;
      if (id !== undefined) {
        // the scope may hold the type too, under the same name, after the value
        for (var d = 0; d < model.decls.length; d += 1) {
          var dd = model.decls[d];
          if (dd.scope === s && dd.name === name && TYPE_KINDS[dd.kind]) return d;
        }
      }
    }
    return undefined;
  }
  function enclosingClass(scope) {
    for (var s = scope; s >= 0; s = model.scopes[s].parent) {
      if (model.scopes[s].kind === 'class') {
        for (var c = 0; c < model.classes.length; c += 1) if (model.classes[c].bodyFrom >= model.scopes[s].from && model.classes[c].bodyFrom <= model.scopes[s].to) return model.classes[c];
        // a class not finished being read
        for (var d = model.decls.length - 1; d >= 0; d -= 1) if (model.decls[d].kind === 'class' && model.decls[d].members && model.decls[d].from >= model.scopes[s].from - 40 && model.decls[d].from <= model.scopes[s].to) return model.decls[d];
      }
    }
    return null;
  }
  model.enclosingClass = enclosingClass;
  function memberOf(cls, name) {
    if (!cls || !cls.members) return undefined;
    for (var i = 0; i < cls.members.length; i += 1) if (model.decls[cls.members[i]].name === name) return cls.members[i];
    return undefined;
  }
  model.memberOf = memberOf;

  for (var r in model.roles) {
    var role = model.roles[r];
    var idx = Number(r);
    var tok = toks[idx];
    if (role === 'ref' || role === 'type' || role === 'decorator' || role === 'new') {
      var sc = model.tokScope[idx] !== undefined ? model.tokScope[idx] : 0;
      var found = role === 'type' ? lookupType(tok.v, sc) : lookup(tok.v, sc);
      if (found !== undefined) model.refs[idx] = found;
    } else if (role === 'this-member') {
      var cls = enclosingClass(model.tokScope[idx] || 0);
      var mem = memberOf(cls, tok.v);
      if (mem !== undefined) model.refs[idx] = mem;
    } else if (role === 'property' && idx >= 2 && at(idx - 1, '.') && isId(idx - 2)) {
      // Enum.Member, Class.staticMember
      var ownerId = model.refs[idx - 2];
      if (ownerId === undefined) {
        var osc = model.tokScope[idx - 2];
        if (osc !== undefined) ownerId = lookup(toks[idx - 2].v, osc);
      }
      var owner = ownerId !== undefined ? model.decls[ownerId] : null;
      if (owner && owner.members && (owner.kind === 'enum' || owner.kind === 'class')) {
        var om = memberOf(owner, tok.v);
        if (om !== undefined) model.refs[idx] = om;
      }
    }
  }
  // a parameter property's own token stays the parameter, and the property points at it
  model.decls.forEach(function (d) {
    if (d.paramProperty !== undefined) {
      var paramId = model.refs[d.paramProperty];
      d.paramDecl = paramId;
    }
  });

  finishTs(model, options || {});
  return model;
}

/* --- after the parse: colour, outline, problems, folding --- */

var KNOWN_GLOBALS = {
  console: 'variable', window: 'variable', document: 'variable', globalThis: 'variable', process: 'variable', localStorage: 'variable',
  sessionStorage: 'variable', navigator: 'variable', location: 'variable', history: 'variable', performance: 'variable',
  Math: 'class', JSON: 'class', Object: 'class', Array: 'class', String: 'class', Number: 'class', Boolean: 'class', Date: 'class',
  Promise: 'class', Map: 'class', Set: 'class', WeakMap: 'class', WeakSet: 'class', Error: 'class', RegExp: 'class', Symbol: 'class',
  Intl: 'class', Reflect: 'class', Proxy: 'class', BigInt: 'class', URL: 'class', URLSearchParams: 'class', FormData: 'class',
  Record: 'type', Partial: 'type', Required: 'type', Readonly: 'type', Pick: 'type', Omit: 'type', Exclude: 'type', Extract: 'type',
  NonNullable: 'type', ReturnType: 'type', Parameters: 'type', InstanceType: 'type', Awaited: 'type', Uppercase: 'type', Lowercase: 'type',
  setTimeout: 'function', clearTimeout: 'function', setInterval: 'function', clearInterval: 'function', fetch: 'function',
  queueMicrotask: 'function', structuredClone: 'function', requestAnimationFrame: 'function', parseInt: 'function', parseFloat: 'function',
  isNaN: 'function', encodeURIComponent: 'function', decodeURIComponent: 'function', alert: 'function', confirm: 'function',
  describe: 'function', it: 'function', expect: 'function', beforeEach: 'function', afterEach: 'function', beforeAll: 'function',
  afterAll: 'function', jasmine: 'variable', jest: 'variable', vi: 'variable', test: 'function', fixture: 'variable',
};

/** What an imported name probably is, from how it is spelled and used: the file it comes from is not read. */
function importKind(d, role, model) {
  if (d.namespace) return 'namespace';
  if (role === 'decorator') return 'annotation';
  var name = d.name;
  if (SIGNAL_FUNCTIONS[name] || /^(provide[A-Z]\w*|with[A-Z]\w*|bootstrapApplication|platformBrowser\w*|importProvidersFrom|toObservable|takeUntilDestroyed|isPlatform\w+|of|from|map|filter|switchMap|mergeMap|concatMap|exhaustMap|tap|catchError|debounceTime|distinctUntilChanged|takeUntil|take|first|combineLatest|forkJoin|firstValueFrom|lastValueFrom)$/.test(name)) return 'function';
  if (role === 'type') return /^I[A-Z]/.test(name) || /^(OnInit|OnDestroy|OnChanges|AfterViewInit|AfterContentInit|DoCheck|AfterViewChecked|AfterContentChecked|PipeTransform|ControlValueAccessor|CanActivate|Resolve|HttpInterceptor|Routes|Route|Signal|WritableSignal|InputSignal|ModelSignal|OutputEmitterRef|Provider|EnvironmentProviders|ApplicationConfig|CanActivateFn|CanDeactivateFn|CanMatchFn|ResolveFn|HttpInterceptorFn)$/.test(name) ? 'interface' : 'class';
  if (/^[A-Z][A-Z0-9_]+$/.test(name)) return 'constant';
  if (/^[A-Z]/.test(name)) return 'class';
  return 'function';
}

function semanticTokensTs(model) {
  var out = [];
  var toks = model.toks;
  for (var c = 0; c < model.comments.length; c += 1) {
    var cm = model.comments[c];
    if (cm.k === 'doc') {
      docTokens(model.text, cm.s, cm.e, out);
    } else out.push([cm.s, cm.e, 'comment', '']);
  }
  for (var i = 0; i < toks.length; i += 1) {
    var t = toks[i];
    var type = null;
    var mods = '';
    if (t.k === 'str' || t.k === 'tpl' || t.k === 'regex') {
      if (model.skipRanges && inRanges(model.skipRanges, t.s, t.e)) continue;
      type = 'string';
      if (t.k === 'str') {
        // escapes in their own colour
        var re = /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g;
        var m;
        var last = t.s;
        while ((m = re.exec(t.v))) {
          var es = t.s + m.index;
          if (es > last) out.push([last, es, 'string', '']);
          out.push([es, es + m[0].length, 'stringEscape', '']);
          last = es + m[0].length;
        }
        if (last < t.e) out.push([last, t.e, 'string', '']);
        continue;
      }
    } else if (t.k === 'num') type = 'number';
    else if (t.k === 'punct') type = /[(){}[\]]/.test(t.v) ? 'bracket' : 'punctuation';
    else if (t.k === 'op') type = t.v === '@' ? 'annotation' : 'operator';
    else if (t.k === 'bad') type = 'invalid';
    else if (t.k === 'id') {
      var r = tsTokenType(model, i);
      type = r[0];
      mods = r[1];
    }
    if (type) out.push([t.s, t.e, type, mods]);
  }
  out.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
  return out;
}

function inRanges(ranges, s, e) {
  for (var i = 0; i < ranges.length; i += 1) if (s >= ranges[i].from - 1 && e <= ranges[i].to + 1) return true;
  return false;
}

/** A JSDoc comment: its text, and its @tags in their own colour. */
function docTokens(text, s, e, out) {
  var body = text.slice(s, e);
  var re = /@[a-zA-Z]+|\{@[a-zA-Z]+/g;
  var m;
  var last = 0;
  while ((m = re.exec(body))) {
    if (m.index > last) out.push([s + last, s + m.index, 'docComment', '']);
    out.push([s + m.index, s + m.index + m[0].length, 'docTag', '']);
    last = m.index + m[0].length;
  }
  if (last < body.length) out.push([s + last, e, 'docComment', '']);
}

function kindToToken(d, role, model) {
  var mods = [];
  if (d.isStatic) mods.push('static');
  if (d.readonly || d.kind === 'constant') mods.push('readonly');
  if (d.abstract) mods.push('abstract');
  if (d.deprecated) mods.push('deprecated');
  var type;
  switch (d.kind) {
    case 'class': type = 'class'; break;
    case 'interface': type = 'interface'; break;
    case 'enum': type = 'enum'; break;
    case 'type': type = 'type'; break;
    case 'typeParameter': type = 'typeParameter'; break;
    case 'function': type = 'function'; break;
    case 'method': case 'constructor': type = 'method'; break;
    case 'property': type = 'property'; break;
    case 'enumMember': type = 'enumMember'; break;
    case 'namespace': type = 'namespace'; break;
    case 'parameter': type = 'parameter'; break;
    case 'constant': type = /^[A-Z][A-Z0-9_]+$/.test(d.name) ? 'constant' : 'variable'; break;
    case 'import': type = importKind(d, role, model); break;
    default: type = 'variable';
  }
  return [type, mods];
}

function tsTokenType(model, i) {
  var toks = model.toks;
  var t = toks[i];
  var role = model.roles[i];
  var v = t.v;
  if (role === 'keyword') return [TS_MODIFIERS.has(v) || /^(get|set)$/.test(v) ? 'modifier' : 'keyword', ''];
  if (role === 'label') return ['label', ''];
  if (!role) {
    if (v === 'true' || v === 'false' || v === 'null' || v === 'undefined') return ['boolean', ''];
    if (v === 'this' || v === 'super') return ['keyword', ''];
    if (TS_KEYWORDS.has(v) && !TS_CONTEXTUAL.has(v)) return ['keyword', ''];
    if (TS_MODIFIERS.has(v)) return ['modifier', ''];
    if (TS_CONTEXTUAL.has(v)) return ['keyword', ''];
    return ['variable', ''];
  }
  var id = model.refs[i];
  var d = id !== undefined ? model.decls[id] : null;
  var callNext = toks[i + 1] && (toks[i + 1].v === '(' || toks[i + 1].v === '?.' && toks[i + 2] && toks[i + 2].v === '(');
  var r;
  if (role === 'decorator') return ['annotation', ''];
  if (d) {
    r = kindToToken(d, role, model);
    if (role === 'decl' || role === 'member-decl') r[1].push('declaration');
    if (d.kind === 'import' && r[0] === 'function' && !callNext && role === 'ref' && /^[A-Z]/.test(d.name)) r[0] = 'class';
    if (d.kind === 'property' && callNext && d.angular && d.angular.signal) r[0] = 'method';
    if (d.kind === 'import' && /^@angular\//.test(d.importInfo && d.importInfo.from || '')) r[1].push('defaultLibrary');
    return [r[0], r[1].join(' ')];
  }
  if (role === 'type') {
    if (TS_PRIMITIVES.has(v) || v === 'this') return ['type', 'defaultLibrary'];
    if (KNOWN_GLOBALS[v]) return [KNOWN_GLOBALS[v] === 'type' ? 'type' : 'class', 'defaultLibrary'];
    return [/^[A-Z]/.test(v) ? 'class' : 'type', ''];
  }
  if (role === 'type-member') return ['type', ''];
  if (role === 'prop-decl') return [callNext || toks[i + 1] && toks[i + 1].v === '<' ? 'method' : 'property', 'declaration'];
  if (role === 'key') return ['property', ''];
  if (role === 'key-method') return ['method', 'declaration'];
  if (role === 'property' || role === 'this-member') return [callNext ? 'method' : 'property', ''];
  if (role === 'new') return ['class', KNOWN_GLOBALS[v] ? 'defaultLibrary' : ''];
  if (role === 'ref') {
    if (v === 'true' || v === 'false' || v === 'null' || v === 'undefined' || v === 'NaN' || v === 'Infinity') return ['boolean', ''];
    if (v === 'this' || v === 'super' || v === 'arguments') return ['keyword', ''];
    if (KNOWN_GLOBALS[v]) return [KNOWN_GLOBALS[v] === 'type' ? 'type' : KNOWN_GLOBALS[v], 'defaultLibrary'];
    if (callNext) return [/^[A-Z]/.test(v) ? 'class' : 'function', ''];
    if (/^[A-Z][A-Z0-9_]+$/.test(v)) return ['constant', ''];
    if (/^[A-Z]/.test(v)) return ['class', ''];
    return ['variable', ''];
  }
  return ['variable', ''];
}

/** The outline: what is declared at the top of the module, and the members of its classes. */
function outlineTs(model) {
  function kindOf(d) {
    if (d.kind === 'constant' && !d.isArrow) return /^[A-Z][A-Z0-9_]+$/.test(d.name) ? 'constant' : 'variable';
    if (d.kind === 'type') return 'typeParameter' === d.kind ? d.kind : 'interface';
    if (d.kind === 'import') return null;
    return d.kind;
  }
  function detailOf(d) {
    if (d.angular && d.angular.selector) return d.angular.selector;
    if (d.angular && d.angular.pipeName) return '| ' + d.angular.pipeName;
    if (d.angular && d.angular.input) return (d.angular.model ? 'model' : 'input') + (d.angular.type ? '<' + d.angular.type + '>' : '');
    if (d.angular && d.angular.output) return 'output';
    if (d.angular && d.angular.inject) return 'inject(' + (d.angular.injects || '') + ')';
    if (d.kind === 'method' || d.kind === 'function' || d.kind === 'constructor') return '(' + paramNames(model, d).join(', ') + ')' + (d.type ? ': ' + d.type : '');
    if (d.type) return d.type.length > 40 ? d.type.slice(0, 40) + '…' : d.type;
    return '';
  }
  function node(d) {
    var kind = kindOf(d);
    if (!kind) return null;
    var from = d.declFrom !== undefined ? d.declFrom : d.from;
    var to = d.declTo !== undefined ? d.declTo : d.to;
    var kids = (d.members || []).map(function (id) { return node(model.decls[id]); }).filter(Boolean);
    return {
      name: d.name, kind: d.kind === 'type' ? 'interface' : kind === 'constructor' ? 'constructor' : kind, from: from, to: Math.max(to, from), selFrom: d.from, selTo: d.to,
      detail: detailOf(d), deprecated: Boolean(d.deprecated), modifiers: d.modifiers || [],
      isStatic: Boolean(d.isStatic), visibility: d.visibility || 'public', children: kids,
    };
  }
  var top = model.scopes[0].names;
  var list = [];
  Object.keys(top).forEach(function (name) {
    var d = model.decls[top[name]];
    if (d.tok < 0 && d.kind !== 'class') return;
    var nd = node(d);
    if (nd) list.push(nd);
  });
  list.sort(function (a, b) { return a.from - b.from; });
  return list;
}

function paramNames(model, d) {
  if (d.paramsAt === undefined || d.paramsAt < 0) return [];
  var open = d.paramsAt;
  if (!model.toks[open] || model.toks[open].v !== '(') return [];
  var end = model.match[open];
  if (end < 0) return [];
  var out = [];
  var depth = 0;
  var start = open + 1;
  for (var k = open + 1; k <= end; k += 1) {
    var v = model.toks[k].v;
    if (v === '(' || v === '[' || v === '{' || v === '<') depth += 1;
    else if ((v === ')' || v === ']' || v === '}' || v === '>') && k !== end) depth -= 1;
    if ((v === ',' && depth === 0) || k === end) {
      if (k > start) out.push(model.text.slice(model.toks[start].s, model.toks[k - 1].e).replace(/\s+/g, ' ').replace(/^((public|private|protected|readonly|override)\s+)+/, ''));
      start = k + 1;
    }
  }
  return out;
}

function finishTs(model, options) {
  var toks = model.toks;
  // uses of each declaration
  var uses = new Array(model.decls.length);
  for (var u = 0; u < uses.length; u += 1) uses[u] = 0;
  for (var r in model.refs) {
    var id = model.refs[r];
    if (model.roles[r] !== 'decl') uses[id] += 1;
  }
  model.uses = uses;

  // imports: unused, twice
  var seen = Object.create(null);
  model.imports.forEach(function (imp) {
    var unused = [];
    imp.names.forEach(function (nm) {
      var d = model.decls[nm.decl];
      if (seen[nm.local] !== undefined) {
        model.diagnostics.push({ from: d.from, to: d.to, severity: 'error', message: "'" + nm.local + "' is imported twice." });
      }
      seen[nm.local] = nm.decl;
      if (!uses[nm.decl] && !model.exports[nm.local]) unused.push(nm);
    });
    if (options.unusedImports === false) return;
    if (imp.names.length && unused.length === imp.names.length) {
      model.diagnostics.push({ from: imp.s, to: imp.e, severity: 'warning', message: imp.names.length === 1 ? "'" + imp.names[0].local + "' is imported and never used." : 'Nothing imported here is used.', tags: ['unnecessary'], code: 'unused-import' });
    } else {
      unused.forEach(function (nm) {
        var d = model.decls[nm.decl];
        model.diagnostics.push({ from: d.from, to: d.to, severity: 'warning', message: "'" + nm.local + "' is imported and never used.", tags: ['unnecessary'], code: 'unused-import' });
      });
    }
  });

  // locals declared and never read: a hint, never inside a declaration file
  if (options.unusedLocals !== false && !/\.d\.ts$/.test(model.path)) {
    model.decls.forEach(function (d) {
      if (d.tok < 0 || uses[d.id]) return;
      if (d.kind !== 'variable' && d.kind !== 'constant') return;
      if (d.scope === 0 || d.exported || d.name.charAt(0) === '_') return;
      var sc = model.scopes[d.scope];
      if (!sc || sc.kind === 'module') return;
      model.diagnostics.push({ from: d.from, to: d.to, severity: 'hint', message: "'" + d.name + "' is declared and never read.", tags: ['unnecessary'] });
    });
  }

  // folding: every bracket pair that spans lines, the imports, comments and template literals
  var text = model.text;
  for (var i = 0; i < toks.length; i += 1) {
    var t = toks[i];
    if (t.k === 'punct' && (t.v === '{' || t.v === '[' || t.v === '(') && model.match[i] > i) {
      var close = toks[model.match[i]];
      if (text.slice(t.e, close.s).indexOf('\n') >= 0) model.folding.push([t.e, close.s, 'block']);
    }
    if (t.k === 'tpl' && t.v.charAt(0) === '`' && text.slice(t.s, t.e).indexOf('\n') >= 0) {
      // a whole multi-line template literal with nothing inside: fold it
      var nl = text.indexOf('\n', t.s);
      model.folding.push([nl, t.e - 1, 'block']);
    }
  }
  model.comments.forEach(function (c) {
    var nl = text.indexOf('\n', c.s);
    if (nl > 0 && nl < c.e) model.folding.push([nl, c.e - 2, 'comment']);
  });
  if (model.imports.length > 1) {
    var first = model.imports[0];
    var last = model.imports[model.imports.length - 1];
    var firstEnd = text.indexOf('\n', first.s);
    if (firstEnd > 0 && firstEnd < last.e) model.folding.push([first.s + text.slice(first.s, firstEnd).length, last.e, 'imports']);
  }
  model.symbols = outlineTs(model);
}

/* ------------------------------------------------------------------------ */
/* The project: what kind of Angular this folder is                          */
/* ------------------------------------------------------------------------ */

/**
 * Everything worth knowing about the project a file is in, from the files
 * around it: angular.json, nx.json, project.json, package.json, tsconfig.json.
 * `look(path)` gives a file's text, null when it is not there, undefined when
 * it has not been read yet (and is then added to `needs`).
 */
function detectProject(dir, stopAt, look, needs) {
  var info = {
    angular: false, kind: null, root: null, workspaceRoot: null, version: '', major: 0, standaloneDefault: false,
    projects: [], prefix: 'app', style: 'css', testRunner: null, builder: null, ssr: false, zoneless: false,
    packageManager: null, tsconfig: null, tsconfigPath: null, deps: {}, devDeps: {}, nx: false, library: false,
    libraries: {}, inlineStyle: false, inlineTemplate: false, skipTests: false, typeSeparator: '.', fileSuffixes: true,
  };
  var dirs = [];
  for (var at = dir; at; at = dirname(at)) {
    dirs.push(at);
    if (at === stopAt || at === '/' || dirs.length >= 10) break;
  }
  var pkgPath = null;
  var angularJsonPath = null;
  dirs.forEach(function (d) {
    ['package.json', 'angular.json', 'tsconfig.json', 'nx.json', 'project.json', 'ng-package.json'].forEach(function (name) {
      var p = d + '/' + name;
      var text = look(p);
      if (text === undefined) { needs.push(p); return; }
      if (text === null) return;
      if (name === 'package.json' && !pkgPath) {
        var pkg = parseJsonc(text) || {};
        var deps = pkg.dependencies || {};
        var dev = pkg.devDependencies || {};
        var peer = pkg.peerDependencies || {};
        if (deps['@angular/core'] || dev['@angular/core'] || peer['@angular/core']) {
          pkgPath = p;
          info.deps = deps;
          info.devDeps = dev;
          info.peerDeps = peer;
          info.pkg = pkg;
          info.version = String(deps['@angular/core'] || dev['@angular/core'] || peer['@angular/core'] || '').replace(/^[^\d]*/, '');
          if (pkg.packageManager) info.packageManager = String(pkg.packageManager).split('@')[0];
          if (!deps['@angular/core'] && peer['@angular/core']) info.library = true;
        } else if (!info.anyPackage) info.anyPackage = p;
      }
      if (name === 'angular.json' && !angularJsonPath) {
        angularJsonPath = p;
        info.angularJson = parseJsonc(text);
      }
      if (name === 'tsconfig.json' && !info.tsconfigPath) {
        info.tsconfigPath = p;
        info.tsconfig = parseJsonc(text);
      }
      if (name === 'nx.json' && !info.nx) { info.nx = true; info.workspaceRoot = info.workspaceRoot || d; }
      if (name === 'project.json' && !info.projectJson) info.projectJson = { path: p, json: parseJsonc(text) };
      if (name === 'ng-package.json') info.library = true;
    });
  });
  // tsconfig "extends": one level, for paths that live in a base file
  if (info.tsconfig && typeof info.tsconfig.extends === 'string' && /^\./.test(info.tsconfig.extends)) {
    var ext = join(dirname(info.tsconfigPath), info.tsconfig.extends.replace(/(\.json)?$/, '.json'));
    var et = look(ext);
    if (et === undefined) needs.push(ext);
    else if (et) {
      var base = parseJsonc(et) || {};
      var co = Object.assign({}, base.compilerOptions || {}, (info.tsconfig.compilerOptions || {}));
      if (!(info.tsconfig.compilerOptions || {}).paths && base.compilerOptions && base.compilerOptions.paths) {
        co.paths = base.compilerOptions.paths;
        co.baseUrl = co.baseUrl || base.compilerOptions.baseUrl;
        info.pathsFrom = dirname(ext);
      }
      info.tsconfig = Object.assign({}, info.tsconfig, { compilerOptions: co });
    }
  }
  info.angular = Boolean(pkgPath || angularJsonPath || info.nx && info.projectJson);
  if (!info.angular) return info;
  info.root = dirname(angularJsonPath || pkgPath || (info.projectJson && info.projectJson.path));
  info.workspaceRoot = info.workspaceRoot || info.root;
  info.major = parseInt(info.version, 10) || 0;
  info.kind = info.nx ? 'nx' : angularJsonPath ? 'cli' : 'app';
  readWorkspace(info, info.angularJson, info.projectJson && info.projectJson.json, dir);
  info.standaloneDefault = info.major >= 19 || info.major === 0;
  info.zoneless = Boolean(info.angular && !info.deps['zone.js'] && !info.devDeps['zone.js'] && info.major >= 18);
  info.libraries = librariesOf(info.deps, info.devDeps);
  if (info.libraries.jest) info.testRunner = info.testRunner || 'jest';
  if (info.libraries.vitest) info.testRunner = info.testRunner || 'vitest';
  if (info.libraries.karma) info.testRunner = info.testRunner || 'karma';
  // Angular 20's style guide drops the .component / .service suffixes
  info.fileSuffixes = info.major === 0 || info.major < 20 || info.typeSeparator === '.' && info.schematicsType === true;
  return info;
}

/** What angular.json (or an Nx project.json) says: the projects, their prefixes, builders, styles. */
function readWorkspace(info, ws, projectJson, dir) {
  var projects = [];
  if (ws && ws.projects && typeof ws.projects === 'object') {
    Object.keys(ws.projects).forEach(function (name) {
      var p = ws.projects[name] || {};
      projects.push(projectOf(name, p, p.architect || p.targets || {}));
    });
    if (ws.cli && ws.cli.packageManager) info.packageManager = info.packageManager || ws.cli.packageManager;
  }
  if (projectJson) projects.push(projectOf(projectJson.name || basename(info.root), projectJson, projectJson.targets || {}));
  info.projects = projects;
  // the project this file is in: the longest root that contains it
  var rel = info.root && dir.indexOf(info.root) === 0 ? dir.slice(info.root.length + 1) : '';
  var mine = null;
  projects.forEach(function (p) {
    var r = p.sourceRoot || p.root || '';
    if (!r || rel === r || rel.indexOf(r + '/') === 0) if (!mine || (r.length > (mine.sourceRoot || mine.root || '').length)) mine = p;
  });
  mine = mine || projects.filter(function (p) { return p.type === 'application'; })[0] || projects[0] || null;
  info.project = mine;
  if (mine) {
    info.prefix = mine.prefix || info.prefix;
    info.style = mine.style || info.style;
    info.builder = mine.builder;
    info.ssr = mine.ssr;
    info.testRunner = mine.testRunner;
    info.inlineStyle = mine.inlineStyle;
    info.inlineTemplate = mine.inlineTemplate;
    info.skipTests = mine.skipTests;
    if (mine.standalone === false) info.standaloneSchematic = false;
    if (mine.typeSeparator) info.typeSeparator = mine.typeSeparator;
    if (mine.schematicsType !== undefined) info.schematicsType = mine.schematicsType;
    info.library = info.library || mine.type === 'library';
  }
}

function projectOf(name, p, targets) {
  var schem = p.schematics || {};
  var comp = schem['@schematics/angular:component'] || {};
  var style = comp.style || comp.styleext || null;
  var build = targets.build || {};
  var opts = build.options || {};
  var builder = String(build.builder || build.executor || '');
  if (!style && Array.isArray(opts.styles)) {
    var first = opts.styles.map(function (x) { return typeof x === 'string' ? x : x && x.input; }).filter(Boolean)[0] || '';
    style = /\.scss$/.test(first) ? 'scss' : /\.sass$/.test(first) ? 'sass' : /\.less$/.test(first) ? 'less' : 'css';
  }
  if (opts.inlineStyleLanguage) style = style || opts.inlineStyleLanguage;
  var testBuilder = String((targets.test || {}).builder || (targets.test || {}).executor || '');
  var testRunner = /karma/.test(testBuilder) ? 'karma' : /jest/.test(testBuilder) ? 'jest' : /vitest|unit-test/.test(testBuilder) ? 'vitest' : /web-test-runner/.test(testBuilder) ? 'web-test-runner' : null;
  if (/unit-test/.test(testBuilder) && (targets.test.options || {}).runner) testRunner = targets.test.options.runner;
  var configurations = {};
  Object.keys(targets).forEach(function (t) { configurations[t] = Object.keys((targets[t] || {}).configurations || {}); });
  return {
    name: name,
    type: p.projectType || (p.prefix ? 'application' : 'application'),
    root: p.root || '',
    sourceRoot: p.sourceRoot || (p.root ? p.root + '/src' : 'src'),
    prefix: p.prefix || 'app',
    style: style || 'css',
    builder: /application/.test(builder) ? 'esbuild' : /browser-esbuild/.test(builder) ? 'esbuild' : /:browser$|webpack/.test(builder) ? 'webpack' : /vite/.test(builder) ? 'vite' : /ng-packagr/.test(builder) ? 'ng-packagr' : builder.split(':').pop() || null,
    builderName: builder,
    ssr: Boolean(opts.ssr || opts.server || targets.server || targets['serve-ssr'] || targets.prerender),
    testRunner: testRunner,
    targets: Object.keys(targets),
    configurations: configurations,
    defaultConfiguration: Object.keys(targets).reduce(function (acc, t) { acc[t] = (targets[t] || {}).defaultConfiguration || ''; return acc; }, {}),
    inlineStyle: Boolean(comp.inlineStyle),
    inlineTemplate: Boolean(comp.inlineTemplate),
    skipTests: Boolean(comp.skipTests),
    standalone: comp.standalone,
    typeSeparator: (schem['@schematics/angular:component'] && null) || (schem['@schematics/angular:service'] || {}).typeSeparator || null,
    schematicsType: comp.type !== undefined ? Boolean(comp.type) : undefined,
    changeDetection: comp.changeDetection || null,
  };
}

/** The libraries that change how an Angular project is worked in. */
function librariesOf(deps, dev) {
  var all = Object.assign({}, dev || {}, deps || {});
  var has = function (name) { return all[name] ? String(all[name]) : ''; };
  return {
    material: has('@angular/material'), cdk: has('@angular/cdk'), ngrx: has('@ngrx/store'), signals: has('@ngrx/signals'),
    router: has('@angular/router'), forms: has('@angular/forms'), ssr: has('@angular/ssr') || has('@nguniversal/express-engine'),
    tailwind: has('tailwindcss'), primeng: has('primeng'), ionic: has('@ionic/angular'), transloco: has('@jsverse/transloco') || has('@ngneat/transloco'),
    ngxTranslate: has('@ngx-translate/core'), jest: has('jest'), vitest: has('vitest'), karma: has('karma'), cypress: has('cypress'),
    playwright: has('@playwright/test'), eslint: has('@angular-eslint/eslint-plugin') || has('angular-eslint'), prettier: has('prettier'),
    storybook: has('@storybook/angular'), rxjs: has('rxjs'), typescript: has('typescript'), zone: has('zone.js'), nx: has('nx'),
    analog: has('@analogjs/platform'), spartan: has('@spartan-ng/brain'),
  };
}

/** Where an import specifier points: absolute candidate paths, in the order TypeScript would try them. */
function resolveModule(spec, fromPath, project) {
  var out = [];
  var addBase = function (base) {
    if (/\.(ts|tsx|mts|cts|d\.ts)$/.test(base)) out.push(base);
    else if (/\.(js|mjs|cjs)$/.test(base)) out.push(base.replace(/\.(m|c)?js$/, '.$1ts'), base);
    else if (/\.(json|html|css|scss)$/.test(base)) out.push(base);
    else out.push(base + '.ts', base + '.tsx', base + '.d.ts', base + '/index.ts', base + '/index.d.ts');
  };
  if (!spec) return out;
  if (spec.charAt(0) === '.' || spec.charAt(0) === '/') {
    addBase(join(dirname(fromPath), spec));
    return out;
  }
  var co = project && project.tsconfig && project.tsconfig.compilerOptions || {};
  var tsDir = project && (project.pathsFrom || (project.tsconfigPath && dirname(project.tsconfigPath)));
  if (co.paths && tsDir) {
    var baseUrl = join(tsDir, co.baseUrl || '.');
    Object.keys(co.paths).forEach(function (pattern) {
      var targets = co.paths[pattern] || [];
      var star = pattern.indexOf('*');
      var rest = null;
      if (star < 0 && pattern === spec) rest = '';
      else if (star >= 0 && spec.indexOf(pattern.slice(0, star)) === 0 && spec.slice(spec.length - (pattern.length - star - 1)) === pattern.slice(star + 1)) {
        rest = spec.slice(star, spec.length - (pattern.length - star - 1));
      }
      if (rest === null) return;
      targets.forEach(function (t) { addBase(join(baseUrl, String(t).replace('*', rest))); });
    });
  }
  if (co.baseUrl && tsDir) addBase(join(join(tsDir, co.baseUrl), spec));
  // a package: its type declarations
  var root = project && (project.root || project.workspaceRoot);
  if (root) {
    var parts = spec.split('/');
    var pkg = spec.charAt(0) === '@' ? parts.slice(0, 2).join('/') : parts[0];
    var sub = parts.slice(spec.charAt(0) === '@' ? 2 : 1).join('/');
    var base = root + '/node_modules/' + pkg + (sub ? '/' + sub : '');
    out.push(base + '/index.d.ts', base + '.d.ts', base + '/' + basename(pkg) + '.d.ts');
    if (!sub) out.push(root + '/node_modules/' + pkg + '/types/' + basename(pkg) + '.d.ts');
  }
  return out;
}

/** The first candidate that is there; `missing` when none is; undefined (and needs) while one is not known. */
function firstExisting(candidates, look, needs) {
  for (var i = 0; i < candidates.length; i += 1) {
    var text = look(candidates[i]);
    if (text === undefined) {
      needs.push(candidates[i]);
      return undefined;
    }
    if (text !== null) return { path: candidates[i], text: text };
  }
  return null;
}

/* ------------------------------------------------------------------------ */
/* Templates: HTML with Angular's bindings and control flow                  */
/* ------------------------------------------------------------------------ */

var VOID_ELEMENTS = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
/** Elements HTML lets you leave open: the next sibling, or the parent's end, closes them. */
var OPTIONAL_CLOSE = new Set('li dt dd p rb rt rtc rp optgroup option thead tbody tfoot tr td th colgroup caption'.split(' '));
var HTML_ELEMENTS = new Set((
  'a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup ' +
  'data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head ' +
  'header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol ' +
  'optgroup option output p param picture pre progress q rp rt ruby s samp script search section select slot small source span ' +
  'strong style sub summary sup table tbody td template textarea tfoot th thead time title tr track u ul var video wbr svg path ' +
  'g circle rect line polyline polygon ellipse text tspan defs use symbol clipPath mask linearGradient radialGradient stop ' +
  'filter foreignObject image pattern marker math'
).split(' '));
var NG_ELEMENTS = new Set(['ng-container', 'ng-template', 'ng-content']);
/** Properties every element has, so binding to one on a component is not a mistake. */
var DOM_PROPERTIES = new Set((
  'id class className style title hidden lang dir tabIndex tabindex innerHTML innerText textContent outerHTML draggable ' +
  'contentEditable spellcheck accessKey translate inert slot role attr disabled value checked href src alt name type ' +
  'placeholder readonly readOnly required selected multiple min max step pattern width height colSpan rowSpan for htmlFor ' +
  'target rel download autofocus autocomplete form action method'
).split(' '));
var BLOCKS = {
  if: { params: true, body: true }, else: { params: false, body: true, after: ['if', 'else if'] },
  for: { params: true, body: true }, empty: { params: false, body: true, after: ['for'] },
  switch: { params: true, body: true }, case: { params: true, body: true, inside: 'switch' }, default: { params: false, body: true, inside: 'switch' },
  defer: { params: 'optional', body: true }, placeholder: { params: 'optional', body: true, after: ['defer', 'loading', 'error', 'placeholder'] },
  loading: { params: 'optional', body: true, after: ['defer', 'placeholder', 'error', 'loading'] }, error: { params: false, body: true, after: ['defer', 'placeholder', 'loading'] },
  let: { params: false, body: false },
};
var FOR_IMPLICIT = ['$index', '$first', '$last', '$even', '$odd', '$count'];
var NGFOR_IMPLICIT = ['index', 'first', 'last', 'even', 'odd', 'count'];

/** What @angular/common, forms and router give a standalone component that imports them. */
var LIBRARY_PROVIDES = {
  CommonModule: { pipes: 'async date json uppercase lowercase titlecase currency percent number slice keyvalue i18nPlural i18nSelect', attrs: 'ngIf ngFor ngForOf ngSwitch ngSwitchCase ngSwitchDefault ngClass ngStyle ngTemplateOutlet ngComponentOutlet ngPlural ngPluralCase' },
  AsyncPipe: { pipes: 'async' }, DatePipe: { pipes: 'date' }, JsonPipe: { pipes: 'json' }, UpperCasePipe: { pipes: 'uppercase' },
  LowerCasePipe: { pipes: 'lowercase' }, TitleCasePipe: { pipes: 'titlecase' }, CurrencyPipe: { pipes: 'currency' },
  PercentPipe: { pipes: 'percent' }, DecimalPipe: { pipes: 'number' }, SlicePipe: { pipes: 'slice' }, KeyValuePipe: { pipes: 'keyvalue' },
  I18nPluralPipe: { pipes: 'i18nPlural' }, I18nSelectPipe: { pipes: 'i18nSelect' },
  NgIf: { attrs: 'ngIf' }, NgFor: { attrs: 'ngFor ngForOf' }, NgForOf: { attrs: 'ngFor ngForOf' }, NgClass: { attrs: 'ngClass' },
  NgStyle: { attrs: 'ngStyle' }, NgSwitch: { attrs: 'ngSwitch' }, NgSwitchCase: { attrs: 'ngSwitchCase' }, NgSwitchDefault: { attrs: 'ngSwitchDefault' },
  NgTemplateOutlet: { attrs: 'ngTemplateOutlet' }, NgComponentOutlet: { attrs: 'ngComponentOutlet' }, NgOptimizedImage: { attrs: 'ngSrc' },
  NgPlural: { attrs: 'ngPlural' }, NgPluralCase: { attrs: 'ngPluralCase' },
  RouterOutlet: { elements: 'router-outlet' }, RouterLink: { attrs: 'routerLink' }, RouterLinkActive: { attrs: 'routerLinkActive' },
  RouterModule: { elements: 'router-outlet', attrs: 'routerLink routerLinkActive' },
  FormsModule: { attrs: 'ngModel ngModelGroup ngForm ngModelOptions ngNoForm', forms: true },
  ReactiveFormsModule: { attrs: 'formGroup formControl formControlName formArrayName formGroupName ngNoForm', forms: true },
};
var BUILTIN_PIPES = 'async date json uppercase lowercase titlecase currency percent number slice keyvalue i18nPlural i18nSelect'.split(' ');

/** A selector, parsed enough to match elements: `app-x`, `[appX]`, `button[mat-button]`, `a, b`. */
function parseSelector(selector) {
  return String(selector || '').split(',').map(function (part) {
    part = part.trim();
    var m = /^([a-zA-Z][\w-]*)?/.exec(part);
    var element = m && m[1] ? m[1] : null;
    var attrs = [];
    var classes = [];
    var re = /\[([\w.-]+)(?:[~|^$*]?=["']?[^\]"']*["']?)?\]|\.([\w-]+)/g;
    var a;
    while ((a = re.exec(part))) {
      if (a[1]) attrs.push(a[1]);
      else if (a[2]) classes.push(a[2]);
    }
    var not = /:not\(/.test(part);
    return { element: element, attrs: attrs, classes: classes, not: not };
  }).filter(function (s) { return s.element || s.attrs.length || s.classes.length; });
}
function selectorMatches(parsed, element, attrNames, classNames) {
  for (var i = 0; i < parsed.length; i += 1) {
    var s = parsed[i];
    if (s.element && s.element !== element) continue;
    var ok = true;
    for (var a = 0; a < s.attrs.length && ok; a += 1) if (attrNames.indexOf(s.attrs[a]) < 0) ok = false;
    for (var c = 0; c < s.classes.length && ok; c += 1) if (classNames.indexOf(s.classes[c]) < 0) ok = false;
    if (ok) return true;
  }
  return false;
}

/**
 * Read a template.
 *
 * `text` is the whole document; the template is [from, to) of it (all of an
 * .html file, or the inside of an inline `template:`). `ctx` says what the
 * template binds to: the component's members, and what its `imports` bring —
 * selectors, inputs and outputs of other components, pipes — when they could be
 * resolved. Every offset in the answer is in the whole document.
 */
function parseTemplate(text, from, to, ctx) {
  ctx = ctx || {};
  var tokens = [];
  var diagnostics = [];
  var folding = [];
  var refs = []; // { from, to, name, kind: member|local|element|pipe|input|output|block, target }
  var locals = []; // template-level declarations: { name, from, to, kind, scopeFrom, scopeTo }
  var elements = [];
  var symbols = [];
  var angular = ctx.angular !== false;
  var known = ctx.known || null; // { complete, directives: [{selector parsed, raw, name, inputs, outputs, file, exportAs, kind}], pipes: {name: info}, attrs: {}, elements: {} }
  var component = ctx.component || null; // { members: [{name, kind, from, to, file}], file }
  var i = from;
  var stack = []; // open elements and blocks: { type: 'element'|'block', name, s, e, scope: [...locals], blockKind }
  var scopeLocals = [];
  var lastClosedBlock = null;

  function tok(s, e, type, mods) { if (e > s) tokens.push([s, e, type, mods || '']); }
  function diag(s, e, severity, message, extra) {
    var d = { from: s, to: Math.max(e, s + 1), severity: severity, message: message };
    if (extra) for (var k in extra) d[k] = extra[k];
    diagnostics.push(d);
  }
  function visible() {
    var out = [];
    for (var k = 0; k < stack.length; k += 1) if (stack[k].locals) out = out.concat(stack[k].locals);
    return out.concat(scopeLocals);
  }
  function pushLocal(list, name, s, e, kind) {
    var l = { name: name, from: s, to: e, kind: kind };
    list.push(l);
    locals.push(l);
    tok(s, e, 'variable', 'declaration reference');
    return l;
  }

  /** An expression inside the template: colour it, resolve its names, report what is unknown. */
  function expr(s, e, opts) {
    opts = opts || {};
    if (e <= s) return;
    var lx = lexTs(text, s, e);
    var ts = lx.toks.filter(function (t) { return t.k !== 'comment' && t.k !== 'doc'; });
    var extra = opts.locals || [];
    var vis = extra.concat(visible());
    var afterPipe = false;
    var braces = 0;
    for (var k = 0; k < ts.length; k += 1) {
      var t = ts[k];
      var prev = ts[k - 1];
      var next = ts[k + 1];
      if (t.k === 'punct' && t.v === '{') braces += 1;
      else if (t.k === 'punct' && t.v === '}') braces = Math.max(0, braces - 1);
      if (t.k === 'id' && braces > 0 && next && next.v === ':' && prev && (prev.v === '{' || prev.v === ',')) { tok(t.s, t.e, 'property'); continue; }
      if (t.k === 'str' || t.k === 'tpl') { tok(t.s, t.e, 'string'); continue; }
      if (t.k === 'num') { tok(t.s, t.e, 'number'); continue; }
      if (t.k === 'op' || t.k === 'punct') {
        if (t.v === '|' && !(next && next.v === '|') && !(prev && prev.v === '|')) {
          tok(t.s, t.e, 'operator', 'pipe');
          afterPipe = true;
          continue;
        }
        tok(t.s, t.e, /[(){}[\]]/.test(t.v) ? 'bracket' : t.v === ';' || t.v === ',' || t.v === '.' ? 'punctuation' : 'operator');
        continue;
      }
      if (t.k !== 'id') continue;
      var v = t.v;
      if (afterPipe) {
        afterPipe = false;
        tok(t.s, t.e, 'function', 'pipe');
        var pipe = known && known.pipes[v];
        refs.push({ from: t.s, to: t.e, name: v, kind: 'pipe', target: pipe || null });
        if (angular && known && !pipe && known.complete) {
          diag(t.s, t.e, 'error', BUILTIN_PIPES.indexOf(v) >= 0
            ? "The '" + v + "' pipe is not imported: add " + pipeImportName(v) + ' to this component\'s imports.'
            : "No pipe is called '" + v + "' here.", { code: 'unknown-pipe' });
        }
        continue;
      }
      if (prev && (prev.v === '.' || prev.v === '?.' || prev.v === '!.')) {
        tok(t.s, t.e, next && next.v === '(' ? 'method' : 'property');
        continue;
      }
      if (next && next.v === ':' && opts.objectKeys) { tok(t.s, t.e, 'property'); continue; }
      if (v === 'true' || v === 'false' || v === 'null' || v === 'undefined') { tok(t.s, t.e, 'boolean'); continue; }
      if (v === 'this' || v === 'typeof' || v === 'void' || v === 'in' || v === 'instanceof') { tok(t.s, t.e, 'keyword'); continue; }
      if (opts.keywords && opts.keywords.indexOf(v) >= 0) { tok(t.s, t.e, 'keyword', 'block'); continue; }
      if (v === '$event' && opts.event) { tok(t.s, t.e, 'variable', 'defaultLibrary'); continue; }
      if (v === '$any') { tok(t.s, t.e, 'function', 'defaultLibrary'); continue; }
      var local = null;
      for (var q = vis.length - 1; q >= 0; q -= 1) if (vis[q].name === v) { local = vis[q]; break; }
      if (local) {
        tok(t.s, t.e, local.kind === 'implicit' ? 'variable' : 'variable', local.kind === 'implicit' ? 'defaultLibrary' : 'reference');
        refs.push({ from: t.s, to: t.e, name: v, kind: 'local', target: local });
        continue;
      }
      var member = component && component.members[v];
      if (member) {
        var mt = member.kind === 'method' ? 'method' : member.signal && next && next.v === '(' ? 'method' : 'property';
        var mods = [];
        if (member.signal) mods.push('signal');
        if (member.input) mods.push('input');
        if (member.output) mods.push('output');
        tok(t.s, t.e, mt, mods.join(' '));
        refs.push({ from: t.s, to: t.e, name: v, kind: 'member', target: member });
        if (angular && member.visibility === 'private' && ctx.checkMembers !== false) {
          diag(t.s, t.e, 'warning', "'" + v + "' is private: a template should only read what is public or protected (strict templates refuse it).", { code: 'private-member' });
        }
        continue;
      }
      // a global the template may read? none, in Angular: only the component and its locals
      tok(t.s, t.e, next && next.v === '(' ? 'method' : 'property');
      refs.push({ from: t.s, to: t.e, name: v, kind: 'member', target: null });
      if (angular && component && component.complete && ctx.checkMembers !== false && !opts.lenient) {
        diag(t.s, t.e, 'warning', "'" + v + "' is not a member of " + (component.name || 'the component') + '.', { code: 'unknown-member' });
      }
    }
  }

  /** *ngFor="let item of items; let i = index; trackBy: byId" and *ngIf="x; else other" */
  function microsyntax(s, e, directive, list) {
    var lx = lexTs(text, s, e).toks;
    var k = 0;
    while (k < lx.length) {
      var t = lx[k];
      if (t.k === 'id' && t.v === 'let' && lx[k + 1] && lx[k + 1].k === 'id') {
        tok(t.s, t.e, 'keyword');
        var name = lx[k + 1];
        pushLocal(list, name.v, name.s, name.e, 'local');
        k += 2;
        if (lx[k] && lx[k].v === '=') {
          tok(lx[k].s, lx[k].e, 'operator');
          if (lx[k + 1]) tok(lx[k + 1].s, lx[k + 1].e, 'variable', 'defaultLibrary');
          k += 2;
        }
        continue;
      }
      if (t.k === 'id' && t.v === 'as' && lx[k + 1] && lx[k + 1].k === 'id') {
        tok(t.s, t.e, 'keyword');
        pushLocal(list, lx[k + 1].v, lx[k + 1].s, lx[k + 1].e, 'local');
        k += 2;
        continue;
      }
      var keyed = t.k === 'id' && k > 0 && lx[k + 1] && lx[k + 1].v === ':' && lx[k - 1] && (lx[k - 1].v === ';' || lx[k - 1].v === ',');
      if (t.k === 'id' && (/^(of|trackBy|else|then|track)$/.test(t.v) || keyed) && (k > 0)) {
        tok(t.s, t.e, 'keyword');
        if (lx[k + 1] && lx[k + 1].v === ':') { tok(lx[k + 1].s, lx[k + 1].e, 'punctuation'); k += 1; }
        // what follows, up to ; or the next keyword, is an expression
        var es = lx[k + 1] ? lx[k + 1].s : e;
        var j = k + 1;
        while (j < lx.length && lx[j].v !== ';' && !(lx[j].k === 'id' && /^(let|as|else|then|trackBy)$/.test(lx[j].v) && j > k + 1)) j += 1;
        var ee = j < lx.length ? lx[j].s : e;
        expr(es, ee, { locals: list.slice(), lenient: t.v === 'else' || t.v === 'then' ? false : false });
        k = j;
        continue;
      }
      if (t.v === ';' || t.v === ',') { tok(t.s, t.e, 'punctuation'); k += 1; continue; }
      // the directive's own expression
      var j2 = k;
      while (j2 < lx.length && lx[j2].v !== ';' && !(lx[j2].k === 'id' && /^(let|as|else|then|trackBy|of)$/.test(lx[j2].v) && j2 > k)) j2 += 1;
      expr(t.s, j2 < lx.length ? lx[j2].s : e, { locals: list.slice() });
      k = j2;
    }
  }

  function closeElementsUntil(name, at) {
    // the nearest open element of this name; everything opened after it was left open
    for (var k = stack.length - 1; k >= 0; k -= 1) {
      var en = stack[k];
      if (en.type === 'block') return false;
      if (en.name === name) {
        while (stack.length - 1 > k) {
          var lost = stack.pop();
          if (!OPTIONAL_CLOSE.has(lost.name) && angular) diag(lost.s, lost.nameEnd, 'error', '<' + lost.name + '> is never closed.', { code: 'unclosed-element' });
          endElement(lost, at);
        }
        endElement(stack.pop(), at);
        return true;
      }
    }
    return false;
  }
  function endElement(el, at) {
    el.end = at;
    if (text.slice(el.e, at).indexOf('\n') >= 0) folding.push([el.e, at, 'block']);
  }
  function implicitlyClose(name) {
    // <p>a<p>b, <li>a<li>b: a new sibling closes the last one
    var top = stack[stack.length - 1];
    if (!top || top.type !== 'element' || !OPTIONAL_CLOSE.has(top.name)) return;
    var closes = top.name === name || (top.name === 'p' && /^(address|article|aside|blockquote|div|dl|fieldset|footer|form|h[1-6]|header|hr|main|nav|ol|p|pre|section|table|ul)$/.test(name)) ||
      (/^(td|th)$/.test(top.name) && /^(td|th|tr)$/.test(name)) || (top.name === 'tr' && name === 'tr') || (/^(dt|dd)$/.test(top.name) && /^(dt|dd)$/.test(name)) ||
      (top.name === 'option' && /^(option|optgroup)$/.test(name));
    if (closes) endElement(stack.pop(), i);
  }

  /** An opening tag: <name attrs…> or <name …/>. */
  function openTag() {
    var s = i;
    var j = i + 1;
    while (j < to && /[\w:.-]/.test(text[j])) j += 1;
    var name = text.slice(i + 1, j);
    if (!name) return false;
    var lower = /^[A-Z]/.test(name) && !/-/.test(name) ? name : name.toLowerCase();
    implicitlyClose(lower);
    var isComponentLike = /-/.test(name) && !NG_ELEMENTS.has(name);
    tok(i, i + 1, 'bracket');
    tok(i + 1, j, 'tag', isComponentLike ? 'component' : NG_ELEMENTS.has(name) ? 'defaultLibrary' : '');
    var el = { type: 'element', name: lower, s: s, nameEnd: j, e: 0, attrs: [], attrNames: [], classes: [], locals: [], structuralLocals: [] };
    var pending = [];
    i = j;
    var selfClosing = false;
    // attributes
    while (i < to) {
      while (i < to && /\s/.test(text[i])) i += 1;
      if (i >= to) break;
      if (text[i] === '>') { tok(i, i + 1, 'bracket'); i += 1; break; }
      if (text[i] === '/' && text[i + 1] === '>') { tok(i, i + 2, 'bracket'); i += 2; selfClosing = true; break; }
      if (text[i] === '<') { if (angular) diag(s, j, 'error', '<' + name + '> is not finished: a > is missing.'); break; }
      var as = i;
      while (i < to && !/[\s=>]/.test(text[i]) && !(text[i] === '/' && text[i + 1] === '>')) i += 1;
      if (i === as) { i += 1; continue; }
      var an = text.slice(as, i);
      var vs = -1;
      var ve = -1;
      while (i < to && /[ \t]/.test(text[i])) i += 1;
      if (text[i] === '=') {
        tok(i, i + 1, 'operator');
        i += 1;
        while (i < to && /\s/.test(text[i])) i += 1;
        if (text[i] === '"' || text[i] === "'") {
          var q = text[i];
          var close = text.indexOf(q, i + 1);
          if (close < 0 || close >= to) close = to;
          vs = i + 1;
          ve = close;
          i = Math.min(to, close + 1);
        } else {
          vs = i;
          while (i < to && !/[\s>]/.test(text[i])) i += 1;
          ve = i;
        }
      }
      pending.push([an, as, as + an.length, vs, ve]);
    }
    el.e = i;
    // *ngFor="let x of xs" wraps the element in a template: its other bindings already see x
    pending.filter(function (p) { return p[0].charAt(0) === '*'; }).forEach(function (p) { attribute(el, p[0], p[1], p[2], p[3], p[4]); });
    var frame = { type: 'element', name: '(structural)', locals: el.structuralLocals.slice(), transient: true };
    stack.push(frame);
    pending.filter(function (p) { return p[0].charAt(0) !== '*'; }).forEach(function (p) { attribute(el, p[0], p[1], p[2], p[3], p[4]); });
    stack.splice(stack.indexOf(frame), 1);
    el.attrs.sort(function (a, b) { return a.s - b.s; });
    elements.push(el);
    // what the element is: a component of the project, a directive, an HTML element
    checkElement(el);
    if (lower === 'script' || lower === 'style') {
      var endTag = text.toLowerCase().indexOf('</' + lower, i);
      var stop = endTag < 0 || endTag > to ? to : endTag;
      if (lower === 'style' && ctx.styles) ctx.styles(i, stop);
      i = stop;
      return true;
    }
    if (!selfClosing && !VOID_ELEMENTS.has(lower)) {
      el.locals = el.locals.concat(el.structuralLocals);
      stack.push(el);
    } else if (selfClosing && !VOID_ELEMENTS.has(lower) && !isComponentLike && !NG_ELEMENTS.has(lower) && HTML_ELEMENTS.has(lower) && angular && !/^(svg|path|g|circle|rect|line|polyline|polygon|ellipse|use|stop|image)$/.test(lower)) {
      // <div/> is not a thing in HTML; Angular reads it as an open element and then complains
      diag(s, j, 'warning', '<' + name + '/> is not self-closing in HTML: write <' + name + '></' + name + '>.', { code: 'self-closing' });
    }
    return true;
  }

  function attribute(el, an, as, ae, vs, ve) {
    var kind = 'plain';
    var bare = an;
    if (/^\[\(.*\)\]$/.test(an)) { kind = 'twoWay'; bare = an.slice(2, -2); }
    else if (/^\[.*\]$/.test(an)) { kind = 'binding'; bare = an.slice(1, -1); }
    else if (/^\(.*\)$/.test(an)) { kind = 'event'; bare = an.slice(1, -1); }
    else if (/^\*/.test(an)) { kind = 'structural'; bare = an.slice(1); }
    else if (/^#/.test(an)) { kind = 'reference'; bare = an.slice(1); }
    else if (/^bind-/.test(an)) { kind = 'binding'; bare = an.slice(5); }
    else if (/^on-/.test(an)) { kind = 'event'; bare = an.slice(3); }
    else if (/^bindon-/.test(an)) { kind = 'twoWay'; bare = an.slice(7); }
    else if (/^ref-/.test(an)) { kind = 'reference'; bare = an.slice(4); }
    else if (/^let-/.test(an)) { kind = 'let'; bare = an.slice(4); }
    else if (/^@/.test(an)) { kind = 'animation'; bare = an.slice(1); }
    var valueText = vs >= 0 ? text.slice(vs, ve) : '';
    var info = { name: an, bare: bare, kind: kind, s: as, e: ae, vs: vs, ve: ve };
    info.nameFrom = kind === 'plain' ? as : kind === 'twoWay' ? as + 2 : kind === 'let' ? as + 4 : an.indexOf('-') > 0 && /^(bind|on|bindon|ref)-/.test(an) ? as + an.indexOf('-') + 1 : as + 1;
    info.nameTo = info.nameFrom + bare.length;
    el.attrs.push(info);
    var baseName = bare.replace(/^(attr|class|style)\./, '').split('.')[0];
    if (kind === 'plain' || kind === 'binding' || kind === 'twoWay' || kind === 'structural') el.attrNames.push(baseName);
    if (kind === 'event' || kind === 'twoWay') el.attrNames.push(baseName);
    if (kind === 'plain' && an === 'class') valueText.split(/\s+/).filter(Boolean).forEach(function (c) { el.classes.push(c); });
    if (!angular) {
      tok(as, ae, 'attribute');
      if (vs >= 0) tok(vs, ve, 'string');
      return;
    }
    // the name, in the colour of what it does
    var mod = { binding: 'binding', twoWay: 'twoWay', event: 'event', structural: 'structural', reference: 'reference', let: 'reference', animation: 'binding' }[kind] || '';
    if (kind === 'binding' || kind === 'twoWay' || kind === 'event') {
      var open = kind === 'twoWay' ? 2 : an.charAt(0) === '[' || an.charAt(0) === '(' ? 1 : an.indexOf('-') + 1;
      tok(as, as + open, 'bracket', mod);
      tok(as + open, ae - (an.charAt(an.length - 1) === ']' || an.charAt(an.length - 1) === ')' ? open : 0), 'attribute', mod);
      if (an.charAt(an.length - 1) === ']' || an.charAt(an.length - 1) === ')') tok(ae - open, ae, 'bracket', mod);
    } else if (kind === 'structural' || kind === 'reference') {
      tok(as, as + 1, 'operator', mod);
      tok(as + 1, ae, kind === 'reference' ? 'variable' : 'attribute', kind === 'reference' ? 'declaration reference' : mod);
    } else tok(as, ae, 'attribute', mod);
    // the value
    if (kind === 'reference') {
      var early = scopeLocals.filter(function (x) { return x.early && x.from === info.nameFrom; })[0];
      if (early) early.element = el;
      else {
        var refLocal = { name: bare, from: info.nameFrom, to: info.nameTo, kind: 'ref', element: el };
        locals.push(refLocal);
        scopeLocals.push(refLocal); // a template reference is seen everywhere in its template
      }
      if (vs >= 0) tok(vs, ve, 'string');
      return;
    }
    if (kind === 'let') {
      var l = { name: bare, from: as + 4, to: ae, kind: 'local' };
      locals.push(l);
      el.locals.push(l);
      if (vs >= 0) tok(vs, ve, 'variable', 'defaultLibrary');
      return;
    }
    if (vs < 0) return;
    if (kind === 'binding' || kind === 'twoWay' || kind === 'animation') expr(vs, ve, { objectKeys: /^ng(Class|Style)$/.test(bare) });
    else if (kind === 'event') expr(vs, ve, { event: true, lenient: false });
    else if (kind === 'structural') {
      var list = [];
      microsyntax(vs, ve, bare, list);
      if (bare === 'ngFor') {
        NGFOR_IMPLICIT.forEach(function (n) { list.push({ name: n, from: -1, to: -1, kind: 'implicit' }); });
      }
      el.structuralLocals = list;
    } else {
      // plain attributes: interpolation inside, otherwise text
      interpolationIn(vs, ve, 'string');
    }
  }

  /** {{ … }} in text or in an attribute value. */
  function interpolationIn(s, e, fill) {
    var k = s;
    while (k < e) {
      var open = text.indexOf('{{', k);
      if (open < 0 || open >= e) { if (fill) tok(k, e, fill); break; }
      if (fill && open > k) tok(k, open, fill);
      var close = text.indexOf('}}', open + 2);
      if (close < 0 || close > e) {
        if (angular) diag(open, open + 2, 'error', 'This {{ is never closed: }} is missing.', { code: 'unclosed-interpolation' });
        tok(open, open + 2, 'bracket', 'interpolation');
        expr(open + 2, e, {});
        break;
      }
      tok(open, open + 2, 'bracket', 'interpolation');
      expr(open + 2, close, {});
      tok(close, close + 2, 'bracket', 'interpolation');
      k = close + 2;
    }
  }

  function checkElement(el) {
    if (!angular) return;
    var name = el.name;
    var matched = [];
    if (known) {
      known.directives.forEach(function (d) {
        if (d.parsed && selectorMatches(d.parsed, name, el.attrNames, el.classes)) matched.push(d);
      });
    }
    el.matched = matched;
    var comp = matched.filter(function (d) { return d.kind === 'component'; })[0] || null;
    el.component = comp;
    var nameRef = { from: el.s + 1, to: el.nameEnd, name: name, kind: 'element', target: comp };
    refs.push(nameRef);
    // an element nobody declares
    if (/-/.test(name) && !NG_ELEMENTS.has(name) && !comp && known && known.complete && !(known.elements && known.elements[name])) {
      diag(el.s + 1, el.nameEnd, 'error', "'" + name + "' is not a known element: " + (ctx.standalone ? 'import its component into this one.' : 'declare or import its component in the module.'), { code: 'unknown-element' });
    }
    // bindings on a component of the project: its inputs and outputs
    el.attrs.forEach(function (a) {
      var target = null;
      if (a.kind === 'binding' || a.kind === 'twoWay' || a.kind === 'plain' || a.kind === 'structural') {
        for (var m = 0; m < matched.length && !target; m += 1) target = findBinding(matched[m].inputs, a.bare);
        if (target) refs.push({ from: a.nameFrom, to: a.nameTo, name: a.bare, kind: 'input', target: target });
      }
      if ((a.kind === 'event' || a.kind === 'twoWay') && !target) {
        var outName = a.kind === 'twoWay' ? a.bare + 'Change' : a.bare;
        for (var o = 0; o < matched.length && !target; o += 1) target = findBinding(matched[o].outputs, outName);
        if (target) refs.push({ from: a.nameFrom, to: a.nameTo, name: a.bare, kind: 'output', target: target });
      }
      if (target) {
        // repaint the attribute name: it is an input or an output
        tok(a.nameFrom, a.nameTo, 'attribute', (a.kind === 'event' ? 'event output' : a.kind === 'twoWay' ? 'twoWay input' : 'binding input'));
      }
      if (!target && comp && comp.local && known && known.complete && (a.kind === 'binding' || a.kind === 'twoWay') && !/^(attr|class|style)\./.test(a.bare) && !DOM_PROPERTIES.has(a.bare) && !known.attrs[a.bare]) {
        diag(a.nameFrom, a.nameTo, 'error', "Can't bind to '" + a.bare + "': it is not an input of " + comp.name + '.', { code: 'unknown-input' });
      }
      if (a.kind === 'structural' && known && known.complete && !known.attrs[a.bare] && !matched.some(function (d) { return d.parsed.some(function (p) { return p.attrs.indexOf(a.bare) >= 0; }); })) {
        diag(a.s, a.e, 'warning', '*' + a.bare + ' does nothing here: ' + (/^ng(If|For|Switch)/.test(a.bare) ? 'import ' + structuralImport(a.bare) + ' — or use @' + a.bare.replace(/^ng/, '').toLowerCase().replace('forof', 'for') + ' instead.' : 'no imported directive has that name.'), { code: 'unknown-structural' });
      }
    });
    // inputs a component requires and this element leaves out
    if (comp && comp.local) {
      comp.inputs.forEach(function (inp) {
        if (!inp.required) return;
        var given = el.attrs.some(function (a) { return (a.bare === inp.alias) && a.kind !== 'event' && a.kind !== 'reference'; });
        if (!given) diag(el.s + 1, el.nameEnd, 'error', comp.name + " needs the input '" + inp.alias + "'.", { code: 'missing-required-input' });
      });
    }
  }
  function findBinding(list, name) {
    if (!list) return null;
    for (var k = 0; k < list.length; k += 1) if (list[k].alias === name || list[k].name === name && !list[k].alias) return list[k];
    return null;
  }

  /** @if (…) {, @for (…) {, } @else {, @let x = …; */
  function block() {
    var s = i;
    var j = i + 1;
    while (j < to && /[a-zA-Z]/.test(text[j])) j += 1;
    var word = text.slice(i + 1, j);
    if (!BLOCKS[word]) {
      if (angular && /[a-zA-Z]/.test(word.charAt(0) || '') && ctx.blocks !== false) {
        diag(s, j, 'error', "'@" + word + "' is not a block. To show an @ in text, write &#64; or {{ '@' }}.", { code: 'unknown-block' });
      }
      i = j;
      return;
    }
    var spec = BLOCKS[word];
    var name = word;
    // @else if
    var k = j;
    while (k < to && /[ \t]/.test(text[k])) k += 1;
    if (word === 'else' && text.slice(k, k + 2) === 'if' && !/\w/.test(text[k + 2] || '')) {
      name = 'else if';
      j = k + 2;
      spec = { params: true, body: true, after: ['if', 'else if'] };
    }
    tok(s, j, 'keyword', 'block');
    i = j;
    if (word === 'let') {
      // @let name = expression;
      while (i < to && /\s/.test(text[i])) i += 1;
      var ns = i;
      while (i < to && isIdPart(text[i])) i += 1;
      var semi = text.indexOf(';', i);
      if (semi < 0 || semi > to) { diag(s, j, 'error', '@let needs a ; at the end.'); semi = to; }
      if (i > ns) {
        var l = { name: text.slice(ns, i), from: ns, to: i, kind: 'local' };
        locals.push(l);
        (stack.length ? (stack[stack.length - 1].locals = stack[stack.length - 1].locals || []) : scopeLocals).push(l);
        tok(ns, i, 'variable', 'declaration reference');
      }
      var eq = text.indexOf('=', i);
      if (eq >= 0 && eq < semi) { tok(eq, eq + 1, 'operator'); expr(eq + 1, semi, {}); }
      tok(semi, semi + 1, 'punctuation');
      i = semi + 1;
      return;
    }
    // where it may be
    if (spec.after && (!lastClosedBlock || spec.after.indexOf(lastClosedBlock.name) < 0 || lastClosedBlock.end !== lastBlockGap(s))) {
      if (angular) diag(s, j, 'error', '@' + name + ' has to follow ' + spec.after.map(function (a) { return '@' + a; }).join(' or ') + '.', { code: 'misplaced-block' });
    }
    if (spec.inside) {
      var parent = null;
      for (var p = stack.length - 1; p >= 0; p -= 1) if (stack[p].type === 'block') { parent = stack[p]; break; } else break;
      if (!parent || parent.name !== spec.inside) if (angular) diag(s, j, 'error', '@' + name + ' belongs directly inside @' + spec.inside + '.', { code: 'misplaced-block' });
    }
    var blk = { type: 'block', name: name, s: s, e: 0, locals: [], forOf: null };
    while (i < to && /\s/.test(text[i])) i += 1;
    if (text[i] === '(') {
      var depth = 0;
      var ps = i;
      for (; i < to; i += 1) {
        if (text[i] === '(') depth += 1;
        else if (text[i] === ')') { depth -= 1; if (depth === 0) break; }
        else if (text[i] === '"' || text[i] === "'") { var qq = text.indexOf(text[i], i + 1); if (qq > 0) i = qq; }
      }
      var pe = i;
      tok(ps, ps + 1, 'bracket');
      if (pe < to) tok(pe, pe + 1, 'bracket');
      blockParams(blk, ps + 1, Math.min(pe, to));
      i = Math.min(to, pe + 1);
    } else if (spec.params === true) {
      if (angular) diag(s, j, 'error', '@' + name + ' needs its condition in brackets: @' + name + ' (…) {', { code: 'block-params' });
    }
    while (i < to && /\s/.test(text[i])) i += 1;
    if (text[i] !== '{') {
      if (angular) diag(s, j, 'error', '@' + name + ' needs a { after it.', { code: 'block-body' });
      return;
    }
    tok(i, i + 1, 'bracket', 'block');
    blk.e = i + 1;
    i += 1;
    stack.push(blk);
  }
  function lastBlockGap(s) {
    // the end of the last closed block, if only white space lies between it and s
    if (!lastClosedBlock) return -1;
    var between = text.slice(lastClosedBlock.end, s);
    return /^\s*$/.test(between) ? lastClosedBlock.end : -2;
  }
  function blockParams(blk, s, e) {
    var name = blk.name;
    if (name === 'for') {
      // item of items; track item.id; let i = $index, e = $even
      var src = text.slice(s, e);
      var m = /^\s*([A-Za-z_$][\w$]*)\s+of\s+/.exec(src);
      var parts = splitTop(src, ';');
      var offset = s;
      var hasTrack = false;
      var forLocals = FOR_IMPLICIT.map(function (n) { return { name: n, from: -1, to: -1, kind: 'implicit' }; });
      parts.forEach(function (part, index) {
        var ps = offset;
        offset += part.length + 1;
        var trimmed = part.trim();
        var lead = ps + part.indexOf(trimmed);
        if (index === 0) {
          if (!m) { diag(s, e, 'error', '@for reads "item of items".', { code: 'for-syntax' }); expr(lead, lead + trimmed.length, {}); return; }
          var itemFrom = s + src.indexOf(m[1]);
          var item = { name: m[1], from: itemFrom, to: itemFrom + m[1].length, kind: 'local' };
          locals.push(item);
          forLocals.push(item);
          tok(item.from, item.to, 'variable', 'declaration reference');
          var ofAt = s + m[0].lastIndexOf('of');
          tok(ofAt, ofAt + 2, 'keyword', 'block');
          expr(s + m[0].length, ps + part.length, {});
          return;
        }
        var tm = /^track\b/.exec(trimmed);
        if (tm) {
          hasTrack = true;
          tok(lead, lead + 5, 'keyword', 'block');
          expr(lead + 5, ps + part.length, { locals: forLocals });
          return;
        }
        var lm = /^let\b/.exec(trimmed);
        if (lm) {
          tok(lead, lead + 3, 'keyword', 'block');
          var re = /([A-Za-z_$][\w$]*)\s*=\s*(\$[a-z]+)/g;
          var mm;
          var body = text.slice(lead + 3, ps + part.length);
          while ((mm = re.exec(body))) {
            var at = lead + 3 + mm.index;
            var alias = { name: mm[1], from: at, to: at + mm[1].length, kind: 'local' };
            locals.push(alias);
            forLocals.push(alias);
            tok(alias.from, alias.to, 'variable', 'declaration reference');
            var vAt = lead + 3 + mm.index + mm[0].lastIndexOf(mm[2]);
            tok(vAt, vAt + mm[2].length, 'variable', 'defaultLibrary');
            if (FOR_IMPLICIT.indexOf(mm[2]) < 0) diag(vAt, vAt + mm[2].length, 'error', mm[2] + ' is not one of ' + FOR_IMPLICIT.join(', ') + '.');
          }
          return;
        }
        if (trimmed) diag(lead, lead + trimmed.length, 'error', '@for takes "track …" and "let … = $index" after the first part.', { code: 'for-syntax' });
      });
      if (!hasTrack && angular) diag(blk.s, blk.s + 4, 'error', '@for needs a track expression: @for (item of items; track item.id).', { code: 'missing-track' });
      blk.locals = forLocals;
      return;
    }
    if (name === 'if' || name === 'else if') {
      // cond; as alias
      var parts2 = splitTop(text.slice(s, e), ';');
      var off = s;
      parts2.forEach(function (part, index) {
        var ps2 = off;
        off += part.length + 1;
        var am = /^\s*as\s+([A-Za-z_$][\w$]*)\s*$/.exec(part);
        if (index > 0 && am) {
          var asAt = ps2 + part.indexOf('as');
          tok(asAt, asAt + 2, 'keyword', 'block');
          var nameAt = ps2 + part.lastIndexOf(am[1]);
          var alias = { name: am[1], from: nameAt, to: nameAt + am[1].length, kind: 'local' };
          locals.push(alias);
          blk.locals.push(alias);
          tok(nameAt, nameAt + am[1].length, 'variable', 'declaration reference');
          return;
        }
        expr(ps2, ps2 + part.length, {});
      });
      return;
    }
    if (name === 'defer' || name === 'placeholder' || name === 'loading') {
      // on idle; on viewport(ref); on timer(2s); when cond; prefetch on hover; minimum 500ms; after 100ms
      var re2 = /\b(on|when|prefetch|hydrate|minimum|after|idle|viewport|interaction|hover|immediate|timer|never)\b/g;
      var src2 = text.slice(s, e);
      var mm2;
      var lastEnd = 0;
      while ((mm2 = re2.exec(src2))) {
        tok(s + mm2.index, s + mm2.index + mm2[0].length, 'keyword', 'block');
        if (mm2[1] === 'when') {
          var semi2 = src2.indexOf(';', mm2.index);
          expr(s + mm2.index + 4, semi2 < 0 ? e : s + semi2, {});
          re2.lastIndex = semi2 < 0 ? src2.length : semi2;
        }
        lastEnd = mm2.index + mm2[0].length;
      }
      void lastEnd;
      var num = /\d+(?:\.\d+)?(?:ms|s)\b/g;
      while ((mm2 = num.exec(src2))) tok(s + mm2.index, s + mm2.index + mm2[0].length, 'number');
      return;
    }
    // switch, case
    expr(s, e, {});
  }
  function splitTop(src, sep) {
    var out = [];
    var depth = 0;
    var start = 0;
    var quote = null;
    for (var k = 0; k < src.length; k += 1) {
      var c = src[k];
      if (quote) { if (c === quote && src[k - 1] !== '\\') quote = null; continue; }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
      if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') depth -= 1;
      else if (c === sep && depth === 0) { out.push(src.slice(start, k)); start = k + 1; }
    }
    out.push(src.slice(start));
    return out;
  }

  /* --- template references (#ref) are seen everywhere in the template, before they are written too --- */
  (function () {
    var re = /<[a-zA-Z][\w:.-]*((?:\s+[^\s>"'=\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*\/?>/g;
    var src = text.slice(from, to);
    var m;
    while ((m = re.exec(src))) {
      var attrs = m[1];
      var base = from + m.index + m[0].indexOf(attrs);
      var ar = /(^|\s)(#|ref-)([A-Za-z_$][\w$]*)/g;
      var a;
      while ((a = ar.exec(attrs))) {
        var at = base + a.index + a[1].length + a[2].length;
        var l = { name: a[3], from: at, to: at + a[3].length, kind: 'ref', early: true };
        locals.push(l);
        scopeLocals.push(l);
      }
    }
  })();

  /* --- the walk --- */
  var textStart = i;
  function flushText(endAt) {
    if (endAt > textStart) interpolationIn(textStart, endAt, null);
  }
  while (i < to) {
    var c = text[i];
    if (c === '<') {
      if (text.startsWith('<!--', i)) {
        flushText(i);
        var ce = text.indexOf('-->', i + 4);
        var cEnd = ce < 0 || ce + 3 > to ? to : ce + 3;
        if (ce < 0 && angular) diag(i, i + 4, 'error', 'This comment is never closed: --> is missing.');
        tok(i, cEnd, 'comment');
        if (text.slice(i, cEnd).indexOf('\n') >= 0) folding.push([i + 4, cEnd - 3, 'comment']);
        i = cEnd;
        textStart = i;
        continue;
      }
      if (text.startsWith('<!', i) || text.startsWith('<?', i)) {
        flushText(i);
        var de = text.indexOf('>', i);
        var dEnd = de < 0 || de >= to ? to : de + 1;
        tok(i, dEnd, 'keyword');
        i = dEnd;
        textStart = i;
        continue;
      }
      if (text[i + 1] === '/') {
        flushText(i);
        var j2 = i + 2;
        while (j2 < to && /[\w:.-]/.test(text[j2])) j2 += 1;
        var closeName = text.slice(i + 2, j2);
        var lowerClose = /^[A-Z]/.test(closeName) && !/-/.test(closeName) ? closeName : closeName.toLowerCase();
        var gt = text.indexOf('>', j2);
        var tagEnd = gt < 0 || gt >= to ? to : gt + 1;
        tok(i, i + 2, 'bracket');
        tok(i + 2, j2, 'tag', /-/.test(closeName) && !NG_ELEMENTS.has(closeName) ? 'component' : NG_ELEMENTS.has(closeName) ? 'defaultLibrary' : '');
        if (gt >= 0 && gt < to) tok(gt, gt + 1, 'bracket');
        var closed = closeElementsUntil(lowerClose, i);
        if (!closed && angular && !VOID_ELEMENTS.has(lowerClose)) {
          diag(i, tagEnd, 'error', '</' + closeName + '> closes nothing that is open' + (stack.length && stack[stack.length - 1].type === 'block' ? ' inside @' + stack[stack.length - 1].name : '') + '.', { code: 'stray-close' });
        }
        refs.push({ from: i + 2, to: j2, name: lowerClose, kind: 'element-close', target: null });
        i = tagEnd;
        textStart = i;
        continue;
      }
      if (/[a-zA-Z]/.test(text[i + 1] || '')) {
        flushText(i);
        openTag();
        textStart = i;
        continue;
      }
      i += 1;
      continue;
    }
    if (c === '{' && text[i + 1] === '{') {
      var cl = text.indexOf('}}', i + 2);
      i = cl < 0 || cl > to ? to : cl + 2;
      continue;
    }
    if (angular && c === '@' && /[a-zA-Z]/.test(text[i + 1] || '') && ctx.blocks !== false) {
      flushText(i);
      block();
      textStart = i;
      continue;
    }
    if (angular && c === '}' && ctx.blocks !== false) {
      // the end of the innermost block, if one is open
      var bk = -1;
      for (var b = stack.length - 1; b >= 0; b -= 1) if (stack[b].type === 'block') { bk = b; break; }
      if (bk >= 0) {
        flushText(i);
        while (stack.length - 1 > bk) {
          var lostEl = stack.pop();
          if (!OPTIONAL_CLOSE.has(lostEl.name)) diag(lostEl.s, lostEl.nameEnd, 'error', '<' + lostEl.name + '> is never closed inside @' + stack[bk].name + '.', { code: 'unclosed-element' });
          endElement(lostEl, i);
        }
        var done = stack.pop();
        tok(i, i + 1, 'bracket', 'block');
        if (text.slice(done.e, i).indexOf('\n') >= 0) folding.push([done.e, i, 'block']);
        done.end = i + 1;
        lastClosedBlock = { name: done.name, end: i + 1 };
        symbols.push({ name: '@' + done.name, kind: 'namespace', from: done.s, to: i + 1, selFrom: done.s, selTo: done.s + done.name.length + 1, detail: '', children: [] });
        i += 1;
        textStart = i;
        continue;
      }
      if (ctx.strictBraces) diag(i, i + 1, 'error', 'A } with no block open: write &#125; or {{ \'}\' }} to show one.', { code: 'stray-brace' });
    }
    if (angular && c === '{' && ctx.strictBraces) {
      diag(i, i + 1, 'error', 'A { in a template opens nothing: write &#123; or {{ \'{\' }} to show one.', { code: 'stray-brace' });
    }
    if (c === '&') {
      var em = /^&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/.exec(text.slice(i, Math.min(to, i + 12)));
      if (em) {
        flushText(i);
        tok(i, i + em[0].length, 'stringEscape');
        i += em[0].length;
        textStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushText(to);
  while (stack.length) {
    var left = stack.pop();
    if (left.type === 'block') { if (angular) diag(left.s, left.s + left.name.length + 1, 'error', '@' + left.name + ' is never closed: a } is missing.', { code: 'unclosed-block' }); }
    else if (!OPTIONAL_CLOSE.has(left.name) && angular && !/^(html|body|head)$/.test(left.name)) diag(left.s + 1, left.nameEnd, 'warning', '<' + left.name + '> is never closed: the end of the template closes it.', { code: 'unclosed-element' });
  }

  // the outline: elements that say who they are, components, and blocks
  elements.forEach(function (el) {
    var id = el.attrs.filter(function (a) { return a.name === 'id' && a.vs >= 0; })[0];
    var ref = el.attrs.filter(function (a) { return a.kind === 'reference'; })[0];
    if (!el.component && !/-/.test(el.name) && !id && !ref && !/^(form|section|header|footer|nav|main|aside|ng-template|ng-container|table|router-outlet)$/.test(el.name)) return;
    var detail = id ? '#' + text.slice(id.vs, id.ve) : ref ? '#' + ref.bare : el.classes.length ? '.' + el.classes.slice(0, 2).join('.') : '';
    symbols.push({ name: '<' + el.name + '>', kind: el.component ? 'class' : /-/.test(el.name) ? 'class' : 'property', from: el.s, to: el.end || el.e, selFrom: el.s + 1, selTo: el.nameEnd, detail: detail, children: [] });
  });
  symbols.sort(function (a, b) { return a.from - b.from; });

  tokens.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
  // overlapping marks: keep the later, more specific one (an input repainting an attribute)
  var clean = [];
  for (var t = 0; t < tokens.length; t += 1) {
    var cur = tokens[t];
    var last = clean[clean.length - 1];
    if (last && cur[0] < last[1]) {
      if (cur[0] === last[0] && cur[1] === last[1]) { clean[clean.length - 1] = cur; continue; }
      if (cur[0] >= last[0] && cur[1] <= last[1]) {
        // split the outer one around the inner
        clean.pop();
        if (cur[0] > last[0]) clean.push([last[0], cur[0], last[2], last[3]]);
        clean.push(cur);
        if (last[1] > cur[1]) clean.push([cur[1], last[1], last[2], last[3]]);
        continue;
      }
      continue;
    }
    clean.push(cur);
  }
  clean.sort(function (a, b) { return a[0] - b[0]; });
  return { tokens: clean, diagnostics: diagnostics, folding: folding, refs: refs, locals: locals, elements: elements, symbols: nestSymbols(symbols) };
}

/** Outline entries inside one another, by their ranges. */
function nestSymbols(list) {
  var roots = [];
  var stack = [];
  list.forEach(function (s) {
    while (stack.length && stack[stack.length - 1].to < s.to) stack.pop();
    if (stack.length && s.from >= stack[stack.length - 1].from && s.to <= stack[stack.length - 1].to) stack[stack.length - 1].children.push(s);
    else roots.push(s);
    stack.push(s);
  });
  return roots;
}

function pipeImportName(name) {
  var map = { async: 'AsyncPipe', date: 'DatePipe', json: 'JsonPipe', uppercase: 'UpperCasePipe', lowercase: 'LowerCasePipe', titlecase: 'TitleCasePipe', currency: 'CurrencyPipe', percent: 'PercentPipe', number: 'DecimalPipe', slice: 'SlicePipe', keyvalue: 'KeyValuePipe', i18nPlural: 'I18nPluralPipe', i18nSelect: 'I18nSelectPipe' };
  return map[name] || 'its pipe';
}
function structuralImport(name) {
  if (/^ngIf/.test(name)) return 'NgIf';
  if (/^ngFor/.test(name)) return 'NgFor';
  if (/^ngSwitch/.test(name)) return 'NgSwitch';
  return 'CommonModule';
}

/* ------------------------------------------------------------------------ */
/* Stylesheets: CSS and SCSS                                                 */
/* ------------------------------------------------------------------------ */

var CSS_PSEUDO_NG = /^(:host|:host-context|::ng-deep)$/;

/**
 * Read a stylesheet between from and to. Each statement is read up to the {
 * ; or } that ends it: what ends with { is a selector or an at-rule's prelude,
 * what ends with ; or } and has a colon is a declaration. That is the whole
 * grammar a highlighter needs, and it is what keeps SCSS nesting simple:
 * `&:hover {` ends with a brace, so it is a selector.
 */
function parseCss(text, from, to, opts) {
  opts = opts || {};
  var scss = Boolean(opts.scss);
  var tokens = [];
  var diagnostics = [];
  var folding = [];
  var symbols = [];
  var stack = [];
  var i = from;
  function tok(s, e, type, mods) { if (e > s) tokens.push([s, e, type, mods || '']); }
  function diag(s, e, severity, message, extra) {
    var d = { from: s, to: Math.max(e, s + 1), severity: severity, message: message };
    if (extra) for (var k in extra) d[k] = extra[k];
    diagnostics.push(d);
  }
  function skipSpace() {
    while (i < to) {
      var c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') { i += 1; continue; }
      if (c === '/' && text[i + 1] === '*') {
        var e = text.indexOf('*/', i + 2);
        var end = e < 0 || e + 2 > to ? to : e + 2;
        if (e < 0) diag(i, i + 2, 'error', 'This comment is never closed: */ is missing.');
        tok(i, end, text[i + 2] === '*' ? 'docComment' : 'comment');
        if (text.slice(i, end).indexOf('\n') >= 0) folding.push([i + 2, end - 2, 'comment']);
        i = end;
        continue;
      }
      if (scss && c === '/' && text[i + 1] === '/') {
        var nl = text.indexOf('\n', i);
        var lend = nl < 0 || nl > to ? to : nl;
        tok(i, lend, 'comment');
        i = lend;
        continue;
      }
      break;
    }
  }
  /** Where a statement starting at i ends: the index of the {, ; or } that ends it. */
  function statementEnd(s) {
    var depth = 0;
    for (var k = s; k < to; k += 1) {
      var c = text[k];
      if (c === '"' || c === "'") {
        var q = k + 1;
        while (q < to && text[q] !== c && text[q] !== '\n') q += text[q] === '\\' ? 2 : 1;
        k = q;
        continue;
      }
      if (c === '/' && text[k + 1] === '*') { var ce = text.indexOf('*/', k + 2); k = ce < 0 ? to : ce + 1; continue; }
      if (scss && c === '/' && text[k + 1] === '/' && text[k - 1] !== ':') { var nl = text.indexOf('\n', k); k = nl < 0 ? to : nl; continue; }
      if (c === '#' && text[k + 1] === '{') { var ie = text.indexOf('}', k); k = ie < 0 ? to : ie; continue; }
      if (c === '(' || c === '[') depth += 1;
      else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (c === '{' || c === ';' || c === '}')) return k;
    }
    return to;
  }

  /** The pieces of a value or a prelude: numbers, colours, functions, variables, strings. */
  function valueTokens(s, e, mode) {
    var k = s;
    while (k < e) {
      var c = text[k];
      if (/\s/.test(c)) { k += 1; continue; }
      var st = k;
      if (c === '"' || c === "'") {
        k += 1;
        while (k < e && text[k] !== c) k += text[k] === '\\' ? 2 : 1;
        k = Math.min(e, k + 1);
        tok(st, k, 'string');
        continue;
      }
      if (c === '/' && text[k + 1] === '*') {
        var ce = text.indexOf('*/', k + 2);
        k = ce < 0 || ce > e ? e : ce + 2;
        tok(st, k, 'comment');
        continue;
      }
      if (c === '#' && text[k + 1] === '{') {
        var ie = text.indexOf('}', k);
        var iend = ie < 0 || ie > e ? e : ie;
        tok(k, k + 2, 'bracket', 'interpolation');
        valueTokens(k + 2, iend, 'value');
        if (iend < e) tok(iend, iend + 1, 'bracket', 'interpolation');
        k = iend + 1;
        continue;
      }
      if (c === '#' && mode !== 'selector') {
        k += 1;
        while (k < e && /[0-9a-fA-F]/.test(text[k])) k += 1;
        tok(st, k, 'constant', /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(text.slice(st, k)) ? '' : 'deprecated');
        continue;
      }
      if (c === '$' && scss) {
        k += 1;
        while (k < e && /[\w-]/.test(text[k])) k += 1;
        tok(st, k, 'variable');
        continue;
      }
      if (/[0-9]/.test(c) || (c === '.' || c === '-' || c === '+') && /[0-9]/.test(text[k + 1] || '') && !/[\w)]/.test(text[k - 1] || '')) {
        k += 1;
        while (k < e && /[0-9.]/.test(text[k])) k += 1;
        if (/[eE]/.test(text[k] || '') && /[0-9+-]/.test(text[k + 1] || '')) { k += 2; while (k < e && /[0-9]/.test(text[k])) k += 1; }
        while (k < e && /[a-zA-Z%]/.test(text[k])) k += 1;
        tok(st, k, 'number');
        continue;
      }
      if (c === '!' ) {
        k += 1;
        while (k < e && /[a-z]/.test(text[k])) k += 1;
        tok(st, k, 'keyword');
        continue;
      }
      if (/[a-zA-Z_-]/.test(c) || c === '@' || c === '%') {
        k += 1;
        while (k < e && /[\w-]/.test(text[k])) k += 1;
        // a namespace: math.div(), vars.$x
        if (scss && text[k] === '.' && /[\w$]/.test(text[k + 1] || '')) {
          tok(st, k, 'namespace');
          tok(k, k + 1, 'punctuation');
          k += 1;
          continue;
        }
        var word = text.slice(st, k);
        if (text[k] === '(') {
          tok(st, k, 'function', /^(var|calc|min|max|clamp|rgb|rgba|hsl|hsla|url|env|attr|translate\w*|rotate\w*|scale\w*|linear-gradient|radial-gradient|repeat|minmax|fit-content|color-mix|light-dark)$/.test(word) ? 'defaultLibrary' : '');
          if (word === 'url') {
            var ue = text.indexOf(')', k);
            var uend = ue < 0 || ue > e ? e : ue;
            tok(k, k + 1, 'bracket');
            tok(k + 1, uend, 'string');
            if (uend < e) tok(uend, uend + 1, 'bracket');
            k = uend + 1;
          }
          continue;
        }
        if (word.indexOf('--') === 0) { tok(st, k, 'variable'); continue; }
        if (mode === 'media') { tok(st, k, /^(and|or|not|only|screen|print|all)$/.test(word) ? 'keyword' : 'property'); continue; }
        if (mode === 'control' && /^(and|or|not|in|from|through|to|if|else)$/.test(word)) { tok(st, k, 'keyword'); continue; }
        tok(st, k, /^(inherit|initial|unset|revert|auto|none|true|false|null)$/.test(word) ? 'boolean' : 'enumMember');
        continue;
      }
      if (/[(){}[\]]/.test(c)) { tok(k, k + 1, 'bracket'); k += 1; continue; }
      if (/[,;:]/.test(c)) { tok(k, k + 1, 'punctuation'); k += 1; continue; }
      tok(k, k + 1, 'operator');
      k += 1;
    }
  }

  /** A selector: tags, .classes, #ids, :pseudo, [attrs], &, combinators. */
  function selectorTokens(s, e) {
    var k = s;
    while (k < e) {
      var c = text[k];
      if (/\s/.test(c)) { k += 1; continue; }
      var st = k;
      if (c === '/' && text[k + 1] === '*') { var ce = text.indexOf('*/', k + 2); k = ce < 0 || ce > e ? e : ce + 2; tok(st, k, 'comment'); continue; }
      if (c === '#' && text[k + 1] === '{') {
        var ie = text.indexOf('}', k);
        var iend = ie < 0 || ie > e ? e : ie;
        tok(k, k + 2, 'bracket', 'interpolation');
        valueTokens(k + 2, iend, 'value');
        tok(iend, iend + 1, 'bracket', 'interpolation');
        k = iend + 1;
        continue;
      }
      if (c === '.' || c === '#' || c === '%') {
        k += 1;
        while (k < e && /[\w-]/.test(text[k]) || text[k] === '#' && text[k + 1] === '{') { if (text[k] === '#') break; k += 1; }
        tok(st, k, c === '#' ? 'constant' : 'class');
        continue;
      }
      if (c === ':') {
        k += text[k + 1] === ':' ? 2 : 1;
        while (k < e && /[\w-]/.test(text[k])) k += 1;
        var pseudo = text.slice(st, k);
        tok(st, k, CSS_PSEUDO_NG.test(pseudo) ? 'keyword' : 'modifier', CSS_PSEUDO_NG.test(pseudo) ? 'defaultLibrary' : '');
        if (pseudo === '::ng-deep' && opts.warnDeep !== false) diag(st, k, 'hint', '::ng-deep is deprecated: style the child from its own stylesheet, or use a CSS custom property.', { tags: ['deprecated'], code: 'ng-deep' });
        if (text[k] === '(') {
          var depth = 0;
          var ps = k;
          for (; k < e; k += 1) { if (text[k] === '(') depth += 1; else if (text[k] === ')') { depth -= 1; if (depth === 0) break; } }
          tok(ps, ps + 1, 'bracket');
          selectorTokens(ps + 1, k);
          if (k < e) tok(k, k + 1, 'bracket');
          k += 1;
        }
        continue;
      }
      if (c === '[') {
        var be = text.indexOf(']', k);
        var bend = be < 0 || be > e ? e : be;
        tok(k, k + 1, 'bracket');
        var inner = text.slice(k + 1, bend);
        var am = /^\s*([\w-]+)/.exec(inner);
        if (am) tok(k + 1 + inner.indexOf(am[1]), k + 1 + inner.indexOf(am[1]) + am[1].length, 'attribute');
        var vm = /(["'][^"']*["'])/.exec(inner);
        if (vm) tok(k + 1 + vm.index, k + 1 + vm.index + vm[1].length, 'string');
        if (bend < e) tok(bend, bend + 1, 'bracket');
        k = bend + 1;
        continue;
      }
      if (c === '&') { k += 1; while (k < e && /[\w-]/.test(text[k])) k += 1; tok(st, k, 'keyword'); continue; }
      if (/[>+~*,]/.test(c)) { tok(k, k + 1, c === ',' ? 'punctuation' : 'operator'); k += 1; continue; }
      if (/[a-zA-Z_-]/.test(c)) {
        k += 1;
        while (k < e && /[\w-]/.test(text[k])) k += 1;
        tok(st, k, 'tag', /-/.test(text.slice(st, k)) ? 'component' : '');
        continue;
      }
      if (/[0-9]/.test(c)) { k += 1; while (k < e && /[0-9.%]/.test(text[k])) k += 1; tok(st, k, 'number'); continue; }
      k += 1;
    }
  }

  while (i < to) {
    skipSpace();
    if (i >= to) break;
    var c = text[i];
    if (c === '}') {
      if (!stack.length) diag(i, i + 1, 'error', "Nothing is open for this '}' to close.");
      else {
        var open = stack.pop();
        if (text.slice(open.brace, i).indexOf('\n') >= 0) folding.push([open.brace + 1, i, 'block']);
        if (open.symbol) open.symbol.to = i + 1;
      }
      tok(i, i + 1, 'bracket');
      i += 1;
      continue;
    }
    if (c === ';') { tok(i, i + 1, 'punctuation'); i += 1; continue; }
    var s = i;
    var e = statementEnd(s);
    var ender = e < to ? text[e] : '';
    var stmt = text.slice(s, e);
    if (c === '@') {
      var wm = /^@([\w-]+)/.exec(stmt);
      var word = wm ? wm[1] : '';
      tok(s, s + 1 + word.length, 'keyword', /^(if|else|each|for|while|return|include|mixin|function|use|forward|extend|content|debug|warn|error|at-root)$/.test(word) ? 'block' : '');
      var rest = s + 1 + word.length;
      if (/^(mixin|function)$/.test(word)) {
        var nm = /^\s*([\w-]+)/.exec(text.slice(rest, e));
        if (nm) {
          var ns = rest + text.slice(rest, e).indexOf(nm[1]);
          tok(ns, ns + nm[1].length, 'function', 'declaration');
          valueTokens(ns + nm[1].length, e, 'value');
          var sym = { name: (word === 'mixin' ? '@mixin ' : '@function ') + nm[1], kind: 'function', from: s, to: e, selFrom: ns, selTo: ns + nm[1].length, detail: '', children: [] };
          (stack.length && stack[stack.length - 1].symbol ? stack[stack.length - 1].symbol.children : symbols).push(sym);
          if (ender === '{') { stack.push({ brace: e, symbol: sym }); tok(e, e + 1, 'bracket'); i = e + 1; continue; }
        }
      } else if (word === 'include') {
        var im = /^\s*([\w.-]+)/.exec(text.slice(rest, e));
        if (im) {
          var is = rest + text.slice(rest, e).indexOf(im[1]);
          var dot = im[1].lastIndexOf('.');
          if (dot > 0) { tok(is, is + dot, 'namespace'); tok(is + dot + 1, is + im[1].length, 'function'); }
          else tok(is, is + im[1].length, 'function');
          valueTokens(is + im[1].length, e, 'value');
        }
      } else if (/^(use|forward|import)$/.test(word)) {
        var asm = /\bas\s+([\w*-]+)/.exec(text.slice(rest, e));
        if (asm) {
          var at = rest + text.slice(rest, e).indexOf(asm[0]);
          tok(at, at + 2, 'keyword');
          tok(at + asm[0].length - asm[1].length, at + asm[0].length, 'namespace', 'declaration');
        }
        valueTokens(rest, e, 'value');
      } else if (/^(media|container|supports)$/.test(word)) {
        valueTokens(rest, e, 'media');
      } else if (word === 'extend') {
        selectorTokens(rest, e);
      } else if (/^(if|else|each|for|while|return)$/.test(word)) {
        valueTokens(rest, e, 'control');
      } else if (word === 'keyframes' || /keyframes$/.test(word)) {
        var km = /^\s*([\w-]+)/.exec(text.slice(rest, e));
        if (km) { var ks = rest + text.slice(rest, e).indexOf(km[1]); tok(ks, ks + km[1].length, 'function', 'declaration'); }
      } else valueTokens(rest, e, 'value');
      if (ender === '{') {
        var asym = /^(media|supports|container|keyframes|font-face|layer|if|else|each|for|while)$/.test(word) || /keyframes$/.test(word)
          ? { name: stmt.trim().replace(/\s+/g, ' ').slice(0, 60), kind: 'namespace', from: s, to: e, selFrom: s, selTo: s + 1 + word.length, detail: '', children: [] } : null;
        if (asym) (stack.length && stack[stack.length - 1].symbol ? stack[stack.length - 1].symbol.children : symbols).push(asym);
        stack.push({ brace: e, symbol: asym });
        tok(e, e + 1, 'bracket');
        i = e + 1;
        continue;
      }
      if (ender === ';') tok(e, e + 1, 'punctuation');
      i = ender === ';' ? e + 1 : e;
      continue;
    }
    if (ender === '{') {
      selectorTokens(s, e);
      var name = stmt.trim().replace(/\s+/g, ' ');
      var rsym = { name: name.length > 60 ? name.slice(0, 60) + '…' : name, kind: 'class', from: s, to: e, selFrom: s, selTo: s + stmt.replace(/\s+$/, '').length, detail: '', children: [] };
      (stack.length && stack[stack.length - 1].symbol ? stack[stack.length - 1].symbol.children : symbols).push(rsym);
      stack.push({ brace: e, symbol: rsym });
      tok(e, e + 1, 'bracket');
      i = e + 1;
      continue;
    }
    // a declaration: property: value
    var colon = -1;
    for (var q = s; q < e; q += 1) { if (text[q] === ':' && !(text[q + 1] === ':')) { colon = q; break; } if (text[q] === '#' && text[q + 1] === '{') { var ie2 = text.indexOf('}', q); q = ie2 < 0 ? e : ie2; } }
    if (colon > s) {
      var prop = text.slice(s, colon).trim();
      var pEnd = s + text.slice(s, colon).replace(/\s+$/, '').length;
      if (/^\$/.test(prop)) {
        tok(s, pEnd, 'variable', 'declaration');
        if (!stack.length) symbols.push({ name: prop, kind: 'variable', from: s, to: e, selFrom: s, selTo: pEnd, detail: text.slice(colon + 1, e).trim().slice(0, 40), children: [] });
      } else if (/^--/.test(prop)) {
        tok(s, pEnd, 'variable', 'declaration');
      } else if (/#\{/.test(prop)) {
        valueTokens(s, pEnd, 'value');
      } else {
        tok(s, pEnd, 'property', /^-(webkit|moz|ms|o)-/.test(prop) ? 'deprecated' : '');
      }
      tok(colon, colon + 1, 'punctuation');
      // a line that looks like the next declaration: the ; before it was forgotten
      var valueText = text.slice(colon + 1, e);
      var miss = /\n\s*([a-z-]+)\s*:\s*[^\s:]/.exec(valueText);
      if (miss && ender !== '{' && !/\(/.test(valueText.slice(0, miss.index))) {
        var endAt = colon + 1 + valueText.slice(0, miss.index).replace(/\s+$/, '').length;
        diag(endAt - 1, endAt, 'error', 'A ; is missing at the end of this declaration.', { code: 'missing-semicolon' });
      }
      valueTokens(colon + 1, e, 'value');
    } else if (stmt.trim()) {
      valueTokens(s, e, 'value');
    }
    if (ender === ';') tok(e, e + 1, 'punctuation');
    i = ender === ';' ? e + 1 : e;
  }
  stack.forEach(function (open) { diag(open.brace, open.brace + 1, 'error', "This '{' is never closed."); });
  tokens.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
  var clean = [];
  tokens.forEach(function (t) { var last = clean[clean.length - 1]; if (!last || t[0] >= last[1]) clean.push(t); });
  return { tokens: clean, diagnostics: diagnostics, folding: folding, symbols: symbols };
}

/* ------------------------------------------------------------------------ */
/* Putting it together: one analysis per document                            */
/* ------------------------------------------------------------------------ */

var tsCache = new Map(); // path → { text, key, model }
function tsModel(path, text, opts) {
  var key = JSON.stringify(opts || {});
  var hit = tsCache.get(path);
  if (hit && hit.text === text && hit.key === key) return hit.model;
  var model = parseTs(text, path, opts || {});
  tsCache.set(path, { text: text, key: key, model: model });
  if (tsCache.size > 300) tsCache.delete(tsCache.keys().next().value);
  return model;
}

function look(path) {
  if (typeof documents === 'undefined' || !documents.file) return undefined;
  return documents.file(path);
}

function languageOf(doc) {
  if (doc.language) return doc.language;
  var p = String(doc.path || '');
  if (/\.(html?)$/.test(p)) return 'angular-html';
  if (/\.(scss|sass|less)$/.test(p)) return 'scss';
  if (/\.css$/.test(p)) return 'css';
  return 'typescript';
}

function tsOptions(settings) {
  settings = settings || {};
  return {
    unusedImports: settings['diagnostics.unusedImports'] !== false,
    unusedLocals: settings['diagnostics.unusedLocals'] !== false,
  };
}

/** The members of a component class, as a template sees them. */
function componentInfo(model, cls, file) {
  var members = Object.create(null);
  (cls.members || []).forEach(function (id) {
    var d = model.decls[id];
    if (d.kind === 'constructor') return;
    var a = d.angular || {};
    members[d.name] = {
      name: d.name, kind: d.kind === 'method' ? 'method' : 'property', signal: Boolean(a.signal), input: Boolean(a.input || a.model),
      output: Boolean(a.output), visibility: d.visibility || 'public', from: d.from, to: d.to, file: file, type: d.type || a.type || '',
      decl: d, model: model, doc: d.doc ? cleanDoc(d.doc) : '', isStatic: Boolean(d.isStatic),
    };
  });
  return { name: cls.name, file: file, from: cls.from, to: cls.to, complete: !cls.extendsName, members: members, meta: cls.angular };
}

/** What a directive, component or pipe class gives a template that imports it. */
function directiveInfo(cls, file) {
  var meta = cls.angular;
  if (!meta) return null;
  var withFile = function (list) { return (list || []).map(function (x) { return Object.assign({ file: file }, x); }); };
  if (meta.kind === 'component' || meta.kind === 'directive') {
    return {
      kind: meta.kind, name: cls.name, local: true, selector: meta.selector || '', parsed: parseSelector(meta.selector),
      inputs: withFile(meta.inputs), outputs: withFile(meta.outputs), file: file, from: cls.from, to: cls.to, exportAs: meta.exportAs || '',
      doc: cls.doc ? cleanDoc(cls.doc) : '',
    };
  }
  if (meta.kind === 'pipe') return { kind: 'pipe', name: cls.name, pipeName: meta.pipeName || '', file: file, from: cls.from, to: cls.to };
  return null;
}

/**
 * What a standalone component's `imports` bring its template. Each name is
 * followed to the file it comes from — relative imports, tsconfig paths, a
 * barrel one level down, an NgModule's exports — and what could not be
 * followed (a library other than Angular's own) makes the list incomplete,
 * which turns off every "unknown element" and "unknown pipe" warning: a
 * template is only told it is wrong when it is known to be.
 */
function knownForComponent(model, cls, path, needs, project) {
  var meta = cls.angular || {};
  var standalone = meta.standalone === true || meta.standalone !== false && (project.standaloneDefault || meta.imports && meta.imports.length > 0);
  var known = { complete: standalone && !meta.schemas, directives: [], pipes: Object.create(null), attrs: Object.create(null), elements: Object.create(null), unresolved: [] };
  var self = directiveInfo(cls, path);
  if (self) known.directives.push(self);
  if (!standalone) return { known: known, standalone: false };
  (meta.imports || []).forEach(function (imp) {
    if (imp.qualified) { known.complete = false; return; }
    var got = resolveImported(model, imp.name, path, needs, project, 0);
    if (!got) { known.complete = false; known.unresolved.push(imp.name); return; }
    got.forEach(function (g) {
      if (g.library) {
        (g.library.pipes || '').split(' ').filter(Boolean).forEach(function (p) { known.pipes[p] = { name: p, library: g.name, builtin: true }; });
        (g.library.attrs || '').split(' ').filter(Boolean).forEach(function (a) { known.attrs[a] = g.name; });
        (g.library.elements || '').split(' ').filter(Boolean).forEach(function (e) { known.elements[e] = g.name; });
        if (g.library.forms) known.forms = true;
      } else if (g.kind === 'pipe') known.pipes[g.pipeName] = g;
      else if (g.kind === 'component' || g.kind === 'directive') {
        known.directives.push(g);
        g.parsed.forEach(function (p) { p.attrs.forEach(function (a) { if (!p.element) known.attrs[a] = known.attrs[a] || g.name; }); });
      }
    });
  });
  return { known: known, standalone: true };
}

/** The directives, components and pipes one imported name stands for; null when that cannot be known. */
function resolveImported(model, name, path, needs, project, depth) {
  var id = model.scopes[0].names[name];
  if (id === undefined) return null;
  var d = model.decls[id];
  if (d.kind === 'class') {
    var own = directiveInfo(d, path);
    if (own) return [own];
    if (d.angular && d.angular.kind === 'module') return moduleExports(model, d, path, needs, project, depth);
    return null;
  }
  if (d.kind !== 'import' || !d.importInfo) return null;
  var from = d.importInfo.from;
  var original = d.imported;
  if (/^@angular\/(common|forms|router)(\/|$)/.test(from)) {
    var lib = LIBRARY_PROVIDES[original];
    return lib ? [{ library: lib, name: original }] : null;
  }
  var candidates = resolveModule(from, path, project).filter(function (c) { return c.indexOf('/node_modules/') < 0; });
  if (!candidates.length) return null;
  return findExported(original, candidates, needs, project, depth);
}

function findExported(name, candidates, needs, project, depth) {
  var found = firstExisting(candidates, look, needs);
  if (!found) return null;
  var m = tsModel(found.path, found.text, { unusedImports: false, unusedLocals: false });
  for (var i = 0; i < m.classes.length; i += 1) {
    var c = m.classes[i];
    if (c.name !== name) continue;
    var info = directiveInfo(c, found.path);
    if (info) return [info];
    if (c.angular && c.angular.kind === 'module') return moduleExports(m, c, found.path, needs, project, depth);
    return null;
  }
  // re-exported: export { X } from './x' or export * from './x', one level down
  if (depth >= 2) return null;
  var importToks = new Set(m.imports.map(function (imp) { return imp.fromTok; }));
  var reexports = m.strings.filter(function (s) { return s.kind === 'module' && !importToks.has(s.tok); });
  for (var r = 0; r < reexports.length; r += 1) {
    var got = findExported(name, resolveModule(reexports[r].value, found.path, project).filter(function (c2) { return c2.indexOf('/node_modules/') < 0; }), needs, project, depth + 1);
    if (got) return got;
  }
  // a name imported into this file and exported again: export { X }
  if (m.exports[name] !== undefined) return resolveImported(m, name, found.path, needs, project, depth + 1);
  return null;
}

function moduleExports(model, cls, path, needs, project, depth) {
  if (depth >= 2) return null;
  var out = [];
  var list = (cls.angular.exportsList || []);
  for (var i = 0; i < list.length; i += 1) {
    var got = resolveImported(model, list[i].name, path, needs, project, depth + 1);
    if (!got) return null;
    out = out.concat(got);
  }
  return out;
}

/** The template a component file's class reads, or that a template file belongs to. */
function templateContext(model, cls, path, needs, project, settings) {
  var info = componentInfo(model, cls, path);
  var k = knownForComponent(model, cls, path, needs, project);
  return {
    angular: true,
    component: info,
    known: k.known,
    standalone: k.standalone,
    checkMembers: !settings || settings['diagnostics.templateMembers'] !== false,
    strictBraces: false,
  };
}

/** Problems with a class's Angular metadata, and with how Angular is used inside it. */
function angularTsDiagnostics(model, path, needs, project, settings, out) {
  var dir = dirname(path);
  model.classes.forEach(function (cls) {
    var meta = cls.angular;
    if (!meta) return;
    var keys = meta.keys || {};
    var toks = model.toks;
    if (meta.kind === 'component') {
      if (meta.templateUrl !== undefined) {
        var tp = join(dir, meta.templateUrl);
        var tt = look(tp);
        var tk = toks[keys.templateUrl.from];
        if (tt === undefined) needs.push(tp);
        else if (tt === null) out.push({ from: tk.s, to: tk.e, severity: 'error', message: meta.templateUrl + ' is not there.', code: 'missing-template' });
      }
      (meta.styleUrls || []).forEach(function (st) {
        var sp = join(dir, st.value);
        var stext = look(sp);
        if (stext === undefined) needs.push(sp);
        else if (stext === null) out.push({ from: toks[st.tok].s, to: toks[st.tok].e, severity: 'error', message: st.value + ' is not there.', code: 'missing-style' });
      });
      if (meta.template && meta.templateUrl !== undefined) {
        out.push({ from: toks[keys.template.from].s, to: toks[keys.template.from].e, severity: 'error', message: 'A component has a template or a templateUrl, not both.' });
      }
      if (meta.templateUrl === undefined && !meta.template && project.angular && !cls.abstract) {
        var dt = toks[meta.decoratorTok];
        if (dt) out.push({ from: dt.s, to: dt.e, severity: 'error', message: 'This component has no template: add templateUrl or template.', code: 'no-template' });
      }
    }
    if ((meta.kind === 'component' || meta.kind === 'directive' || meta.kind === 'pipe') && project.major >= 19 && keys.standalone) {
      var sv = toks[keys.standalone.from];
      if (meta.standalone === true) out.push({ from: toks[keys.standalone.keyTok].s, to: sv.e, severity: 'hint', message: 'standalone: true is the default since Angular 19 — this line can go.', tags: ['unnecessary'], code: 'redundant-standalone' });
      if (meta.standalone === false && keys.imports && meta.kind !== 'pipe') out.push({ from: toks[keys.imports.keyTok].s, to: toks[keys.imports.keyTok].e, severity: 'error', message: 'imports only works on a standalone component: this one says standalone: false.', code: 'imports-not-standalone' });
    }
    // a lifecycle hook with no interface saying so
    if (!settings || settings['diagnostics.lifecycleInterfaces'] !== false) {
      (cls.members || []).forEach(function (id) {
        var m = model.decls[id];
        var iface = LIFECYCLE[m.name];
        if (!iface || m.kind !== 'method' || m.tok < 0) return;
        if ((cls.implementsNames || []).indexOf(iface) < 0) {
          out.push({ from: m.from, to: m.to, severity: 'info', message: m.name + ' is a lifecycle hook: add "implements ' + iface + '" so a typo in its name is caught.', code: 'lifecycle-interface' });
        }
      });
    }
    // inject() where there is no injection context: inside a method
    (cls.members || []).forEach(function (id) {
      var m = model.decls[id];
      if (m.kind !== 'method' || m.isArrow || m.tok < 0) return;
      var from = m.declFrom || m.from;
      var to = m.declTo || m.to;
      for (var i = 0; i < toks.length; i += 1) {
        var t = toks[i];
        if (t.s < from || t.s > to) continue;
        if (t.k === 'id' && t.v === 'inject' && toks[i + 1] && toks[i + 1].v === '(' && model.refs[i] !== undefined && model.decls[model.refs[i]].kind === 'import') {
          // a callback that runs later is still outside it; runInInjectionContext is the way in
          var around = model.text.slice(from, t.s);
          if (/runInInjectionContext\s*\(/.test(around)) continue;
          out.push({ from: t.s, to: t.e, severity: 'warning', message: 'inject() only works while the class is being created — in a field, or the constructor. Here it throws NG0203.', code: 'inject-context' });
        }
      }
    });
  });
}

/** The project this file is in, recognised from the files around it. */
function projectFor(path, root, needs) {
  return detectProject(dirname(path), root || null, look, needs);
}

function analyzeTypeScript(doc, settings, root) {
  var needs = [];
  var project = projectFor(doc.path, root, needs);
  var model = tsModel(doc.path, doc.text, tsOptions(settings));
  var diagnostics = model.diagnostics.slice();
  var folding = model.folding.slice();
  var extraTokens = [];
  var skip = [];
  var templates = [];
  if (project.angular) {
    angularTsDiagnostics(model, doc.path, needs, project, settings, diagnostics);
    model.classes.forEach(function (cls) {
      var meta = cls.angular;
      if (!meta || meta.kind !== 'component') return;
      if (meta.template) {
        var ctx = templateContext(model, cls, doc.path, needs, project, settings);
        var r = parseTemplate(doc.text, meta.template.from, meta.template.to, ctx);
        extraTokens = extraTokens.concat(r.tokens);
        diagnostics = diagnostics.concat(r.diagnostics);
        folding = folding.concat(r.folding);
        skip.push(meta.template);
        templates.push({ range: meta.template, result: r, ctx: ctx });
        extraTokens.push([meta.template.from - 1, meta.template.from, 'string', ''], [meta.template.to, meta.template.to + 1, 'string', '']);
      }
      (meta.styles || []).forEach(function (range) {
        var cr = parseCss(doc.text, range.from, range.to, { scss: project.style === 'scss' || project.style === 'less' });
        extraTokens = extraTokens.concat(cr.tokens);
        diagnostics = diagnostics.concat(cr.diagnostics);
        folding = folding.concat(cr.folding);
        skip.push(range);
        extraTokens.push([range.from - 1, range.from, 'string', ''], [range.to, range.to + 1, 'string', '']);
      });
    });
  }
  model.skipRanges = skip;
  var tokens = semanticTokensTs(model);
  model.skipRanges = null;
  if (extraTokens.length) {
    tokens = tokens.filter(function (t) { return !skip.some(function (r) { return t[0] >= r.from && t[1] <= r.to; }); }).concat(extraTokens);
    tokens.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
  }
  return { model: model, project: project, tokens: tokens, diagnostics: diagnostics, folding: folding, symbols: model.symbols, needs: needs, templates: templates };
}

/** The component class a template file belongs to: the .ts beside it with the same name. */
function ownerOfTemplate(path, needs) {
  var base = path.replace(/\.html?$/, '');
  var found = firstExisting([base + '.ts'], look, needs);
  if (!found) return null;
  var model = tsModel(found.path, found.text, { unusedImports: false, unusedLocals: false });
  var dir = dirname(found.path);
  var best = null;
  model.classes.forEach(function (c) {
    if (!c.angular || c.angular.kind !== 'component') return;
    if (c.angular.templateUrl !== undefined && join(dir, c.angular.templateUrl) === path) best = c;
  });
  return best ? { model: model, cls: best, path: found.path } : null;
}

function analyzeTemplate(doc, settings, root) {
  var needs = [];
  var project = projectFor(doc.path, root, needs);
  var owner = project.angular ? ownerOfTemplate(doc.path, needs) : null;
  var ctx;
  if (owner) ctx = templateContext(owner.model, owner.cls, owner.path, needs, project, settings);
  else {
    // in an Angular project but with no class found: Angular syntax, nothing to check it against
    var looksAngular = project.angular && !/(^|\/)index\.html?$/.test(doc.path) && /\{\{|@(if|for|switch|defer|let)\b|\*ng[A-Z]|\[[\w.]+\]=|\(\w+\)=/.test(doc.text);
    // outside a recognised project: Angular's colours only for what can be nothing else, and no problems reported
    var unmistakable = !project.angular && /@(if|for|switch|defer)\s*\(|\*ng[A-Z]\w*=|<ng-(container|template|content)\b|\[\(ngModel\)\]/.test(doc.text);
    ctx = { angular: looksAngular || unmistakable, component: null, known: null, standalone: false, quiet: unmistakable };
  }
  var styles = [];
  ctx.styles = function (s, e) { styles.push([s, e]); };
  var r = parseTemplate(doc.text, 0, doc.text.length, ctx);
  var tokens = r.tokens;
  var diagnostics = ctx.quiet ? [] : r.diagnostics;
  var folding = r.folding;
  if (styles.length) {
    styles.forEach(function (st) {
      var cr = parseCss(doc.text, st[0], st[1], { scss: false });
      tokens = tokens.concat(cr.tokens);
      diagnostics = diagnostics.concat(cr.diagnostics);
      folding = folding.concat(cr.folding);
    });
    tokens.sort(function (a, b) { return a[0] - b[0] || b[1] - a[1]; });
  }
  return { project: project, owner: owner, ctx: ctx, template: r, tokens: tokens, diagnostics: diagnostics, folding: folding, symbols: r.symbols, needs: needs };
}

function analyzeStyles(doc, settings, root) {
  var needs = [];
  var scss = /\.(scss|less)$/.test(doc.path);
  var r = parseCss(doc.text, 0, doc.text.length, { scss: scss, warnDeep: !settings || settings['diagnostics.ngDeep'] !== false });
  return { tokens: r.tokens, diagnostics: r.diagnostics, folding: r.folding, symbols: r.symbols, needs: needs, css: r };
}

var analyses = new Map(); // uri → { version, language, result }
function analysisFor(doc, settings, root) {
  var hit = analyses.get(doc.uri);
  var lang = languageOf(doc);
  if (hit && hit.version === doc.version && hit.language === lang && hit.root === root && hit.filesStamp === filesStamp(hit.result.needsSeen)) return hit.result;
  var result = lang === 'angular-html' ? analyzeTemplate(doc, settings, root) : lang === 'scss' || lang === 'css' ? analyzeStyles(doc, settings, root) : analyzeTypeScript(doc, settings, root);
  result.language = lang;
  result.needsSeen = seenFiles(result);
  analyses.set(doc.uri, { version: doc.version, language: lang, root: root, result: result, filesStamp: filesStamp(result.needsSeen) });
  return result;
}
/** The files an analysis read through documents.file, so a change in one of them makes it stale. */
function seenFiles(result) {
  var out = [];
  if (result.project && result.project.tsconfigPath) out.push(result.project.tsconfigPath);
  if (result.owner) out.push(result.owner.path);
  (result.needs || []).forEach(function (p) { out.push(p); });
  return out;
}
function filesStamp(paths) {
  if (!paths || !paths.length) return '';
  return paths.map(function (p) { var t = look(p); return t === undefined ? 'u' : t === null ? 'n' : String(t.length) + ':' + hashText(t); }).join('|');
}
function hashText(t) {
  var h = 0;
  for (var i = 0; i < t.length; i += Math.max(1, Math.floor(t.length / 512))) h = (h * 31 + t.charCodeAt(i)) | 0;
  return h;
}

/** JSDoc into the light Markdown the app shows. */
function cleanDoc(raw) {
  if (!raw) return '';
  var body = String(raw.v || raw).replace(/^\/\*\*/, '').replace(/\*\/$/, '');
  var lines = body.split('\n').map(function (l) { return l.replace(/^\s*\* ?/, ''); });
  var text = lines.join('\n').trim()
    .replace(/\{@link\s+([^}\s|]*)(?:[\s|]+([^}]*))?\}/g, function (_, target, label) { return '`' + (label || target) + '`'; })
    .replace(/<\/?(?:p|br)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  var parts = text.split(/\n(?=@)/);
  var main = parts.shift() || '';
  var tags = parts.map(function (p) {
    var m = /^@(\w+)\s*([\s\S]*)$/.exec(p.trim());
    if (!m) return p;
    var rest = m[2].replace(/\s+/g, ' ').trim();
    if (m[1] === 'param') {
      var pm = /^(\{[^}]*\}\s*)?([\w$.[\]]+)\s*-?\s*(.*)$/.exec(rest);
      return pm ? '**Param** `' + pm[2] + '`' + (pm[3] ? ' — ' + pm[3] : '') : '**Param** ' + rest;
    }
    if (m[1] === 'returns' || m[1] === 'return') return '**Returns** ' + rest;
    if (m[1] === 'throws') return '**Throws** ' + rest;
    if (m[1] === 'deprecated') return '**Deprecated** ' + rest;
    if (m[1] === 'example') return '**Example** `' + rest + '`';
    return '**' + m[1] + '** ' + rest;
  });
  return (main.trim() + (tags.length ? '\n\n' + tags.join('\n') : '')).trim();
}

/* ------------------------------------------------------------------------ */
/* What Angular's own names mean, for hover and completion                   */
/* ------------------------------------------------------------------------ */

var NG_DOCS = {
  Component: 'Marks a class as an Angular component: its `selector`, its template (`templateUrl` or `template`), its styles and what its template `imports`.',
  Directive: 'Marks a class as a directive: behaviour added to the elements its `selector` matches.',
  Pipe: 'Marks a class as a pipe: a value transformed in a template with `| name`.',
  Injectable: 'Marks a class as something the injector can create. `providedIn: \'root\'` makes one instance for the whole app.',
  NgModule: 'Groups declarations, imports and providers — the way before standalone components.',
  Input: 'A property the parent sets with `[name]="…"`. Prefer the `input()` function in new code.',
  Output: 'An event the parent listens to with `(name)="…"`. Prefer the `output()` function in new code.',
  HostListener: 'Runs the method when the host element fires the event.',
  HostBinding: 'Binds a property of the host element to this one.',
  ViewChild: 'The first element or directive in the view that matches. Prefer `viewChild()`.',
  input: '`input<T>(initial?)` — a signal the parent sets with `[name]`. `input.required<T>()` must be given.',
  output: '`output<T>()` — an event the parent listens to with `(name)`. `emit(value)` sends one.',
  model: '`model<T>()` — a two-way input: the parent binds it with `[(name)]`, the component writes it with `set`.',
  signal: '`signal(value)` — a value that tells whoever reads it when it changes. Read with `x()`, write with `set` and `update`.',
  computed: '`computed(() => …)` — a signal worked out from others, recalculated only when they change.',
  effect: '`effect(() => …)` — runs again whenever a signal it read changes. For side effects, not for deriving state.',
  linkedSignal: '`linkedSignal(() => …)` — a writable signal that resets when its source changes.',
  inject: '`inject(Token)` — the instance the injector has for a token. Only while the class is being created: in a field or the constructor.',
  viewChild: '`viewChild(locator)` — a signal of the first match in the view. `viewChild.required` when it is always there.',
  viewChildren: '`viewChildren(locator)` — a signal of every match in the view.',
  contentChild: '`contentChild(locator)` — a signal of the first match in the projected content.',
  resource: '`resource({ params, loader })` — an async value as signals: `value()`, `isLoading()`, `error()`.',
  httpResource: '`httpResource(() => url)` — an HTTP GET as a resource, refetched when the URL signal changes.',
  toSignal: '`toSignal(observable$)` — an Observable read as a signal.',
  toObservable: '`toObservable(signal)` — a signal as an Observable.',
  takeUntilDestroyed: 'Completes the Observable when the component (or the injection context) is destroyed.',
  ChangeDetectionStrategy: '`OnPush` checks the component only when an input changes, an event fires in it, or a signal it reads changes.',
  provideRouter: 'Registers the router with these routes.',
  provideHttpClient: 'Makes `HttpClient` available. `withInterceptors([...])` adds functional interceptors.',
  provideZonelessChangeDetection: 'Change detection without zone.js: driven by signals, events and `markForCheck`.',
  bootstrapApplication: 'Starts the app with a standalone root component and its providers.',
};
var BLOCK_DOCS = {
  if: '`@if (condition) { … } @else if (…) { … } @else { … }` — shows a part of the template when the condition holds. `; as name` keeps the value.',
  'else if': 'Another condition, tried when the ones before it failed.',
  else: 'What shows when no condition held.',
  for: '`@for (item of items; track item.id) { … } @empty { … }` — repeats for each item. `track` says what identifies one; `$index`, `$first`, `$last`, `$even`, `$odd`, `$count` are there too.',
  empty: 'What shows when the @for has nothing to repeat.',
  switch: '`@switch (value) { @case (a) { … } @default { … } }`',
  case: 'Shows when the @switch value equals this one.',
  default: 'Shows when no @case matched.',
  defer: '`@defer (on viewport) { … }` — loads what is inside later, in its own chunk: `on idle | viewport | interaction | hover | immediate | timer(2s)`, `when condition`, `prefetch on …`.',
  placeholder: 'What shows before the @defer starts loading. `(minimum 500ms)` keeps it up at least that long.',
  loading: 'What shows while the @defer loads. `(after 100ms; minimum 1s)`.',
  error: 'What shows when the @defer failed to load.',
  let: '`@let name = expression;` — a name for a value, for the rest of the block it is in.',
};
var PIPE_DOCS = {
  async: '`obs$ | async` — the latest value of an Observable or Promise, subscribed and unsubscribed for you.',
  date: '`d | date:\'short\'` — a date in the locale\'s format: short, medium, long, full, or a pattern.',
  json: '`x | json` — the value as JSON, for debugging.',
  uppercase: 'Text in capitals.', lowercase: 'Text in small letters.', titlecase: 'Each Word Capitalised.',
  currency: '`n | currency:\'EUR\'` — a number as money.', percent: '`n | percent` — 0.25 as 25%.',
  number: '`n | number:\'1.0-2\'` — a number with its digits: minInteger.minFraction-maxFraction.',
  slice: '`list | slice:0:5` — part of an array or a string.', keyvalue: '`obj | keyvalue` — an object as { key, value } pairs, for @for.',
  i18nPlural: 'The text for a count from a map of plural forms.', i18nSelect: 'The text for a value from a map.',
};
var HTML_EVENTS = 'click dblclick input change submit keydown keyup keypress focus blur mouseenter mouseleave mousedown mouseup mousemove scroll load error contextmenu dragstart drop'.split(' ');

/* ------------------------------------------------------------------------ */
/* Completion                                                                */
/* ------------------------------------------------------------------------ */

var TS_SNIPPETS = [
  { label: 'a-component', detail: 'Standalone component', template: "@Component({\n\tselector: '${app-name}',\n\timports: [],\n\ttemplateUrl: './${name}.component.html',\n\tstyleUrl: './${name}.component.scss',\n\tchangeDetection: ChangeDetectionStrategy.OnPush,\n})\nexport class ${Name}Component {\n\t${}\n}", where: 'top' },
  { label: 'a-service', detail: 'Injectable service', template: "@Injectable({ providedIn: 'root' })\nexport class ${Name}Service {\n\tprivate readonly http = inject(HttpClient);\n\t${}\n}", where: 'top' },
  { label: 'a-directive', detail: 'Directive', template: "@Directive({\n\tselector: '[${appName}]',\n})\nexport class ${Name}Directive {\n\t${}\n}", where: 'top' },
  { label: 'a-pipe', detail: 'Pipe', template: "@Pipe({ name: '${name}' })\nexport class ${Name}Pipe implements PipeTransform {\n\ttransform(value: ${unknown}): ${unknown} {\n\t\treturn value;\n\t}\n}", where: 'top' },
  { label: 'a-guard', detail: 'Functional route guard', template: 'export const ${name}Guard: CanActivateFn = (route, state) => {\n\t${}\n\treturn true;\n};', where: 'top' },
  { label: 'a-interceptor', detail: 'Functional HTTP interceptor', template: 'export const ${name}Interceptor: HttpInterceptorFn = (req, next) => {\n\t${}\n\treturn next(req);\n};', where: 'top' },
  { label: 'a-resolver', detail: 'Functional resolver', template: 'export const ${name}Resolver: ResolveFn<${unknown}> = (route, state) => {\n\t${}\n};', where: 'top' },
  { label: 'a-routes', detail: 'Routes', template: "export const routes: Routes = [\n\t{ path: '${}', loadComponent: () => import('./${page}').then((m) => m.${Page}) },\n];", where: 'top' },
  { label: 'a-input', detail: 'input()', template: '${name} = input<${string}>(${});', where: 'member' },
  { label: 'a-input-required', detail: 'input.required()', template: '${name} = input.required<${string}>();', where: 'member' },
  { label: 'a-output', detail: 'output()', template: '${name} = output<${void}>();', where: 'member' },
  { label: 'a-model', detail: 'model() — two-way', template: '${name} = model<${string}>(${});', where: 'member' },
  { label: 'a-signal', detail: 'signal()', template: '${name} = signal<${string}>(${});', where: 'member' },
  { label: 'a-computed', detail: 'computed()', template: '${name} = computed(() => ${});', where: 'member' },
  { label: 'a-effect', detail: 'effect() in the constructor', template: 'constructor() {\n\teffect(() => {\n\t\t${}\n\t});\n}', where: 'member' },
  { label: 'a-inject', detail: 'inject()', template: 'private readonly ${name} = inject(${Service});', where: 'member' },
  { label: 'a-viewchild', detail: 'viewChild()', template: '${name} = viewChild<ElementRef>(\'${ref}\');', where: 'member' },
  { label: 'ngOnInit', detail: 'OnInit', template: 'ngOnInit(): void {\n\t${}\n}', where: 'member' },
  { label: 'ngOnDestroy', detail: 'OnDestroy', template: 'ngOnDestroy(): void {\n\t${}\n}', where: 'member' },
  { label: 'ngOnChanges', detail: 'OnChanges', template: 'ngOnChanges(changes: SimpleChanges): void {\n\t${}\n}', where: 'member' },
  { label: 'ngAfterViewInit', detail: 'AfterViewInit', template: 'ngAfterViewInit(): void {\n\t${}\n}', where: 'member' },
  { label: 'a-describe', detail: 'TestBed spec', template: "describe('${Name}', () => {\n\tbeforeEach(async () => {\n\t\tawait TestBed.configureTestingModule({ imports: [${Name}] }).compileComponents();\n\t});\n\n\tit('${creates}', () => {\n\t\tconst fixture = TestBed.createComponent(${Name});\n\t\texpect(fixture.componentInstance).toBeTruthy();\n\t});\n});", where: 'top' },
  { label: 'log', detail: 'console.log', template: 'console.log(${});', where: 'statement' },
  { label: 'fori', detail: 'for (let i …)', template: 'for (let ${i} = 0; ${i} < ${n}; ${i}++) {\n\t${}\n}', where: 'statement' },
  { label: 'forof', detail: 'for (const x of xs)', template: 'for (const ${item} of ${items}) {\n\t${}\n}', where: 'statement' },
  { label: 'tryc', detail: 'try … catch', template: 'try {\n\t${}\n} catch (error) {\n\tconsole.error(error);\n}', where: 'statement' },
  { label: 'subscribe', detail: '.pipe(takeUntilDestroyed()).subscribe', template: '.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((${value}) => {\n\t${}\n});', where: 'statement' },
];
var TS_KEYWORD_ITEMS = 'const let var function class interface type enum import export return if else for while switch case break continue new this async await try catch finally throw typeof instanceof readonly private protected public static implements extends of in as satisfies keyof void null undefined true false'.split(' ');

function camelMatch(label, prefix) {
  var humps = label.replace(/[a-z0-9_$]/g, '');
  return prefix.length > 1 && prefix === prefix.toUpperCase() && humps.indexOf(prefix) === 0;
}
function filterItems(items, prefix) {
  var lower = prefix.toLowerCase();
  var seen = Object.create(null);
  return items.filter(function (it) {
    if (seen[it.label]) return false;
    seen[it.label] = true;
    if (!prefix) return true;
    var l = it.label.toLowerCase();
    return l.indexOf(lower) === 0 || l.replace(/^[@\[(*#]+/, '').indexOf(lower) === 0 || camelMatch(it.label, prefix);
  });
}

function itemForDecl(model, d, boost) {
  var type = {
    method: 'method', constructor: 'method', property: 'property', constant: 'constant', enumMember: 'enum', variable: 'variable',
    parameter: 'variable', class: 'class', interface: 'interface', enum: 'enum', type: 'type', typeParameter: 'type', function: 'function',
    namespace: 'namespace', import: 'variable',
  }[d.kind] || 'variable';
  if (d.kind === 'import') type = /^[A-Z]/.test(d.name) ? 'class' : 'function';
  var item = { label: d.name, type: type, detail: d.type || '', boost: boost || 0 };
  if (d.kind === 'method' || d.kind === 'function' || d.isArrow) {
    var ps = paramNames(model, d);
    item.detail = '(' + ps.join(', ') + ')' + (d.type ? ': ' + d.type : '');
    item.apply = d.name + (ps.length ? '(' : '()');
  }
  if (d.angular && d.angular.signal) item.detail = (d.angular.input ? 'input' : d.angular.model ? 'model' : 'signal') + (d.angular.type ? '<' + d.angular.type + '>' : '');
  if (d.kind === 'import') item.detail = "from '" + (d.importInfo && d.importInfo.from || '') + "'";
  var doc = d.doc ? cleanDoc(d.doc) : NG_DOCS[d.name] || '';
  if (doc) item.info = doc;
  return item;
}

function completeTs(doc, analysis, offset, settings) {
  var text = doc.text;
  var model = analysis.model;
  // inside an inline template: the template's completion
  for (var t = 0; t < (analysis.templates || []).length; t += 1) {
    var tpl = analysis.templates[t];
    if (offset >= tpl.range.from && offset <= tpl.range.to) return completeTemplate(text, tpl.result, tpl.ctx, offset, tpl.range.from);
  }
  var start = offset;
  while (start > 0 && isIdPart(text[start - 1])) start -= 1;
  var prefix = text.slice(start, offset);
  var before = start;
  while (before > 0 && (text[before - 1] === ' ' || text[before - 1] === '\t')) before -= 1;
  var trigger = text[before - 1];
  // not inside a string or a comment
  for (var c = 0; c < model.comments.length; c += 1) if (offset > model.comments[c].s && offset < model.comments[c].e) return null;
  for (var k = 0; k < model.toks.length; k += 1) {
    var tk = model.toks[k];
    if (tk.s >= offset) break;
    if ((tk.k === 'str' || tk.k === 'regex') && offset > tk.s && offset < tk.e) return null;
  }
  var scope = model.scopeAtOffset(offset);
  var items = [];
  if (trigger === '.') {
    // this.x: the members of the class around the caret
    var w = before - 1;
    var ownerEnd = w;
    while (w > 0 && isIdPart(text[w - 1])) w -= 1;
    var owner = text.slice(w, ownerEnd);
    if (owner === 'this') {
      var cls = model.enclosingClass(scope);
      if (cls) (cls.members || []).forEach(function (id) { var d = model.decls[id]; if (d.kind !== 'constructor') items.push(itemForDecl(model, d, d.angular && d.angular.signal ? 2 : 0)); });
    } else {
      var oid = model.lookup(owner, scope);
      var od = oid !== undefined ? model.decls[oid] : null;
      if (od && od.members) od.members.forEach(function (id) { items.push(itemForDecl(model, model.decls[id], 0)); });
      // a signal's own API
      var pd = null;
      if (owner) {
        var cls2 = model.enclosingClass(scope);
        var mid = cls2 ? model.memberOf(cls2, owner) : undefined;
        pd = mid !== undefined ? model.decls[mid] : od;
      }
      if (pd && pd.angular && pd.angular.signal && !pd.angular.input) {
        ['set', 'update', 'asReadonly'].forEach(function (n) { items.push({ label: n, type: 'method', detail: 'WritableSignal', apply: n + '(' }); });
      }
      if (pd && pd.angular && pd.angular.output) items.push({ label: 'emit', type: 'method', detail: 'OutputEmitterRef', apply: 'emit(' });
    }
    return { from: start, items: filterItems(items, prefix) };
  }
  if (trigger === '@') {
    Object.keys(NG_DOCS).filter(function (n) { return /^[A-Z]/.test(n) && n !== 'ChangeDetectionStrategy'; }).forEach(function (n) { items.push({ label: n, type: 'class', detail: '@angular/core', info: NG_DOCS[n], apply: n + '(' }); });
    return { from: start, items: filterItems(items, prefix) };
  }
  // names in scope, nearest first
  var seenNames = Object.create(null);
  for (var s = scope; s >= 0; s = model.scopes[s].parent) {
    var sc = model.scopes[s];
    if (sc.kind === 'class') continue;
    Object.keys(sc.names).forEach(function (name) {
      if (seenNames[name]) return;
      seenNames[name] = true;
      var d = model.decls[sc.names[name]];
      if (d.tok >= 0 && d.from >= start && d.from <= offset) return;
      items.push(itemForDecl(model, d, s === scope ? 3 : s === 0 ? 0 : 2));
    });
  }
  var inClassBody = model.scopes[scope].kind === 'class';
  var where = inClassBody ? 'member' : scope === 0 ? 'top' : 'statement';
  if (!inClassBody) {
    ['signal', 'computed', 'effect', 'inject', 'input', 'output', 'model', 'linkedSignal', 'viewChild', 'toSignal'].forEach(function (n) {
      if (!seenNames[n]) items.push({ label: n, type: 'function', detail: '@angular/core — import it', info: NG_DOCS[n] || '', boost: -1 });
    });
  }
  TS_KEYWORD_ITEMS.forEach(function (kw) { items.push({ label: kw, type: 'keyword', boost: -2 }); });
  Object.keys(KNOWN_GLOBALS).forEach(function (g) { if (!seenNames[g]) items.push({ label: g, type: KNOWN_GLOBALS[g] === 'function' ? 'function' : KNOWN_GLOBALS[g] === 'class' || KNOWN_GLOBALS[g] === 'type' ? 'class' : 'variable', boost: -3 }); });
  if (!settings || settings['completion.snippets'] !== false) {
    TS_SNIPPETS.forEach(function (sn) {
      if (sn.where !== where && !(where === 'statement' && sn.where === 'top' && false)) return;
      items.push({ label: sn.label, type: 'text', detail: sn.detail, snippet: sn.template, boost: -1 });
    });
  }
  return { from: start, items: filterItems(items, prefix) };
}

/** Completion in a template: elements, attributes and bindings, members and locals, pipes, blocks. */
function completeTemplate(text, result, ctx, offset, rangeFrom) {
  var start = offset;
  while (start > rangeFrom && /[\w$-]/.test(text[start - 1])) start -= 1;
  var prefix = text.slice(start, offset);
  var items = [];
  var known = ctx && ctx.known;
  var component = ctx && ctx.component;
  var ch = text[start - 1];
  // inside a tag?
  var el = null;
  for (var e = 0; e < result.elements.length; e += 1) {
    var x = result.elements[e];
    if (offset > x.s && offset <= x.e && (x.e === 0 || offset < x.e)) el = x;
  }
  var inValue = el && el.attrs.some(function (a) { return a.vs >= 0 && offset >= a.vs && offset <= a.ve; });
  var inInterp = false;
  var lastOpen = text.lastIndexOf('{{', offset);
  if (lastOpen >= rangeFrom) {
    var lastClose = text.lastIndexOf('}}', offset - 1);
    inInterp = lastClose < lastOpen;
  }
  if (ch === '<' || ch === '/' && text[start - 2] === '<') {
    var close = ch === '/';
    if (close) {
      // the element left open nearest the caret
      for (var q = result.elements.length - 1; q >= 0; q -= 1) {
        var open = result.elements[q];
        if (open.s < offset && (!open.end || open.end >= offset) && !VOID_ELEMENTS.has(open.name)) { items.push({ label: open.name, type: 'type', apply: open.name + '>', boost: 5 }); break; }
      }
    }
    (known ? known.directives : []).forEach(function (d) {
      d.parsed.forEach(function (p) { if (p.element) items.push({ label: p.element, type: 'class', detail: d.name, info: d.doc || '', boost: 3 }); });
    });
    if (known) Object.keys(known.elements).forEach(function (n) { items.push({ label: n, type: 'class', detail: known.elements[n], boost: 2 }); });
    ['ng-container', 'ng-template', 'ng-content'].forEach(function (n) { items.push({ label: n, type: 'keyword', boost: 1 }); });
    HTML_ELEMENTS.forEach(function (n) { items.push({ label: n, type: 'type' }); });
    return { from: start, items: filterItems(items, prefix) };
  }
  if (!inValue && !inInterp && el && offset > el.nameEnd) {
    // attribute names: what the element's component or directives take, then Angular's own
    var from = start;
    while (from > el.nameEnd && /[[(*#\]]/.test(text[from - 1])) from -= 1;
    var lead = text.slice(from, start);
    (el.matched || []).forEach(function (d) {
      (d.inputs || []).forEach(function (inp) { items.push({ label: '[' + inp.alias + ']', type: 'property', detail: (inp.required ? 'required input' : 'input') + ' of ' + d.name, apply: '[' + inp.alias + ']=""', boost: inp.required ? 6 : 4 }); });
      (d.outputs || []).forEach(function (out) { items.push({ label: '(' + out.alias + ')', type: 'event', detail: 'output of ' + d.name, apply: '(' + out.alias + ')=""', boost: 4 }); });
      (d.inputs || []).filter(function (inp) { return inp.model; }).forEach(function (inp) { items.push({ label: '[(' + inp.alias + ')]', type: 'property', detail: 'model of ' + d.name, apply: '[(' + inp.alias + ')]=""', boost: 5 }); });
    });
    HTML_EVENTS.forEach(function (ev) { items.push({ label: '(' + ev + ')', type: 'event', apply: '(' + ev + ')=""', boost: -1 }); });
    ['class', 'style', 'id', 'disabled', 'hidden', 'title'].forEach(function (p) { items.push({ label: '[' + p + ']', type: 'property', apply: '[' + p + ']=""', boost: -2 }); });
    items.push({ label: '[class.]', type: 'property', snippet: '[class.${name}]="${}"', detail: 'a class while true' });
    items.push({ label: '[style.]', type: 'property', snippet: '[style.${prop}]="${}"', detail: 'a style from a value' });
    items.push({ label: '#ref', type: 'variable', snippet: '#${ref}', detail: 'template reference' });
    if (known) Object.keys(known.attrs).forEach(function (a) {
      if (/^ng(If|For|ForOf|SwitchCase|SwitchDefault|TemplateOutlet)$/.test(a)) items.push({ label: '*' + a, type: 'keyword', apply: '*' + a + '=""', detail: known.attrs[a] });
      else items.push({ label: '[' + a + ']', type: 'property', apply: '[' + a + ']=""', detail: known.attrs[a] });
    });
    if (known && known.forms) items.push({ label: '[(ngModel)]', type: 'property', apply: '[(ngModel)]=""', detail: 'FormsModule', boost: 2 });
    return { from: from, items: filterItems(items, lead + prefix) };
  }
  if (inValue || inInterp || result.exprAt && result.exprAt(offset)) {
    // after a | : pipes
    var b = start;
    while (b > rangeFrom && /\s/.test(text[b - 1])) b -= 1;
    if (text[b - 1] === '|' && text[b - 2] !== '|') {
      Object.keys(known ? known.pipes : {}).forEach(function (p) { items.push({ label: p, type: 'function', detail: known.pipes[p].library || known.pipes[p].name || '', info: PIPE_DOCS[p] || '' }); });
      if (!known || !known.complete) BUILTIN_PIPES.forEach(function (p) { items.push({ label: p, type: 'function', info: PIPE_DOCS[p] || '', boost: -1 }); });
      return { from: start, items: filterItems(items, prefix) };
    }
    if (ch === '.') return { from: start, items: [] };
    if (component) Object.keys(component.members).forEach(function (n) {
      var m = component.members[n];
      if (m.visibility === 'private' || m.isStatic) return;
      items.push({ label: n, type: m.kind === 'method' ? 'method' : 'property', detail: m.signal ? 'signal' + (m.type ? ' ' + m.type : '') : m.type, apply: m.signal || m.kind === 'method' ? n + '()' : undefined, boost: 2, info: m.doc || '' });
    });
    result.locals.forEach(function (l) { if (l.from < offset) items.push({ label: l.name, type: 'variable', detail: 'template ' + (l.kind === 'ref' ? 'reference' : 'variable'), boost: 3 }); });
    if (el && el.attrs.some(function (a) { return a.kind === 'event' && offset >= a.vs && offset <= a.ve; })) items.push({ label: '$event', type: 'variable', boost: 4 });
    ['$index', '$first', '$last', '$even', '$odd', '$count'].forEach(function (n) { items.push({ label: n, type: 'variable', boost: -1 }); });
    return { from: start, items: filterItems(items, prefix.replace(/^-+/, '')) };
  }
  if (ch === '@') {
    [['if', '@if (${condition}) {\n\t${}\n}'], ['for', '@for (${item} of ${items}; track ${item}.id) {\n\t${}\n} @empty {\n\t\n}'], ['switch', '@switch (${value}) {\n\t@case (${a}) {\n\t\t${}\n\t}\n\t@default {\n\t}\n}'],
      ['defer', '@defer (on ${viewport}) {\n\t${}\n} @placeholder {\n\t\n}'], ['let', '@let ${name} = ${value};'], ['else', '@else {\n\t${}\n}'], ['else if', '@else if (${condition}) {\n\t${}\n}'], ['empty', '@empty {\n\t${}\n}'],
      ['case', '@case (${value}) {\n\t${}\n}'], ['default', '@default {\n\t${}\n}'], ['placeholder', '@placeholder {\n\t${}\n}'], ['loading', '@loading {\n\t${}\n}'], ['error', '@error {\n\t${}\n}']].forEach(function (b2) {
      items.push({ label: b2[0], type: 'keyword', detail: '@' + b2[0], info: BLOCK_DOCS[b2[0]] || '', snippet: b2[1].slice(1) });
    });
    return { from: start, items: filterItems(items, prefix) };
  }
  return null;
}

/* ------------------------------------------------------------------------ */
/* Where things are, and what they are                                       */
/* ------------------------------------------------------------------------ */

function tokenIndexAt(model, offset) {
  var toks = model.toks;
  var lo = 0;
  var hi = toks.length - 1;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (toks[mid].e < offset) lo = mid + 1;
    else if (toks[mid].s > offset) hi = mid - 1;
    else return mid;
  }
  return -1;
}

/** Where a declaration is: a place in this file, or a file and a name elsewhere. */
function declTarget(model, d, project) {
  if (d.kind === 'import' && d.importInfo) {
    var candidates = resolveModule(d.importInfo.from, model.path, project);
    var symbol = d.imported === 'default' || d.imported === '*' ? undefined : d.imported;
    return { open: { candidates: candidates, symbol: symbol, label: d.importInfo.from } };
  }
  return { from: d.from, to: d.to };
}

function definitionTs(doc, analysis, offset) {
  var model = analysis.model;
  for (var t = 0; t < (analysis.templates || []).length; t += 1) {
    var tpl = analysis.templates[t];
    if (offset >= tpl.range.from && offset <= tpl.range.to) return definitionTemplate(tpl.result, offset, doc.path);
  }
  var idx = tokenIndexAt(model, offset);
  if (idx < 0) return null;
  var tok = model.toks[idx];
  if (tok.k === 'str') {
    var s = model.strings.filter(function (x) { return x.tok === idx; })[0];
    if (!s) return null;
    if (s.kind === 'module') return { open: { candidates: resolveModule(s.value, doc.path, analysis.project), label: s.value } };
    return { open: { candidates: [join(dirname(doc.path), s.value)], label: s.value } };
  }
  if (tok.k !== 'id') return null;
  var id = model.refs[idx];
  if (id === undefined) return null;
  var d = model.decls[id];
  if (model.roles[idx] === 'decl' && d.kind !== 'import') return { references: referencesTs(model, offset) };
  if (d.paramDecl !== undefined && model.roles[idx] !== 'decl') d = model.decls[d.paramDecl] || d;
  return declTarget(model, d, analysis.project);
}

function referencesTs(model, offset) {
  var idx = tokenIndexAt(model, offset);
  if (idx < 0) return [];
  var tok = model.toks[idx];
  if (tok.k !== 'id') return [];
  var id = model.refs[idx];
  var out = [];
  if (id === undefined) {
    var role = model.roles[idx];
    model.toks.forEach(function (t, i) {
      if (t.k === 'id' && t.v === tok.v && model.refs[i] === undefined && model.roles[i] === role) out.push({ from: t.s, to: t.e, write: false });
    });
    return out;
  }
  // a constructor parameter property is one thing under two declarations
  var ids = [id];
  var d = model.decls[id];
  if (d.paramDecl !== undefined) ids.push(d.paramDecl);
  model.decls.forEach(function (x) { if (x.paramDecl === id) ids.push(x.id); });
  for (var r in model.refs) {
    if (ids.indexOf(model.refs[r]) < 0) continue;
    var t2 = model.toks[r];
    var nx = model.toks[Number(r) + 1];
    var write = model.roles[r] === 'decl' || Boolean(nx && (nx.v === '=' || /^[+\-*/%&|^]=$|^\?\?=$|^\|\|=$|^&&=$/.test(nx.v) || nx.v === '++' || nx.v === '--'));
    out.push({ from: t2.s, to: t2.e, write: write });
  }
  model.decls.forEach(function (x) {
    if (ids.indexOf(x.id) >= 0 && x.tok < 0 && x.from !== x.to) out.push({ from: x.from, to: x.to, write: true });
  });
  out.sort(function (a, b) { return a.from - b.from; });
  return out.filter(function (r2, i) { return i === 0 || r2.from !== out[i - 1].from; });
}

function refAt(result, offset) {
  var best = null;
  result.refs.forEach(function (r) { if (offset >= r.from && offset <= r.to && (!best || r.to - r.from < best.to - best.from)) best = r; });
  if (best) return best;
  // a declaration of a template variable
  result.locals.forEach(function (l) { if (l.from >= 0 && offset >= l.from && offset <= l.to) best = { from: l.from, to: l.to, name: l.name, kind: 'local', target: l, declaration: true }; });
  return best;
}

function definitionTemplate(result, offset, path) {
  var r = refAt(result, offset);
  if (!r) return null;
  if (r.kind === 'local') {
    if (r.declaration) return { references: referencesTemplate(result, offset) };
    if (r.target && r.target.from >= 0) return { from: r.target.from, to: r.target.to };
    return null;
  }
  var target = r.target;
  if (!target) return null;
  if (target.file) {
    if (target.file === path) return { from: target.from, to: target.to };
    return { open: { candidates: [target.file], from: target.from, to: target.to, label: target.name } };
  }
  return null;
}

function referencesTemplate(result, offset) {
  var r = refAt(result, offset);
  if (!r) return [];
  var out = [];
  if (r.kind === 'local') {
    var target = r.target;
    if (target.from >= 0) out.push({ from: target.from, to: target.to, write: true });
    result.refs.forEach(function (x) { if (x.kind === 'local' && x.target === target) out.push({ from: x.from, to: x.to, write: false }); });
  } else if (r.kind === 'member' || r.kind === 'pipe') {
    result.refs.forEach(function (x) { if (x.kind === r.kind && x.name === r.name) out.push({ from: x.from, to: x.to, write: false }); });
  } else if (r.kind === 'element' || r.kind === 'element-close') {
    result.refs.forEach(function (x) { if ((x.kind === 'element' || x.kind === 'element-close') && x.name === r.name) out.push({ from: x.from, to: x.to, write: false }); });
  }
  return out;
}

function signatureTs(model, d) {
  var name = d.name;
  var a = d.angular || {};
  switch (d.kind) {
    case 'class': {
      var head = (d.abstract ? 'abstract ' : '') + 'class ' + name + (d.extendsName ? ' extends ' + d.extendsName : '') + (d.implementsNames && d.implementsNames.length ? ' implements ' + d.implementsNames.join(', ') : '');
      if (d.angular) {
        var m = d.angular;
        var lines = ['@' + m.decorator + (m.selector ? "({ selector: '" + m.selector + "' })" : m.pipeName ? "({ name: '" + m.pipeName + "' })" : m.providedIn ? "({ providedIn: '" + m.providedIn + "' })" : '()'), head];
        if (m.inputs && m.inputs.length) lines.push('inputs: ' + m.inputs.map(function (x) { return x.alias + (x.required ? '!' : ''); }).join(', '));
        if (m.outputs && m.outputs.length) lines.push('outputs: ' + m.outputs.map(function (x) { return x.alias; }).join(', '));
        return lines.join('\n');
      }
      return head;
    }
    case 'interface': return 'interface ' + name;
    case 'enum': return 'enum ' + name;
    case 'type': return 'type ' + name + ' = ' + (d.type || '').replace(/\s+/g, ' ').slice(0, 160);
    case 'function': return 'function ' + name + '(' + paramNames(model, d).join(', ') + ')' + (d.type && !d.isArrow ? ': ' + d.type : '');
    case 'method': return (d.isStatic ? 'static ' : '') + (d.accessor ? d.accessor + ' ' : '') + name + '(' + paramNames(model, d).join(', ') + ')' + (d.type ? ': ' + d.type : '');
    case 'constructor': return 'constructor(' + paramNames(model, d).join(', ') + ')';
    case 'property': {
      var kind = a.model ? 'model' : a.input ? (a.signal ? 'input' : '@Input()') : a.output ? (a.decorated ? '@Output()' : 'output') : a.inject ? 'inject' : a.signal ? (a.fn || 'signal') : '';
      var vis = d.visibility && d.visibility !== 'public' ? d.visibility + ' ' : '';
      return vis + (d.readonly ? 'readonly ' : '') + name + (d.type ? ': ' + d.type : d.initText ? ' = ' + d.initText.replace(/\s+/g, ' ').slice(0, 100) : '') + (kind ? '\n' + kind + (a.type ? '<' + a.type + '>' : '') + (a.required ? ' — required' : '') + (a.alias && a.alias !== name ? " — bound as '" + a.alias + "'" : '') : '');
    }
    case 'parameter': return '(parameter) ' + name + (d.type ? ': ' + d.type : '');
    case 'constant': case 'variable': return (d.keyword || (d.kind === 'constant' ? 'const' : 'let')) + ' ' + name + (d.type ? ': ' + d.type : '');
    case 'enumMember': return name;
    case 'typeParameter': return '(type parameter) ' + name;
    case 'namespace': return 'namespace ' + name;
    case 'import': return "import { " + (d.imported === name || d.imported === 'default' ? name : d.imported + ' as ' + name) + " } from '" + (d.importInfo ? d.importInfo.from : '') + "'";
    default: return name;
  }
}

function hoverTs(doc, analysis, offset) {
  var model = analysis.model;
  for (var t = 0; t < (analysis.templates || []).length; t += 1) {
    var tpl = analysis.templates[t];
    if (offset >= tpl.range.from && offset <= tpl.range.to) return hoverTemplate(doc.text, tpl.result, tpl.ctx, offset);
  }
  var idx = tokenIndexAt(model, offset);
  if (idx < 0) return null;
  var tok = model.toks[idx];
  if (tok.k !== 'id') return null;
  var id = model.refs[idx];
  if (id === undefined) {
    if (NG_DOCS[tok.v]) return { from: tok.s, to: tok.e, signature: tok.v, doc: NG_DOCS[tok.v] };
    return null;
  }
  var d = model.decls[id];
  if (d.paramDecl !== undefined && model.decls[d.paramDecl]) d = Object.assign({}, d, { type: model.decls[d.paramDecl].type });
  var docText = d.doc ? cleanDoc(d.doc) : d.kind === 'import' ? NG_DOCS[d.imported] || '' : '';
  var owner = d.parent !== undefined ? model.decls[d.parent] : null;
  var sig = signatureTs(model, d);
  if (owner && owner.name) sig = owner.name + '\n' + sig;
  return { from: tok.s, to: tok.e, signature: sig, doc: docText };
}

function hoverTemplate(text, result, ctx, offset) {
  // a block keyword
  var at = offset;
  var bs = text.lastIndexOf('@', at);
  if (bs >= 0 && at - bs < 12) {
    var bm = /^@(else if|[a-z]+)/.exec(text.slice(bs, bs + 12));
    if (bm && offset <= bs + bm[0].length && BLOCK_DOCS[bm[1]]) return { from: bs, to: bs + bm[0].length, signature: '@' + bm[1], doc: BLOCK_DOCS[bm[1]] };
  }
  var r = refAt(result, offset);
  if (!r) return null;
  if (r.kind === 'member') {
    if (!r.target) return { from: r.from, to: r.to, signature: r.name, doc: ctx && ctx.component ? 'Not a member of ' + ctx.component.name + '.' : '' };
    var m = r.target;
    var sig = (ctx.component ? ctx.component.name + '\n' : '') + (m.kind === 'method' ? m.name + '(…)' : m.name) + (m.type ? ': ' + m.type : '') + (m.signal ? '\n' + (m.input ? 'input signal' : 'signal') : '');
    if (m.decl && m.model) sig = (ctx.component ? ctx.component.name + '\n' : '') + signatureTs(m.model, m.decl);
    return { from: r.from, to: r.to, signature: sig, doc: m.doc || '' };
  }
  if (r.kind === 'local') {
    var l = r.target;
    var what = l.kind === 'ref' ? 'template reference' + (l.element ? ' to <' + l.element.name + '>' : '') : l.kind === 'implicit' ? 'from the loop' : 'template variable';
    return { from: r.from, to: r.to, signature: '(' + what + ') ' + r.name, doc: '' };
  }
  if (r.kind === 'pipe') {
    var p = r.target;
    return { from: r.from, to: r.to, signature: '| ' + r.name + (p && p.name && p.name !== r.name ? '\n' + p.name : p && p.library ? '\nfrom ' + p.library : ''), doc: PIPE_DOCS[r.name] || '' };
  }
  if (r.kind === 'element' && r.target) {
    var d = r.target;
    var lines = ['<' + r.name + '>', (d.kind === 'component' ? 'component ' : 'directive ') + d.name];
    if (d.inputs.length) lines.push('inputs: ' + d.inputs.map(function (x) { return x.alias + (x.required ? '!' : ''); }).join(', '));
    if (d.outputs.length) lines.push('outputs: ' + d.outputs.map(function (x) { return x.alias; }).join(', '));
    return { from: r.from, to: r.to, signature: lines.join('\n'), doc: d.doc || '' };
  }
  if ((r.kind === 'input' || r.kind === 'output') && r.target) {
    return { from: r.from, to: r.to, signature: (r.kind === 'input' ? (r.target.model ? 'model ' : 'input ') : 'output ') + r.target.alias + (r.target.type ? ': ' + r.target.type : '') + (r.target.required ? ' — required' : ''), doc: '' };
  }
  return null;
}

/* ------------------------------------------------------------------------ */
/* Formatting: the indentation, the way the file already likes it            */
/* ------------------------------------------------------------------------ */

function indentUnitFor(lines, settings, fallback) {
  var size = settings && settings['format.indentSize'];
  var tabs = settings && settings['format.useTabs'];
  var useTabs = tabs === 'tabs' ? true : tabs === 'spaces' ? false : lines.filter(function (l) { return /^\t/.test(l); }).length > lines.filter(function (l) { return /^ {2}/.test(l); }).length;
  if (size === undefined || size === 'auto') {
    var counts = { 2: 0, 4: 0 };
    lines.forEach(function (l) { var m = /^( +)\S/.exec(l); if (m) { if (m[1].length % 4 === 2) counts[2] += 1; else if (m[1].length % 4 === 0) counts[4] += 1; } });
    size = counts[2] > 0 && counts[2] >= counts[4] * 0.25 ? 2 : counts[4] > 0 ? 4 : fallback;
  }
  return useTabs ? '\t' : new Array(Number(size) + 1).join(' ');
}

function finishLines(out, settings) {
  var maxBlank = settings && settings['format.maxBlankLines'] !== undefined ? Number(settings['format.maxBlankLines']) : 2;
  var res = [];
  var blanks = 0;
  out.forEach(function (l) {
    if (!l.trim()) { blanks += 1; if (blanks > maxBlank) return; res.push(''); return; }
    blanks = 0;
    res.push(l);
  });
  while (res.length && !res[res.length - 1].trim()) res.pop();
  return res.join('\n') + '\n';
}

/**
 * TypeScript: each line's level from the brackets left open above it — one
 * level per line however many it opens, the way Prettier and IntelliJ indent
 * `@Component({` — and a closer comes back to the level of the line that
 * opened it. Lines inside a comment or a template literal stay as they are;
 * a line that carries on the one before (`.pipe(`, `? a : b`, `&&`) goes one
 * level in; one that was lined up further than that keeps its alignment.
 */
function formatTs(text, settings) {
  var lx = lexTs(text).toks;
  var lines = text.split('\n');
  var unit = indentUnitFor(lines, settings, 2);
  var unitWidth = unit === '\t' ? 4 : unit.length;
  var starts = [0];
  for (var i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  var out = [];
  var stack = []; // { v, level, switchBody, afterCase }
  var tokIdx = 0;
  var prevSig = null; // the last significant token of the line above
  var prevLevel = 0;
  var prevOrig = 0;
  for (var ln = 0; ln < lines.length; ln += 1) {
    var raw = lines[ln];
    var trimmed = raw.trim();
    var lineStart = starts[ln];
    var lineEnd = lineStart + raw.length;
    var lineToks = [];
    var spanning = null;
    while (tokIdx < lx.length && lx[tokIdx].s < lineEnd) {
      if (lx[tokIdx].s >= lineStart) lineToks.push(lx[tokIdx]);
      else if (lx[tokIdx].e > lineStart) spanning = lx[tokIdx];
      tokIdx += 1;
    }
    // a token that started above and runs into this line: a comment, a template literal
    if (!spanning) for (var b = tokIdx - 1; b >= 0 && lx[b].e > lineStart - 1; b -= 1) if (lx[b].s < lineStart && lx[b].e > lineStart) { spanning = lx[b]; break; }
    var orig = /^[ \t]*/.exec(raw)[0].replace(/\t/g, '    ').length;
    if (spanning && (spanning.k === 'comment' || spanning.k === 'doc' || spanning.k === 'tpl' || spanning.k === 'str')) {
      // inside a comment: keep the * lined up with the line that opened it
      if ((spanning.k === 'doc' || spanning.k === 'comment') && /^\*/.test(trimmed)) out.push(new Array(prevLevel + 1).join(unit) + ' ' + trimmed);
      else out.push(raw.replace(/\s+$/, ''));
    } else if (!trimmed) out.push('');
    else {
      var j = 0;
      var level = stack.length ? stack[stack.length - 1].level + 1 : 0;
      // closers first on the line: back to the level of the line that opened them
      var tmp = stack.length;
      while (lineToks[j] && (lineToks[j].k === 'punct' && /[)\]}]/.test(lineToks[j].v) || lineToks[j].k === 'tpl' && lineToks[j].v.charAt(0) === '}')) {
        tmp -= 1;
        j += 1;
      }
      if (j > 0) level = tmp >= 0 && stack[tmp] ? stack[tmp].level : 0;
      var first = lineToks[0];
      var top = stack[stack.length - 1];
      var inSwitch = top && top.switchBody && j === 0;
      var isCase = first && first.k === 'id' && /^(case|default)$/.test(first.v) && inSwitch;
      if (inSwitch && !isCase && top.afterCase) level += 1;
      // carrying on the line above
      var opensWith = first && j === 0 && (first.v === '.' || first.v === '?.' || /^(\|\||&&|\?\?|\?|:|\+|-|\*|\/|\||&|=>|=)$/.test(first.v) && !isCase);
      var prevOpen = prevSig && (prevSig.k === 'op' && /^(=|\+|-|\*|\/|\|\||&&|\?\?|\?|:|=>|\||&|\+=|-=)$/.test(prevSig.v) && !(prevSig.v === ':' && inSwitch)) && !(prevSig.v === '=>' && first && first.v === '{');
      var cont = (opensWith || prevOpen) && !(top && top.v === '{' && prevSig && prevSig.v === '{') ? 1 : 0;
      var want = (level + cont) * unitWidth;
      // already lined up further, under a bracket or an operand: keep it
      if (cont && orig > want && orig <= want + 8 * unitWidth) out.push(new Array(orig + 1).join(' ') + trimmed);
      else out.push(new Array(level + cont + 1).join(unit) + trimmed);
      prevLevel = level + cont;
    }
    prevOrig = orig;
    // the brackets of this line, for the lines below
    var lineLevel = prevLevel;
    for (var t2 = 0; t2 < lineToks.length; t2 += 1) {
      var tk = lineToks[t2];
      if (tk.k === 'punct' && /[([{]/.test(tk.v)) {
        var before = text.slice(Math.max(0, tk.s - 200), tk.s).split('\n').pop() || '';
        stack.push({ v: tk.v, level: lineLevel, switchBody: tk.v === '{' && /\bswitch\s*\([^)]*\)\s*$/.test(before), afterCase: false });
      } else if (tk.k === 'punct' && /[)\]}]/.test(tk.v)) stack.pop();
      else if (tk.k === 'tpl' && tk.v.slice(-2) === '${' && tk.v.charAt(0) === '`') stack.push({ v: '${', level: lineLevel });
      else if (tk.k === 'tpl' && tk.v.charAt(0) === '}') { stack.pop(); if (tk.v.slice(-2) === '${') stack.push({ v: '${', level: lineLevel }); }
      if (tk.k === 'id' && /^(case|default)$/.test(tk.v) && stack.length && stack[stack.length - 1].switchBody) stack[stack.length - 1].afterCase = true;
    }
    if (lineToks.length) prevSig = lineToks[lineToks.length - 1];
  }
  void prevOrig;
  return finishLines(out, settings);
}

/**
 * Templates: a level per element and block left open, the children of <html>
 * at the same level as it, as everybody writes them. The attributes of a tag
 * broken over lines keep their alignment when it is deeper than the tag, and
 * go one level in otherwise. <pre>, <textarea> and comments stay as they are.
 */
function formatTemplate(text, settings) {
  var lines = text.split('\n');
  var unit = indentUnitFor(lines, settings, 2);
  var unitWidth = unit === '\t' ? 4 : unit.length;
  var depth = 0;
  var out = [];
  var inPre = false;
  var inComment = false;
  var tag = null; // { level, orig } of a tag still open across lines
  lines.forEach(function (raw) {
    var t = raw.trim();
    var orig = /^[ \t]*/.exec(raw)[0].replace(/\t/g, '    ').length;
    var level = depth;
    if (inPre || inComment) out.push(raw.replace(/\s+$/, ''));
    else if (!t) out.push('');
    else if (tag && !/^\/?>/.test(t)) {
      var want = (tag.level + 1) * unitWidth;
      var keep = orig > tag.orig && orig - tag.orig !== unitWidth ? tag.level * unitWidth + (orig - tag.orig) : want;
      out.push(new Array(keep + 1).join(' ') + t);
    } else {
      if (/^<\//.test(t) || /^\}/.test(t)) level -= 1;
      if (tag && /^\/?>/.test(t)) level = tag.level;
      out.push(new Array(Math.max(0, level) + 1).join(unit) + t);
    }
    var s = t;
    if (/<pre\b|<textarea\b/.test(s) && !/<\/pre>|<\/textarea>/.test(s)) { inPre = true; return; }
    if (inPre) { if (/<\/pre>|<\/textarea>/.test(s)) inPre = false; return; }
    if (inComment) { if (s.indexOf('-->') >= 0) inComment = false; return; }
    s = s.replace(/<!--[\s\S]*?-->/g, '');
    if (/<!--/.test(s)) { inComment = true; s = s.slice(0, s.indexOf('<!--')); }
    s = s.replace(/"[^"]*"|'[^']*'/g, '""').replace(/\{\{[\s\S]*?\}\}/g, '');
    var re = /<\/?([a-zA-Z][\w:.-]*)[^<>]*?(\/?)>|<([a-zA-Z][\w:.-]*)[^<>]*$|^[^<>]*?(\/?)>|@[a-z]+(?:\s*\([^{]*\))?\s*\{|\}/g;
    var m;
    var lineLevel = Math.max(0, level);
    while ((m = re.exec(s))) {
      var tok = m[0];
      if (tok === '}') { depth -= 1; continue; }
      if (tok.charAt(0) === '@') { depth += 1; continue; }
      if (m[3]) {
        // a tag that goes on to the next line
        tag = { level: tag ? tag.level : lineLevel, orig: tag ? tag.orig : orig, name: m[3].toLowerCase() };
        continue;
      }
      if (!m[1]) {
        if (tag) {
          var name = tag.name;
          var selfClose = Boolean(m[4]);
          tag = null;
          if (!selfClose && !VOID_ELEMENTS.has(name) && name !== 'html' && !/^!/.test(name)) depth += 1;
        }
        continue;
      }
      var nm = m[1].toLowerCase();
      if (nm === 'html') continue;
      if (tok.charAt(1) === '/') depth -= 1;
      else if (!m[2] && !VOID_ELEMENTS.has(nm)) depth += 1;
    }
    depth = Math.max(0, depth);
  });
  return finishLines(out, settings);
}

function formatCss(text, settings) {
  var lines = text.split('\n');
  var unit = indentUnitFor(lines, settings, 2);
  var depth = 0;
  var inComment = false;
  var out = [];
  lines.forEach(function (raw) {
    var t = raw.trim();
    if (inComment) out.push(raw.replace(/\s+$/, ''));
    else if (!t) out.push('');
    else out.push(new Array(Math.max(0, depth - (/^\}/.test(t) ? 1 : 0)) + 1).join(unit) + t);
    var s = t.replace(/"[^"]*"|'[^']*'/g, '""');
    if (inComment) { if (s.indexOf('*/') >= 0) { inComment = false; s = s.slice(s.indexOf('*/') + 2); } else return; }
    s = s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '');
    if (s.indexOf('/*') >= 0) { inComment = true; s = s.slice(0, s.indexOf('/*')); }
    for (var i = 0; i < s.length; i += 1) {
      if (s[i] === '#' && s[i + 1] === '{') { var e = s.indexOf('}', i); i = e < 0 ? s.length : e; continue; }
      if (s[i] === '{') depth += 1;
      else if (s[i] === '}') depth = Math.max(0, depth - 1);
    }
  });
  return finishLines(out, settings);
}

/* ------------------------------------------------------------------------ */
/* The explorer: what each file is                                           */
/* ------------------------------------------------------------------------ */

var KIND_WORDS = {
  component: 'Component', directive: 'Directive', pipe: 'Pipe', service: 'Service', module: 'NgModule', guard: 'Guard',
  resolver: 'Resolver', interceptor: 'Interceptor', routes: 'Routes', spec: 'Test', main: 'Bootstrap', config: 'App config',
  environment: 'Environment', store: 'Store', model: 'Model', class: 'Class', interface: 'Interface', enum: 'Enum', type: 'Type',
  function: 'Functions', declarations: 'Type declarations', file: 'TypeScript', validator: 'Validator', template: 'Template',
  html: 'HTML', 'e2e': 'End-to-end test', story: 'Story', mock: 'Mock',
};

function describeTs(path, text) {
  var file = basename(path);
  if (/\.d\.ts$/.test(file)) return { kind: 'declarations', icon: 'ng-declarations', tooltip: 'Type declarations', symbols: [] };
  var model = parseTs(text, path, { unusedImports: false, unusedLocals: false });
  var badges = [];
  var kind = null;
  var detail = '';
  var primary = null;
  var isSpec = /\.(spec|test)\.ts$/.test(file);
  var isE2e = /\.(e2e|cy)\.ts$/.test(file) || /(^|\/)(e2e|cypress|playwright)\//.test(path);
  model.classes.forEach(function (c) {
    if (kind || !c.angular) return;
    var m = c.angular;
    kind = m.kind;
    primary = c;
    if (m.kind === 'component' || m.kind === 'directive') {
      detail = m.selector || '';
      var standalone = m.standalone === true || m.standalone !== false && (m.imports && m.imports.length > 0);
      if (standalone) badges.push('standalone');
      if (m.standalone === false) badges.push('ngmodule');
      if (m.onPush) badges.push('OnPush');
    }
    if (m.kind === 'pipe') detail = m.pipeName ? '| ' + m.pipeName : '';
    if (m.kind === 'service') {
      detail = m.providedIn ? 'providedIn ' + m.providedIn : '';
      if (/Guard$/.test(c.name) || (c.implementsNames || []).some(function (n) { return /^Can(Activate|Deactivate|Match|Load)/.test(n); })) kind = 'guard';
      else if (/Interceptor$/.test(c.name) || (c.implementsNames || []).indexOf('HttpInterceptor') >= 0) kind = 'interceptor';
      else if (/Resolver$/.test(c.name) || (c.implementsNames || []).some(function (n) { return /^Resolve$/.test(n); })) kind = 'resolver';
      else if (/Store$/.test(c.name)) kind = 'store';
    }
  });
  var tops = model.scopes[0].names;
  var topDecls = Object.keys(tops).map(function (n) { return model.decls[tops[n]]; }).filter(function (d) { return d.kind !== 'import' && d.tok >= 0; });
  if (!kind) {
    // functional guards, interceptors, resolvers, validators; routes; stores; the bootstrap
    topDecls.forEach(function (d) {
      if (kind) return;
      var type = d.type || '';
      if (/\bCan(Activate|ActivateChild|Deactivate|Match)Fn\b/.test(type)) { kind = 'guard'; primary = d; }
      else if (/\bHttpInterceptorFn\b/.test(type)) { kind = 'interceptor'; primary = d; }
      else if (/\bResolveFn\b/.test(type)) { kind = 'resolver'; primary = d; }
      else if (/\b(ValidatorFn|AsyncValidatorFn)\b/.test(type)) { kind = 'validator'; primary = d; }
      else if (/\bRoutes\b|\bRoute\[\]/.test(type)) { kind = 'routes'; primary = d; }
      else if (/\bApplicationConfig\b/.test(type)) { kind = 'config'; primary = d; }
      else if (d.init === 'signalStore' || d.init === 'createReducer' || d.init === 'createFeature') { kind = 'store'; primary = d; }
    });
  }
  if (!kind && /\bbootstrapApplication\s*\(|platformBrowserDynamic\s*\(\s*\)\s*\.bootstrapModule|bootstrapModule\s*\(/.test(text)) kind = 'main';
  if (!kind && /(^|\/)environments?\/environment[\w.-]*\.ts$/.test(path)) kind = 'environment';
  if (!kind && /\.routes\.ts$|-routing\.module\.ts$/.test(file)) kind = 'routes';
  if (isSpec) { kind = 'spec'; badges.push('test'); }
  if (isE2e && !isSpec) { kind = 'e2e'; badges.push('test'); }
  if (/\.stories\.ts$/.test(file)) kind = 'story';
  if (!kind) {
    var exported = topDecls.filter(function (d) { return d.exported; });
    var first = exported[0] || topDecls[0];
    if (first) {
      primary = first;
      kind = first.kind === 'constant' || first.kind === 'variable' ? (first.isArrow ? 'function' : /\.model\.ts$|\.types?\.ts$/.test(file) ? 'model' : 'file')
        : first.kind === 'type' ? (/\.model\.ts$/.test(file) ? 'model' : 'type') : first.kind === 'interface' && /\.model\.ts$|\.types?\.ts$/.test(file) ? 'model' : first.kind;
      if (exported.length > 1 && kind !== 'model') kind = exported.every(function (d) { return d.kind === 'interface' || d.kind === 'type' || d.kind === 'enum'; }) ? 'model' : kind;
    } else kind = 'file';
  }
  if (primary && primary.deprecated) badges.push('deprecated');
  var outline = function (s) {
    return { name: s.name, kind: s.kind, from: s.selFrom, to: s.selTo, detail: s.detail || '', deprecated: Boolean(s.deprecated), isStatic: Boolean(s.isStatic), visibility: s.visibility || 'public', children: (s.children || []).map(outline) };
  };
  var name = primary ? primary.name : file;
  return {
    kind: kind,
    icon: 'ng-' + (kind === 'class' || kind === 'interface' || kind === 'enum' || kind === 'type' || kind === 'function' || kind === 'file' ? 'ts-' + kind : kind),
    badges: badges,
    tooltip: (KIND_WORDS[kind] || 'TypeScript') + ' ' + name + (detail ? ' — ' + detail : ''),
    errors: model.diagnostics.filter(function (d) { return d.severity === 'error'; }).length,
    symbols: model.symbols.map(outline),
  };
}

function describeHtml(path, text) {
  var angular = /\{\{|@(if|for|switch|defer|let)\b|\*ng[A-Z]|\[[\w.]+\]=|\(\w+\)=|<ng-(container|template|content)|<router-outlet/.test(text);
  if (/(^|\/)index\.html?$/.test(path)) return { kind: 'html', icon: 'ng-index', tooltip: 'The page the app starts in', symbols: [] };
  return { kind: angular ? 'template' : 'html', icon: angular ? 'ng-template' : 'html-file', tooltip: angular ? 'Angular template' : 'HTML', symbols: [] };
}

/* ------------------------------------------------------------------------ */
/* The project views                                                         */
/* ------------------------------------------------------------------------ */

function project(params) {
  var files = params.files || [];
  var buildFiles = params.buildFiles || {};
  var root = params.root || '';
  var fileSet = new Set(files);
  // every Angular workspace or app under the folder
  var roots = [];
  Object.keys(buildFiles).forEach(function (f) {
    var name = basename(f);
    var dir = f.indexOf('/') < 0 ? '' : f.slice(0, f.lastIndexOf('/'));
    if (name === 'angular.json') roots.push({ dir: dir, kind: 'cli' });
    else if (name === 'package.json' && /"@angular\/core"/.test(buildFiles[f]) && !roots.some(function (r) { return r.dir === dir; })) roots.push({ dir: dir, kind: 'app' });
  });
  // a package.json under an angular.json's folder is part of it (a library's), not another app
  roots = roots.filter(function (r) {
    if (r.kind === 'cli') return true;
    return !roots.some(function (o) { return o !== r && o.kind === 'cli' && (r.dir === o.dir || r.dir.indexOf(o.dir ? o.dir + '/' : '') === 0); });
  });
  roots.sort(function (a, b) { return a.dir.length - b.dir.length; });
  var projectNodes = [];
  var componentNodes = [];
  var routeNodes = [];
  roots.forEach(function (r, index) {
    var abs = root + (r.dir ? '/' + r.dir : '');
    var rel = function (p) { return r.dir ? r.dir + '/' + p : p; };
    var look2 = function (p) {
      var key = p.indexOf(root + '/') === 0 ? p.slice(root.length + 1) : p === root ? '' : p;
      return Object.prototype.hasOwnProperty.call(buildFiles, key) ? buildFiles[key] : fileSet.has(key) ? undefined : null;
    };
    var needs = [];
    var info = detectProject(abs, abs, look2, needs);
    if (!info.angular) return;
    // the lockfile says which package manager
    if (!info.packageManager) {
      info.packageManager = fileSet.has(rel('pnpm-lock.yaml')) ? 'pnpm' : fileSet.has(rel('yarn.lock')) ? 'yarn' : fileSet.has(rel('bun.lockb')) || fileSet.has(rel('bun.lock')) ? 'bun' : fileSet.has(rel('package-lock.json')) ? 'npm' : 'npm';
    }
    var label = info.pkg && info.pkg.name || basename(abs) || 'Angular';
    var detected = [];
    var add = function (lbl, detail, icon) { detected.push({ id: 'det:' + r.dir + ':' + lbl, label: lbl, detail: detail, icon: icon || 'ng-info', children: null }); };
    add('Angular', info.version || 'version unknown', 'ng-logo');
    add('Workspace', info.kind === 'nx' ? 'Nx' : info.kind === 'cli' ? 'Angular CLI' : 'no angular.json', info.kind === 'nx' ? 'nx-project' : 'ng-workspace');
    add('Components', info.standaloneDefault ? 'standalone by default' : 'NgModule by default (standalone only where said)', 'ng-component');
    if (info.builder) add('Builder', info.builder === 'esbuild' ? 'esbuild (application)' : info.builder, 'ng-config');
    add('Change detection', info.zoneless ? 'zoneless — no zone.js' : 'zone.js', 'ng-config');
    if (info.testRunner) add('Tests', info.testRunner, 'ng-spec');
    add('Styles', info.style, 'ng-style');
    if (info.ssr || info.libraries.ssr) add('Server rendering', 'SSR', 'ng-config');
    add('Package manager', info.packageManager, 'ng-package');
    var libs = [];
    var L = info.libraries;
    if (L.material) libs.push('Material ' + clean(L.material));
    if (L.ngrx) libs.push('NgRx ' + clean(L.ngrx));
    if (L.signals) libs.push('NgRx Signals ' + clean(L.signals));
    if (L.tailwind) libs.push('Tailwind ' + clean(L.tailwind));
    if (L.primeng) libs.push('PrimeNG ' + clean(L.primeng));
    if (L.ionic) libs.push('Ionic ' + clean(L.ionic));
    if (L.transloco) libs.push('Transloco');
    if (L.ngxTranslate) libs.push('ngx-translate');
    if (L.cypress) libs.push('Cypress');
    if (L.playwright) libs.push('Playwright');
    if (L.storybook) libs.push('Storybook');
    if (L.eslint) libs.push('angular-eslint');
    if (L.rxjs) libs.push('RxJS ' + clean(L.rxjs));
    if (L.typescript) libs.push('TypeScript ' + clean(L.typescript));
    if (libs.length) detected.push({ id: 'det:' + r.dir + ':libs', label: 'Libraries', detail: String(libs.length), icon: 'dependencies', children: libs.map(function (l, i) { return { id: 'lib:' + r.dir + ':' + i, label: l, icon: 'dependency', children: null }; }) });
    var children = [{ id: 'detected:' + r.dir, label: 'Recognised', detail: info.kind === 'nx' ? 'Nx workspace' : info.library ? 'library' : 'application', icon: 'ng-info', children: detected, expanded: true }];
    // the projects of the workspace, with their targets
    var wsFile = info.kind === 'cli' ? abs + '/angular.json' : null;
    (info.projects || []).forEach(function (p) {
      children.push({
        id: 'proj:' + r.dir + ':' + p.name,
        label: p.name,
        detail: [p.type === 'library' ? 'library' : 'application', p.prefix ? 'prefix ' + p.prefix : '', p.sourceRoot].filter(Boolean).join(' · '),
        icon: p.type === 'library' ? 'ng-library' : 'ng-app',
        path: abs + '/' + (p.root || ''),
        isDirectory: true,
        expanded: (info.projects || []).length <= 2,
        children: p.targets.map(function (t) {
          var confs = p.configurations[t] || [];
          return {
            id: 'target:' + r.dir + ':' + p.name + ':' + t,
            label: t,
            detail: [targetWord(t), confs.length ? confs.join(', ') : ''].filter(Boolean).join(' · '),
            icon: 'ng-target',
            path: wsFile || undefined,
            children: null,
          };
        }),
      });
    });
    // dependencies
    var depNode = function (title, deps, icon) {
      var names = Object.keys(deps || {});
      if (!names.length) return null;
      return { id: 'deps:' + r.dir + ':' + title, label: title, detail: String(names.length), icon: 'dependencies', children: names.sort().map(function (n) { return { id: 'dep:' + r.dir + ':' + title + ':' + n, label: n, detail: String(deps[n]), icon: /^@angular\//.test(n) ? 'ng-logo' : icon, children: null }; }) };
    };
    var dn = depNode('Dependencies', info.deps, 'dependency');
    if (dn) children.push(dn);
    var ddn = depNode('Dev dependencies', info.devDeps, 'dependency-test');
    if (ddn) children.push(ddn);
    ['angular.json', 'package.json', 'tsconfig.json', 'nx.json', 'project.json'].forEach(function (f) {
      if (fileSet.has(rel(f))) children.push({ id: 'file:' + rel(f), label: f, icon: f === 'angular.json' ? 'ng-workspace-file' : f === 'package.json' ? 'npm-file' : f === 'tsconfig.json' ? 'tsconfig-file' : 'nx-file', path: abs + '/' + f, children: null });
    });
    projectNodes.push({ id: 'ws:' + r.dir, label: label, detail: 'Angular ' + (info.major || '?') + (info.kind === 'nx' ? ' · Nx' : ''), icon: 'ng-workspace', path: abs, isDirectory: true, expanded: index === 0, children: children });

    // components and friends, by folder
    var mine = files.filter(function (f) { return (!r.dir || f.indexOf(r.dir + '/') === 0) && /\.ts$/.test(f) && !/\.(spec|test|d)\.ts$/.test(f); });
    var htmlSet = new Set(files.filter(function (f) { return /\.html$/.test(f); }));
    var arts = [];
    mine.forEach(function (f) {
      var name = basename(f);
      var kind = artifactKind(name, htmlSet.has(f.replace(/\.ts$/, '.html')));
      if (kind) arts.push({ file: f, kind: kind });
    });
    if (arts.length) {
      var tree = folderNodes(root, r.dir, arts, info);
      componentNodes.push({ id: 'cws:' + r.dir, label: label, detail: arts.length + ' parts', icon: 'ng-workspace', path: abs, isDirectory: true, expanded: true, children: tree });
    }
    // routes, from the files that hold them
    var routeFiles = Object.keys(buildFiles).filter(function (f) { return (!r.dir || f.indexOf(r.dir + '/') === 0) && /\.ts$/.test(f); });
    var tops = routesOf(root, routeFiles, buildFiles, fileSet, info);
    if (tops.length) routeNodes.push({ id: 'rws:' + r.dir, label: label, detail: '', icon: 'ng-workspace', path: abs, isDirectory: true, expanded: true, children: tops });
  });
  var none = function (text) { return [{ id: 'none', label: text, icon: 'info', children: null }]; };
  return {
    views: {
      'ng-project': projectNodes.length ? projectNodes : none('No Angular project in this folder'),
      'ng-components': componentNodes.length ? componentNodes : none('No components here yet'),
      'ng-routes': routeNodes.length ? routeNodes : none('No routes found: routes live in *.routes.ts, app.config.ts or a routing module'),
    },
  };
}

function clean(v) {
  return String(v || '').replace(/^[^\d]*/, '');
}
function targetWord(t) {
  return { serve: 'dev server', build: 'build', test: 'unit tests', lint: 'lint', e2e: 'end-to-end', 'extract-i18n': 'translations', server: 'server build', prerender: 'prerender', 'serve-ssr': 'SSR dev server', deploy: 'deploy', storybook: 'Storybook' }[t] || '';
}

/** What an Angular file is from its name — with v20's short names, a .ts beside a .html is a component. */
function artifactKind(name, hasHtml) {
  var m = /\.(component|directive|pipe|service|guard|interceptor|resolver|module|store|routes|validator|effects|reducer|facade)\.ts$/.exec(name);
  if (m) return m[1] === 'effects' || m[1] === 'reducer' || m[1] === 'facade' ? 'store' : m[1];
  if (hasHtml) return 'component';
  return null;
}

function folderNodes(root, base, arts, info) {
  var top = { children: [], dirs: Object.create(null) };
  arts.forEach(function (a) {
    var rel = base ? a.file.slice(base.length + 1) : a.file;
    var parts = rel.split('/');
    // the folders that say nothing: src, app, projects/<x>/src
    var at = top;
    var prefix = base;
    for (var i = 0; i < parts.length - 1; i += 1) {
      var name = parts[i];
      prefix = prefix ? prefix + '/' + name : name;
      if (!at.dirs[name]) {
        var node = { id: 'cdir:' + prefix, label: name, icon: 'ng-folder', path: root + '/' + prefix, isDirectory: true, children: [], dirs: Object.create(null) };
        at.dirs[name] = node;
        at.children.push(node);
      }
      at = at.dirs[name];
    }
    var file = parts[parts.length - 1];
    var className = pascal(file.replace(/\.ts$/, '').replace(/\./g, '-'));
    at.children.push({ id: 'cfile:' + a.file, label: className, detail: a.kind, icon: 'ng-' + a.kind, path: root + '/' + a.file, describe: true, children: null });
  });
  // a folder with one folder in it and nothing else reads as one: src/app → src/app
  function compact(node) {
    node.children.forEach(function (c) { if (c.children) compact(c); });
    node.children = node.children.map(function (c) {
      while (c.children && c.children.length === 1 && c.children[0].children && c.children[0].isDirectory) {
        var only = c.children[0];
        c = Object.assign({}, only, { label: c.label + '/' + only.label });
      }
      return c;
    });
    node.children.sort(function (a, b) { return (a.children ? 0 : 1) - (b.children ? 0 : 1) || String(a.label).localeCompare(String(b.label)); });
    delete node.dirs;
  }
  compact(top);
  var expandFirst = function (list, depth) { list.forEach(function (n) { if (n.children && depth < 2) { n.expanded = true; expandFirst(n.children, depth + 1); } }); };
  expandFirst(top.children, 0);
  void info;
  return top.children;
}

/** Route trees from the files that declare them: `Routes` arrays, forRoot/forChild, and the lazy children they load. */
function routesOf(root, routeFiles, buildFiles, fileSet, info) {
  var models = Object.create(null);
  var modelOf = function (f) {
    if (!models[f]) models[f] = parseTs(buildFiles[f], root + '/' + f, { unusedImports: false, unusedLocals: false });
    return models[f];
  };
  var used = Object.create(null);
  var existing = function (candidates) {
    for (var i = 0; i < candidates.length; i += 1) {
      var rel = candidates[i].indexOf(root + '/') === 0 ? candidates[i].slice(root.length + 1) : candidates[i];
      if (fileSet.has(rel) || Object.prototype.hasOwnProperty.call(buildFiles, rel)) return rel;
    }
    return null;
  };
  function arrayStarts(model) {
    var out = [];
    var toks = model.toks;
    model.decls.forEach(function (d) {
      if (d.scope !== 0 || d.tok < 0) return;
      if (!/\bRoutes\b|\bRoute\[\]/.test(d.type || '') && !/^(routes|ROUTES|appRoutes|APP_ROUTES|\w+Routes|\w+_ROUTES)$/.test(d.name)) return;
      for (var k = d.tok + 1; k < toks.length && k < d.tok + 60; k += 1) {
        if (toks[k].v === '=') { if (toks[k + 1] && toks[k + 1].v === '[') out.push({ at: k + 1, name: d.name }); break; }
        if (toks[k].v === ';') break;
      }
    });
    for (var i = 0; i < toks.length; i += 1) {
      if (toks[i].k === 'id' && /^(forRoot|forChild)$/.test(toks[i].v) && toks[i + 1] && toks[i + 1].v === '(' && toks[i + 2] && toks[i + 2].v === '[') out.push({ at: i + 2, name: toks[i].v });
    }
    return out;
  }
  function readArray(model, file, open, prefix, depth) {
    var toks = model.toks;
    var end = model.match[open];
    if (end < 0) return [];
    var out = [];
    for (var k = open + 1; k < end; k += 1) {
      if (toks[k].v !== '{') continue;
      var close = model.match[k];
      if (close < 0) break;
      out.push(readRoute(model, file, k, prefix, depth));
      k = close;
    }
    return out;
  }
  function textOf(model, range) {
    if (!range) return '';
    return model.text.slice(model.toks[range.from].s, model.toks[range.to] ? model.toks[range.to].e : model.toks[range.from].e);
  }
  function readRoute(model, file, open, prefix, depth) {
    var toks = model.toks;
    var keys = objectKeysOf(model, open);
    var pathV = keys.path ? stringValue(toks[keys.path.from]) : null;
    var full = pathV === null ? prefix : (prefix && prefix !== '/' ? prefix.replace(/\/$/, '') + '/' : '/') + pathV;
    var node = { id: 'route:' + file + ':' + toks[open].s, label: pathV === null ? '(no path)' : pathV === '' ? (prefix ? '' : '/') || '/' : pathV === '**' ? '**' : pathV, icon: 'ng-route', children: null, path: root + '/' + file };
    var details = [];
    var lazyTarget = null;
    if (keys.redirectTo) { details.push('→ ' + textOf(model, keys.redirectTo).replace(/^['"]|['"]$/g, '')); node.icon = 'ng-redirect'; }
    if (keys.component) {
      var cname = toks[keys.component.from].v;
      details.push(cname);
      var cd = model.scopes[0].names[cname];
      if (cd !== undefined && model.decls[cd].importInfo) {
        var hit = existing(resolveModule(model.decls[cd].importInfo.from, root + '/' + file, info));
        if (hit) node.path = root + '/' + hit;
      }
    }
    var lazy = keys.loadComponent || keys.loadChildren;
    if (lazy) {
      var lt = textOf(model, lazy);
      var im = /import\(\s*['"]([^'"]+)['"]\s*\)(?:\s*\.then\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*\2\.(\w+))?/.exec(lt);
      if (im) {
        var target = existing(resolveModule(im[1], root + '/' + file, info));
        details.push((keys.loadComponent ? 'lazy ' : 'lazy children ') + (im[3] || basename(im[1])));
        node.icon = 'ng-lazy';
        if (target) {
          node.path = root + '/' + target;
          if (keys.loadChildren) lazyTarget = { file: target, name: im[3] || null };
        }
      }
    }
    ['canActivate', 'canActivateChild', 'canMatch', 'canDeactivate'].forEach(function (g) {
      if (keys[g]) details.push(g.replace('can', '').replace(/^A/, 'a').replace(/^M/, 'm').replace(/^D/, 'd') + ': ' + textOf(model, keys[g]).replace(/^\[|\]$/g, '').replace(/\s+/g, ' '));
    });
    if (keys.title) details.push('“' + textOf(model, keys.title).replace(/^['"]|['"]$/g, '') + '”');
    if (keys.outlet) details.push('outlet ' + textOf(model, keys.outlet));
    if (keys.resolve) details.push('resolves');
    node.detail = details.join(' · ');
    node.tooltip = full;
    var kids = [];
    if (keys.children && toks[keys.children.from].v === '[') kids = kids.concat(readArray(model, file, keys.children.from, full, depth + 1));
    if (lazyTarget && depth < 6 && !used[lazyTarget.file] && buildFiles[lazyTarget.file] !== undefined) {
      used[lazyTarget.file] = true;
      var lm = modelOf(lazyTarget.file);
      arrayStarts(lm).filter(function (st) { return !lazyTarget.name || st.name === lazyTarget.name; }).forEach(function (st) {
        kids = kids.concat(readArray(lm, lazyTarget.file, st.at, full, depth + 1));
      });
    }
    if (kids.length) { node.children = kids; node.expanded = depth < 1; }
    return node;
  }
  var tops = [];
  // the root routes first: app.routes.ts / app-routing.module.ts / app.config.ts, then every other file nobody loads lazily
  var ordered = routeFiles.slice().sort(function (a, b) { return rankRoute(a) - rankRoute(b) || a.length - b.length; });
  ordered.forEach(function (f) {
    if (!/\.routes\.ts$|routing\.module\.ts$|app\.config\.ts$|\.module\.ts$|main\.ts$/.test(f)) return;
    if (used[f]) return;
    var m = modelOf(f);
    var starts = arrayStarts(m);
    if (!starts.length) return;
    used[f] = true;
    var nodes = [];
    starts.forEach(function (st) { nodes = nodes.concat(readArray(m, f, st.at, '', 0)); });
    if (nodes.length) tops.push({ id: 'rfile:' + f, label: f, detail: nodes.length + ' routes', icon: 'ng-routes', path: root + '/' + f, children: nodes, expanded: tops.length === 0 });
  });
  // lazily loaded files read while reading the first ones should not show again at the top
  return tops.filter(function (t) { return !used[t.label] || true; });
}
function rankRoute(f) {
  if (/(^|\/)app\.routes\.ts$/.test(f)) return 0;
  if (/(^|\/)app-routing\.module\.ts$/.test(f)) return 1;
  if (/(^|\/)app\.config\.ts$/.test(f)) return 2;
  return 3;
}
function objectKeysOf(model, open) {
  var toks = model.toks;
  var out = Object.create(null);
  var end = model.match[open];
  if (end < 0) return out;
  var j = open + 1;
  while (j < end) {
    if ((toks[j].k === 'id' || toks[j].k === 'str') && toks[j + 1] && toks[j + 1].v === ':') {
      var key = toks[j].k === 'str' ? stringValue(toks[j]) : toks[j].v;
      var depth = 0;
      var k = j + 2;
      for (; k < end; k += 1) {
        var v = toks[k].v;
        if (toks[k].k === 'punct' && /[([{]/.test(v)) depth += 1;
        else if (toks[k].k === 'punct' && /[)\]}]/.test(v)) depth -= 1;
        else if (v === ',' && depth === 0) break;
      }
      out[key] = { from: j + 2, to: k - 1 };
      j = k + 1;
    } else j += 1;
  }
  return out;
}

/* ------------------------------------------------------------------------ */
/* New files: the way `ng generate` writes them, without the CLI            */
/* ------------------------------------------------------------------------ */

function projectFromNearby(nearby, dir) {
  var files = Object.create(null);
  Object.keys(nearby || {}).forEach(function (n) { if (nearby[n] && nearby[n].path) files[nearby[n].path] = nearby[n].text; });
  var lookNear = function (p) { return Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null; };
  return detectProject(dir, null, lookNear, []);
}

function newFile(params) {
  var settings = params.settings || {};
  var raw = String(params.name || '').trim();
  var template = params.template;
  var dir = params.dir || '';
  var project = projectFromNearby(params.nearby, dir);
  if (template === 'environment') raw = raw || 'development';
  if (!raw) return { error: 'A name is needed.' };
  // "users/user-list" makes the folders on the way
  var segments = raw.split('/').filter(Boolean);
  var leaf = segments.pop();
  var name = kebab(leaf);
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) return { error: "'" + raw + "' can't be a name here: use letters, numbers and dashes, starting with a letter (user-list)." };
  var folders = segments.map(kebab).filter(Boolean);
  var naming = settings['newFile.naming'] || 'auto';
  var suffixes = naming === 'suffix' ? true : naming === 'short' ? false : project.fileSuffixes !== false;
  var style = settings['newFile.style'] && settings['newFile.style'] !== 'auto' ? settings['newFile.style'] : project.style || 'css';
  if (style === 'sass') style = 'scss';
  var standaloneSetting = settings['newFile.standalone'] || 'auto';
  var standalone = standaloneSetting === 'yes' ? true : standaloneSetting === 'no' ? false : project.standaloneSchematic === false ? false : true;
  var writeStandalone = standalone && project.major > 0 && project.major < 19; // before 19 it has to be said
  var spec = settings['newFile.spec'] !== false && !project.skipTests;
  var signals = settings['newFile.signals'] !== false && (project.major === 0 || project.major >= 17);
  var onPush = (settings['newFile.changeDetection'] || 'auto') === 'auto' ? (project.project && project.project.changeDetection === 'OnPush') || project.zoneless || project.major >= 20 : settings['newFile.changeDetection'] === 'OnPush';
  var prefix = settings['newFile.prefix'] || project.prefix || 'app';
  var cls = pascal(name);
  var testFn = project.testRunner === 'vitest' ? "import { describe, it, expect, beforeEach } from 'vitest';\n" : '';
  var suffix = function (type) { return suffixes ? '.' + type : ''; };
  var className = function (type) { return cls + (suffixes ? pascal(type) : ''); };
  var files = [];
  var folder = folders.slice();
  switch (template) {
    case 'component': {
      var base = name + suffix('component');
      var c = className('component');
      var inFolder = settings['newFile.componentFolder'] !== false;
      if (inFolder) folder.push(name);
      var styleExt = style === 'none' ? null : style;
      var cimports = ["import { " + (onPush ? 'ChangeDetectionStrategy, ' : '') + "Component } from '@angular/core';"];
      var meta = ["  selector: '" + prefix + '-' + name + "'"];
      if (writeStandalone) meta.push('  standalone: true');
      if (standalone) meta.push('  imports: []');
      if (!standalone) meta.push('  standalone: false');
      meta.push("  templateUrl: './" + base + ".html'");
      if (styleExt) meta.push("  styleUrl: './" + base + '.' + styleExt + "'");
      if (onPush) meta.push('  changeDetection: ChangeDetectionStrategy.OnPush');
      files.push({ fileName: base + '.ts', text: cimports.join('\n') + '\n\n@Component({\n' + meta.join(',\n') + ',\n})\nexport class ' + c + ' {}\n' });
      files.push({ fileName: base + '.html', text: '<p>' + name + ' works!</p>\n' });
      if (styleExt) files.push({ fileName: base + '.' + styleExt, text: styleExt === 'css' ? ':host {\n  display: block;\n}\n' : ':host {\n  display: block;\n}\n' });
      if (spec) files.push({ fileName: base + '.spec.ts', text: testFn + "import { ComponentFixture, TestBed } from '@angular/core/testing';\n\nimport { " + c + " } from './" + base + "';\n\ndescribe('" + c + "', () => {\n  let component: " + c + ";\n  let fixture: ComponentFixture<" + c + ">;\n\n  beforeEach(async () => {\n    await TestBed.configureTestingModule({\n      " + (standalone ? 'imports' : 'declarations') + ': [' + c + "],\n    }).compileComponents();\n\n    fixture = TestBed.createComponent(" + c + ");\n    component = fixture.componentInstance;\n    fixture.detectChanges();\n  });\n\n  it('should create', () => {\n    expect(component).toBeTruthy();\n  });\n});\n" });
      return { folder: folder.join('/'), files: files, open: base + '.ts' };
    }
    case 'service': {
      var sb = name + suffix('service');
      var sc = className('service');
      files.push({ fileName: sb + '.ts', text: "import { Injectable" + (signals ? ', inject' : '') + " } from '@angular/core';\n" + (signals ? "import { HttpClient } from '@angular/common/http';\n" : '') + "\n@Injectable({\n  providedIn: 'root',\n})\nexport class " + sc + ' {\n' + (signals ? '  private readonly http = inject(HttpClient);\n' : '') + '}\n' });
      if (spec) files.push({ fileName: sb + '.spec.ts', text: testFn + "import { TestBed } from '@angular/core/testing';\n" + (signals ? "import { provideHttpClient } from '@angular/common/http';\nimport { provideHttpClientTesting } from '@angular/common/http/testing';\n" : '') + "\nimport { " + sc + " } from './" + sb + "';\n\ndescribe('" + sc + "', () => {\n  let service: " + sc + ";\n\n  beforeEach(() => {\n    TestBed.configureTestingModule({" + (signals ? ' providers: [provideHttpClient(), provideHttpClientTesting()] ' : '') + "});\n    service = TestBed.inject(" + sc + ");\n  });\n\n  it('should be created', () => {\n    expect(service).toBeTruthy();\n  });\n});\n" });
      break;
    }
    case 'directive': {
      var db = name + suffix('directive');
      var dc = className('directive');
      files.push({ fileName: db + '.ts', text: "import { Directive } from '@angular/core';\n\n@Directive({\n  selector: '[" + prefix + cls + "]'," + (writeStandalone ? '\n  standalone: true,' : '') + (!standalone ? '\n  standalone: false,' : '') + '\n})\nexport class ' + dc + ' {}\n' });
      if (spec) files.push({ fileName: db + '.spec.ts', text: testFn + "import { " + dc + " } from './" + db + "';\n\ndescribe('" + dc + "', () => {\n  it('should create an instance', () => {\n    const directive = new " + dc + "();\n    expect(directive).toBeTruthy();\n  });\n});\n" });
      break;
    }
    case 'pipe': {
      var pb = name + suffix('pipe');
      var pc = cls + 'Pipe';
      files.push({ fileName: pb + '.ts', text: "import { Pipe, PipeTransform } from '@angular/core';\n\n@Pipe({\n  name: '" + camel(name) + "'," + (writeStandalone ? '\n  standalone: true,' : '') + (!standalone ? '\n  standalone: false,' : '') + '\n})\nexport class ' + pc + ' implements PipeTransform {\n  transform(value: unknown, ...args: unknown[]): unknown {\n    return value;\n  }\n}\n' });
      if (spec) files.push({ fileName: pb + '.spec.ts', text: testFn + "import { " + pc + " } from './" + pb + "';\n\ndescribe('" + pc + "', () => {\n  it('create an instance', () => {\n    const pipe = new " + pc + "();\n    expect(pipe).toBeTruthy();\n  });\n});\n" });
      break;
    }
    case 'guard': {
      var gb = name + (suffixes ? '.guard' : '-guard');
      var gf = camel(name) + 'Guard';
      files.push({ fileName: gb + '.ts', text: "import { CanActivateFn } from '@angular/router';\n\nexport const " + gf + ': CanActivateFn = (route, state) => {\n  return true;\n};\n' });
      if (spec) files.push({ fileName: gb + '.spec.ts', text: testFn + "import { TestBed } from '@angular/core/testing';\nimport { CanActivateFn } from '@angular/router';\n\nimport { " + gf + " } from './" + gb + "';\n\ndescribe('" + gf + "', () => {\n  const executeGuard: CanActivateFn = (...guardParameters) =>\n    TestBed.runInInjectionContext(() => " + gf + "(...guardParameters));\n\n  beforeEach(() => {\n    TestBed.configureTestingModule({});\n  });\n\n  it('should be created', () => {\n    expect(executeGuard).toBeTruthy();\n  });\n});\n" });
      break;
    }
    case 'interceptor': {
      var ib = name + (suffixes ? '.interceptor' : '-interceptor');
      var inf = camel(name) + 'Interceptor';
      files.push({ fileName: ib + '.ts', text: "import { HttpInterceptorFn } from '@angular/common/http';\n\nexport const " + inf + ': HttpInterceptorFn = (req, next) => {\n  return next(req);\n};\n' });
      if (spec) files.push({ fileName: ib + '.spec.ts', text: testFn + "import { TestBed } from '@angular/core/testing';\nimport { HttpInterceptorFn } from '@angular/common/http';\n\nimport { " + inf + " } from './" + ib + "';\n\ndescribe('" + inf + "', () => {\n  const interceptor: HttpInterceptorFn = (req, next) =>\n    TestBed.runInInjectionContext(() => " + inf + "(req, next));\n\n  it('should be created', () => {\n    expect(interceptor).toBeTruthy();\n  });\n});\n" });
      break;
    }
    case 'resolver': {
      var rb = name + (suffixes ? '.resolver' : '-resolver');
      var rf = camel(name) + 'Resolver';
      files.push({ fileName: rb + '.ts', text: "import { ResolveFn } from '@angular/router';\n\nexport const " + rf + ': ResolveFn<boolean> = (route, state) => {\n  return true;\n};\n' });
      break;
    }
    case 'interface':
      files.push({ fileName: name + (suffixes ? '.model' : '') + '.ts', text: 'export interface ' + cls + ' {\n}\n' });
      break;
    case 'enum':
      files.push({ fileName: name + (suffixes ? '.enum' : '') + '.ts', text: 'export enum ' + cls + ' {\n}\n' });
      break;
    case 'class':
      files.push({ fileName: name + '.ts', text: 'export class ' + cls + ' {\n}\n' });
      if (spec) files.push({ fileName: name + '.spec.ts', text: testFn + "import { " + cls + " } from './" + name + "';\n\ndescribe('" + cls + "', () => {\n  it('should create an instance', () => {\n    expect(new " + cls + "()).toBeTruthy();\n  });\n});\n" });
      break;
    case 'routes':
      files.push({ fileName: name + '.routes.ts', text: "import { Routes } from '@angular/router';\n\nexport const " + name.replace(/-([a-z])/g, function (_, l) { return l.toUpperCase(); }).toUpperCase().replace(/[^A-Z0-9]/g, '_') + "_ROUTES: Routes = [\n  // { path: '', loadComponent: () => import('./page').then((m) => m.Page) },\n];\n" });
      break;
    case 'module': {
      var mb = name + suffix('module');
      files.push({ fileName: mb + '.ts', text: "import { NgModule } from '@angular/core';\nimport { CommonModule } from '@angular/common';\n\n@NgModule({\n  declarations: [],\n  imports: [CommonModule],\n})\nexport class " + cls + 'Module {}\n' });
      break;
    }
    case 'environment':
      files.push({ fileName: 'environment' + (name === 'production' || name === 'prod' ? '' : '.' + name) + '.ts', text: 'export const environment = {\n  production: ' + (/^prod/.test(name) ? 'true' : 'false') + ',\n};\n' });
      break;
    case 'store': {
      var stb = name + (suffixes ? '.store' : '-store');
      files.push({ fileName: stb + '.ts', text: "import { computed } from '@angular/core';\nimport { patchState, signalStore, withComputed, withMethods, withState } from '@ngrx/signals';\n\ntype " + cls + "State = {\n  loading: boolean;\n};\n\nconst initialState: " + cls + "State = {\n  loading: false,\n};\n\nexport const " + cls + "Store = signalStore(\n  { providedIn: 'root' },\n  withState(initialState),\n  withComputed((store) => ({\n    idle: computed(() => !store.loading()),\n  })),\n  withMethods((store) => ({\n    setLoading(loading: boolean): void {\n      patchState(store, { loading });\n    },\n  })),\n);\n" });
      break;
    }
    default:
      return { error: 'This extension does not know how to make a ' + template + '.' };
  }
  return { folder: folder.join('/'), files: files, open: files[0].fileName };
}

/* ------------------------------------------------------------------------ */
/* The provider: what the app calls                                          */
/* ------------------------------------------------------------------------ */

function outlineOut(s) {
  return { name: s.name, kind: s.kind, from: s.from, to: s.to, selFrom: s.selFrom, selTo: s.selTo, detail: s.detail || '', deprecated: Boolean(s.deprecated), children: (s.children || []).map(outlineOut) };
}

var provider = {
  analyze: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var a = analysisFor(doc, params.settings, params.root || null);
    return {
      version: doc.version,
      tokens: a.tokens,
      symbols: (a.symbols || []).map(outlineOut),
      diagnostics: a.diagnostics.filter(function (d) { return d.from >= 0; }),
      folding: (a.folding || []).filter(function (f) { return f[1] > f[0]; }).map(function (f) { return { from: f[0], to: f[1], kind: f[2] }; }),
      needs: Array.from(new Set(a.needs || [])).slice(0, 40),
    };
  },

  complete: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var a = analysisFor(doc, params.settings, params.root || null);
    if (a.language === 'angular-html') return completeTemplate(doc.text, a.template, a.ctx, params.offset, 0);
    if (a.language === 'scss' || a.language === 'css') return completeCss(doc.text, a, params.offset);
    return completeTs(doc, a, params.offset, params.settings);
  },

  definition: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var a = analysisFor(doc, params.settings, params.root || null);
    if (a.language === 'angular-html') return definitionTemplate(a.template, params.offset, doc.path);
    if (a.language === 'scss' || a.language === 'css') return definitionCss(doc, a, params.offset);
    return definitionTs(doc, a, params.offset);
  },

  references: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return [];
    var a = analysisFor(doc, params.settings, params.root || null);
    if (a.language === 'angular-html') return referencesTemplate(a.template, params.offset);
    if (a.language === 'scss' || a.language === 'css') return referencesCss(doc.text, params.offset);
    for (var t = 0; t < (a.templates || []).length; t += 1) {
      var tpl = a.templates[t];
      if (params.offset >= tpl.range.from && params.offset <= tpl.range.to) return referencesTemplate(tpl.result, params.offset);
    }
    return referencesTs(a.model, params.offset);
  },

  hover: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var a = analysisFor(doc, params.settings, params.root || null);
    if (a.language === 'angular-html') return hoverTemplate(doc.text, a.template, a.ctx, params.offset);
    if (a.language === 'scss' || a.language === 'css') return null;
    return hoverTs(doc, a, params.offset);
  },

  format: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var lang = languageOf(doc);
    var text = lang === 'angular-html' ? formatTemplate(doc.text, params.settings) : lang === 'scss' || lang === 'css' ? formatCss(doc.text, params.settings) : formatTs(doc.text, params.settings);
    return { text: text };
  },

  describe: function (params) {
    return (params.files || []).map(function (f) {
      try {
        if (/\.html?$/.test(f.path)) return describeHtml(f.path, f.text);
        return describeTs(f.path, f.text);
      } catch (e) {
        return { kind: 'file', icon: 'ng-ts-file', tooltip: 'Could not be read: ' + String((e && e.message) || e), symbols: [] };
      }
    });
  },

  project: function (params) {
    return project(params);
  },

  newFile: function (params) {
    return newFile(params);
  },

  /** The import line for the file, for "Copy Import". */
  qualifiedName: function (params) {
    var d = describeTs(params.path, params.text || '');
    var top = d.symbols && d.symbols.filter(function (s) { return /class|interface|enum|function|variable|constant/.test(s.kind); })[0];
    var rel = './' + basename(params.path).replace(/\.ts$/, '');
    return { clipboard: top ? "import { " + top.name + " } from '" + rel + "';" : rel };
  },

  /** Where a name is declared in a file just opened: where to put the caret. */
  findSymbol: function (params) {
    var doc = documents.get(params.uri);
    if (!doc || languageOf(doc) !== 'typescript') return null;
    var model = tsModel(doc.path, doc.text, tsOptions(params.settings));
    var id = model.scopes[0].names[params.name];
    if (id === undefined) return null;
    var d = model.decls[id];
    return d.tok >= 0 ? { from: d.from, to: d.to } : null;
  },

  close: function (params) {
    analyses.delete(params.uri);
    return true;
  },
};

/* --- stylesheets: completion and navigation of their own --- */

var CSS_PROPERTIES = ('display position top right bottom left width height min-width min-height max-width max-height margin margin-top margin-right ' +
  'margin-bottom margin-left padding padding-top padding-right padding-bottom padding-left border border-radius border-color border-width ' +
  'border-style outline color background background-color background-image background-size background-position font font-family font-size ' +
  'font-weight font-style line-height letter-spacing text-align text-decoration text-transform white-space overflow overflow-x overflow-y ' +
  'opacity visibility z-index cursor pointer-events box-shadow box-sizing transition transform animation flex flex-direction flex-wrap ' +
  'flex-grow flex-shrink flex-basis justify-content align-items align-self align-content gap row-gap column-gap grid grid-template-columns ' +
  'grid-template-rows grid-column grid-row grid-area place-items inset aspect-ratio object-fit content filter backdrop-filter user-select ' +
  'container-type container-name scroll-behavior accent-color').split(' ');

function completeCss(text, analysis, offset) {
  var start = offset;
  while (start > 0 && /[\w$-]/.test(text[start - 1])) start -= 1;
  var prefix = text.slice(start, offset);
  var items = [];
  var lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  var line = text.slice(lineStart, offset);
  if (text[start - 1] === '$') {
    var re = /\$([\w-]+)\s*:/g;
    var m;
    while ((m = re.exec(text))) items.push({ label: m[1], type: 'variable' });
    return { from: start, items: filterItems(items, prefix) };
  }
  if (/:\s*[^;{}]*$/.test(line) && !/^\s*[&.#:\[]/.test(line)) {
    var vars = text.match(/--[\w-]+(?=\s*:)/g) || [];
    vars.forEach(function (v) { items.push({ label: 'var(' + v + ')', type: 'variable' }); });
    'auto none inherit initial flex grid block inline-block inline relative absolute fixed sticky hidden visible solid center space-between space-around column row wrap nowrap pointer bold normal italic transparent currentColor'.split(' ').forEach(function (w) { items.push({ label: w, type: 'keyword' }); });
    return { from: start, items: filterItems(items, prefix) };
  }
  CSS_PROPERTIES.forEach(function (p) { items.push({ label: p, type: 'property', apply: p + ': ' }); });
  [':host', ':host-context()', '::ng-deep'].forEach(function (p) { items.push({ label: p, type: 'keyword' }); });
  return { from: start, items: filterItems(items, prefix) };
}

function definitionCss(doc, analysis, offset) {
  var text = doc.text;
  var s = offset;
  while (s > 0 && /[\w-]/.test(text[s - 1])) s -= 1;
  var e = offset;
  while (e < text.length && /[\w-]/.test(text[e])) e += 1;
  var word = text.slice(s, e);
  if (text[s - 1] === '$') {
    var re = new RegExp('\\$' + word.replace(/[-]/g, '\\-') + '\\s*:');
    var m = re.exec(text);
    if (m) return { from: m.index, to: m.index + word.length + 1 };
  }
  if (/^--/.test(word)) {
    var at = text.indexOf(word + ':');
    if (at < 0) at = text.indexOf(word + ' :');
    if (at >= 0) return { from: at, to: at + word.length };
  }
  // @use 'x' / @import 'x': the file
  var lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  var lineEnd = text.indexOf('\n', offset);
  var line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
  var um = /@(use|forward|import)\s+['"]([^'"]+)['"]/.exec(line);
  if (um && !/^(sass:|~?@angular)/.test(um[2])) {
    var dir = dirname(doc.path);
    var p = um[2].replace(/^~/, '');
    var baseP = join(dir, p);
    var bn = basename(baseP);
    var dn = dirname(baseP);
    return { open: { candidates: [baseP + '.scss', dn + '/_' + bn + '.scss', baseP + '/_index.scss', baseP + '/index.scss', baseP + '.css', baseP], label: um[2] } };
  }
  if (text[s - 1] === '@' || /@include\s+[\w-]*$/.test(text.slice(lineStart, e))) {
    var mm = new RegExp('@mixin\\s+' + word + '\\b').exec(text);
    if (mm) return { from: mm.index + mm[0].length - word.length, to: mm.index + mm[0].length };
  }
  return null;
}

function referencesCss(text, offset) {
  var s = offset;
  while (s > 0 && /[\w-]/.test(text[s - 1])) s -= 1;
  var e = offset;
  while (e < text.length && /[\w-]/.test(text[e])) e += 1;
  var word = text.slice(s, e);
  var lead = text[s - 1] === '$' ? '\\$' : text[s - 1] === '.' ? '\\.' : '';
  if (!word || !lead && !/^--/.test(word)) return [];
  var out = [];
  var re = new RegExp((lead || '') + word.replace(/-/g, '\\-') + '(?![\\w-])', 'g');
  var m;
  while ((m = re.exec(text))) out.push({ from: m.index + (lead ? 1 : 0), to: m.index + m[0].length, write: /^\s*:/.test(text.slice(m.index + m[0].length)) });
  return out;
}

/* For the app's tests, which load this file in Node rather than in a worker. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    lexTs: lexTs, parseTs: parseTs, parseTemplate: parseTemplate, parseCss: parseCss, detectProject: detectProject, resolveModule: resolveModule,
    semanticTokensTs: semanticTokensTs, formatTs: formatTs, formatTemplate: formatTemplate, formatCss: formatCss, describeTs: describeTs,
    describeHtml: describeHtml, project: project, newFile: newFile, provider: provider, parseJsonc: parseJsonc, parseSelector: parseSelector,
    _setDocuments: function (d) { documents = d; }, _reset: function () { tsCache.clear(); analyses.clear(); },
  };
}
