/*
 * The Java language provider.
 *
 * Runs in a worker the app builds from a blob: no DOM, no modules, no disk. The
 * app hands it documents and asks it questions — the shape of every question is
 * the generic language contract (docs/language-extensions.md), modelled on the
 * Language Server Protocol so that a real language server can answer the same
 * questions later without the editor noticing the difference.
 *
 * What is here is a real front end, not a page of regular expressions: a lexer
 * that knows the whole lexical grammar of Java 25 (text blocks, every numeric
 * literal form, `non-sealed`, unnamed `_`), and a recursive-descent parser that
 * reads compilation units, module declarations, compact source files with
 * top-level methods, every kind of type declaration, members, and — inside
 * bodies — declarations, patterns, lambdas and references, each resolved
 * against the scope it was written in. It is tolerant by design: a file being
 * typed is broken most of the time, and a parser that gives up on the first
 * error colours nothing.
 *
 * What it cannot do is know about classes that are not in the file — that is
 * what a classpath is for, and what a Java language server (jdtls) adds.
 */

/* ------------------------------------------------------------------------ */
/* Lexer                                                                     */
/* ------------------------------------------------------------------------ */

var RESERVED = new Set((
  'abstract assert boolean break byte case catch char class const continue default do double else enum ' +
  'extends final finally float for goto if implements import instanceof int interface long native new ' +
  'package private protected public return short static strictfp super switch synchronized this throw ' +
  'throws transient try void volatile while true false null'
).split(' '));

var PRIMITIVES = new Set(['boolean', 'byte', 'char', 'short', 'int', 'long', 'float', 'double', 'void']);
var MODIFIERS = new Set([
  'public', 'protected', 'private', 'static', 'abstract', 'final', 'native', 'synchronized',
  'transient', 'volatile', 'strictfp', 'default', 'sealed', 'non-sealed',
]);
var CONTEXTUAL = new Set([
  'var', 'yield', 'record', 'sealed', 'permits', 'when', 'module', 'open', 'opens', 'exports',
  'requires', 'transitive', 'uses', 'provides', 'with', 'to',
]);
var TYPE_KEYWORDS = new Set(['class', 'interface', 'enum', 'record']);

var OPERATORS = [
  '>>>=', '<<=', '>>=', '...', '->', '::', '++', '--', '&&', '||', '==', '!=', '<=', '>=',
  '+=', '-=', '*=', '/=', '&=', '|=', '^=', '%=', '<<',
  '=', '>', '<', '!', '~', '?', ':', '+', '-', '*', '/', '&', '|', '^', '%',
];
var SEPARATORS = '(){}[];,.@';

function isIdStart(c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$' || c > '\u007f';
}
function isIdPart(c) {
  return isIdStart(c) || (c >= '0' && c <= '9');
}
function isDigit(c) {
  return c >= '0' && c <= '9';
}

var NUMBER_RE = new RegExp(
  [
    '0[xX][0-9a-fA-F_]*(?:\\.[0-9a-fA-F_]*)?(?:[pP][+-]?[0-9_]+)?[lLfFdD]?',
    '0[bB][01_]+[lL]?',
    '(?:[0-9][0-9_]*)?\\.?[0-9][0-9_]*(?:[eE][+-]?[0-9_]+)?[lLfFdD]?',
  ].join('|'),
  'y',
);

/**
 * Turn text into tokens. Comments are kept (the highlighter and JavaDoc need
 * them); whitespace is not. Each token: {k: kind, v: text, s: start, e: end, l: line}.
 * Kinds: id, kw, num, str, chr, tb (text block), lc, bc, doc, op, sep, bad.
 */
function lex(text) {
  var tokens = [];
  var errors = [];
  var i = 0;
  var line = 0;
  var n = text.length;
  while (i < n) {
    var c = text[i];
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f') {
      i += 1;
      continue;
    }
    var start = i;
    var startLine = line;
    // comments
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      tokens.push({ k: 'lc', v: text.slice(start, i), s: start, e: i, l: startLine });
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      var isDoc = text[i + 2] === '*' && text[i + 3] !== '/';
      i += 2;
      var closed = false;
      while (i < n) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (text[i] === '\n') line += 1;
        i += 1;
      }
      if (!closed) errors.push({ from: start, to: Math.min(start + 2, n), severity: 'error', message: 'Unclosed comment' });
      tokens.push({ k: isDoc ? 'doc' : 'bc', v: text.slice(start, i), s: start, e: i, l: startLine });
      continue;
    }
    // text blocks and strings
    if (c === '"') {
      if (text[i + 1] === '"' && text[i + 2] === '"') {
        i += 3;
        // the opening delimiter must be followed by a line terminator
        var j = i;
        while (j < n && (text[j] === ' ' || text[j] === '\t' || text[j] === '\f' || text[j] === '\r')) j += 1;
        if (text[j] !== '\n') {
          errors.push({ from: start, to: start + 3, severity: 'error', message: 'Illegal text block open delimiter sequence, missing line terminator' });
        }
        var done = false;
        while (i < n) {
          if (text[i] === '\\') {
            if (text[i + 1] === '\n') line += 1;
            i += 2;
            continue;
          }
          if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
            i += 3;
            done = true;
            break;
          }
          if (text[i] === '\n') line += 1;
          i += 1;
        }
        if (!done) errors.push({ from: start, to: start + 3, severity: 'error', message: 'Unclosed text block' });
        tokens.push({ k: 'tb', v: text.slice(start, i), s: start, e: i, l: startLine });
        continue;
      }
      i += 1;
      var ended = false;
      while (i < n && text[i] !== '\n') {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i += 1;
          ended = true;
          break;
        }
        i += 1;
      }
      if (!ended) errors.push({ from: start, to: i, severity: 'error', message: 'Unclosed string literal' });
      tokens.push({ k: 'str', v: text.slice(start, i), s: start, e: i, l: startLine });
      continue;
    }
    if (c === "'") {
      i += 1;
      var closedChar = false;
      while (i < n && text[i] !== '\n') {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === "'") {
          i += 1;
          closedChar = true;
          break;
        }
        i += 1;
      }
      if (!closedChar) errors.push({ from: start, to: i, severity: 'error', message: 'Unclosed character literal' });
      else if (i - start === 2) errors.push({ from: start, to: i, severity: 'error', message: 'Empty character literal' });
      tokens.push({ k: 'chr', v: text.slice(start, i), s: start, e: i, l: startLine });
      continue;
    }
    // numbers: a digit, or a dot followed by a digit
    if (isDigit(c) || (c === '.' && isDigit(text[i + 1] || ''))) {
      NUMBER_RE.lastIndex = i;
      var m = NUMBER_RE.exec(text);
      if (m && m[0].length) {
        i += m[0].length;
        tokens.push({ k: 'num', v: m[0], s: start, e: i, l: startLine });
        continue;
      }
    }
    // identifiers, keywords, and `non-sealed`
    if (isIdStart(c)) {
      while (i < n && isIdPart(text[i])) i += 1;
      var word = text.slice(start, i);
      if (word === 'non' && text.slice(i, i + 7) === '-sealed' && !isIdPart(text[i + 7] || '')) {
        i += 7;
        tokens.push({ k: 'kw', v: 'non-sealed', s: start, e: i, l: startLine });
        continue;
      }
      tokens.push({ k: RESERVED.has(word) ? 'kw' : 'id', v: word, s: start, e: i, l: startLine });
      continue;
    }
    if (SEPARATORS.indexOf(c) >= 0) {
      if (c === '.' && text[i + 1] === '.' && text[i + 2] === '.') {
        i += 3;
        tokens.push({ k: 'op', v: '...', s: start, e: i, l: startLine });
        continue;
      }
      i += 1;
      tokens.push({ k: 'sep', v: c, s: start, e: i, l: startLine });
      continue;
    }
    var op = null;
    for (var o = 0; o < OPERATORS.length; o += 1) {
      var cand = OPERATORS[o];
      if (text.startsWith(cand, i)) {
        op = cand;
        break;
      }
    }
    if (op) {
      i += op.length;
      tokens.push({ k: 'op', v: op, s: start, e: i, l: startLine });
      continue;
    }
    i += 1;
    errors.push({ from: start, to: i, severity: 'error', message: "Illegal character: '" + c + "'" });
    tokens.push({ k: 'bad', v: c, s: start, e: i, l: startLine });
  }
  return { tokens: tokens, errors: errors };
}

/* ------------------------------------------------------------------------ */
/* Well-known JDK types, so a List is coloured as the interface it is        */
/* ------------------------------------------------------------------------ */

var JDK_KINDS = Object.create(null);
(function () {
  var add = function (kind, names) {
    names.split(' ').forEach(function (name) {
      JDK_KINDS[name] = kind;
    });
  };
  add('interface', 'List Map Set Collection Iterable Iterator Comparable Comparator Runnable Callable Supplier Consumer ' +
    'BiConsumer Function BiFunction Predicate BiPredicate UnaryOperator BinaryOperator Stream IntStream LongStream ' +
    'DoubleStream CharSequence Deque Queue SortedMap SortedSet NavigableMap NavigableSet AutoCloseable Closeable ' +
    'Serializable Cloneable Executor ExecutorService ScheduledExecutorService Future CompletionStage Lock Path ' +
    'Collector Annotation Appendable Readable Flow Temporal TemporalAccessor ChronoLocalDate Entry Spliterator ' +
    'ConcurrentMap BlockingQueue ThreadFactory Optional$ SequencedCollection SequencedMap SequencedSet Gatherer ' +
    'ScopedValue$ StructuredTaskScope$');
  add('class', 'Object String StringBuilder StringBuffer Integer Long Short Byte Double Float Boolean Character Number ' +
    'Math System Thread Class Enum Record Void Optional ArrayList LinkedList HashMap LinkedHashMap TreeMap HashSet ' +
    'LinkedHashSet TreeSet ArrayDeque PriorityQueue Arrays Collections Objects Exception RuntimeException Error ' +
    'Throwable IllegalArgumentException IllegalStateException NullPointerException UnsupportedOperationException ' +
    'IOException UncheckedIOException InterruptedException CompletableFuture Executors Duration Instant LocalDate ' +
    'LocalDateTime LocalTime ZonedDateTime OffsetDateTime UUID BigDecimal BigInteger Pattern Matcher Files Paths ' +
    'Collectors StreamSupport AtomicInteger AtomicLong AtomicBoolean AtomicReference ConcurrentHashMap ' +
    'CopyOnWriteArrayList ReentrantLock Logger Scanner Random ThreadLocal ScopedValue StructuredTaskScope');
  add('enum', 'TimeUnit ElementType RetentionPolicy ChronoUnit DayOfWeek Month RoundingMode StandardCharsets$ Thread.State');
  add('annotation', 'Override Deprecated SuppressWarnings FunctionalInterface SafeVarargs Retention Target Documented ' +
    'Inherited Repeatable Native');
})();

var JAVA_LANG = [
  'Object', 'String', 'StringBuilder', 'Integer', 'Long', 'Short', 'Byte', 'Double', 'Float', 'Boolean', 'Character',
  'Number', 'Math', 'System', 'Thread', 'Class', 'Enum', 'Record', 'Void', 'Iterable', 'Comparable', 'Runnable',
  'CharSequence', 'AutoCloseable', 'Exception', 'RuntimeException', 'Error', 'Throwable', 'IllegalArgumentException',
  'IllegalStateException', 'NullPointerException', 'UnsupportedOperationException', 'InterruptedException',
  'Override', 'Deprecated', 'SuppressWarnings', 'FunctionalInterface', 'SafeVarargs', 'ScopedValue', 'IO',
];

/* ------------------------------------------------------------------------ */
/* Parser                                                                    */
/* ------------------------------------------------------------------------ */

/**
 * The model the parser builds. Everything else — tokens, outline, diagnostics,
 * folding, completion, navigation, hover — is read out of it.
 */
function parse(text, path) {
  var lexed = lex(text);
  var all = lexed.tokens;
  var toks = [];
  var docBefore = Object.create(null); // significant token index -> the JavaDoc right before it
  var lastDoc = null;
  for (var a = 0; a < all.length; a += 1) {
    var t = all[a];
    if (t.k === 'lc' || t.k === 'bc') continue;
    if (t.k === 'doc') {
      lastDoc = t;
      continue;
    }
    if (lastDoc) {
      docBefore[toks.length] = lastDoc;
      lastDoc = null;
    }
    t.i = toks.length;
    toks.push(t);
  }

  var model = {
    text: text,
    path: path || '',
    all: all,
    toks: toks,
    diagnostics: lexed.errors.slice(),
    sem: new Array(toks.length), // per token: [type, modifiers]
    symbols: [], // the outline
    decls: [], // every declaration: {id, name, kind, tok, scope, type, mods, doc, detail, from, to}
    refs: new Array(toks.length), // token index -> decl id
    scopes: [], // {id, parent, from, to, kind, owner}
    types: Object.create(null), // simple name -> decl, for types declared in this file
    packageName: '',
    packageTok: null,
    imports: [], // {name, simple, isStatic, wildcard, isModule, from, to, tokFrom, tokTo}
    folding: [],
    typeDecls: [],
    module: null,
    implicitClass: false,
  };

  var pos = 0;
  var EOF = { k: 'eof', v: '', s: text.length, e: text.length, l: 0, i: toks.length };
  function at(k) {
    return toks[pos + (k || 0)] || EOF;
  }
  function is(v, k) {
    var t = at(k);
    return t.v === v && t.k !== 'str' && t.k !== 'chr' && t.k !== 'tb';
  }
  function isId(k) {
    return at(k).k === 'id';
  }
  function next() {
    var t = at();
    if (pos < toks.length) pos += 1;
    return t;
  }
  function error(tok, message, severity) {
    var from = tok ? tok.s : text.length;
    var to = tok ? Math.max(tok.e, from + 1) : text.length;
    model.diagnostics.push({ from: Math.min(from, text.length), to: Math.min(to, text.length), severity: severity || 'error', message: message });
  }
  function expectAfterPrevious(v, message) {
    if (is(v)) {
      next();
      return true;
    }
    var prev = toks[pos - 1];
    var where = prev ? { s: prev.e, e: prev.e + 1 } : at();
    error(where, message || "'" + v + "' expected");
    return false;
  }
  function mark(tok, type, mods) {
    if (!tok || tok.i === undefined) return;
    var existing = model.sem[tok.i];
    if (existing && mods && existing[1]) mods = existing[1] + ' ' + mods;
    model.sem[tok.i] = [type, mods || ''];
  }

  /* --- scopes and declarations --- */
  var scopeStack = [];
  function pushScope(kind, from, owner) {
    var scope = { id: model.scopes.length, parent: scopeStack.length ? scopeStack[scopeStack.length - 1].id : -1, from: from, to: text.length, kind: kind, owner: owner === undefined ? null : owner, names: Object.create(null), methods: Object.create(null) };
    model.scopes.push(scope);
    scopeStack.push(scope);
    return scope;
  }
  function popScope(to) {
    var scope = scopeStack.pop();
    if (scope) scope.to = to;
    return scope;
  }
  function currentScope() {
    return scopeStack[scopeStack.length - 1];
  }
  function declare(tok, kind, extra) {
    var scope = currentScope();
    var decl = {
      id: model.decls.length,
      name: tok.v,
      kind: kind,
      tok: tok.i,
      from: tok.s,
      to: tok.e,
      scope: scope ? scope.id : -1,
      type: (extra && extra.type) || '',
      mods: (extra && extra.mods) || [],
      doc: (extra && extra.doc) || null,
      detail: (extra && extra.detail) || '',
      owner: extra && extra.owner !== undefined && extra.owner !== null ? extra.owner : null,
      isStatic: Boolean(extra && extra.mods && extra.mods.indexOf('static') >= 0),
    };
    model.decls.push(decl);
    if (scope && tok.v !== '_') {
      var earlier = scope.names[tok.v] !== undefined ? model.decls[scope.names[tok.v]] : null;
      // pattern variables are flow-scoped: two sibling `if (x instanceof T t)` are both legal
      if (earlier && (kind === 'variable' || kind === 'parameter') && (earlier.kind === 'variable' || earlier.kind === 'parameter') && !(extra && extra.pattern) && !earlier.pattern) {
        error(tok, "Variable '" + tok.v + "' is already defined in the scope");
      }
      if (kind !== 'method' && kind !== 'constructor') scope.names[tok.v] = decl.id;
      else {
        (scope.methods[tok.v] = scope.methods[tok.v] || []).push(decl.id);
      }
    }
    model.refs[tok.i] = decl.id;
    return decl;
  }
  function lookup(name, scopeIndex, wantMethod) {
    for (var s = scopeIndex; s >= 0; s = model.scopes[s].parent) {
      var scope = model.scopes[s];
      if (wantMethod) {
        if (scope.methods && scope.methods[name]) return scope.methods[name][0];
      } else if (scope.names[name] !== undefined) return scope.names[name];
    }
    return undefined;
  }

  /* --- JavaDoc of the declaration starting at a token --- */
  function docAt(tokIndex) {
    return docBefore[tokIndex] || null;
  }

  /* --- small skipping helpers --- */
  /** Index of the token closing the bracket opened at `index`, or -1. */
  var closer = { '(': ')', '[': ']', '{': '}' };
  function matchFrom(index) {
    var open = toks[index].v;
    var close = closer[open];
    var depth = 0;
    for (var k = index; k < toks.length; k += 1) {
      var tk = toks[k];
      if (tk.k !== 'sep') continue;
      if (tk.v === open) depth += 1;
      else if (tk.v === close) {
        depth -= 1;
        if (depth === 0) return k;
      }
    }
    return -1;
  }

  /* --- annotations and modifiers --- */
  function parseAnnotation(scopeForArgs) {
    // at '@', not '@interface'
    var atTok = next();
    var name = parseQualifiedName('annotation');
    mark(atTok, 'annotation');
    var end = name.last;
    if (is('(')) {
      var open = pos;
      var close = matchFrom(open);
      if (close < 0) {
        error(at(), "')' expected");
        close = toks.length - 1;
      }
      walkExpressionRange(open + 1, close, scopeForArgs, { annotationArgs: true });
      pos = close + 1;
      end = toks[close];
    }
    return { name: name.text, from: atTok.s, to: end ? end.e : atTok.e };
  }

  function parseModifiers() {
    var mods = [];
    var annotations = [];
    for (;;) {
      var t = at();
      if (t.v === '@' && t.k === 'sep' && !is('interface', 1)) {
        var ann = parseAnnotation(currentScope() ? currentScope().id : -1);
        annotations.push(ann.name);
        continue;
      }
      if (t.k === 'kw' && MODIFIERS.has(t.v)) {
        // `default` as a modifier only where a member starts; in a switch it is a label
        mark(t, 'modifier');
        mods.push(t.v);
        next();
        continue;
      }
      if (t.k === 'id' && (t.v === 'sealed') && (isId(1) || at(1).k === 'kw')) {
        mark(t, 'modifier');
        mods.push(t.v);
        next();
        continue;
      }
      break;
    }
    return { mods: mods, annotations: annotations };
  }

  /* --- names and types --- */
  /** a.b.c; segments marked as namespace except the last, which gets `lastType`. */
  function parseQualifiedName(lastType) {
    var parts = [];
    var first = at();
    var last = null;
    if (!isId() && at().k !== 'kw') return { text: '', first: first, last: null, parts: parts };
    last = next();
    parts.push(last);
    while (is('.') && (isId(1) || (at(1).k === 'kw' && !RESERVED.has(at(1).v) ))) {
      next();
      last = next();
      parts.push(last);
    }
    for (var p = 0; p < parts.length; p += 1) {
      mark(parts[p], p === parts.length - 1 ? lastType : 'namespace');
    }
    return { text: parts.map(function (x) { return x.v; }).join('.'), first: first, last: last, parts: parts };
  }

  /**
   * Try to read a type starting at token index `i`, without moving. Returns the
   * index just past it, or -1. Reads annotations, primitives, qualified names,
   * type arguments (wildcards and bounds), nested `Outer<A>.Inner<B>` and dims.
   */
  function scanType(i, allowVar) {
    var t = toks[i];
    if (!t) return -1;
    while (t && t.v === '@' && t.k === 'sep') {
      // type annotation
      var j = i + 1;
      if (!toks[j] || toks[j].k !== 'id') return -1;
      j += 1;
      while (toks[j] && toks[j].v === '.' && toks[j + 1] && toks[j + 1].k === 'id') j += 2;
      if (toks[j] && toks[j].v === '(') {
        var save = pos;
        pos = j;
        var close = matchFrom(j);
        pos = save;
        if (close < 0) return -1;
        j = close + 1;
      }
      i = j;
      t = toks[i];
    }
    if (!t) return -1;
    if (t.k === 'kw' && PRIMITIVES.has(t.v)) {
      i += 1;
    } else if (t.k === 'id') {
      if (t.v === 'var' && !allowVar) return -1;
      // restricted identifiers can never name a type
      if (t.v === 'yield' || t.v === 'record' || t.v === 'permits' || t.v === 'sealed' || t.v === 'when') return -1;
      i += 1;
      if (toks[i] && toks[i].v === '<') {
        i = scanTypeArgs(i);
        if (i < 0) return -1;
      }
      while (toks[i] && toks[i].v === '.' && toks[i + 1] && (toks[i + 1].k === 'id' || toks[i + 1].v === '@')) {
        i += 1;
        while (toks[i] && toks[i].v === '@') {
          i += 2;
          while (toks[i] && toks[i].v === '.' && toks[i + 1] && toks[i + 1].k === 'id') i += 2;
        }
        if (!toks[i] || toks[i].k !== 'id') return -1;
        i += 1;
        if (toks[i] && toks[i].v === '<') {
          i = scanTypeArgs(i);
          if (i < 0) return -1;
        }
      }
    } else {
      return -1;
    }
    while (toks[i] && toks[i].v === '[' && toks[i + 1] && toks[i + 1].v === ']') i += 2;
    return i;
  }
  function scanTypeArgs(i) {
    // at '<'
    i += 1;
    if (toks[i] && toks[i].v === '>') return i + 1; // diamond
    for (;;) {
      var t = toks[i];
      if (!t) return -1;
      if (t.v === '?') {
        i += 1;
        if (toks[i] && (toks[i].v === 'extends' || toks[i].v === 'super')) {
          i = scanType(i + 1);
          if (i < 0) return -1;
          while (toks[i] && toks[i].v === '&') {
            i = scanType(i + 1);
            if (i < 0) return -1;
          }
        }
      } else {
        i = scanType(i);
        if (i < 0) return -1;
      }
      if (!toks[i]) return -1;
      if (toks[i].v === ',') {
        i += 1;
        continue;
      }
      if (toks[i].v === '>') return i + 1;
      // `>>` is lexed as two `>` — handled above. `>=` and `>>=` end a type only in broken code.
      return -1;
    }
  }

  /** Mark the tokens of a type that `scanType` accepted between [from, to). */
  function markType(from, to, scopeIndex) {
    for (var k = from; k < to; k += 1) {
      var t = toks[k];
      if (t.v === '@' && t.k === 'sep') {
        mark(t, 'annotation');
        // the annotation name
        var q = k + 1;
        while (toks[q] && toks[q].k === 'id') {
          mark(toks[q], toks[q + 1] && toks[q + 1].v === '.' ? 'namespace' : 'annotation');
          if (toks[q + 1] && toks[q + 1].v === '.') q += 2;
          else break;
        }
        k = q;
        continue;
      }
      if (t.k === 'kw' && (t.v === 'extends' || t.v === 'super')) continue;
      if (t.k !== 'id') continue;
      // a lowercase segment followed by '.' is a package
      var nextTok = toks[k + 1];
      if (nextTok && nextTok.v === '.' && /^[a-z_]/.test(t.v) && !isKnownType(t.v, scopeIndex)) {
        mark(t, 'namespace');
        continue;
      }
      markTypeName(t, scopeIndex);
    }
  }
  function isKnownType(name, scopeIndex) {
    if (model.types[name]) return true;
    var d = lookup(name, scopeIndex);
    return d !== undefined && model.decls[d].kind === 'typeParameter';
  }
  function markTypeName(t, scopeIndex) {
    var d = lookup(t.v, scopeIndex);
    if (d !== undefined && model.decls[d].kind === 'typeParameter') {
      mark(t, 'typeParameter');
      model.refs[t.i] = d;
      return;
    }
    var local = model.types[t.v];
    if (local) {
      mark(t, local.kind, local.mods.indexOf('abstract') >= 0 ? 'abstract' : '');
      model.refs[t.i] = local.id;
      return;
    }
    var known = JDK_KINDS[t.v];
    mark(t, known || 'type', known ? 'defaultLibrary' : '');
  }

  function typeText(from, to) {
    var out = '';
    for (var k = from; k < to; k += 1) {
      var t = toks[k];
      if (k > from && (t.k === 'id' || t.k === 'kw') && (toks[k - 1].k === 'id' || toks[k - 1].k === 'kw')) out += ' ';
      if (t.v === '?' || (t.k === 'kw' && (t.v === 'extends' || t.v === 'super'))) {
        out += (t.v === '?' ? '?' : ' ' + t.v + ' ');
        continue;
      }
      if (t.v === ',') {
        out += ', ';
        continue;
      }
      out += t.v;
    }
    return out.replace(/\s+/g, ' ').replace(/ \?/g, '?').trim();
  }

  /** Read a type at `pos`, mark it, and move past it. */
  function parseType(allowVar) {
    var end = scanType(pos, allowVar);
    if (end < 0) {
      return null;
    }
    var from = pos;
    if (toks[from].v === 'var') mark(toks[from], 'keyword');
    else markType(from, end, currentScope() ? currentScope().id : -1);
    pos = end;
    return { from: from, to: end, text: typeText(from, end) };
  }

  function parseTypeParameters(ownerDecl) {
    // at '<'
    var params = [];
    next();
    while (!is('>') && at().k !== 'eof') {
      while (is('@')) parseAnnotation(currentScope().id);
      if (isId()) {
        var tp = next();
        var decl = declare(tp, 'typeParameter', { owner: ownerDecl ? ownerDecl.id : null });
        mark(tp, 'typeParameter', 'declaration');
        params.push(decl.name);
        if (is('extends')) {
          next();
          parseType();
          while (is('&')) {
            next();
            parseType();
          }
        }
      } else {
        error(at(), 'Identifier expected');
        next();
      }
      if (is(',')) next();
      else break;
    }
    expectAfterPrevious('>');
    return params;
  }

  /* --- compilation unit --- */
  function parseCompilationUnit() {
    pushScope('file', 0);
    // package
    var mods0 = pos;
    var pre = parseModifiers(); // package annotations (package-info.java)
    if (is('package')) {
      mark(next(), 'keyword');
      var name = parseQualifiedName('namespace');
      model.packageName = name.text;
      model.packageTok = name.first;
      if (!name.text) error(at(), 'Identifier expected');
      expectAfterPrevious(';');
    } else {
      pos = mods0;
      void pre;
    }
    // imports
    var importsFrom = -1;
    var importsTo = -1;
    while (is('import')) {
      var importTok = next();
      if (importsFrom < 0) importsFrom = importTok.s;
      var isStatic = false;
      var isModule = false;
      if (is('static')) {
        mark(next(), 'keyword');
        isStatic = true;
      } else if (is('module') && isId(1)) {
        mark(next(), 'keyword');
        isModule = true;
      }
      var parts = [];
      var wildcard = false;
      while (isId() || at().k === 'kw') {
        parts.push(next());
        if (is('.')) {
          next();
          if (is('*')) {
            next();
            wildcard = true;
            break;
          }
        } else break;
      }
      for (var p = 0; p < parts.length; p += 1) {
        var last = p === parts.length - 1 && !wildcard;
        if (isModule) mark(parts[p], 'namespace');
        else if (!last) mark(parts[p], /^[A-Z]/.test(parts[p].v) ? 'class' : 'namespace');
        else if (isStatic) mark(parts[p], /^[A-Z0-9_]+$/.test(parts[p].v) ? 'property' : 'method', 'static');
        else {
          var known = JDK_KINDS[parts[p].v];
          mark(parts[p], known || 'type');
        }
      }
      var semi = at();
      expectAfterPrevious(';');
      importsTo = (semi.v === ';' ? semi.e : (toks[pos - 1] || semi).e);
      if (parts.length) {
        model.imports.push({
          name: parts.map(function (x) { return x.v; }).join('.'),
          simple: wildcard || isModule ? '' : parts[parts.length - 1].v,
          tok: parts[parts.length - 1].i,
          isStatic: isStatic,
          isModule: isModule,
          wildcard: wildcard,
          from: importTok.s,
          to: importsTo,
          line: importTok.l,
        });
      } else {
        error(importTok, 'Identifier expected');
      }
    }
    if (model.imports.length > 1) model.folding.push([importsFrom, importsTo, 'imports']);

    // module declaration (module-info.java)
    var save = pos;
    parseModifiers();
    if ((is('module') && isId(1)) || (is('open') && is('module', 1))) {
      parseModule();
      popScope(text.length);
      return;
    }
    pos = save;

    // pre-pass: every type declared anywhere in the file, so a reference before
    // its declaration is still coloured for what it is
    prescanTypes();

    var implicit = null;
    while (at().k !== 'eof') {
      if (is(';')) {
        next();
        continue;
      }
      var start = pos;
      var doc = docAt(pos);
      var m = parseModifiers();
      if (is('class') || is('interface') || is('enum') || (is('record') && isId(1)) || (is('@') && is('interface', 1))) {
        var decl = parseTypeDeclaration(m, doc, null);
        if (decl) model.typeDecls.push(decl);
        continue;
      }
      if (at().k === 'eof') break;
      // Java 25 compact source file: fields and methods with no class around them
      if (!implicit) {
        implicit = makeImplicitClass();
      }
      var ok = parseMember(implicit, m, doc, start);
      if (!ok) {
        error(at(), 'Class, interface, enum, or record expected');
        skipToRecovery();
      }
      // whatever happened, move on: a parser that stands still on a stray '}' never finishes
      if (pos === start) next();
    }
    if (implicit) {
      popScope(text.length);
      implicit.symbol.to = text.length;
    }
    popScope(text.length);
  }

  function makeImplicitClass() {
    model.implicitClass = true;
    var name = (model.path.split('/').pop() || 'Main').replace(/\.java$/, '');
    var decl = {
      id: model.decls.length, name: name, kind: 'class', tok: -1, from: at().s, to: at().s, scope: 0,
      type: '', mods: ['final'], doc: null, detail: 'implicitly declared class', owner: null, implicit: true,
    };
    model.decls.push(decl);
    var symbol = { name: name, kind: 'class', from: at().s, to: text.length, selFrom: at().s, selTo: at().s, detail: 'compact source file', children: [] };
    model.symbols.push(symbol);
    var scope = pushScope('class', at().s, decl.id);
    var info = { decl: decl, symbol: symbol, scope: scope, kind: 'class', name: name };
    model.typeDecls.push(decl);
    return info;
  }

  function prescanTypes() {
    for (var k = 0; k < toks.length - 1; k += 1) {
      var t = toks[k];
      var kind = null;
      if (t.k === 'kw' && (t.v === 'class' || t.v === 'interface' || t.v === 'enum')) {
        if (toks[k - 1] && toks[k - 1].v === '.') continue; // Foo.class
        kind = t.v;
        if (t.v === 'interface' && toks[k - 1] && toks[k - 1].v === '@') kind = 'annotation';
      } else if (t.k === 'id' && t.v === 'record' && toks[k + 1].k === 'id' && toks[k + 2] && (toks[k + 2].v === '(' || toks[k + 2].v === '<')) {
        kind = 'record';
      }
      if (!kind) continue;
      var nameTok = toks[k + 1];
      if (!nameTok || nameTok.k !== 'id') continue;
      if (model.types[nameTok.v]) continue;
      // is it abstract?
      var mods = [];
      for (var b = k - 1; b >= 0 && b >= k - 6; b -= 1) {
        if (toks[b].k === 'kw' && MODIFIERS.has(toks[b].v)) mods.push(toks[b].v);
        else if (toks[b].v === 'sealed') mods.push('sealed');
        else break;
      }
      model.types[nameTok.v] = { id: -1, name: nameTok.v, kind: kind, mods: mods, pending: true };
    }
  }

  function parseModule() {
    var open = false;
    if (is('open')) {
      mark(next(), 'keyword');
      open = true;
    }
    mark(next(), 'keyword');
    var name = parseQualifiedName('namespace');
    model.module = { name: name.text, open: open };
    var symbol = { name: name.text, kind: 'module', from: name.first.s, to: text.length, selFrom: name.first.s, selTo: name.last ? name.last.e : name.first.e, detail: open ? 'open module' : 'module', children: [] };
    model.symbols.push(symbol);
    if (!is('{')) {
      error(at(), "'{' expected");
      return;
    }
    var openBrace = next();
    while (!is('}') && at().k !== 'eof') {
      var t = at();
      if (t.k === 'id' && (t.v === 'requires' || t.v === 'exports' || t.v === 'opens' || t.v === 'uses' || t.v === 'provides')) {
        mark(next(), 'keyword');
        while (is('transitive') || is('static')) mark(next(), 'keyword');
        var target = parseQualifiedName(t.v === 'uses' || t.v === 'provides' ? 'type' : 'namespace');
        symbol.children.push({ name: t.v + ' ' + target.text, kind: 'namespace', from: t.s, to: (target.last || t).e, selFrom: t.s, selTo: (target.last || t).e, detail: '', children: [] });
        if (is('to') || is('with')) {
          mark(next(), 'keyword');
          parseQualifiedName(t.v === 'provides' ? 'type' : 'namespace');
          while (is(',')) {
            next();
            parseQualifiedName(t.v === 'provides' ? 'type' : 'namespace');
          }
        }
        expectAfterPrevious(';');
        continue;
      }
      error(t, 'Module directive expected');
      next();
    }
    var closeTok = at();
    expectAfterPrevious('}');
    symbol.to = closeTok.e;
    model.folding.push([openBrace.e, closeTok.s, 'block']);
  }

  function skipToRecovery() {
    var depth = 0;
    while (at().k !== 'eof') {
      var t = at();
      if (t.v === '{') depth += 1;
      if (t.v === '}') {
        if (depth === 0) return;
        depth -= 1;
        if (depth === 0) {
          next();
          return;
        }
      }
      if (t.v === ';' && depth === 0) {
        next();
        return;
      }
      next();
    }
  }

  /* --- type declarations --- */
  function parseTypeDeclaration(m, doc, outer) {
    var kindTok = at();
    var kind;
    if (kindTok.v === '@') {
      mark(next(), 'annotation');
      kind = 'annotation';
    } else {
      kind = kindTok.v;
    }
    mark(next(), 'keyword');
    if (!isId()) {
      error(at(), 'Identifier expected');
      skipToRecovery();
      return null;
    }
    var nameTok = next();
    var mods = m.mods.slice();
    if (outer && (outer.kind === 'interface' || outer.kind === 'annotation') && mods.indexOf('static') < 0) mods.push('static');
    var decl = declare(nameTok, kind, { mods: mods, doc: doc, owner: outer ? outer.decl.id : null });
    decl.annotations = m.annotations;
    model.types[nameTok.v] = decl;
    mark(nameTok, kind, 'declaration' + (mods.indexOf('abstract') >= 0 ? ' abstract' : '') + (m.annotations.indexOf('Deprecated') >= 0 ? ' deprecated' : ''));
    var symbol = {
      name: nameTok.v,
      kind: kind,
      from: kindTok.s,
      to: nameTok.e,
      selFrom: nameTok.s,
      selTo: nameTok.e,
      detail: mods.filter(function (x) { return x !== 'public' && x !== 'private' && x !== 'protected'; }).join(' '),
      children: [],
      deprecated: m.annotations.indexOf('Deprecated') >= 0,
      modifiers: mods,
      annotations: m.annotations,
    };
    (outer ? outer.symbol.children : model.symbols).push(symbol);
    var scope = pushScope('class', nameTok.s, decl.id);
    var info = { decl: decl, symbol: symbol, scope: scope, kind: kind, name: nameTok.v, extends: [], implements: [], permits: [] };

    if (is('<')) decl.typeParams = parseTypeParameters(decl);
    if (kind === 'record') {
      if (!is('(')) error(at(), "'(' expected");
      else {
        next();
        var components = [];
        while (!is(')') && at().k !== 'eof') {
          var cdoc = null;
          var cm = parseModifiers();
          var ty = parseType();
          if (!ty) {
            error(at(), 'Type expected');
            break;
          }
          if (is('...')) next();
          if (!isId()) {
            error(at(), 'Identifier expected');
            break;
          }
          var cn = next();
          var field = declare(cn, 'property', { type: ty.text, mods: ['private', 'final'], owner: decl.id, doc: cdoc });
          field.component = true;
          mark(cn, 'property', 'declaration readonly');
          components.push(ty.text + ' ' + cn.v);
          symbol.children.push({ name: cn.v, kind: 'field', from: toks[ty.from].s, to: cn.e, selFrom: cn.s, selTo: cn.e, detail: ty.text, children: [] });
          void cm;
          if (is(',')) next();
          else break;
        }
        expectAfterPrevious(')');
        decl.components = components;
        symbol.detail = '(' + components.join(', ') + ')';
      }
    }
    var clause = function (word, into) {
      if (!is(word)) return;
      mark(next(), 'keyword');
      do {
        if (is(',')) next();
        var ty = parseType();
        if (!ty) {
          error(at(), 'Type expected');
          break;
        }
        into.push(ty.text);
      } while (is(','));
    };
    clause('extends', info.extends);
    clause('implements', info.implements);
    if (is('permits')) {
      mark(at(), 'keyword');
      clause('permits', info.permits);
    }
    decl.extendsList = info.extends;
    decl.implementsList = info.implements;
    if (!is('{')) {
      error(at(), "'{' expected");
      popScope(at().s);
      skipToRecovery();
      return decl;
    }
    var open = next();
    parseClassBody(info);
    var close = at();
    if (!expectAfterPrevious('}', "'}' expected")) close = toks[pos - 1] || close;
    popScope(close.e);
    symbol.to = close.e;
    decl.to = close.e;
    decl.bodyFrom = open.s;
    decl.bodyTo = close.e;
    model.folding.push([open.e, close.s, 'block']);
    return decl;
  }

  function parseClassBody(info) {
    if (info.kind === 'enum') parseEnumConstants(info);
    while (!is('}') && at().k !== 'eof') {
      if (is(';')) {
        next();
        continue;
      }
      var start = pos;
      var doc = docAt(pos);
      // initializer blocks
      if (is('{') || (is('static') && is('{', 1))) {
        if (is('static')) mark(next(), 'modifier');
        parseBlock(info, null);
        continue;
      }
      var m = parseModifiers();
      if (is('class') || is('interface') || is('enum') || (is('record') && isId(1)) || (is('@') && is('interface', 1))) {
        parseTypeDeclaration(m, doc, info);
        continue;
      }
      if (!parseMember(info, m, doc, start)) {
        error(at(), info.kind === 'annotation' ? 'Annotation member expected' : 'Unexpected token');
        skipToRecovery();
      }
      if (pos === start && !is('}')) next();
    }
  }

  function parseEnumConstants(info) {
    while (!is(';') && !is('}') && at().k !== 'eof') {
      var doc = docAt(pos);
      while (is('@')) parseAnnotation(info.scope.id);
      if (!isId()) {
        error(at(), 'Identifier expected');
        skipToRecovery();
        return;
      }
      var nameTok = next();
      declare(nameTok, 'enumMember', { mods: ['public', 'static', 'final'], owner: info.decl.id, doc: doc, type: info.name });
      mark(nameTok, 'enumMember', 'declaration static readonly');
      var sym = { name: nameTok.v, kind: 'enumMember', from: nameTok.s, to: nameTok.e, selFrom: nameTok.s, selTo: nameTok.e, detail: '', children: [] };
      info.symbol.children.push(sym);
      if (is('(')) {
        var close = matchFrom(pos);
        if (close < 0) {
          error(at(), "')' expected");
          return;
        }
        walkExpressionRange(pos + 1, close, info.scope.id, {});
        pos = close + 1;
        sym.to = toks[close].e;
      }
      if (is('{')) {
        // constant body: an anonymous class
        var anon = { decl: info.decl, symbol: sym, scope: pushScope('class', at().s, info.decl.id), kind: 'class', name: nameTok.v };
        var open = next();
        parseClassBody(anon);
        var closeTok = at();
        expectAfterPrevious('}');
        popScope(closeTok.e);
        sym.to = closeTok.e;
        model.folding.push([open.e, closeTok.s, 'block']);
      }
      if (is(',')) {
        next();
        continue;
      }
      break;
    }
    if (is(';')) next();
  }

  /** A field, method, constructor or compact constructor. False when it is none of them. */
  function parseMember(info, m, doc, start) {
    var typeParams = null;
    if (is('<')) typeParams = parseTypeParameters(null);
    var first = at();
    // constructor: Name (
    if (first.k === 'id' && first.v === info.name && is('(', 1)) {
      return parseMethodRest(info, m, doc, null, next(), 'constructor', typeParams, start);
    }
    // compact canonical constructor of a record: Name {
    if (info.kind === 'record' && first.k === 'id' && first.v === info.name && is('{', 1)) {
      var nameTok = next();
      var decl = declare(nameTok, 'constructor', { mods: m.mods, owner: info.decl.id, doc: doc, detail: 'compact canonical constructor' });
      mark(nameTok, 'record', 'declaration');
      var sym = { name: nameTok.v, kind: 'constructor', from: toks[start].s, to: nameTok.e, selFrom: nameTok.s, selTo: nameTok.e, detail: '(compact)', children: [] };
      info.symbol.children.push(sym);
      // the components are in scope as parameters
      pushScope('method', nameTok.s, decl.id);
      (info.decl.components || []).forEach(function () {});
      var end = parseBlock(info, decl);
      popScope(end);
      sym.to = end;
      return true;
    }
    // a method with no return type: `foo(` where a type was due
    if (first.k === 'id' && is('(', 1) && first.v !== info.name) {
      error(first, 'Invalid method declaration; return type required');
      return parseMethodRest(info, m, doc, { text: '', from: pos, to: pos }, next(), 'method', typeParams, start);
    }
    var type = parseType(true);
    if (!type) return false;
    if (!isId()) {
      if (at().k === 'kw') error(at(), "'" + at().v + "' is a reserved word and cannot be used as a name");
      else error(at(), 'Identifier expected');
      skipToRecovery();
      return true;
    }
    if (is('(', 1)) {
      return parseMethodRest(info, m, doc, type, next(), 'method', typeParams, start);
    }
    // fields
    var isConst = m.mods.indexOf('static') >= 0 && m.mods.indexOf('final') >= 0;
    var inInterface = info.kind === 'interface' || info.kind === 'annotation';
    if (inInterface) isConst = true;
    for (;;) {
      if (!isId()) {
        error(at(), 'Identifier expected');
        break;
      }
      var fieldTok = next();
      var dims = '';
      while (is('[') && is(']', 1)) {
        next();
        next();
        dims += '[]';
      }
      var mods = m.mods.slice();
      if (inInterface) mods.push('public', 'static', 'final');
      var fdecl = declare(fieldTok, isConst ? 'constant' : 'property', { type: type.text + dims, mods: mods, owner: info.decl.id, doc: doc });
      fdecl.annotations = m.annotations;
      var modsStr = 'declaration' + (mods.indexOf('static') >= 0 ? ' static' : '') + (mods.indexOf('final') >= 0 ? ' readonly' : '') + (m.annotations.indexOf('Deprecated') >= 0 ? ' deprecated' : '');
      mark(fieldTok, isConst ? 'constant' : 'property', modsStr);
      var fsym = { name: fieldTok.v, kind: isConst ? 'constant' : 'field', from: toks[start].s, to: fieldTok.e, selFrom: fieldTok.s, selTo: fieldTok.e, detail: type.text + dims, children: [], modifiers: mods, deprecated: m.annotations.indexOf('Deprecated') >= 0 };
      info.symbol.children.push(fsym);
      if (is('=')) {
        next();
        var endInit = scanExpressionEnd(pos, [',', ';']);
        walkExpressionRange(pos, endInit, info.scope.id, {});
        if (endInit > pos && toks[endInit - 1]) fsym.to = toks[endInit - 1].e;
        pos = endInit;
      }
      if (is(',')) {
        next();
        continue;
      }
      break;
    }
    expectAfterPrevious(';');
    return true;
  }

  /** Index of the first top-level token in `stops` from `i`, respecting brackets. */
  function scanExpressionEnd(i, stops) {
    var depth = 0;
    for (var k = i; k < toks.length; k += 1) {
      var t = toks[k];
      // type arguments hold commas that end nothing: new HashMap<String, Integer>()
      if (t.v === '<' && t.k === 'op' && toks[k - 1] && (toks[k - 1].k === 'id' || toks[k - 1].v === '.')) {
        var ta = scanTypeArgs(k);
        if (ta > 0) {
          k = ta - 1;
          continue;
        }
      }
      if (t.k === 'sep' || t.k === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') depth += 1;
        else if (t.v === ')' || t.v === ']' || t.v === '}') {
          if (depth === 0) return k;
          depth -= 1;
        } else if (depth === 0 && stops.indexOf(t.v) >= 0) return k;
      }
    }
    return toks.length;
  }

  function parseMethodRest(info, m, doc, type, nameTok, kind, typeParams, start) {
    var mods = m.mods.slice();
    if ((info.kind === 'interface') && mods.indexOf('default') < 0 && mods.indexOf('static') < 0 && mods.indexOf('private') < 0) mods.push('abstract');
    var decl = declare(nameTok, kind, { type: type ? type.text : '', mods: mods, owner: info.decl.id, doc: doc });
    decl.annotations = m.annotations;
    var deprecated = m.annotations.indexOf('Deprecated') >= 0;
    if (kind === 'constructor') mark(nameTok, info.kind === 'record' ? 'record' : 'class', 'declaration');
    else mark(nameTok, 'method', 'declaration' + (mods.indexOf('static') >= 0 ? ' static' : '') + (mods.indexOf('abstract') >= 0 ? ' abstract' : '') + (deprecated ? ' deprecated' : ''));
    var sym = { name: nameTok.v, kind: kind, from: toks[start].s, to: nameTok.e, selFrom: nameTok.s, selTo: nameTok.e, detail: '', children: [], modifiers: mods, deprecated: deprecated };
    info.symbol.children.push(sym);
    pushScope('method', nameTok.s, decl.id);
    if (typeParams) decl.typeParams = typeParams;
    // parameters
    var params = [];
    next(); // (
    // receiver parameter, varargs, final, annotations
    while (!is(')') && at().k !== 'eof') {
      var pm = parseModifiers();
      var pt = parseType();
      if (!pt) {
        error(at(), 'Type expected');
        break;
      }
      var varargs = false;
      while (is('@')) parseAnnotation(currentScope().id);
      if (is('...')) {
        next();
        varargs = true;
      }
      if (is('this')) {
        mark(next(), 'keyword');
      } else if (isId()) {
        var pn = next();
        var dims = '';
        while (is('[') && is(']', 1)) {
          next();
          next();
          dims += '[]';
        }
        var pd = declare(pn, 'parameter', { type: pt.text + (varargs ? '...' : '') + dims, mods: pm.mods });
        mark(pn, 'parameter', 'declaration' + (pm.mods.indexOf('final') >= 0 ? ' readonly' : ''));
        params.push(pd.type + ' ' + pn.v);
      } else {
        error(at(), 'Identifier expected');
        break;
      }
      if (is(',')) next();
      else break;
    }
    expectAfterPrevious(')');
    decl.params = params;
    decl.detail = (type ? type.text + ' ' : '') + nameTok.v + '(' + params.join(', ') + ')';
    sym.detail = '(' + params.map(function (p) { return p.split(' ').slice(0, -1).join(' '); }).join(', ') + ')' + (type ? ': ' + type.text : '');
    while (is('[') && is(']', 1)) {
      next();
      next();
    }
    if (is('throws')) {
      mark(next(), 'keyword');
      do {
        if (is(',')) next();
        if (!parseType()) {
          error(at(), 'Type expected');
          break;
        }
      } while (is(','));
    }
    if (is('default')) {
      // annotation member default value
      mark(next(), 'keyword');
      var endDefault = scanExpressionEnd(pos, [';']);
      walkExpressionRange(pos, endDefault, currentScope().id, { annotationArgs: true });
      pos = endDefault;
    }
    if (is('{')) {
      var end = parseBlock(info, decl);
      popScope(end);
      sym.to = end;
      decl.bodyEnd = end;
      if (mods.indexOf('abstract') >= 0 && info.kind !== 'interface') {
        error(nameTok, 'Abstract methods cannot have a body');
      }
      if (mods.indexOf('native') >= 0) error(nameTok, 'Native methods cannot have a body');
      return true;
    }
    var semi = at();
    var hasSemi = expectAfterPrevious(';');
    popScope(semi.e);
    sym.to = hasSemi ? semi.e : sym.to;
    var needsBody = info.kind !== 'interface' && info.kind !== 'annotation' && mods.indexOf('abstract') < 0 && mods.indexOf('native') < 0;
    if (needsBody && hasSemi) error(nameTok, 'Missing method body, or declare abstract');
    return true;
  }

  /* --- bodies --- */
  /**
   * Walk a `{ ... }` block at `pos` and return the end offset of its `}`.
   * Statement-level: local declarations, patterns, lambdas, local and
   * anonymous classes; everything else is an expression walked for references.
   */
  function parseBlock(info, methodDecl) {
    var open = next(); // {
    var close = matchFrom(open.i);
    if (close < 0) {
      error(open, "'}' expected");
      close = toks.length;
    }
    pushScope('block', open.s, methodDecl ? methodDecl.id : null);
    walkStatements(open.i + 1, close, info);
    var endTok = toks[close];
    popScope(endTok ? endTok.e : text.length);
    if (endTok && endTok.l > open.l) model.folding.push([open.e, endTok.s, 'block']);
    pos = close < toks.length ? close + 1 : toks.length;
    checkSemicolons(open.i + 1, close);
    return endTok ? endTok.e : text.length;
  }

  /** Statements in [from, to): find local declarations, walk the rest. */
  function walkStatements(from, to, info) {
    var k = from;
    var statementStart = true;
    while (k < to) {
      var t = toks[k];
      if (t.v === '{' && t.k === 'sep') {
        var close = matchFrom(k);
        if (close < 0 || close > to) close = to;
        pushScope('block', t.s, null);
        walkStatements(k + 1, close, info);
        popScope(toks[close] ? toks[close].e : text.length);
        if (toks[close] && toks[close].l > t.l) model.folding.push([t.e, toks[close].s, 'block']);
        k = close + 1;
        statementStart = true;
        continue;
      }
      if (t.v === ';' || t.v === '}') {
        k += 1;
        statementStart = true;
        continue;
      }
      if (statementStart) {
        var next2 = tryLocalDeclaration(k, to, info);
        if (next2 > k) {
          k = next2;
          statementStart = true;
          continue;
        }
        // case labels: `case A, B ->` / `case Type t when ... :` / `default ->`
        if (t.v === 'case' || (t.v === 'default' && toks[k + 1] && (toks[k + 1].v === ':' || toks[k + 1].v === '->'))) {
          mark(t, 'keyword');
          var labelEnd = scanCaseLabel(k + 1, to);
          walkCaseLabel(k + 1, labelEnd, currentScope().id);
          k = labelEnd + 1;
          statementStart = true;
          continue;
        }
        // labels: `outer:`
        if (t.k === 'id' && toks[k + 1] && toks[k + 1].v === ':' && t.v !== 'default') {
          mark(t, 'label');
          k += 2;
          continue;
        }
        if (t.k === 'id' && t.v === 'yield' && toks[k + 1] && toks[k + 1].v !== '=' && toks[k + 1].v !== '(' && toks[k + 1].v !== '.') {
          mark(t, 'keyword');
          k += 1;
          statementStart = false;
          continue;
        }
        // for (init; cond; update) and for (T x : xs)
        if ((t.v === 'for' || t.v === 'try' || t.v === 'catch') && toks[k + 1] && toks[k + 1].v === '(') {
          var closeParen = matchFrom(k + 1);
          if (closeParen < 0) closeParen = to;
          pushScope('block', t.s, null);
          var inner = k + 2;
          if (t.v === 'catch') {
            // catch (final A | B e)
            var save = pos;
            pos = inner;
            parseModifiers();
            var ct = parseType();
            while (ct && is('|')) {
              next();
              ct = parseType();
            }
            if (isId()) {
              var en = next();
              declare(en, 'parameter', { type: 'exception' });
              mark(en, 'parameter', 'declaration');
            }
            pos = save;
          } else {
            // resources or for-init: declarations separated by ; inside the parens
            var seg = inner;
            while (seg < closeParen) {
              var after = tryLocalDeclaration(seg, closeParen, info, true);
              var segEnd = after > seg ? after : scanExpressionEnd(seg, [';']);
              if (after <= seg) walkExpressionRange(seg, Math.min(segEnd, closeParen), currentScope().id, {});
              seg = Math.min(segEnd, closeParen);
              if (toks[seg] && toks[seg].v === ';') seg += 1;
              if (toks[seg] && toks[seg].v === ':') {
                // enhanced for: the iterable
                walkExpressionRange(seg + 1, closeParen, currentScope().id, {});
                break;
              }
            }
          }
          mark(t, 'keyword');
          // the statement (or block) after the parens shares this scope
          var bodyStart = closeParen + 1;
          var bodyEnd;
          if (toks[bodyStart] && toks[bodyStart].v === '{') {
            bodyEnd = matchFrom(bodyStart);
            if (bodyEnd < 0 || bodyEnd > to) bodyEnd = to;
            pushScope('block', toks[bodyStart].s, null);
            walkStatements(bodyStart + 1, bodyEnd, info);
            popScope(toks[bodyEnd] ? toks[bodyEnd].e : text.length);
            if (toks[bodyEnd] && toks[bodyEnd].l > toks[bodyStart].l) model.folding.push([toks[bodyStart].e, toks[bodyEnd].s, 'block']);
            bodyEnd += 1;
          } else {
            bodyEnd = scanExpressionEnd(bodyStart, [';']);
            walkStatements(bodyStart, Math.min(bodyEnd + 1, to), info);
            bodyEnd += 1;
          }
          popScope(toks[bodyEnd - 1] ? toks[bodyEnd - 1].e : text.length);
          k = bodyEnd;
          statementStart = true;
          continue;
        }
        // local classes, records, enums, interfaces
        var save2 = pos;
        pos = k;
        var lm = parseModifiers();
        if (is('class') || is('interface') || is('enum') || (is('record') && isId(1))) {
          parseTypeDeclaration(lm, docAt(k), info);
          k = pos;
          pos = save2;
          statementStart = true;
          continue;
        }
        pos = save2;
      }
      // an ordinary expression, up to the end of the statement
      var end = scanStatementEnd(k, to);
      walkExpressionRange(k, end, currentScope().id, { info: info });
      if (end === k) end = k + 1;
      k = end;
      statementStart = toks[end - 1] && (toks[end - 1].v === ';' || toks[end - 1].v === '}' || toks[end - 1].v === ')' || toks[end - 1].v === ':' || toks[end - 1].v === '->' || toks[end - 1].k === 'kw');
      if (toks[k] && toks[k].v === '{') statementStart = true;
    }
  }

  /** The end of a statement that is not a declaration: to `;`, or to a `{` that opens a block. */
  function scanStatementEnd(k, to) {
    var depth = 0;
    var first = toks[k];
    for (var j = k; j < to; j += 1) {
      var t = toks[j];
      if (t.k !== 'sep' && t.k !== 'op') {
        // keywords that start a nested statement end this "expression" for walking purposes
        if (j > k && depth === 0 && t.k === 'kw' && (t.v === 'else' || t.v === 'do' || t.v === 'try' || t.v === 'finally')) return j;
        continue;
      }
      if (t.v === '(' || t.v === '[') depth += 1;
      else if (t.v === ')' || t.v === ']') depth -= 1;
      else if (t.v === '{') {
        if (depth > 0) {
          // a lambda body or anonymous class body inside a call: skip over it, walking it as statements
          var close = matchFrom(j);
          if (close < 0) return to;
          j = close;
          continue;
        }
        // `new Foo() {`, `= {` array init, `-> {` lambda: part of the expression
        var prev = toks[j - 1];
        if (prev && (prev.v === ')' && isAnonymousClass(j)) || (prev && (prev.v === '=' || prev.v === '->' || prev.v === ',' || prev.v === ']' || prev.v === '{'))) {
          var c2 = matchFrom(j);
          if (c2 < 0) return to;
          j = c2;
          continue;
        }
        return j; // a block starts here: if (...) {, while (...) {, switch (...) {, else {
      } else if (t.v === ';' && depth <= 0) return j + 1;
      else if (t.v === '}' && depth <= 0) return j;
      else if (t.v === ':' && depth === 0 && first && (first.v === 'case' || first.v === 'default')) return j + 1;
    }
    return to;
  }

  /** Whether the `{` at index j opens an anonymous class body: `new X(...) {`. */
  function isAnonymousClass(j) {
    // walk back over the argument list to find `new Type`
    var depth = 0;
    for (var b = j - 1; b >= 0; b -= 1) {
      var t = toks[b];
      if (t.v === ')') depth += 1;
      else if (t.v === '(') {
        depth -= 1;
        if (depth === 0) {
          // before the parens: Type, possibly with type args, then `new`
          var c = b - 1;
          var guard = 0;
          while (c >= 0 && guard < 40 && (toks[c].k === 'id' || toks[c].v === '.' || toks[c].v === '<' || toks[c].v === '>' || toks[c].v === ',' || toks[c].v === '?' || toks[c].v === '@' || toks[c].v === 'extends' || toks[c].v === 'super')) {
            c -= 1;
            guard += 1;
          }
          return c >= 0 && toks[c].v === 'new';
        }
      }
      if (depth === 0 && t.v !== ')') return false;
    }
    return false;
  }

  function scanCaseLabel(k, to) {
    var depth = 0;
    for (var j = k; j < to; j += 1) {
      var t = toks[j];
      if (t.v === '(' || t.v === '[') depth += 1;
      else if (t.v === ')' || t.v === ']') depth -= 1;
      else if (depth === 0 && (t.v === ':' || t.v === '->')) return j;
    }
    return to;
  }

  /**
   * Case labels: constants, `null, default`, type patterns `Type t`, record
   * patterns `Point(int x, var y)`, guards `when ...`.
   */
  function walkCaseLabel(from, to, scopeIndex) {
    var k = from;
    while (k < to) {
      var t = toks[k];
      if (t.k === 'id' && t.v === 'when') {
        mark(t, 'keyword');
        walkExpressionRange(k + 1, to, currentScope().id, {});
        return;
      }
      var after = tryPattern(k, to);
      if (after > k) {
        k = after;
        continue;
      }
      walkExpressionRange(k, k + 1, scopeIndex, {});
      k += 1;
    }
  }

  /**
   * A pattern at k: `Type name`, `Type(...)`, `var name`, `_`. Declares the
   * bindings in the current scope. Returns the index past it, or k.
   */
  function tryPattern(k, to) {
    var save = pos;
    pos = k;
    parseModifiers();
    var tyEnd = scanType(pos, true);
    if (tyEnd < 0 || tyEnd > to) {
      pos = save;
      return k;
    }
    var tyFrom = pos;
    var nextTok = toks[tyEnd];
    if (nextTok && nextTok.v === '(' && toks[tyFrom].v !== 'var') {
      // record pattern
      markType(tyFrom, tyEnd, currentScope().id);
      var close = matchFrom(tyEnd);
      if (close < 0 || close > to) {
        pos = save;
        return k;
      }
      var j = tyEnd + 1;
      while (j < close) {
        var after = tryPattern(j, close);
        if (after <= j) {
          j += 1;
          continue;
        }
        j = after;
        if (toks[j] && toks[j].v === ',') j += 1;
      }
      pos = save;
      return close + 1;
    }
    if (nextTok && nextTok.k === 'id' && nextTok.v !== 'when' && tyEnd < to) {
      if (toks[tyFrom].v === 'var') mark(toks[tyFrom], 'keyword');
      else markType(tyFrom, tyEnd, currentScope().id);
      var d = declare(nextTok, 'variable', { type: typeText(tyFrom, tyEnd), pattern: true });
      d.pattern = true;
      mark(nextTok, 'variable', 'declaration');
      pos = save;
      return tyEnd + 1;
    }
    if (toks[k] && toks[k].v === '_' ) {
      pos = save;
      return k + 1;
    }
    pos = save;
    return k;
  }

  /**
   * `Type name [= init] {, name [= init]} ;` at k, or `var name = ...`.
   * Returns the index past the declaration (past the `;` unless `inParens`), or k.
   */
  function tryLocalDeclaration(k, to, info, inParens) {
    var save = pos;
    pos = k;
    var m = parseModifiers();
    var tyEnd = scanType(pos, true);
    if (tyEnd < 0 || tyEnd >= to) {
      pos = save;
      return k;
    }
    var nameTok = toks[tyEnd];
    var after = toks[tyEnd + 1];
    if (!nameTok || nameTok.k !== 'id' || !after) {
      pos = save;
      return k;
    }
    if (['=', ';', ',', ':', ')', '['].indexOf(after.v) < 0) {
      pos = save;
      return k;
    }
    // `a = b;` is an assignment, not a declaration: a declaration needs a type before the name
    if (tyEnd === pos) {
      pos = save;
      return k;
    }
    var tyFrom = pos;
    if (toks[tyFrom].v === 'var') mark(toks[tyFrom], 'keyword');
    else markType(tyFrom, tyEnd, currentScope().id);
    var typeStr = typeText(tyFrom, tyEnd);
    var j = tyEnd;
    for (;;) {
      var nt = toks[j];
      if (!nt || nt.k !== 'id') break;
      var dims = '';
      j += 1;
      while (toks[j] && toks[j].v === '[' && toks[j + 1] && toks[j + 1].v === ']') {
        j += 2;
        dims += '[]';
      }
      var isFinal = m.mods.indexOf('final') >= 0;
      // the initializer sees the variables before this one, not this one; good enough to declare first
      var initFrom = -1;
      var initTo = -1;
      if (toks[j] && toks[j].v === '=') {
        initFrom = j + 1;
        initTo = scanExpressionEnd(initFrom, inParens ? [',', ';', ')'] : [',', ';']);
        if (initTo > to) initTo = to;
        walkExpressionRange(initFrom, initTo, currentScope().id, { info: info });
        j = initTo;
      }
      declare(nt, 'variable', { type: typeStr + dims, mods: m.mods });
      mark(nt, 'variable', 'declaration' + (isFinal ? ' readonly' : ''));
      if (toks[j] && toks[j].v === ',' && !inParens) {
        j += 1;
        continue;
      }
      break;
    }
    if (inParens) {
      pos = save;
      return j;
    }
    if (toks[j] && toks[j].v === ';') j += 1;
    else if (toks[j] && toks[j].v !== ':') {
      error(toks[j - 1] ? { s: toks[j - 1].s, e: toks[j - 1].e } : null, "';' expected");
    }
    pos = save;
    return j;
  }

  /**
   * Walk an expression for what each name in it is: method calls, field
   * accesses, `new Type`, casts, generic method calls, method references,
   * lambdas (declaring their parameters), `instanceof` patterns, switch
   * expressions and anonymous classes (as class bodies).
   */
  function walkExpressionRange(from, to, scopeIndex, options) {
    var k = from;
    var lambdaScopes = [];
    while (k < to) {
      var t = toks[k];
      if (!t) break;
      var prev = toks[k - 1];
      var nxt = toks[k + 1];
      // annotations inside expressions / annotation arguments
      if (t.v === '@' && t.k === 'sep') {
        mark(t, 'annotation');
        var q = k + 1;
        while (toks[q] && toks[q].k === 'id') {
          mark(toks[q], toks[q + 1] && toks[q + 1].v === '.' ? 'namespace' : 'annotation');
          if (toks[q + 1] && toks[q + 1].v === '.') q += 2;
          else break;
        }
        k = q + 1;
        continue;
      }
      // switch expressions and statements: the body has case labels
      if (t.v === 'switch' && nxt && nxt.v === '(') {
        mark(t, 'keyword');
        var pc = matchFrom(k + 1);
        if (pc < 0 || pc > to) {
          k += 1;
          continue;
        }
        walkExpressionRange(k + 2, pc, scopeIndex, options);
        if (toks[pc + 1] && toks[pc + 1].v === '{') {
          var bc = matchFrom(pc + 1);
          if (bc < 0) bc = to;
          pushScope('block', toks[pc + 1].s, null);
          walkStatements(pc + 2, bc, options.info || null);
          popScope(toks[bc] ? toks[bc].e : text.length);
          if (toks[bc] && toks[bc].l > toks[pc + 1].l) model.folding.push([toks[pc + 1].e, toks[bc].s, 'block']);
          k = bc + 1;
          continue;
        }
        k = pc + 1;
        continue;
      }
      // lambda bodies and anonymous classes: blocks inside an expression
      if (t.v === '{' && t.k === 'sep') {
        var close = matchFrom(k);
        if (close < 0 || close > to) close = to;
        if (prev && prev.v === ')' && isAnonymousClass(k)) {
          var anon = { decl: { id: -1, name: '' }, symbol: { children: [] }, scope: pushScope('class', t.s, null), kind: 'class', name: '' };
          pos = k + 1;
          parseClassBodyUntil(anon, close);
          popScope(toks[close] ? toks[close].e : text.length);
        } else if (prev && prev.v === '->') {
          pushScope('block', t.s, null);
          walkStatements(k + 1, close, options.info || null);
          popScope(toks[close] ? toks[close].e : text.length);
          checkSemicolons(k + 1, close);
        } else {
          // array initializer
          walkExpressionRange(k + 1, close, currentScope().id, options);
        }
        if (toks[close] && toks[close].l > t.l) model.folding.push([t.e, toks[close].s, 'block']);
        k = close + 1;
        continue;
      }
      // lambdas: `x ->`, `(x, y) ->`, `(Type x, var y) ->`
      if (t.k === 'id' && nxt && nxt.v === '->' && !(prev && prev.v === '.')) {
        var ls = pushScope('lambda', t.s, null);
        lambdaScopes.push(ls);
        if (t.v !== '_') {
          declare(t, 'parameter', { type: '' });
          mark(t, 'parameter', 'declaration');
        }
        scopeIndex = ls.id;
        k += 2;
        continue;
      }
      if (t.v === '(' && t.k === 'sep') {
        var pclose = matchFrom(k);
        if (pclose > 0 && toks[pclose + 1] && toks[pclose + 1].v === '->') {
          var ls2 = pushScope('lambda', t.s, null);
          lambdaScopes.push(ls2);
          var p = k + 1;
          while (p < pclose) {
            var save = pos;
            pos = p;
            parseModifiers();
            var te = scanType(pos, true);
            if (te > 0 && te < pclose && toks[te].k === 'id') {
              if (toks[pos].v === 'var') mark(toks[pos], 'keyword');
              else markType(pos, te, currentScope().id);
              declare(toks[te], 'parameter', { type: typeText(pos, te) });
              mark(toks[te], 'parameter', 'declaration');
              p = te + 1;
            } else if (toks[p].k === 'id') {
              if (toks[p].v !== '_') {
                declare(toks[p], 'parameter', { type: '' });
                mark(toks[p], 'parameter', 'declaration');
              }
              p += 1;
            } else p += 1;
            pos = save;
            if (toks[p] && toks[p].v === ',') p += 1;
          }
          scopeIndex = ls2.id;
          k = pclose + 2;
          continue;
        }
        // a cast: `(Type) expr` — only when what follows can start an operand
        if (pclose > 0) {
          var te2 = scanType(k + 1);
          var after = toks[pclose + 1];
          if (te2 === pclose && after && (after.k === 'id' || after.k === 'str' || after.k === 'num' || after.k === 'chr' || after.v === '(' || after.v === 'this' || after.v === 'new' || after.v === '!' || after.v === '~' || (after.k === 'kw' && (after.v === 'true' || after.v === 'false' || after.v === 'null' || after.v === 'super' || after.v === 'switch')))) {
            var first = toks[k + 1];
            var looksLikeType = (first.k === 'kw' && PRIMITIVES.has(first.v)) || /^[A-Z]/.test(lastIdIn(k + 1, pclose)) || model.types[first.v];
            if (looksLikeType && !(first.k === 'id' && lookup(first.v, scopeIndex) !== undefined && model.decls[lookup(first.v, scopeIndex)].kind !== 'typeParameter')) {
              markType(k + 1, pclose, scopeIndex);
              k = pclose + 1;
              continue;
            }
          }
        }
        k += 1;
        continue;
      }
      // `new Type(...)`, `new Type[]`, `new <T>Type()`
      if (t.v === 'new') {
        mark(t, 'keyword');
        var nt = k + 1;
        if (toks[nt] && toks[nt].v === '<') {
          nt = scanTypeArgs(nt);
          if (nt < 0) {
            k += 1;
            continue;
          }
        }
        var tyEnd = scanType(nt);
        if (tyEnd > nt) {
          // the type, up to the first [ or (
          var stop = nt;
          while (stop < tyEnd && toks[stop].v !== '[') stop += 1;
          markType(nt, stop, scopeIndex);
          k = stop;
          continue;
        }
        k += 1;
        continue;
      }
      // instanceof patterns
      if (t.v === 'instanceof') {
        mark(t, 'keyword');
        var save3 = pos;
        pos = k + 1;
        parseModifiers();
        var patStart = pos;
        pos = save3;
        var pe = tryPattern(patStart, to);
        if (pe > patStart) {
          k = pe;
          continue;
        }
        var te3 = scanType(patStart);
        if (te3 > 0) {
          markType(patStart, te3, scopeIndex);
          k = te3;
          continue;
        }
        k += 1;
        continue;
      }
      // generic method calls: `this.<T>foo()`, `Collections.<String>emptyList()`
      if (t.v === '<' && prev && prev.v === '.') {
        var ta = scanTypeArgs(k);
        if (ta > 0) {
          markType(k + 1, ta - 1, scopeIndex);
          k = ta;
          continue;
        }
      }
      if (t.k === 'id') {
        classifyName(k, scopeIndex);
        k += 1;
        continue;
      }
      k += 1;
    }
    while (lambdaScopes.length) {
      var lsc = lambdaScopes.pop();
      var endTok = toks[Math.min(to, toks.length) - 1];
      var popped = scopeStack.pop();
      if (popped) popped.to = endTok ? endTok.e : text.length;
      void lsc;
    }
  }

  function lastIdIn(from, to) {
    var name = '';
    for (var j = from; j < to; j += 1) if (toks[j].k === 'id') name = toks[j].v;
    return name;
  }

  function parseClassBodyUntil(info, close) {
    var save = pos;
    while (pos < close && at().k !== 'eof') {
      if (is(';')) {
        next();
        continue;
      }
      var start = pos;
      var doc = docAt(pos);
      if (is('{') || (is('static') && is('{', 1))) {
        if (is('static')) mark(next(), 'modifier');
        parseBlock(info, null);
        continue;
      }
      var m = parseModifiers();
      if (is('class') || is('interface') || is('enum') || (is('record') && isId(1))) {
        parseTypeDeclaration(m, doc, info);
        continue;
      }
      if (!parseMember(info, m, doc, start)) {
        next();
      }
    }
    void save;
    pos = close + 1;
  }

  /** What one identifier in an expression is. */
  function classifyName(k, scopeIndex) {
    var t = toks[k];
    var prev = toks[k - 1];
    var nxt = toks[k + 1];
    var afterDot = prev && (prev.v === '.' ) ;
    var afterRef = prev && prev.v === '::';
    if (afterRef) {
      mark(t, t.v === 'new' ? 'keyword' : 'method');
      return;
    }
    var isCall = nxt && nxt.v === '(';
    if (afterDot) {
      // `.length`, `.foo()`, `.Inner`
      var receiver = toks[k - 2];
      if (isCall) {
        var target = receiver && (receiver.v === 'this' || receiver.v === 'super') ? lookupMember(t.v, scopeIndex, true) : undefined;
        mark(t, 'method', target !== undefined && model.decls[target].isStatic ? 'static' : '');
        if (target !== undefined) model.refs[t.i] = target;
        return;
      }
      if (receiver && (receiver.v === 'this')) {
        var f = lookupMember(t.v, scopeIndex, false);
        if (f !== undefined) {
          markDeclRef(t, f);
          return;
        }
      }
      if (/^[A-Z][A-Z0-9_]*$/.test(t.v) && t.v.length > 1) {
        mark(t, 'constant', 'static readonly');
        return;
      }
      if (/^[A-Z]/.test(t.v) && (!nxt || nxt.v === '.' || nxt.v === '::')) {
        markTypeName(t, scopeIndex);
        return;
      }
      if (t.v === 'class' || t.v === 'length') {
        mark(t, t.v === 'class' ? 'keyword' : 'property');
        return;
      }
      mark(t, 'property');
      return;
    }
    if (isCall) {
      var m = lookup(t.v, scopeIndex, true);
      if (m === undefined) m = lookupMember(t.v, scopeIndex, true);
      if (m !== undefined) {
        model.refs[t.i] = m;
        var md = model.decls[m];
        mark(t, md.kind === 'constructor' ? 'class' : 'method', md.isStatic ? 'static' : '');
      } else mark(t, 'method');
      return;
    }
    var d = lookup(t.v, scopeIndex, false);
    if (d !== undefined) {
      markDeclRef(t, d);
      return;
    }
    if (model.types[t.v]) {
      markTypeName(t, scopeIndex);
      return;
    }
    if (/^[A-Z][A-Z0-9_]+$/.test(t.v)) {
      mark(t, 'constant', 'static readonly');
      return;
    }
    if (/^[A-Z]/.test(t.v)) {
      // `Foo.bar`, `Foo::bar`, a generic type in an expression, or a class literal
      markTypeName(t, scopeIndex);
      return;
    }
    if (nxt && nxt.v === '.' && /^[a-z]/.test(t.v) && toks[k + 2] && /^[a-z]/.test(toks[k + 2].v) && toks[k + 3] && toks[k + 3].v === '.') {
      // a.b.C — a fully qualified name in an expression
      mark(t, 'namespace');
      return;
    }
    // an unknown lowercase name: an inherited field, most likely
    mark(t, 'variable');
  }

  /** Fields and methods of the enclosing classes, by walking out through class scopes. */
  function lookupMember(name, scopeIndex, wantMethod) {
    for (var s = scopeIndex; s >= 0; s = model.scopes[s].parent) {
      var scope = model.scopes[s];
      if (scope.kind !== 'class') continue;
      if (wantMethod) {
        if (scope.methods && scope.methods[name]) return scope.methods[name][0];
      } else if (scope.names[name] !== undefined) return scope.names[name];
    }
    return undefined;
  }

  function markDeclRef(t, id) {
    var d = model.decls[id];
    model.refs[t.i] = id;
    var mods = (d.isStatic ? 'static' : '') + (d.mods && d.mods.indexOf('final') >= 0 ? ' readonly' : '');
    var type = d.kind;
    if (type === 'constructor') type = 'method';
    mark(t, type, mods.trim());
  }

  /**
   * Missing semicolons, the IntelliJ way: a statement whose line ends where a
   * statement could end, followed by a line that starts a new one. Only at
   * the top level of a block, and never after the head of a control statement.
   */
  function checkSemicolons(from, to) {
    if (!model.options.missingSemicolon) return;
    var depth = 0;
    var controlParen = []; // stack of booleans: is this paren the head of a control statement?
    var lastControlClose = -1;
    var castParens = [];
    var lastCastClose = -1;
    for (var k = from; k < to - 0; k += 1) {
      var t = toks[k];
      if (t.v === '(' || t.v === '[') {
        var before = toks[k - 1];
        // a cast or a parenthesised operand: what follows it is still the same expression
        if (before && (before.v === '=' || before.v === 'return' || before.v === '(' || before.v === ',' || before.v === '?' || before.v === ':' || (before.k === 'op' && before.v !== '++' && before.v !== '--'))) castParens.push(true);
        else castParens.push(false);
        controlParen.push(Boolean(before && (before.v === 'if' || before.v === 'for' || before.v === 'while' || before.v === 'switch' || before.v === 'catch' || before.v === 'synchronized' || before.v === 'try' || (before.k === 'id' && toks[k - 2] && toks[k - 2].v === '@'))));
        depth += 1;
        continue;
      }
      if (t.v === ')' || t.v === ']') {
        depth -= 1;
        if (controlParen.pop()) lastControlClose = k;
        if (castParens.pop()) lastCastClose = k;
        // and then, like any other token, it may be where a statement ends
      }
      if (t.v === '{') {
        var c = matchFrom(k);
        if (c < 0) return;
        k = c;
        continue;
      }
      if (depth !== 0) continue;
      var nx = toks[k + 1];
      if (!nx) continue;
      // the last statement of the block, with nothing after it but the closing brace
      if (k + 1 === to && nx.v === '}') {
        var last = t.k === 'id' || t.k === 'num' || t.k === 'str' || t.k === 'chr' || t.k === 'tb' || t.v === ')' || t.v === ']' || t.v === '++' || t.v === '--';
        if (last && !(t.v === ')' && lastControlClose === k) && !(toks[k - 1] && (toks[k - 1].v === '->' || toks[k - 1].v === 'else'))) {
          error({ s: t.s, e: t.e }, "';' expected");
        }
        continue;
      }
      if (k + 1 >= to || nx.l === t.l) continue;
      var ends = t.k === 'id' || t.k === 'num' || t.k === 'str' || t.k === 'chr' || t.k === 'tb' || t.v === ')' || t.v === ']' || t.v === '++' || t.v === '--' || (t.k === 'kw' && (t.v === 'this' || t.v === 'null' || t.v === 'true' || t.v === 'false' || t.v === 'break' || t.v === 'continue' || t.v === 'return'));
      if (!ends) continue;
      if (t.v === ')' && (lastControlClose === k || lastCastClose === k)) continue;
      var starts = (nx.k === 'id' && !(toks[k + 2] && (toks[k + 2].v === '->'))) || (nx.k === 'kw' && ['if', 'for', 'while', 'do', 'return', 'throw', 'try', 'switch', 'final', 'int', 'long', 'boolean', 'double', 'float', 'char', 'byte', 'short', 'this', 'super', 'new', 'synchronized', 'assert', 'break', 'continue'].indexOf(nx.v) >= 0);
      if (!starts) continue;
      // `return` alone on a line before the value is legal but rare; `case X` labels are handled elsewhere
      if (t.v === 'return' || t.v === 'break' || t.v === 'continue') {
        if (nx.k === 'id') continue;
      }
      // a label `foo:`, or a type on its own line before a declaration name (rare): skip ids followed by ':'
      if (toks[k + 2] && toks[k + 2].v === ':' && nx.k === 'id') continue;
      // statement that started with a control keyword without parens: else, do, try
      var p = toks[k - 1];
      if (p && (p.v === 'else' || p.v === 'do' || p.v === 'try' || p.v === 'finally' || p.v === '@')) continue;
      if (t.k === 'id' && p && (p.v === 'case' || p.v === 'default')) continue;
      error({ s: t.s, e: t.e }, "';' expected");
    }
  }

  model.options = { missingSemicolon: true };
  return {
    run: function (options) {
      if (options) for (var key in options) model.options[key] = options[key];
      try {
        parseCompilationUnit();
      } catch (e) {
        model.diagnostics.push({ from: 0, to: 0, severity: 'info', message: 'The Java analyser stopped early: ' + String((e && e.message) || e) });
      }
      while (scopeStack.length) popScope(text.length);
      finish(model);
      return model;
    },
  };
}

/* ------------------------------------------------------------------------ */
/* After the parse: diagnostics that need the whole picture                 */
/* ------------------------------------------------------------------------ */

function finish(model) {
  var toks = model.toks;
  // bracket balance, across the whole file
  var stack = [];
  var pairs = { ')': '(', ']': '[', '}': '{' };
  for (var i = 0; i < toks.length; i += 1) {
    var t = toks[i];
    if (t.k !== 'sep') continue;
    if (t.v === '(' || t.v === '[' || t.v === '{') stack.push(t);
    else if (pairs[t.v]) {
      var top = stack[stack.length - 1];
      if (top && top.v === pairs[t.v]) stack.pop();
      else model.diagnostics.push({ from: t.s, to: t.e, severity: 'error', message: "Unexpected '" + t.v + "'" });
    }
  }
  stack.forEach(function (open) {
    var want = open.v === '(' ? ')' : open.v === '[' ? ']' : '}';
    model.diagnostics.push({ from: open.s, to: open.e, severity: 'error', message: "Unclosed '" + open.v + "': '" + want + "' expected" });
  });

  // unused and duplicate imports
  var used = Object.create(null);
  for (var j = 0; j < toks.length; j += 1) {
    var tk = toks[j];
    if (tk.k !== 'id') continue;
    var importTok = model.imports.some(function (imp) { return imp.tok === j; });
    if (!importTok) used[tk.v] = true;
  }
  // names mentioned in JavaDoc ({@link Foo}, @see Foo, @throws Foo) count as used
  model.all.forEach(function (c) {
    if (c.k !== 'doc') return;
    var re = /(?:\{@(?:link|linkplain|value)\s+|@(?:see|throws|exception)\s+)([A-Za-z_$][\w$]*)/g;
    var m;
    while ((m = re.exec(c.v))) used[m[1]] = true;
  });
  var seen = Object.create(null);
  model.imports.forEach(function (imp) {
    var key = (imp.isStatic ? 'static ' : '') + (imp.isModule ? 'module ' : '') + imp.name + (imp.wildcard ? '.*' : '');
    if (seen[key]) {
      model.diagnostics.push({ from: imp.from, to: imp.to, severity: 'warning', message: 'Duplicate import', tags: ['unnecessary'], code: 'duplicate-import' });
    }
    seen[key] = true;
    if (model.options.unusedImports !== false && imp.simple && !used[imp.simple]) {
      model.diagnostics.push({ from: imp.from, to: imp.to, severity: 'warning', message: "Unused import '" + imp.name + "'", tags: ['unnecessary'], code: 'unused-import' });
    }
    if (!imp.isStatic && !imp.wildcard && imp.name.indexOf('java.lang.') === 0 && imp.name.split('.').length === 3) {
      model.diagnostics.push({ from: imp.from, to: imp.to, severity: 'info', message: 'Unnecessary import from the java.lang package', tags: ['unnecessary'] });
    }
  });

  // the public type has to live in a file of the same name
  var file = (model.path.split('/').pop() || '');
  var base = file.replace(/\.java$/, '');
  if (base && file.endsWith('.java') && base !== 'package-info' && base !== 'module-info') {
    model.typeDecls.forEach(function (decl) {
      if (decl.implicit || decl.owner !== null) return;
      if (decl.mods.indexOf('public') >= 0 && decl.name !== base) {
        model.diagnostics.push({ from: decl.from, to: decl.to > decl.from + 64 ? decl.from + decl.name.length : decl.to, severity: 'error', message: "Class '" + decl.name + "' is public, should be declared in a file named '" + decl.name + ".java'" });
      }
    });
  }

  // the package should match the folder, under a recognised source root
  if (model.path && model.packageTok) {
    var dir = model.path.split('/').slice(0, -1).join('/');
    var rootAt = sourceRootOf(model.path);
    if (rootAt) {
      var expected = dir.slice(rootAt.length).replace(/^\//, '').split('/').filter(Boolean).join('.');
      if (expected !== model.packageName) {
        model.diagnostics.push({ from: model.packageTok.s, to: model.packageTok.s + model.packageName.length, severity: 'warning', message: "Package name '" + model.packageName + "' does not correspond to the file path '" + (expected || '(default package)') + "'" });
      }
    }
  } else if (model.path && !model.packageTok && !model.module && !model.implicitClass) {
    var root2 = sourceRootOf(model.path);
    if (root2) {
      var expected2 = model.path.split('/').slice(0, -1).join('/').slice(root2.length).replace(/^\//, '');
      if (expected2) {
        var firstTok = toks[0];
        if (firstTok) model.diagnostics.push({ from: firstTok.s, to: firstTok.e, severity: 'warning', message: "Missing package statement: '" + expected2.split('/').join('.') + "'" });
      }
    }
  }

  // de-duplicate: the same message at the same place once
  var keyed = Object.create(null);
  model.diagnostics = model.diagnostics.filter(function (d) {
    var key = d.from + ':' + d.message;
    if (keyed[key]) return false;
    keyed[key] = true;
    return true;
  });

  model.folding.sort(function (a, b) { return a[0] - b[0]; });
}

/** The source root a path sits under, by Maven/Gradle convention, or null. */
function sourceRootOf(path) {
  var m = /^(.*?\/src\/[^/]+\/(?:java|kotlin|groovy|scala))(?:\/|$)/.exec(path);
  if (m) return m[1];
  var g = /^(.*?\/(?:java|src))\/(?:com|org|net|io|dev|me|edu|gov|uk|de|ar|br|es|fr|it|nl|se|jp|cn)\//.exec(path);
  return g ? g[1] : null;
}

/* ------------------------------------------------------------------------ */
/* The cache: one parse per document version                                 */
/* ------------------------------------------------------------------------ */

var parsed = new Map(); // uri -> {version, model}
function modelFor(doc, settings) {
  var key = doc.uri;
  var hit = parsed.get(key);
  var optionsKey = JSON.stringify(analysisOptions(settings));
  if (hit && hit.version === doc.version && hit.options === optionsKey) return hit.model;
  var model = parse(doc.text, doc.path || doc.uri).run(analysisOptions(settings));
  parsed.set(key, { version: doc.version, model: model, options: optionsKey });
  return model;
}
function analysisOptions(settings) {
  settings = settings || {};
  return {
    missingSemicolon: settings['diagnostics.missingSemicolon'] !== false,
    unusedImports: settings['diagnostics.unusedImports'] !== false,
  };
}

/* ------------------------------------------------------------------------ */
/* Answers                                                                   */
/* ------------------------------------------------------------------------ */

function semanticTokens(model) {
  var out = [];
  for (var i = 0; i < model.toks.length; i += 1) {
    var s = model.sem[i];
    if (!s) continue;
    var t = model.toks[i];
    // keywords and literals are coloured by the lexical grammar already
    if (s[0] === 'keyword' && !s[1]) continue;
    out.push([t.s, t.e, s[0], s[1]]);
  }
  // JavaDoc tags and inline tags, inside doc comments
  model.all.forEach(function (c) {
    if (c.k !== 'doc') return;
    var re = /(\{@\w+)|(@\w+)/g;
    var m;
    while ((m = re.exec(c.v))) {
      out.push([c.s + m.index, c.s + m.index + m[0].length, 'docTag', '']);
    }
    // the name after @param
    var re2 = /@param\s+(<?[A-Za-z_$][\w$]*>?)/g;
    while ((m = re2.exec(c.v))) {
      var at = c.s + m.index + m[0].length - m[1].length;
      out.push([at, at + m[1].length, 'parameter', 'documentation']);
    }
  });
  out.sort(function (a, b) { return a[0] - b[0]; });
  return out;
}

/** Index of the significant token that contains `offset` (or ends right at it). */
function tokenAt(model, offset) {
  var toks = model.toks;
  var lo = 0;
  var hi = toks.length - 1;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    var t = toks[mid];
    if (offset < t.s) hi = mid - 1;
    else if (offset > t.e) lo = mid + 1;
    else {
      // prefer an identifier when the caret is between two tokens
      if (offset === t.s && mid > 0 && toks[mid - 1].e === offset && toks[mid - 1].k === 'id' && t.k !== 'id') return mid - 1;
      return mid;
    }
  }
  return -1;
}

function declOfToken(model, index) {
  if (index < 0) return null;
  var id = model.refs[index];
  if (id === undefined) return null;
  return model.decls[id] || null;
}

function qualifiedTypeName(model, simple) {
  for (var i = 0; i < model.imports.length; i += 1) {
    var imp = model.imports[i];
    if (!imp.isStatic && imp.simple === simple) return imp.name;
  }
  if (JAVA_LANG.indexOf(simple) >= 0) return 'java.lang.' + simple;
  return null;
}

function cleanDoc(raw) {
  if (!raw) return '';
  var body = raw.v.replace(/^\/\*\*/, '').replace(/\*\/$/, '');
  var lines = body.split('\n').map(function (l) { return l.replace(/^\s*\* ?/, ''); });
  var text = lines.join('\n').trim();
  // inline tags into readable text
  text = text
    .replace(/\{@code\s+([^}]*)\}/g, '`$1`')
    .replace(/\{@(?:link|linkplain)\s+([^}\s]*)(?:\s+([^}]*))?\}/g, function (_, target, label) { return '`' + (label || target.replace('#', '.')) + '`'; })
    .replace(/\{@literal\s+([^}]*)\}/g, '$1')
    .replace(/<\/?(?:p|br)\s*\/?>/gi, '\n')
    .replace(/<\/?(?:b|strong)>/gi, '**')
    .replace(/<\/?(?:i|em)>/gi, '_')
    .replace(/<\/?code>/gi, '`')
    .replace(/<[^>]+>/g, '');
  // block tags as a list
  var parts = text.split(/\n(?=@)/);
  var main = parts.shift() || '';
  var tags = parts.map(function (p) {
    var m = /^@(\w+)\s+([\s\S]*)$/.exec(p.trim());
    if (!m) return p;
    var name = m[1];
    var rest = m[2].replace(/\s+/g, ' ').trim();
    if (name === 'param') {
      var sp = rest.indexOf(' ');
      return '**Param** `' + (sp > 0 ? rest.slice(0, sp) + '` — ' + rest.slice(sp + 1) : rest + '`');
    }
    if (name === 'return') return '**Returns** ' + rest;
    if (name === 'throws' || name === 'exception') return '**Throws** ' + rest;
    if (name === 'since') return '**Since** ' + rest;
    if (name === 'see') return '**See** ' + rest;
    if (name === 'deprecated') return '**Deprecated** ' + rest;
    return '**' + name + '** ' + rest;
  });
  return (main.trim() + (tags.length ? '\n\n' + tags.join('\n') : '')).trim();
}

function signatureOf(model, decl) {
  var mods = (decl.mods || []).filter(function (m) { return m !== 'abstract' || decl.kind !== 'method'; }).join(' ');
  switch (decl.kind) {
    case 'class':
    case 'interface':
    case 'enum':
    case 'record':
    case 'annotation': {
      var word = decl.kind === 'annotation' ? '@interface' : decl.kind;
      var s = (mods ? mods + ' ' : '') + word + ' ' + decl.name;
      if (decl.typeParams && decl.typeParams.length) s += '<' + decl.typeParams.join(', ') + '>';
      if (decl.components) s += '(' + decl.components.join(', ') + ')';
      if (decl.extendsList && decl.extendsList.length) s += ' extends ' + decl.extendsList.join(', ');
      if (decl.implementsList && decl.implementsList.length) s += ' implements ' + decl.implementsList.join(', ');
      return (model.packageName ? model.packageName + '\n' : '') + s;
    }
    case 'method':
    case 'constructor': {
      var owner = decl.owner !== null && model.decls[decl.owner] ? model.decls[decl.owner].name : '';
      return (owner ? owner + '\n' : '') + (mods ? mods + ' ' : '') + decl.detail;
    }
    case 'property':
    case 'constant':
    case 'enumMember': {
      var ow = decl.owner !== null && model.decls[decl.owner] ? model.decls[decl.owner].name : '';
      return (ow ? ow + '\n' : '') + (mods ? mods + ' ' : '') + (decl.type ? decl.type + ' ' : '') + decl.name;
    }
    case 'typeParameter':
      return 'type parameter ' + decl.name;
    default:
      return (decl.kind === 'parameter' ? 'parameter ' : 'local variable ') + (decl.type ? decl.type + ' ' : '') + decl.name;
  }
}

/** The innermost class, record or enum around an offset. */
function enclosingType(model, offset) {
  var best = null;
  model.decls.forEach(function (d) {
    if (!/class|record|enum|interface/.test(d.kind) || d.bodyFrom === undefined) return;
    if (d.bodyFrom <= offset && offset <= d.bodyTo && (!best || d.bodyFrom > best.bodyFrom)) best = d;
  });
  return best;
}

/** A type's own fields, in the order they are declared. */
function fieldsOf(model, owner) {
  return model.decls.filter(function (d) {
    return d.owner === owner.id && (d.kind === 'property' || d.kind === 'constant');
  }).map(function (d) {
    return { name: d.name, type: d.type, mods: d.mods || [], isStatic: d.isStatic || (d.mods || []).indexOf('static') >= 0 };
  });
}

/* --- completion --- */

var KEYWORDS_STATEMENT = ['if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'return', 'break', 'continue',
  'throw', 'try', 'catch', 'finally', 'new', 'this', 'super', 'null', 'true', 'false', 'var', 'yield', 'instanceof',
  'final', 'assert', 'synchronized', 'record', 'when', 'int', 'long', 'boolean', 'double', 'float', 'char', 'byte', 'short'];
var KEYWORDS_MEMBER = ['public', 'protected', 'private', 'static', 'final', 'abstract', 'synchronized', 'native',
  'transient', 'volatile', 'default', 'sealed', 'non-sealed', 'class', 'interface', 'enum', 'record', 'void',
  'int', 'long', 'boolean', 'double', 'float', 'char', 'byte', 'short', 'extends', 'implements', 'permits', 'throws'];
var KEYWORDS_TOP = ['package', 'import', 'public', 'final', 'abstract', 'sealed', 'non-sealed', 'class', 'interface',
  'enum', 'record', 'void'];

var SNIPPETS = [
  { label: 'psvm', detail: 'public static void main', template: 'public static void main(String[] args) {\n\t${}\n}', where: 'member' },
  { label: 'main', detail: 'void main() — Java 25 instance main', template: 'void main() {\n\t${}\n}', where: 'member' },
  { label: 'sout', detail: 'System.out.println', template: 'System.out.println(${});', where: 'statement' },
  { label: 'souf', detail: 'System.out.printf', template: 'System.out.printf("${format}%n", ${args});', where: 'statement' },
  { label: 'serr', detail: 'System.err.println', template: 'System.err.println(${});', where: 'statement' },
  { label: 'ioln', detail: 'IO.println — Java 25', template: 'IO.println(${});', where: 'statement' },
  { label: 'fori', detail: 'for (int i …)', template: 'for (int ${i} = 0; ${i} < ${n}; ${i}++) {\n\t${}\n}', where: 'statement' },
  { label: 'iter', detail: 'for (T x : xs)', template: 'for (var ${item} : ${items}) {\n\t${}\n}', where: 'statement' },
  { label: 'ifn', detail: 'if (x == null)', template: 'if (${x} == null) {\n\t${}\n}', where: 'statement' },
  { label: 'inn', detail: 'if (x != null)', template: 'if (${x} != null) {\n\t${}\n}', where: 'statement' },
  { label: 'tryc', detail: 'try … catch', template: 'try {\n\t${}\n} catch (${Exception} e) {\n\tthrow new RuntimeException(e);\n}', where: 'statement' },
  { label: 'twr', detail: 'try-with-resources', template: 'try (var ${resource} = ${open}) {\n\t${}\n}', where: 'statement' },
  { label: 'sw', detail: 'switch expression with patterns', template: 'switch (${value}) {\n\tcase ${Type} ${t} -> ${};\n\tdefault -> throw new IllegalStateException();\n}', where: 'statement' },
  { label: 'lazy', detail: 'if null, create', template: 'if (${field} == null) {\n\t${field} = new ${Type}();\n}', where: 'statement' },
  { label: 'thr', detail: 'throw new …', template: 'throw new ${IllegalStateException}(${});', where: 'statement' },
  { label: 'prsf', detail: 'private static final', template: 'private static final ${Type} ${NAME} = ${};', where: 'member' },
  { label: 'log', detail: 'SLF4J logger field', template: 'private static final org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(${Class}.class);', where: 'member' },
  { label: 'record', detail: 'record declaration', template: 'record ${Name}(${}) {\n}', where: 'member' },
  { label: 'test', detail: 'JUnit 5 test method', template: '@Test\nvoid ${shouldDoSomething}() {\n\t${}\n}', where: 'member' },
];

function contextAt(model, offset) {
  // Which kind of place the caret is in: a type body, a block, or the top level.
  var best = null;
  for (var i = 0; i < model.scopes.length; i += 1) {
    var s = model.scopes[i];
    if (s.from <= offset && offset <= s.to) {
      if (!best || s.from >= best.from) best = s;
    }
  }
  return best;
}

function complete(model, offset, settings) {
  var text = model.text;
  var start = offset;
  while (start > 0 && isIdPart(text[start - 1])) start -= 1;
  var prefix = text.slice(start, offset);
  var before = start;
  while (before > 0 && (text[before - 1] === ' ' || text[before - 1] === '\t')) before -= 1;
  var trigger = text[before - 1];
  var scope = contextAt(model, offset);
  var items = [];
  var seen = Object.create(null);
  var push = function (item) {
    var key = item.label + '|' + (item.type || '');
    if (seen[key]) return;
    seen[key] = true;
    items.push(item);
  };

  // member access: `x.` — what we can know from this file
  if (trigger === '.') {
    var rs = before - 1;
    var re = rs;
    while (rs > 0 && isIdPart(text[rs - 1])) rs -= 1;
    var receiver = text.slice(rs, re);
    var ownerName = null;
    var staticOnly = false;
    if (receiver === 'this' || receiver === 'super') {
      var cls = scope;
      while (cls && cls.kind !== 'class') cls = cls.parent >= 0 ? model.scopes[cls.parent] : null;
      if (cls && cls.owner !== null && model.decls[cls.owner]) ownerName = model.decls[cls.owner].name;
    } else if (model.types[receiver]) {
      ownerName = receiver;
      staticOnly = true;
    } else if (receiver) {
      // a variable whose type is declared in this file
      var tokIndex = tokenAt(model, rs);
      var decl = declOfToken(model, tokIndex);
      if (decl && decl.type) ownerName = decl.type.replace(/<.*$/, '').replace(/\[\]$/, '');
    }
    if (ownerName && model.types[ownerName] && model.types[ownerName].id >= 0) {
      var ownerId = model.types[ownerName].id;
      model.decls.forEach(function (d) {
        if (d.owner !== ownerId) return;
        if (staticOnly && !d.isStatic && d.kind !== 'enumMember' && d.kind !== 'class' && d.kind !== 'interface' && d.kind !== 'enum' && d.kind !== 'record') return;
        if (d.kind === 'constructor' || d.kind === 'typeParameter') return;
        push(itemForDecl(model, d));
      });
      if (model.types[ownerName].kind === 'record' && !staticOnly) {
        (model.types[ownerName].components || []).forEach(function (c) {
          var name = c.split(' ').pop();
          push({ label: name, type: 'method', detail: c.split(' ').slice(0, -1).join(' '), apply: name + '()', boost: 3 });
        });
      }
    }
    if (staticOnly) {
      push({ label: 'class', type: 'keyword', detail: 'Class<' + receiver + '>' });
    }
    // common members of anything
    ['equals', 'hashCode', 'toString', 'getClass'].forEach(function (m) {
      if (!staticOnly) push({ label: m, type: 'method', detail: 'Object', apply: m + '()', boost: -5 });
    });
    return { from: start, items: items.filter(function (i) { return !prefix || i.label.toLowerCase().indexOf(prefix.toLowerCase()) === 0 || camelMatch(i.label, prefix); }) };
  }

  // annotations
  if (trigger === '@') {
    model.imports.forEach(function (imp) {
      if (imp.simple && /^[A-Z]/.test(imp.simple)) push({ label: imp.simple, type: 'annotation', detail: imp.name });
    });
    ['Override', 'Deprecated', 'SuppressWarnings', 'FunctionalInterface', 'SafeVarargs'].forEach(function (a) {
      push({ label: a, type: 'annotation', detail: 'java.lang' });
    });
    Object.keys(model.types).forEach(function (n) {
      if (model.types[n].kind === 'annotation') push({ label: n, type: 'annotation', detail: 'this file' });
    });
    return { from: start, items: items };
  }

  var where = !scope || scope.kind === 'file' ? 'top' : scope.kind === 'class' ? 'member' : 'statement';

  // everything visible from here: locals and parameters up the scope chain
  for (var s = scope ? scope.id : -1; s >= 0; s = model.scopes[s].parent) {
    var sc = model.scopes[s];
    for (var name in sc.names) {
      var d = model.decls[sc.names[name]];
      // a local declared after the caret is not visible yet
      if ((d.kind === 'variable' || d.kind === 'parameter') && d.from > offset) continue;
      push(itemForDecl(model, d, sc.kind === 'class' ? 0 : 4));
    }
    if (sc.methods) {
      for (var mn in sc.methods) push(itemForDecl(model, model.decls[sc.methods[mn][0]]));
    }
  }
  Object.keys(model.types).forEach(function (n) {
    var t = model.types[n];
    push({ label: n, type: t.kind === 'annotation' ? 'interface' : t.kind === 'record' ? 'class' : t.kind, detail: model.packageName || 'this file', boost: 1 });
  });
  model.imports.forEach(function (imp) {
    if (imp.simple) push({ label: imp.simple, type: imp.isStatic ? 'method' : (JDK_KINDS[imp.simple] === 'interface' ? 'interface' : 'class'), detail: imp.name });
  });
  JAVA_LANG.forEach(function (n) {
    push({ label: n, type: JDK_KINDS[n] === 'interface' ? 'interface' : 'class', detail: 'java.lang', boost: -2 });
  });
  var keywords = where === 'statement' ? KEYWORDS_STATEMENT : where === 'member' ? KEYWORDS_MEMBER : KEYWORDS_TOP;
  keywords.forEach(function (k) {
    push({ label: k, type: 'keyword', boost: -1 });
  });
  if (!settings || settings['completion.snippets'] !== false) {
    SNIPPETS.forEach(function (sn) {
      if (sn.where !== where && !(where === 'top' && sn.where === 'member')) return;
      push({ label: sn.label, type: 'snippet', detail: sn.detail, snippet: sn.template, boost: -3 });
    });
  }
  var lower = prefix.toLowerCase();
  return {
    from: start,
    items: items.filter(function (i) {
      if (!prefix) return true;
      return i.label.toLowerCase().indexOf(lower) === 0 || camelMatch(i.label, prefix);
    }),
  };
}

/** `aLM` matches `assertListMatches`, the way IntelliJ completes. */
function camelMatch(label, prefix) {
  var humps = label.replace(/[a-z0-9_$]/g, '');
  return prefix.length > 1 && prefix === prefix.toUpperCase() && humps.indexOf(prefix) === 0;
}

function itemForDecl(model, d, boost) {
  var type = {
    method: 'method', constructor: 'method', property: 'property', constant: 'constant', enumMember: 'enum',
    variable: 'variable', parameter: 'variable', class: 'class', interface: 'interface', enum: 'enum',
    record: 'class', annotation: 'interface', typeParameter: 'type',
  }[d.kind] || 'variable';
  var item = { label: d.name, type: type, detail: d.type || '', boost: boost || 0 };
  if (d.kind === 'method') {
    item.detail = '(' + (d.params || []).join(', ') + ')' + (d.type ? ' → ' + d.type : '');
    item.apply = d.name + ((d.params || []).length ? '(' : '()');
  }
  var doc = cleanDoc(d.doc);
  if (doc) item.info = doc;
  return item;
}

/* --- formatting --- */

function format(text, settings) {
  settings = settings || {};

  var tokens = lex(text).tokens;
  var lines = text.split('\n');
  var lineStarts = [0];
  for (var i = 0; i < text.length; i += 1) if (text[i] === '\n') lineStarts.push(i + 1);
  var lineOf = function (offset) {
    var lo = 0;
    var hi = lineStarts.length - 1;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  // Lines inside a text block keep their text exactly; lines inside a block comment keep their shape, re-indented.
  var verbatim = [];
  var inComment = [];
  var commentStart = [];
  var byLine = [];
  tokens.forEach(function (t) {
    (byLine[t.l] = byLine[t.l] || []).push(t);
    if (t.k !== 'tb' && t.k !== 'bc' && t.k !== 'doc') return;
    var last = lineOf(t.e - 1);
    for (var l = t.l + 1; l <= last; l += 1) {
      if (t.k === 'tb') verbatim[l] = true;
      else {
        inComment[l] = true;
        commentStart[l] = t.l;
      }
    }
  });
  var detected = detectIndent(lines, verbatim, inComment);
  var auto = settings['format.indentSize'] === undefined || settings['format.indentSize'] === 'auto' || settings['format.indentSize'] === 0;
  var size = auto ? detected.size : Number(settings['format.indentSize']) || 4;
  var tabsSetting = settings['format.useTabs'];
  var useTabs = tabsSetting === undefined || tabsSetting === 'auto' ? detected.tabs : tabsSetting === true || tabsSetting === 'tabs';
  var continuation = Number(settings['format.continuationIndent']) || size * 2;
  var maxBlank = settings['format.maxBlankLines'] === undefined ? 2 : Number(settings['format.maxBlankLines']);
  var spaceBeforeParen = settings['format.spaceBeforeControlParen'] !== false;
  var alignWithParen = settings['format.alignWithParen'] !== false;
  var indent = function (cols) {
    if (!useTabs) return ' '.repeat(Math.max(0, cols));
    return '\t'.repeat(Math.floor(cols / size)) + ' '.repeat(cols % size);
  };

  /*
   * Every bracket remembers the indentation of the line it was opened on: a
   * block's body is one step in from it, an argument list one continuation in.
   * That is how IntelliJ lays out a lambda inside a chained call inside a
   * continued statement, which no single depth counter can.
   */
  var out = [];
  var stack = []; // {kind: 'block' | 'paren', anchor: cols, switchBody: bool}
  var prev = null; // last significant, non-comment token before this line
  var prevAnnotationsOnly = false;
  var statementIndent = 0; // indentation of the line the current statement started on
  var blank = 0;

  var newIndentOf = [];
  var widthOf = function (line) {
    return /^[ \t]*/.exec(line)[0].replace(/\t/g, ' '.repeat(size)).length;
  };
  var isComment = function (t) { return t.k === 'lc' || t.k === 'bc' || t.k === 'doc'; };
  var statementEnded = function () {
    if (!prev) return true;
    var pv = prev.v;
    if (prevAnnotationsOnly || prev.closesAnnotation || prev.annotationName) return true;
    if (pv === ';' || pv === '{' || pv === '}' || pv === ',') return true;
    if (pv === ':' && prev.k === 'op') return true;
    if (prev.caseArrow) return true;
    return false;
  };

  for (var ln = 0; ln < lines.length; ln += 1) {
    var raw = lines[ln];
    var lineToks = byLine[ln] || [];
    if (verbatim[ln]) {
      out.push(raw);
      blank = 0;
      advance(lineToks, null);
      continue;
    }
    var trimmed = raw.trim();
    if (!trimmed) {
      blank += 1;
      if (blank <= maxBlank) out.push('');
      continue;
    }
    blank = 0;
    var top = stack[stack.length - 1] || { kind: 'block', anchor: -size };
    if (inComment[ln]) {
      var opened = commentStart[ln];
      var shift = (newIndentOf[opened] || 0) - widthOf(lines[opened]);
      var mine = widthOf(raw);
      out.push(indent(Math.max(0, mine + shift)) + trimmed);
      advance(lineToks, null);
      continue;
    }
    var first = lineToks[0];
    var cols;
    var continued = false;
    // leading closers: the line sits where the bracket it closes was opened
    var lead = 0;
    while (lineToks[lead] && lineToks[lead].k === 'sep' && (lineToks[lead].v === '}' || lineToks[lead].v === ')' || lineToks[lead].v === ']')) lead += 1;
    if (lead > 0 && stack.length) {
      cols = stack[Math.max(0, stack.length - lead)].anchor;
      if (cols < 0) cols = 0;
      continued = true;
    } else if (top.kind === 'paren') {
      cols = top.anchor + continuation;
      // kept lined up under the bracket when it already was ("align when multiline")
      if (alignWithParen && top.origAlign !== undefined && widthOf(raw) === top.origAlign) cols = top.alignCol;
      continued = true;
    } else {
      cols = top.anchor + size;
      if (top.switchBody && first && first.v !== 'case' && first.v !== 'default' && !isComment(first)) cols += size;
      if (first && !isComment(first) && first.v !== '{' && !statementEnded()) {
        if (prev.closesControl || ((prev.v === 'else' || prev.v === 'do') && prev.k === 'kw')) {
          cols += size; // the body of a braceless if/for/while/else
        } else {
          cols = statementIndent + continuation;
          continued = true;
        }
      }
    }
    if (!continued) statementIndent = cols;
    newIndentOf[ln] = cols;
    var body = normaliseLine(trimmed, lineToks, lineStarts[ln] + (raw.length - raw.replace(/^\s+/, '').length), spaceBeforeParen);
    out.push((indent(cols) + body).replace(/\s+$/, ''));
    advance(lineToks, cols);
  }

  function advance(lineToks, lineCols) {
    var onlyAnnotations = lineToks.length > 0 && lineToks[0].v === '@';
    var parenInAnnotation = 0;
    lineToks.forEach(function (t, idx) {
      var before = idx > 0 ? lineToks[idx - 1] : prev;
      if (isComment(t)) return;
      if (onlyAnnotations) {
        var ok = t.v === '@' || t.v === '.' || (t.k === 'id' && before && (before.v === '@' || before.v === '.')) || parenInAnnotation > 0 || t.v === '(';
        if (t.v === '(') parenInAnnotation += 1;
        if (t.v === ')') parenInAnnotation -= 1;
        if (!ok) onlyAnnotations = false;
      }
      var here = lineCols === null ? (stack.length ? stack[stack.length - 1].anchor : 0) : lineCols;
      if (t.k === 'sep') {
        var insideParen = stack.length && stack[stack.length - 1].kind === 'paren';
        if (t.v === '{') {
          var arrayInit = before && (before.v === ']' || before.v === '=' || before.v === ',' || before.v === '(' || (before.v === '{' && before.arrayInit));
          if (arrayInit) {
            t.arrayInit = true;
            stack.push({ kind: 'paren', anchor: here });
          } else {
            // a block inside arguments (a lambda, an anonymous class) hangs off its own line;
            // one at statement level off the line the statement started on
            stack.push({ kind: 'block', anchor: insideParen ? here : Math.min(here, statementIndent), switchBody: Boolean(before && before.closesSwitch) });
          }
        } else if (t.v === '(' || t.v === '[') {
          t.opener = before ? before.v : '';
          var entry = { kind: 'paren', anchor: here, opener: t.opener, annotation: Boolean(before && before.annotationName) };
          if (lineCols !== null && t.k === 'sep') {
            var column = t.s - lineStarts[t.l];
            entry.origAlign = column + 1;
            entry.alignCol = lineCols + (column - widthOf(lines[t.l])) + 1;
          }
          stack.push(entry);
        } else if (t.v === '}' || t.v === ')' || t.v === ']') {
          var opened = stack.pop();
          var o = opened ? opened.opener : '';
          t.closesControl = t.v === ')' && (o === 'if' || o === 'for' || o === 'while');
          t.closesSwitch = t.v === ')' && o === 'switch';
          t.closesAnnotation = Boolean(t.v === ')' && opened && opened.annotation && !(stack.length && stack[stack.length - 1].kind === 'paren'));
        }
      }
      if (t.k === 'id' && before && before.v === '@' && before.k === 'sep') t.annotationName = true;
      if (t.v === '->' && lineToks[0] && (lineToks[0].v === 'case' || lineToks[0].v === 'default')) t.caseArrow = true;
      prev = t;
    });
    if (lineToks.some(function (t) { return !isComment(t); })) prevAnnotationsOnly = onlyAnnotations;
  }

  var result = out.join('\n').replace(/\n+$/, '');
  return result + '\n';
}

/** The indentation a file already uses: the most common step between consecutive indented lines. */
function detectIndent(lines, verbatim, inComment) {
  var tabs = 0;
  var spaces = 0;
  var indented = 0;
  var odd2 = 0; // widths that only a 2-space step explains
  lines.forEach(function (line, n) {
    if (!line.trim() || verbatim[n] || inComment[n]) return;
    var lead = /^[ \t]*/.exec(line)[0];
    if (!lead) return;
    if (lead.indexOf('\t') >= 0) {
      tabs += 1;
      return;
    }
    spaces += 1;
    var width = lead.length;
    indented += 1;
    if (width % 4 === 2) odd2 += 1;
  });
  var size = 4;
  if (indented && odd2 >= indented * 0.1) size = 2;
  return { size: size, tabs: tabs > spaces };
}

/** Spacing inside one line, only where it is unambiguous; strings and comments untouched. */
function normaliseLine(trimmed, lineToks, lineOffset, spaceBeforeParen) {
  if (!lineToks || !lineToks.length) return trimmed;
  var out = '';
  var cursor = lineOffset;
  for (var i = 0; i < lineToks.length; i += 1) {
    var t = lineToks[i];
    var gap = trimmed.slice(cursor - lineOffset, t.s - lineOffset);
    var prev = lineToks[i - 1];
    if (prev) {
      // `if(` -> `if (`, `){` -> `) {`, `else{` -> `else {`, `}else` -> `} else`
      if (spaceBeforeParen && t.v === '(' && prev.k === 'kw' && ['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'try'].indexOf(prev.v) >= 0) gap = ' ';
      else if (t.v === '{' && (prev.v === ')' || prev.k === 'kw' || prev.k === 'id' || prev.v === '>' || prev.v === ']') && gap === '') gap = ' ';
      else if (prev.v === '}' && t.k === 'kw' && (t.v === 'else' || t.v === 'catch' || t.v === 'finally' || t.v === 'while') && gap === '') gap = ' ';
      else if (prev.v === ',' && gap === '' && t.k !== 'lc') gap = ' ';
      else if (t.v === ',' || t.v === ';') gap = '';
      else if (gap.length > 1 && t.k !== 'lc' && t.k !== 'bc') gap = ' ';
    }
    out += gap + t.v.split('\n')[0];
    cursor = t.s + t.v.split('\n')[0].length;
    if (t.v.indexOf('\n') >= 0) {
      // a token that runs past the end of the line (comment, text block)
      return out;
    }
  }
  out += trimmed.slice(cursor - lineOffset);
  return out;
}

/* --- the explorer: what a .java file is, from its text --- */

function describe(path, text) {
  var name = (path.split('/').pop() || '');
  var base = name.replace(/\.java$/, '');
  if (base === 'module-info') {
    var mm = /\b(open\s+)?module\s+([\w.]+)/.exec(text);
    return { kind: 'module', icon: 'java-module', label: mm ? mm[2] : 'module-info', tooltip: 'Java module' + (mm ? ' ' + mm[2] : ''), symbols: [] };
  }
  if (base === 'package-info') {
    var pm = /\bpackage\s+([\w.]+)/.exec(text);
    return { kind: 'package-info', icon: 'java-package-info', tooltip: 'Package documentation' + (pm ? ' for ' + pm[1] : ''), symbols: [] };
  }
  var model = parse(text, path).run({ missingSemicolon: false, unusedImports: false });
  var tops = model.symbols.filter(function (s) { return s.kind !== 'module'; });
  var primary = null;
  for (var i = 0; i < tops.length; i += 1) if (tops[i].name === base) primary = tops[i];
  if (!primary) primary = tops[0] || null;
  if (!primary) return { kind: 'file', icon: 'java-file', tooltip: 'Java source with no type in it', symbols: [] };
  var decl = model.types[primary.name] || {};
  var mods = primary.modifiers || [];
  var kind = model.implicitClass && primary.detail === 'compact source file' ? 'compact' : primary.kind;
  var isAbstract = kind === 'class' && mods.indexOf('abstract') >= 0;
  var ext = (decl.extendsList || []).join(' ');
  var isException = kind === 'class' && /(Exception|Error|Throwable)\b/.test(ext);
  var imports = model.imports.map(function (x) { return x.name; }).join(' ');
  var isTest = /(^|\/)src\/test\//.test(path) || /Tests?$|IT$|TestCase$/.test(primary.name) || /org\.junit|org\.testng/.test(imports);
  var hasMain = /\bstatic\s+void\s+main\s*\(/.test(text) || model.implicitClass || /(^|\n)\s*(public\s+|protected\s+)?void\s+main\s*\(\s*\)/.test(text);
  var icon = 'java-' + (kind === 'annotation' ? 'annotation' : kind === 'compact' ? 'class' : kind);
  if (isAbstract) icon = 'java-abstract';
  if (isException) icon = 'java-exception';
  var badges = [];
  if (isTest) badges.push('test');
  if (hasMain) badges.push('main');
  if (mods.indexOf('sealed') >= 0) badges.push('sealed');
  if (mods.indexOf('final') >= 0 && kind === 'class') badges.push('final');
  if (primary.deprecated) badges.push('deprecated');
  var words = { class: 'Class', interface: 'Interface', enum: 'Enum', record: 'Record', annotation: 'Annotation type', compact: 'Compact source file' };
  var label = words[kind] || 'Java';
  if (isAbstract) label = 'Abstract class';
  if (isException) label = 'Exception';
  if (isTest) label = 'Test ' + label.toLowerCase();
  var outline = function (s) {
    return {
      name: s.name, kind: s.kind, from: s.selFrom, to: s.selTo, detail: s.detail || '',
      deprecated: Boolean(s.deprecated), isStatic: (s.modifiers || []).indexOf('static') >= 0,
      visibility: (s.modifiers || []).filter(function (m) { return m === 'public' || m === 'private' || m === 'protected'; })[0] || 'package',
      children: (s.children || []).map(outline),
    };
  };
  return {
    kind: kind,
    icon: icon,
    badges: badges,
    tooltip: label + ' ' + primary.name + (model.packageName ? ' — ' + model.packageName : '') + (tops.length > 1 ? ' (+' + (tops.length - 1) + ' more types)' : ''),
    packageName: model.packageName,
    errors: model.diagnostics.filter(function (d) { return d.severity === 'error'; }).length,
    symbols: tops.map(outline),
  };
}

/* --- projects: Maven and Gradle, source roots, packages, modules --- */

var SOURCE_ROOT_RE = /^(?:(.*)\/)?src\/(main|test|testFixtures|integrationTest|it|[A-Za-z]+Test)\/(java|kotlin|groovy|scala|resources)$/;

function project(params, settings) {
  var files = params.files || [];
  var buildFiles = params.buildFiles || {};
  var root = params.root || '';
  var rootName = root.split('/').filter(Boolean).pop() || root;

  // modules: every folder with a build file
  var modules = Object.create(null);
  files.forEach(function (f) {
    var name = f.split('/').pop();
    var dir = f.split('/').slice(0, -1).join('/');
    var kind = name === 'pom.xml' ? 'maven' : /^build\.gradle(\.kts)?$/.test(name) ? 'gradle' : null;
    if (!kind) return;
    var mod = modules[dir] || (modules[dir] = { dir: dir, kind: kind, buildFile: f, roots: {}, name: '' });
    mod.kind = kind;
    mod.buildFile = f;
    var info = buildFiles[f] ? readBuildFile(kind, buildFiles[f]) : null;
    mod.info = info;
    mod.name = (info && info.artifactId) || dir.split('/').pop() || rootName;
  });
  // a project with no build file still has sources
  if (!modules['']) modules[''] = { dir: '', kind: 'plain', buildFile: null, roots: {}, name: rootName, implicit: true };

  // source roots, by convention, and the module that owns each
  var rootsByDir = Object.create(null);
  files.forEach(function (f) {
    var parts = f.split('/');
    for (var n = parts.length - 1; n >= 2; n -= 1) {
      var dir = parts.slice(0, n).join('/');
      var m = SOURCE_ROOT_RE.exec(dir);
      if (m) {
        rootsByDir[dir] = { dir: dir, set: m[2], lang: m[3], module: m[1] || '' };
        break;
      }
    }
  });
  // module-info.java marks a module source root wherever it is
  Object.keys(rootsByDir).forEach(function (dir) {
    var r = rootsByDir[dir];
    var owner = r.module;
    while (owner && !modules[owner]) owner = owner.split('/').slice(0, -1).join('/');
    if (!modules[owner]) owner = '';
    modules[owner].roots[dir] = r;
  });

  var packageTree = [];
  var moduleNodes = [];
  var showEmptyMiddle = settings && settings['explorer.compactPackages'] === false;

  Object.keys(modules).sort().forEach(function (dir) {
    var mod = modules[dir];
    var roots = Object.keys(mod.roots).sort(function (a, b) { return rootRank(mod.roots[a]) - rootRank(mod.roots[b]); });
    if (mod.implicit && !roots.length) return;
    // the folder's name, and the artifact's in brackets when they differ: `projects-ms [projectsms]`
    var folderName = dir ? dir.split('/').pop() : rootName;
    var label = mod.info && mod.info.artifactId && mod.info.artifactId !== folderName ? folderName + ' [' + mod.info.artifactId + ']' : folderName;
    var modNode = {
      id: 'module:' + dir,
      label: label,
      detail: mod.kind === 'maven' ? 'Maven' + (mod.info && mod.info.version ? ' · ' + mod.info.version : '') : mod.kind === 'gradle' ? 'Gradle' : '',
      icon: mod.kind === 'maven' ? 'maven-project' : mod.kind === 'gradle' ? 'gradle-project' : 'java-project',
      path: joinRoot(root, dir),
      isDirectory: true,
      children: [],
      expanded: dir === '' || Object.keys(modules).length <= 3,
    };
    roots.forEach(function (rdir) {
      var r = mod.roots[rdir];
      var inside = files.filter(function (f) { return f.indexOf(rdir + '/') === 0; });
      var isResources = r.lang === 'resources';
      var rootNode = {
        id: 'root:' + rdir,
        label: rdir.slice(dir ? dir.length + 1 : 0),
        detail: isResources ? (r.set === 'test' ? 'test resources' : 'resources') : r.set === 'main' ? 'sources' : 'test sources',
        icon: isResources ? (r.set === 'test' ? 'test-resources-root' : 'resources-root') : r.set === 'main' ? 'source-root' : 'test-root',
        path: joinRoot(root, rdir),
        isDirectory: true,
        children: isResources ? folderTree(root, rdir, inside) : packagesOf(root, rdir, inside, showEmptyMiddle),
        expanded: r.set === 'main' && !isResources,
      };
      modNode.children.push(rootNode);
      if (!isResources) packageTree.push(Object.assign({}, rootNode, { id: 'pkgroot:' + rdir, label: (mod.implicit ? '' : mod.name + ' › ') + rootNode.label, children: rootNode.children }));
    });
    if (mod.buildFile) {
      modNode.children.push({ id: 'build:' + mod.buildFile, label: mod.buildFile.split('/').pop(), icon: mod.kind === 'maven' ? 'maven-file' : 'gradle-file', path: joinRoot(root, mod.buildFile), children: null });
    }
    if (mod.info && mod.info.dependencies && mod.info.dependencies.length) {
      modNode.children.push({
        id: 'deps:' + dir,
        label: 'Dependencies',
        detail: String(mod.info.dependencies.length),
        icon: 'dependencies',
        children: mod.info.dependencies.map(function (dep, idx) {
          return { id: 'dep:' + dir + ':' + idx, label: dep.group + ':' + dep.artifact, detail: [dep.version, dep.scope].filter(Boolean).join(' · '), icon: dep.scope === 'test' || /test/i.test(dep.scope || '') ? 'dependency-test' : 'dependency', children: null };
        }),
      });
    }
    if (mod.info && mod.info.modules && mod.info.modules.length) {
      modNode.detail += ' · ' + mod.info.modules.length + ' modules';
    }
    moduleNodes.push({ dir: dir, node: modNode });
  });

  // nest modules under their parent module
  var byDir = Object.create(null);
  moduleNodes.forEach(function (m) { byDir[m.dir] = m.node; });
  var topNodes = [];
  moduleNodes.forEach(function (m) {
    // the folder itself, and every module imported from beside it, side by side — the way IntelliJ
    // lists them; a module inside one of those (a copy of a build pom, a submodule) stays inside it
    var outsideTop = m.dir.indexOf('../') === 0 && !Object.keys(byDir).some(function (other) {
      return other !== m.dir && other.indexOf('../') === 0 && m.dir.indexOf(other + '/') === 0;
    });
    if (m.dir === '' || outsideTop) {
      topNodes.push(m.node);
      return;
    }
    var parent = m.dir.split('/').slice(0, -1).join('/');
    while (parent && !byDir[parent]) parent = parent.split('/').slice(0, -1).join('/');
    var host = byDir[parent];
    if (host && host !== m.node) host.children.splice(countLeadingModules(host), 0, m.node);
    else topNodes.push(m.node);
  });

  var sourceRoots = [];
  Object.keys(modules).forEach(function (d) {
    Object.keys(modules[d].roots).forEach(function (r) {
      sourceRoots.push({ path: r, kind: modules[d].roots[r].lang === 'resources' ? 'resources' : modules[d].roots[r].set === 'main' ? 'sources' : 'tests' });
    });
  });

  return {
    views: {
      packages: packageTree.length ? packageTree : [{ id: 'none', label: 'No Java source roots here', icon: 'info', children: null }],
      project: topNodes.length ? topNodes : [{ id: 'none', label: 'No Maven or Gradle project here', icon: 'info', children: null }],
    },
    sourceRoots: sourceRoots,
  };
}

function countLeadingModules(node) {
  var n = 0;
  while (node.children[n] && String(node.children[n].id).indexOf('module:') === 0) n += 1;
  return n;
}

function rootRank(r) {
  var set = r.set === 'main' ? 0 : r.set === 'test' ? 2 : 4;
  return set + (r.lang === 'resources' ? 1 : 0);
}

/** `a/b/../c` as `a/c`, keeping leading `..` that leave the root. */
function normalizePath(rel) {
  var out = [];
  rel.split('/').forEach(function (part) {
    if (!part || part === '.') return;
    if (part === '..' && out.length && out[out.length - 1] !== '..') out.pop();
    else out.push(part);
  });
  return out.join('/');
}

/** A path under the root, made whole: `/ws/build` + `../api` is `/ws/api`. */
function joinRoot(root, rel) {
  return '/' + normalizePath(root.replace(/^\//, '') + (rel ? '/' + rel : ''));
}

/** The packages of a source root, middle packages compacted the way IntelliJ shows them. */
function packagesOf(root, rdir, files, noCompact) {
  var byPackage = Object.create(null);
  files.forEach(function (f) {
    var rel = f.slice(rdir.length + 1);
    var parts = rel.split('/');
    var file = parts.pop();
    var pkg = parts.join('.');
    (byPackage[pkg] = byPackage[pkg] || []).push({ file: file, path: f });
  });
  // a tree of segments
  var tree = { name: '', children: Object.create(null), files: [] };
  Object.keys(byPackage).forEach(function (pkg) {
    var node = tree;
    if (pkg) pkg.split('.').forEach(function (seg) {
      node = node.children[seg] || (node.children[seg] = { name: seg, children: Object.create(null), files: [] });
    });
    node.files = node.files.concat(byPackage[pkg]);
  });
  var toNodes = function (node, prefix) {
    var out = [];
    Object.keys(node.children).sort().forEach(function (seg) {
      var child = node.children[seg];
      var name = prefix ? prefix + '.' + seg : seg;
      // compact a package that holds nothing but one package
      var label = seg;
      var walk = child;
      while (!noCompact && !walk.files.length && Object.keys(walk.children).length === 1) {
        var only = Object.keys(walk.children)[0];
        label += '.' + only;
        name += '.' + only;
        walk = walk.children[only];
      }
      out.push({
        id: 'pkg:' + rdir + ':' + name,
        label: label,
        detail: '',
        icon: 'java-package',
        path: joinRoot(root, rdir + '/' + name.split('.').join('/')),
        isDirectory: true,
        children: toNodes(walk, name),
      });
    });
    node.files.slice().sort(function (a, b) { return a.file.localeCompare(b.file); }).forEach(function (f) {
      if (!/\.java$/.test(f.file) && f.file !== 'module-info.java') return;
      out.push({ id: 'file:' + f.path, label: f.file.replace(/\.java$/, ''), icon: 'java-file', path: joinRoot(root, f.path), describe: true, children: null });
    });
    return out;
  };
  return toNodes(tree, '');
}

/** Resources: a plain folder tree (files under it, as walked). */
/** A resource's icon, as IntelliJ draws it: Spring Boot's configuration with its leaf, other properties with a gear. */
function resourceIcon(name) {
  if (/^(application|bootstrap)(-[\w.-]+)?\.(ya?ml|properties)$/i.test(name)) return 'spring-config';
  if (/\.properties$/i.test(name)) return 'properties';
  return null;
}

function folderTree(root, rdir, files) {
  var tree = { children: Object.create(null), files: [] };
  files.forEach(function (f) {
    var parts = f.slice(rdir.length + 1).split('/');
    var file = parts.pop();
    var node = tree;
    parts.forEach(function (p) {
      node = node.children[p] || (node.children[p] = { children: Object.create(null), files: [] });
    });
    node.files.push({ file: file, path: f });
  });
  var toNodes = function (node, prefix) {
    var out = [];
    Object.keys(node.children).sort().forEach(function (name) {
      out.push({ id: 'res:' + rdir + '/' + prefix + name, label: name, icon: 'folder', path: joinRoot(root, rdir + '/' + prefix + name), isDirectory: true, children: toNodes(node.children[name], prefix + name + '/') });
    });
    node.files.forEach(function (f) {
      out.push({ id: 'file:' + f.path, label: f.file, icon: resourceIcon(f.file), path: joinRoot(root, f.path), children: null });
    });
    return out;
  };
  return toNodes(tree, '');
}

/** What a pom.xml or a build.gradle declares: coordinates, modules and dependencies. */
function readBuildFile(kind, text) {
  if (kind === 'maven') {
    var stripped = text.replace(/<!--[\s\S]*?-->/g, '');
    var withoutParent = stripped.replace(/<parent>[\s\S]*?<\/parent>/, '');
    var top = withoutParent.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '').replace(/<build>[\s\S]*?<\/build>/g, '').replace(/<profiles>[\s\S]*?<\/profiles>/g, '');
    var tag = function (src, name) {
      var m = new RegExp('<' + name + '>\\s*([^<]*?)\\s*</' + name + '>').exec(src);
      return m ? m[1] : '';
    };
    var depsBlock = /<dependencies>([\s\S]*?)<\/dependencies>/.exec(top);
    var deps = [];
    if (depsBlock) {
      var re = /<dependency>([\s\S]*?)<\/dependency>/g;
      var m;
      while ((m = re.exec(depsBlock[1]))) {
        deps.push({ group: tag(m[1], 'groupId'), artifact: tag(m[1], 'artifactId'), version: tag(m[1], 'version'), scope: tag(m[1], 'scope') });
      }
    }
    var mods = [];
    var modsBlock = /<modules>([\s\S]*?)<\/modules>/.exec(top);
    if (modsBlock) {
      var rm = /<module>\s*([^<]+?)\s*<\/module>/g;
      var mm;
      while ((mm = rm.exec(modsBlock[1]))) mods.push(mm[1]);
    }
    var parentBlock = /<parent>([\s\S]*?)<\/parent>/.exec(stripped);
    return {
      artifactId: tag(top, 'artifactId'),
      groupId: tag(top, 'groupId') || (parentBlock ? tag(parentBlock[1], 'groupId') : ''),
      version: tag(top, 'version') || (parentBlock ? tag(parentBlock[1], 'version') : ''),
      packaging: tag(top, 'packaging') || 'jar',
      dependencies: deps,
      modules: mods,
    };
  }
  // Gradle, Groovy or Kotlin DSL: the declared dependencies, read as written
  var depsG = [];
  var reG = /\b(implementation|api|compileOnly|runtimeOnly|testImplementation|testRuntimeOnly|testCompileOnly|annotationProcessor|developmentOnly|kapt)\s*\(?\s*(?:platform\()?['"]([^'":]+):([^'":]+)(?::([^'"]+))?['"]/g;
  var g;
  while ((g = reG.exec(text))) depsG.push({ group: g[2], artifact: g[3], version: g[4] || '', scope: g[1] });
  var ver = /\bversion\s*=?\s*['"]([^'"]+)['"]/.exec(text);
  return { artifactId: '', version: ver ? ver[1] : '', dependencies: depsG, modules: [] };
}

/* --- new files from templates --- */

function packageForDir(dirRelative) {
  var r = sourceRootOf(dirRelative + '/x.java');
  if (!r) return '';
  return dirRelative.slice(r.length).replace(/^\//, '').split('/').filter(Boolean).join('.');
}

function newFile(params) {
  var name = String(params.name || '').trim();
  var template = params.template;
  var dirRel = params.dirRelative || '';
  if (template === 'package') {
    if (!/^[a-z_][\w]*(\.[a-z_][\w]*)*$/i.test(name)) return { error: "'" + name + "' is not a valid package name" };
    return { folder: name.split('.').join('/') };
  }
  if (template === 'module-info') {
    return { fileName: 'module-info.java', text: 'module ' + (name || 'app') + ' {\n}\n' };
  }
  if (template === 'package-info') {
    var pk = packageForDir(dirRel);
    return { fileName: 'package-info.java', text: '/**\n * \n */\npackage ' + (pk || 'app') + ';\n' };
  }
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return { error: "'" + name + "' is not a valid Java identifier" };
  if (RESERVED.has(name)) return { error: "'" + name + "' is a reserved word" };
  var pkg = packageForDir(dirRel);
  var head = pkg ? 'package ' + pkg + ';\n\n' : '';
  var body;
  switch (template) {
    case 'interface':
      body = 'public interface ' + name + ' {\n}\n';
      break;
    case 'enum':
      body = 'public enum ' + name + ' {\n}\n';
      break;
    case 'record':
      body = 'public record ' + name + '() {\n}\n';
      break;
    case 'annotation':
      body = 'import java.lang.annotation.ElementType;\nimport java.lang.annotation.Retention;\nimport java.lang.annotation.RetentionPolicy;\nimport java.lang.annotation.Target;\n\n@Retention(RetentionPolicy.RUNTIME)\n@Target(ElementType.TYPE)\npublic @interface ' + name + ' {\n}\n';
      break;
    case 'abstract':
      body = 'public abstract class ' + name + ' {\n}\n';
      break;
    case 'exception':
      body = 'public class ' + name + ' extends RuntimeException {\n\n    public ' + name + '(String message) {\n        super(message);\n    }\n\n    public ' + name + '(String message, Throwable cause) {\n        super(message, cause);\n    }\n}\n';
      break;
    case 'test':
      body = 'import org.junit.jupiter.api.Test;\n\nimport static org.junit.jupiter.api.Assertions.*;\n\nclass ' + name + ' {\n\n    @Test\n    void works() {\n    }\n}\n';
      break;
    case 'main':
      return { fileName: name + '.java', text: 'void main() {\n    IO.println("Hello, World!");\n}\n' };
    default:
      body = 'public class ' + name + ' {\n}\n';
  }
  return { fileName: name + '.java', text: head + body };
}

/* ------------------------------------------------------------------------ */
/* The provider: what the app calls                                          */
/* ------------------------------------------------------------------------ */

var provider = {
  /** Everything the editor paints, in one parse. */
  analyze: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var model = modelFor(doc, params.settings);
    var outline = function (s) {
      return { name: s.name, kind: s.kind, from: s.from, to: s.to, selFrom: s.selFrom, selTo: s.selTo, detail: s.detail || '', deprecated: Boolean(s.deprecated), children: (s.children || []).map(outline) };
    };
    // What can be run from here: a main method, and the class that is a Spring Boot application.
    var runnables = [];
    model.decls.forEach(function (d) {
      if (d.kind === 'method' && d.name === 'main' && d.type === 'void' && (d.mods.indexOf('static') >= 0 || model.implicitClass || (d.params || []).length === 0)) {
        runnables.push({ from: d.from, to: d.to, kind: 'main', name: 'main' });
      }
      if ((d.kind === 'class' || d.kind === 'record') && (d.annotations || []).indexOf('SpringBootApplication') >= 0) {
        runnables.push({ from: d.from, to: d.to, kind: 'application', name: d.name });
      }
    });
    return {
      version: doc.version,
      runnables: runnables,
      tokens: semanticTokens(model),
      symbols: model.symbols.map(outline),
      diagnostics: model.diagnostics,
      folding: model.folding.filter(function (f) { return f[1] > f[0]; }).map(function (f) { return { from: f[0], to: f[1], kind: f[2] }; }),
    };
  },

  complete: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    return complete(modelFor(doc, params.settings), params.offset, params.settings);
  },

  /** Where the name under the caret is declared: here, or by qualified name elsewhere. */
  definition: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var model = modelFor(doc, params.settings);
    var index = tokenAt(model, params.offset);
    if (index < 0) return null;
    var tok = model.toks[index];
    if (tok.k !== 'id') return null;
    var decl = declOfToken(model, index);
    if (decl && decl.tok >= 0 && decl.tok !== index) return { from: decl.from, to: decl.to };
    if (decl && decl.tok === index) {
      // already at the declaration: answer with the usages, the way IntelliJ does
      return { references: provider.references(params) };
    }
    // a type not declared in this file
    if (/^[A-Z]/.test(tok.v) || model.sem[index] && /class|interface|enum|record|annotation|type/.test(model.sem[index][0])) {
      // a qualified name written out: a.b.C
      var parts = [tok.v];
      var k = index;
      while (model.toks[k - 1] && model.toks[k - 1].v === '.' && model.toks[k - 2] && model.toks[k - 2].k === 'id') {
        parts.unshift(model.toks[k - 2].v);
        k -= 2;
      }
      var candidates = [];
      if (parts.length > 1 && /^[a-z]/.test(parts[0])) candidates.push(parts.join('.'));
      var q = qualifiedTypeName(model, parts[0]);
      if (q) candidates.push(q + (parts.length > 1 ? '.' + parts.slice(1).join('.') : ''));
      if (model.packageName) candidates.push(model.packageName + '.' + parts[0]);
      model.imports.forEach(function (imp) {
        if (imp.wildcard && !imp.isStatic) candidates.push(imp.name + '.' + parts[0]);
      });
      if (!model.packageName) candidates.push(parts[0]);
      // java.lang is imported without being written.
      if (parts.length === 1 || /^[A-Z]/.test(parts[0])) candidates.push('java.lang.' + parts.join('.'));
      return { external: { names: candidates, simpleName: tok.v } };
    }
    return null;
  },

  references: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return [];
    var model = modelFor(doc, params.settings);
    var index = tokenAt(model, params.offset);
    if (index < 0) return [];
    var tok = model.toks[index];
    if (tok.k !== 'id') return [];
    var id = model.refs[index];
    var out = [];
    if (id === undefined) {
      // not resolved: the same name used the same way (an outside type, an inherited field)
      var sem = model.sem[index];
      model.toks.forEach(function (t, i) {
        if (t.k === 'id' && t.v === tok.v && model.refs[i] === undefined && (!sem || !model.sem[i] || model.sem[i][0] === sem[0])) out.push({ from: t.s, to: t.e, write: false });
      });
      return out;
    }
    model.toks.forEach(function (t, i) {
      if (model.refs[i] !== id) return;
      var nx = model.toks[i + 1];
      var write = model.decls[id].tok === i || Boolean(nx && (nx.v === '=' || /^[+\-*/%&|^]=$|^<<=$|^>>=$|^>>>=$/.test(nx.v) || nx.v === '++' || nx.v === '--'));
      out.push({ from: t.s, to: t.e, write: write });
    });
    return out;
  },

  hover: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var model = modelFor(doc, params.settings);
    var index = tokenAt(model, params.offset);
    if (index < 0) return null;
    var tok = model.toks[index];
    if (tok.k !== 'id') return null;
    var decl = declOfToken(model, index);
    if (decl) {
      return { from: tok.s, to: tok.e, signature: signatureOf(model, decl), doc: cleanDoc(decl.doc) };
    }
    var q = qualifiedTypeName(model, tok.v);
    if (q) return { from: tok.s, to: tok.e, signature: q, doc: JDK_KINDS[tok.v] ? JDK_KINDS[tok.v] + ' from the JDK' : '' };
    return null;
  },

  format: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    return { text: format(doc.text, params.settings) };
  },

  describe: function (params) {
    var hide = !params.settings || params.settings['explorer.hideExtension'] !== false;
    return (params.files || []).map(function (f) {
      try {
        var d = describe(f.path, f.text);
        var file = f.path.split('/').pop() || '';
        if (hide && /\.java$/.test(file) && file !== 'module-info.java' && file !== 'package-info.java') d.label = file.replace(/\.java$/, '');
        return d;
      } catch (e) {
        return { kind: 'file', icon: 'java-file', tooltip: 'Could not be read: ' + String((e && e.message) || e), symbols: [] };
      }
    });
  },

  project: function (params) {
    return project(params, params.settings);
  },

  /**
   * Folders outside the one that was opened that its build imports: a pom's
   * `<module>../sibling</module>`. Relative to the root; commented-out modules
   * are not modules, so they are not here.
   */
  projectRoots: function (params) {
    var out = [];
    var buildFiles = params.buildFiles || {};
    Object.keys(buildFiles).forEach(function (file) {
      if (file.split('/').pop() !== 'pom.xml') return;
      var dir = file.split('/').slice(0, -1).join('/');
      (readBuildFile('maven', buildFiles[file]).modules || []).forEach(function (module) {
        var rel = normalizePath((dir ? dir + '/' : '') + module.replace(/\/pom\.xml$/, ''));
        if (rel.indexOf('../') === 0 && out.indexOf(rel) < 0) out.push(rel);
      });
    });
    return out;
  },

  newFile: function (params) {
    return newFile(params);
  },

  /**
   * Rename the symbol under the caret everywhere this file uses it: the
   * declaration and every reference the parser resolved to it. Answered as
   * edits; a type that names its file says so, so the app can offer to rename
   * the file too.
   */
  rename: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return { error: 'The file is not open' };
    var name = String(params.newName || '');
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return { error: "'" + name + "' is not a valid Java identifier" };
    if (RESERVED.has(name)) return { error: "'" + name + "' is a reserved word" };
    var model = modelFor(doc, params.settings);
    var index = tokenAt(model, params.offset);
    if (index < 0 || model.toks[index].k !== 'id') return { error: 'Put the caret on a name to rename it' };
    var old = model.toks[index].v;
    var refs = provider.references(params);
    if (!refs.length) return { error: 'Nothing to rename here' };
    var decl = declOfToken(model, index);
    var file = (doc.path || '').split('/').pop() || '';
    var renamesFile = Boolean(decl && /class|interface|enum|record|annotation/.test(decl.kind) && decl.owner === null && file === old + '.java');
    return {
      oldName: old,
      edits: refs.map(function (r) { return { from: r.from, to: r.to, insert: name }; }),
      renameFile: renamesFile ? name + '.java' : null,
    };
  },

  /** What the caret is on, for the editor's menu: a name that can be renamed, a class that can be generated into. */
  context: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var model = modelFor(doc, params.settings);
    var index = tokenAt(model, params.offset);
    var tok = index >= 0 ? model.toks[index] : null;
    var owner = enclosingType(model, params.offset);
    return {
      name: tok && tok.k === 'id' ? tok.v : null,
      declaration: Boolean(tok && model.refs[index] !== undefined && model.decls[model.refs[index]].tok === index),
      inType: owner ? owner.name : null,
      fields: owner ? fieldsOf(model, owner).map(function (f) { return f.name; }) : [],
    };
  },

  /** Unused imports out, the rest sorted the way IntelliJ's default layout has them: statics last. */
  optimizeImports: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var model = parse(doc.text, doc.path).run({ missingSemicolon: false, unusedImports: true });
    if (!model.imports.length) return { text: doc.text, removed: 0 };
    var unused = {};
    model.diagnostics.forEach(function (d) {
      if (d.code === 'unused-import' || d.code === 'duplicate-import') unused[d.from] = true;
    });
    var kept = model.imports.filter(function (imp) { return !unused[imp.from]; });
    var seen = {};
    kept = kept.filter(function (imp) {
      var key = imp.name + (imp.wildcard ? '.*' : '') + (imp.isStatic ? 'S' : '') + (imp.isModule ? 'M' : '');
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    });
    var line = function (imp) {
      return 'import ' + (imp.isModule ? 'module ' : imp.isStatic ? 'static ' : '') + imp.name + (imp.wildcard ? '.*' : '') + ';';
    };
    var plain = kept.filter(function (i) { return !i.isStatic && !i.isModule; }).map(line).sort();
    var modules = kept.filter(function (i) { return i.isModule; }).map(line).sort();
    var statics = kept.filter(function (i) { return i.isStatic; }).map(line).sort();
    var block = [modules.join('\n'), plain.join('\n'), statics.join('\n')].filter(Boolean).join('\n\n');
    var from = model.imports[0].from;
    var to = model.imports[model.imports.length - 1].to;
    if (!block) {
      // No import left: the gap they leave closes to the one blank line between package and class.
      var head = doc.text.slice(0, from).replace(/\s+$/, '');
      var tail = doc.text.slice(to).replace(/^\s+/, '');
      return { text: (head ? head + '\n\n' : '') + tail, removed: model.imports.length };
    }
    return { text: doc.text.slice(0, from) + block + doc.text.slice(to), removed: model.imports.length - kept.length };
  },

  /**
   * Generate: a constructor, getters, setters, toString, equals and hashCode
   * for the fields of the class around the caret — what IntelliJ's ⌘N does.
   * Answered as text to insert before the class's closing brace.
   */
  generate: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return { error: 'The file is not open' };
    var model = modelFor(doc, params.settings);
    var owner = enclosingType(model, params.offset);
    if (!owner) return { error: 'Put the caret inside a class' };
    var fields = fieldsOf(model, owner).filter(function (f) { return !f.isStatic; });
    var wanted = params.fields && params.fields.length ? fields.filter(function (f) { return params.fields.indexOf(f.name) >= 0; }) : fields;
    var unit = '    ';
    var cap = function (n) { return n.charAt(0).toUpperCase() + n.slice(1); };
    var out = [];
    var kind = params.kind;
    if (kind === 'constructor') {
      out.push(unit + 'public ' + owner.name + '(' + wanted.map(function (f) { return f.type + ' ' + f.name; }).join(', ') + ') {');
      wanted.forEach(function (f) { out.push(unit + unit + 'this.' + f.name + ' = ' + f.name + ';'); });
      out.push(unit + '}');
    }
    if (kind === 'getters' || kind === 'accessors') {
      wanted.forEach(function (f) {
        var prefix = f.type === 'boolean' ? 'is' : 'get';
        out.push(unit + 'public ' + f.type + ' ' + prefix + cap(f.name) + '() {', unit + unit + 'return ' + f.name + ';', unit + '}', '');
      });
    }
    if (kind === 'setters' || kind === 'accessors') {
      wanted.filter(function (f) { return f.mods.indexOf('final') < 0; }).forEach(function (f) {
        out.push(unit + 'public void set' + cap(f.name) + '(' + f.type + ' ' + f.name + ') {', unit + unit + 'this.' + f.name + ' = ' + f.name + ';', unit + '}', '');
      });
    }
    if (kind === 'toString') {
      out.push(unit + '@Override', unit + 'public String toString() {',
        unit + unit + 'return "' + owner.name + '{" +' + wanted.map(function (f, i) {
          return '\n' + unit + unit + unit + '"' + (i ? ', ' : '') + f.name + '=" + ' + f.name + ' +';
        }).join('') + '\n' + unit + unit + unit + "'}';", unit + '}');
    }
    if (kind === 'equals') {
      out.push(unit + '@Override', unit + 'public boolean equals(Object o) {',
        unit + unit + 'if (this == o) return true;',
        unit + unit + 'if (!(o instanceof ' + owner.name + ' that)) return false;',
        unit + unit + 'return ' + (wanted.length ? wanted.map(function (f) {
          return /^(int|long|short|byte|char|boolean|float|double)$/.test(f.type) ? f.name + ' == that.' + f.name : 'java.util.Objects.equals(' + f.name + ', that.' + f.name + ')';
        }).join('\n' + unit + unit + unit + '&& ') : 'true') + ';',
        unit + '}', '', unit + '@Override', unit + 'public int hashCode() {',
        unit + unit + 'return java.util.Objects.hash(' + wanted.map(function (f) { return f.name; }).join(', ') + ');', unit + '}');
    }
    while (out.length && out[out.length - 1] === '') out.pop();
    if (!out.length) return { error: 'Nothing to generate: the class has no fields' + (kind === 'setters' ? ' that can be set' : '') };
    // Before the class's closing brace, after a blank line.
    var at = owner.bodyTo - 1;
    var before = doc.text.slice(0, at);
    var lineStart = before.lastIndexOf('\n') + 1;
    return { at: lineStart, text: '\n' + out.join('\n') + '\n' };
  },

  /**
   * Every type a file declares, for a class diagram: what it extends and
   * implements, its fields and methods, nested types flattened as Outer.Inner.
   * Stateless: the file is read here, not opened.
   */
  types: function (params) {
    var model = parse(params.text || '', params.path || '').run({});
    var pkg = model.packageName || '';
    var imports = (model.imports || []).map(function (i) { return typeof i === 'string' ? i : (i && (i.name || i.path)) || ''; }).filter(Boolean);
    var byName = {};
    model.decls.forEach(function (d) {
      if (/^(class|interface|enum|record|annotation)$/.test(d.kind) && d.tok >= 0 && !byName[d.from]) byName[d.from] = d;
    });
    var out = [];
    var walk = function (symbols, outer) {
      symbols.forEach(function (s) {
        if (!/^(class|interface|enum|record|annotation)$/.test(s.kind)) return;
        var decl = byName[s.selFrom] || null;
        var name = outer ? outer + '.' + s.name : s.name;
        var fields = [], methods = [], constants = [];
        s.children.forEach(function (c) {
          if (c.kind === 'field' || c.kind === 'property') fields.push({ name: c.name, type: c.detail || '', modifiers: c.modifiers || [] });
          else if (c.kind === 'method' || c.kind === 'constructor') methods.push({ name: c.name, signature: c.detail || '()', modifiers: c.modifiers || [], constructor: c.kind === 'constructor' });
          else if (c.kind === 'enumMember') constants.push(c.name);
        });
        out.push({
          name: name,
          simple: s.name,
          qualified: (pkg ? pkg + '.' : '') + name,
          kind: s.kind,
          modifiers: s.modifiers || [],
          annotations: s.annotations || [],
          extends: decl && decl.extendsList ? decl.extendsList.slice() : [],
          implements: decl && decl.implementsList ? decl.implementsList.slice() : [],
          fields: fields,
          methods: methods,
          constants: constants,
          from: s.selFrom,
          outer: outer || null,
        });
        walk(s.children, name);
      });
    };
    walk(model.symbols, null);
    return { packageName: pkg, imports: imports, types: out };
  },

  /**
   * Find Usages, file by file: what each occurrence of a name is (an import, a
   * `new`, a method's return type, a field, a parameter…) and where it sits
   * (the class and the method around it), the way IntelliJ groups them.
   * Occurrences inside comments and strings are left out, as IntelliJ does by
   * default; so is the declaration itself, when `declaration` names it.
   */
  classify: function (params) {
    var model = parse(params.text || '', params.path || '').run({});
    var toks = model.toks;
    var text = params.text || '';
    var name = params.name;
    var out = [];
    // The tokens of each import line, to tell an import from code.
    var importLines = {};
    toks.forEach(function (t, i) {
      if (t.k === 'kw' && t.v === 'import') {
        for (var j = i; j < toks.length && toks[j].v !== ';'; j += 1) importLines[j] = true;
      }
    });
    var enclosing = function (offset) {
      var type = null, member = null, chain = [];
      var walk = function (symbols, outer) {
        symbols.forEach(function (s) {
          if (offset < s.from || offset > s.to) return;
          if (/^(class|interface|enum|record|annotation)$/.test(s.kind)) {
            type = s;
            chain.push(s.name);
            walk(s.children, s);
          } else if (s.kind === 'method' || s.kind === 'constructor') {
            member = s;
          } else if (s.kind === 'field' || s.kind === 'property') {
            if (!member) member = s;
          }
        });
      };
      walk(model.symbols, null);
      return { type: type, member: member, chain: chain };
    };
    var depthAngle = function (i) {
      var depth = 0;
      for (var j = i - 1; j >= 0 && j > i - 40; j -= 1) {
        var v = toks[j].v;
        if (v === '>') depth -= 1;
        else if (v === '<') {
          depth += 1;
          if (depth > 0) return true;
        } else if (v === ';' || v === '{' || v === '}' || v === '=' || v === '(') return false;
      }
      return false;
    };
    var parenDepth = function (i) {
      // Inside a method's parameter list: an unclosed '(' after the member's name.
      var depth = 0;
      for (var j = i - 1; j >= 0; j -= 1) {
        var v = toks[j].v;
        if (v === ')') depth += 1;
        else if (v === '(') {
          if (depth === 0) return j;
          depth -= 1;
        } else if (v === '{' || v === ';' || v === '}') return -1;
      }
      return -1;
    };
    var kindOf = function (i) {
      var prev = toks[i - 1], next = toks[i + 1], after = toks[i + 2];
      if (importLines[i]) return 'Usage in import';
      if (prev && prev.v === '@') return 'Annotation';
      if (prev && prev.v === 'new') return 'New instance creation';
      if (next && next.v === '.' && after && after.v === 'class') return 'Class literal';
      for (var j = i - 1; j >= 0 && j > i - 30; j -= 1) {
        var v = toks[j].v;
        if (v === 'extends' || v === 'implements' || v === 'permits') return 'Usage in extends/implements clause';
        if (v === 'throws') return 'Usage in throws list';
        if (v === '{' || v === ';' || v === '}' || v === '(' || v === '=' || v === ')') break;
      }
      if (depthAngle(i)) return 'Type parameter';
      var open = parenDepth(i);
      if (open > 0 && toks[open - 1] && toks[open - 1].k === 'kw' && toks[open - 1].v === 'catch') return 'Catch clause parameter';
      if (next && next.v === '(') return prev && prev.v === '.' ? 'Method call' : 'Method call';
      if (next && next.v === '.') return 'Static member access';
      if (next && next.v === '::') return 'Method reference';
      // `Type name`: a declaration of something of this type.
      var declared = next && next.k === 'id' ? next : next && next.v === '[' ? toks[i + 3] : next && next.v === '<' ? null : null;
      if (declared && declared.k === 'id') {
        var follow = toks[toks.indexOf(declared) + 1];
        var where = enclosing(toks[i].s);
        if (follow && follow.v === '(' && (!where.member || where.member.kind !== 'method' || where.member.selFrom === declared.s)) return 'Method return type';
        if (open > 0) return 'Method parameter declaration';
        if (where.member && (where.member.kind === 'method' || where.member.kind === 'constructor') && where.member.selFrom !== declared.s) return 'Local variable declaration';
        return 'Field declaration';
      }
      if (prev && prev.v === '(' && next && next.v === ')') return 'Type cast';
      if (prev && prev.v === 'instanceof') return 'instanceof check';
      return 'Usage';
    };
    toks.forEach(function (t, i) {
      if (t.k !== 'id' || t.v !== name) return;
      if (params.declaration != null && t.s === params.declaration) return;
      var where = enclosing(t.s);
      var lineStart = text.lastIndexOf('\n', t.s - 1) + 1;
      var lineEnd = text.indexOf('\n', t.s);
      out.push({
        from: t.s,
        to: t.e,
        line: text.slice(0, t.s).split('\n').length,
        column: t.s - lineStart,
        text: text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd),
        kind: kindOf(i),
        type: where.chain.join('.') || null,
        typeKind: where.type ? where.type.kind : null,
        member: where.member ? where.member.name + (where.member.kind === 'field' || where.member.kind === 'property' ? '' : (where.member.detail || '()').replace(/:.*$/, '')) : null,
        memberKind: where.member ? where.member.kind : null,
      });
    });
    return { packageName: model.packageName || '', usages: out };
  },

  /**
   * The class a line belongs to, as the JVM names it (`a.b.Outer$Inner`): what
   * a debugger needs to set a breakpoint on that line.
   */
  classAt: function (params) {
    var model = parse(params.text || '', params.path || '').run({});
    var text = params.text || '';
    var lines = params.lines || [params.line];
    var starts = [0];
    for (var i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    var pkg = model.packageName ? model.packageName + '.' : '';
    return lines.map(function (line) {
      var at = starts[Math.max(0, Math.min(starts.length - 1, line - 1))];
      while (at < text.length && (text[at] === ' ' || text[at] === '\t')) at += 1;
      var chain = [];
      var walk = function (symbols) {
        symbols.forEach(function (s) {
          if (!/^(class|interface|enum|record|annotation)$/.test(s.kind) || at < s.from || at > s.to) return;
          chain.push(s.name);
          walk(s.children);
        });
      };
      walk(model.symbols);
      if (!chain.length && model.symbols[0]) chain.push(model.symbols[0].name);
      return chain.length ? pkg + chain.join('$') : null;
    });
  },

  /** The qualified name of the type in a file, for "Copy Reference". */
  qualifiedName: function (params) {
    var d = describe(params.path, params.text);
    var top = d.symbols && d.symbols[0];
    if (!top) return { clipboard: params.path };
    return { clipboard: (d.packageName ? d.packageName + '.' : '') + top.name };
  },

  /** Where a qualified name lives, relative to any source root. */
  locate: function (params) {
    return (params.names || []).map(function (name) {
      var parts = name.split('.');
      // Outer.Inner: try the file of each enclosing class, outermost first
      var out = [];
      for (var n = parts.length; n > 0; n -= 1) {
        if (/^[A-Z]/.test(parts[n - 1]) && (n === 1 || /^[a-z_]/.test(parts[n - 2]))) {
          out.push(parts.slice(0, n).join('/') + '.java');
          break;
        }
      }
      if (!out.length) out.push(parts.join('/') + '.java');
      return out;
    }).reduce(function (a, b) { return a.concat(b); }, []);
  },

  /** Offsets of a symbol by name, after opening another file: where to put the caret. */
  findSymbol: function (params) {
    var doc = documents.get(params.uri);
    if (!doc) return null;
    var model = modelFor(doc, params.settings);
    var found = null;
    model.decls.forEach(function (d) {
      if (!found && d.name === params.name && d.tok >= 0 && /class|interface|enum|record|annotation/.test(d.kind)) found = { from: d.from, to: d.to };
    });
    return found;
  },

  close: function (params) {
    parsed.delete(params.uri);
    return true;
  },
};

/* For the app's tests, which load this file in Node rather than in a worker. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { lex: lex, parse: parse, format: format, describe: describe, project: project, newFile: newFile, readBuildFile: readBuildFile, provider: provider, complete: complete };
}
