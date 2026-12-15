import { EditorState, StateEffect, StateField, RangeSetBuilder, Prec, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, hoverTooltip, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { RangeSet } from '@codemirror/state';
import { foldService, indentService, getIndentUnit, codeFolding, foldGutter, foldKeymap, indentUnit } from '@codemirror/language';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, snippetCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { setDiagnostics, lintGutter, lintKeymap, type Diagnostic } from '@codemirror/lint';
import type { LanguageRule } from '../../global';
import { clientFor, hasCapability, type LanguageClient } from './host';
import { lexicalLanguage } from './lexical';
import { useAnalysis, navigate, pendingReveals, type OutlineSymbol } from './analysisStore';

/**
 * Everything a language provider adds to an editor, as CodeMirror extensions:
 *
 *  - the lexical grammar, for colour before the provider has spoken;
 *  - the document kept in step with the provider, change by change;
 *  - semantic colour, diagnostics, folding and the outline from one analysis,
 *    asked for after every pause in typing and never on the keystroke;
 *  - completion, hover with documentation, go to definition (⌘-click, F12,
 *    ⌘B), every use of the symbol under the caret, and formatting (⇧⌥F, ⌥⌘L).
 *
 * Nothing here knows a language: it asks the provider, by the names in the
 * contract, and paints what comes back. A provider that lacks a capability is
 * simply not asked for it.
 */

export interface SupportOptions {
  rule: LanguageRule;
  path: string;
  /** The folder the file was opened from: where "go to definition" looks for other files. */
  root: string | null;
  settings(): Record<string, unknown>;
  look(): { diagnostics: boolean; symbolHighlight: boolean; folding: boolean };
  /** Run what this file can run (a main, an application); `debug` with a debugger attached. Absent: no ▶ in the gutter. */
  run?: (debug: boolean) => void;
}

type SemanticToken = [number, number, string, string];
interface Analysis {
  version: number;
  tokens: SemanticToken[];
  symbols: OutlineSymbol[];
  diagnostics: Array<{ from: number; to: number; severity: 'error' | 'warning' | 'info' | 'hint'; message: string; tags?: string[]; code?: string }>;
  folding: Array<{ from: number; to: number; kind?: string }>;
  runnables?: Array<{ from: number; to: number; kind: string; name: string }>;
}

/* --- ▶ in the gutter, beside what can be run ------------------------------ */

const setRunnables = StateEffect.define<Array<{ from: number; kind: string; name: string }>>();
const runnablesField = StateField.define<Array<{ from: number; kind: string; name: string }>>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setRunnables)) return effect.value;
    return tr.docChanged ? value.map((r) => ({ ...r, from: tr.changes.mapPos(r.from) })) : value;
  },
});

class RunMarker extends GutterMarker {
  constructor(readonly label: string) {
    super();
  }
  eq(other: RunMarker) {
    return other.label === this.label;
  }
  toDOM() {
    const dom = document.createElement('div');
    dom.className = 'cm-run-marker';
    dom.title = `${this.label} — click to run, ⌥-click to debug`;
    dom.innerHTML = '<svg width="11" height="11" viewBox="0 0 12 12"><path d="M3 1.8 10.2 6 3 10.2z" fill="currentColor"/></svg>';
    return dom;
  }
}

function runGutter(run: (debug: boolean) => void): Extension {
  return [
    runnablesField,
    gutter({
      class: 'cm-run-gutter',
      markers: (view) => {
        const list = view.state.field(runnablesField, false) ?? [];
        // one per line: the application's line, or the main's
        const byLine = new Map<number, string>();
        for (const r of list) {
          if (r.from > view.state.doc.length) continue;
          const line = view.state.doc.lineAt(r.from).from;
          if (!byLine.has(line)) byLine.set(line, r.kind === 'application' ? `Run ${r.name}` : 'Run main()');
        }
        return RangeSet.of([...byLine.entries()].sort((a, b) => a[0] - b[0]).map(([at, label]) => new RunMarker(label).range(at)));
      },
      domEventHandlers: {
        mousedown(_view, _line, event) {
          const target = event.target as HTMLElement;
          if (!target.closest('.cm-run-marker')) return false;
          run((event as MouseEvent).altKey);
          return true;
        },
      },
    }),
  ];
}

/* --- semantic colour ----------------------------------------------------- */

const setSemantic = StateEffect.define<DecorationSet>();
const semanticField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setSemantic)) return effect.value;
    // Until the next analysis, what was painted moves with the text.
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const markCache = new Map<string, Decoration>();
function markFor(type: string, modifiers: string): Decoration {
  const key = `${type}|${modifiers}`;
  let mark = markCache.get(key);
  if (!mark) {
    const classes = [`tok-${type}`, ...modifiers.split(' ').filter(Boolean).map((m) => `tok-m-${m}`)];
    mark = Decoration.mark({ class: classes.join(' ') });
    markCache.set(key, mark);
  }
  return mark;
}

function semanticDecorations(doc: Text, tokens: SemanticToken[]): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  let last = -1;
  for (const [from, to, type, modifiers] of tokens) {
    if (from < last || to > doc.length || from >= to) continue;
    builder.add(from, to, markFor(type, modifiers ?? ''));
    last = from;
  }
  return builder.finish();
}

/* --- folding ------------------------------------------------------------- */

const setFolds = StateEffect.define<Array<{ from: number; to: number }>>();
const foldField = StateField.define<Array<{ from: number; to: number }>>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setFolds)) return effect.value;
    if (!tr.docChanged) return value;
    return value
      .map((range) => ({ from: tr.changes.mapPos(range.from, 1), to: tr.changes.mapPos(range.to, -1) }))
      .filter((range) => range.to > range.from);
  },
});

/** A fold that starts on this line: the provider's, or failing that, a bracket left open at its end. */
const providerFolds = foldService.of((state, lineStart, lineEnd) => {
  const ranges = state.field(foldField, false) ?? [];
  let best: { from: number; to: number } | null = null;
  for (const range of ranges) {
    if (range.from < lineStart || range.from > lineEnd) continue;
    if (state.doc.lineAt(range.to).number === state.doc.lineAt(range.from).number) continue;
    if (!best || range.to > best.to) best = range;
  }
  return best;
});

/* --- references under the caret ----------------------------------------- */

const setReferences = StateEffect.define<DecorationSet>();
const referencesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setReferences)) return effect.value;
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
const readMark = Decoration.mark({ class: 'cm-symbol-ref' });
const writeMark = Decoration.mark({ class: 'cm-symbol-ref is-write' });

/* --- indentation ---------------------------------------------------------- */

/** Indentation from the language's declared rules: deeper after an opener, shallower on a closer. */
function indentRules(rule: LanguageRule): Extension {
  let increase: RegExp | null = null;
  let decrease: RegExp | null = null;
  try {
    increase = new RegExp(rule.indent?.increase ?? '[{(\\[]\\s*(//.*)?$');
    decrease = new RegExp(rule.indent?.decrease ?? '^\\s*[}\\])]');
  } catch {
    // a manifest's bad pattern: fall back to nothing rather than to a crash
  }
  return indentService.of((context, pos) => {
    const line = context.lineAt(pos, -1);
    // the nearest line above with text on it
    let above = line.from > 0 ? context.lineAt(line.from - 1, -1) : null;
    while (above && !above.text.trim() && above.from > 0) above = context.lineAt(above.from - 1, -1);
    if (!above || !above.text.trim()) return 0;
    const unit = getIndentUnit(context.state);
    let indent = /^\s*/.exec(above.text)![0].replace(/\t/g, ' '.repeat(context.state.tabSize)).length;
    if (increase && increase.test(above.text)) indent += unit;
    const current = context.textAfterPos(pos);
    if (decrease && decrease.test(current)) indent = Math.max(0, indent - unit);
    return indent;
  });
}

/* --- the bridge ----------------------------------------------------------- */

let uriCounter = 0;

export function languageSupport(options: SupportOptions): Extension {
  const { rule, path } = options;
  const client = clientFor(rule);
  const uri = `file://${path}#${(uriCounter += 1)}`;
  const can = (name: string) => hasCapability(rule, name);

  const format = async (view: EditorView) => {
    if (!can('format')) return false;
    const asked = view.state.doc.toString();
    const answer = await client.request<{ text: string } | null>('format', { uri, settings: options.settings() }).catch((error) => {
      flash(view, `Could not format: ${String(error.message)}`);
      return null;
    });
    if (!answer || view.state.doc.toString() !== asked || answer.text === asked) return true;
    view.dispatch({ changes: minimalChange(asked, answer.text), userEvent: 'format' });
    return true;
  };

  const sync = ViewPlugin.fromClass(
    class {
      version = 1;
      timer: number | null = null;
      refTimer: number | null = null;
      alive = true;

      constructor(readonly view: EditorView) {
        client.open(uri, path, view.state.doc.toString(), this.version);
        editorActions.set(path, { format: () => format(view), language: rule.name });
        useAnalysis.getState().patch(path, { language: rule.id, languageName: rule.name, problem: client.lastError, busy: true });
        this.schedule(0);
      }

      update(update: ViewUpdate) {
        if (update.docChanged) {
          const changes: Array<{ from: number; to: number; insert: string }> = [];
          // Applied in order inside the worker, so each one is given against the text as it is by then.
          let shift = 0;
          update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            changes.push({ from: fromA + shift, to: toA + shift, insert: inserted.toString() });
            shift += inserted.length - (toA - fromA);
          });
          this.version += 1;
          client.change(uri, this.version, changes, update.state.doc.toString());
          this.schedule(250);
        }
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          useAnalysis.getState().patch(path, { cursor: head });
          this.scheduleReferences();
        }
      }

      schedule(delay: number) {
        if (this.timer !== null) window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void this.analyze(), delay);
      }

      async analyze() {
        this.timer = null;
        const asked = this.version;
        if (!can('semanticTokens') && !can('diagnostics') && !can('symbols') && !can('folding')) return;
        let result: Analysis | null = null;
        try {
          result = await client.request<Analysis | null>('analyze', { uri, settings: options.settings() });
        } catch (error) {
          if (!this.alive) return;
          useAnalysis.getState().patch(path, { problem: String((error as Error).message), busy: false });
          return;
        }
        // Typing went on while it thought: this answer is about a text that is gone.
        if (!this.alive || !result || asked !== this.version) return;
        const view = this.view;
        const look = options.look();
        const effects: StateEffect<unknown>[] = [setSemantic.of(semanticDecorations(view.state.doc, result.tokens ?? []))];
        effects.push(setFolds.of((result.folding ?? []).map((f) => ({ from: f.from, to: f.to }))));
        if (options.run) effects.push(setRunnables.of((result.runnables ?? []).map((r) => ({ from: r.from, kind: r.kind, name: r.name }))));
        view.dispatch({ effects });
        const diagnostics: Diagnostic[] = look.diagnostics
          ? (result.diagnostics ?? [])
              .filter((d) => d.from <= view.state.doc.length)
              .map((d) => ({
                from: Math.min(d.from, view.state.doc.length),
                to: Math.min(Math.max(d.to, d.from), view.state.doc.length),
                severity: d.severity === 'hint' ? 'info' : d.severity,
                message: d.message,
                source: rule.name,
                markClass: d.tags?.includes('unnecessary') ? 'cm-unnecessary' : undefined,
              }))
          : [];
        view.dispatch(setDiagnostics(view.state, diagnostics));
        const count = (s: string) => (result!.diagnostics ?? []).filter((d) => d.severity === s).length;
        useAnalysis.getState().patch(path, {
          symbols: result.symbols ?? [],
          errors: count('error'),
          warnings: count('warning'),
          infos: count('info') + count('hint'),
          problem: null,
          busy: false,
        });
        // A definition in this file was asked for before it was open: go there now.
        const pending = pendingReveals.get(path);
        if (pending) {
          pendingReveals.delete(path);
          let place: { from: number; to: number } | null = pending.from !== undefined ? { from: pending.from, to: pending.to ?? pending.from } : null;
          if (!place && pending.symbol && can('findSymbol')) {
            place = await client.request<{ from: number; to: number } | null>('findSymbol', { uri, name: pending.symbol }).catch(() => null);
          }
          if (place && this.alive) select(view, place.from, place.to);
        }
      }

      scheduleReferences() {
        if (this.refTimer !== null) window.clearTimeout(this.refTimer);
        if (!can('references') || !options.look().symbolHighlight) return;
        this.refTimer = window.setTimeout(() => void this.references(), 180);
      }

      async references() {
        this.refTimer = null;
        const view = this.view;
        const selection = view.state.selection.main;
        if (!selection.empty) {
          view.dispatch({ effects: setReferences.of(Decoration.none) });
          return;
        }
        const asked = this.version;
        const refs = await client
          .request<Array<{ from: number; to: number; write: boolean }>>('references', { uri, offset: selection.head, settings: options.settings() })
          .catch(() => []);
        if (!this.alive || asked !== this.version) return;
        const builder = new RangeSetBuilder<Decoration>();
        const sorted = (refs ?? []).filter((r) => r.to <= view.state.doc.length).sort((a, b) => a.from - b.from);
        // One occurrence is the caret's own: nothing to point at.
        if (sorted.length > 1) for (const r of sorted) builder.add(r.from, r.to, r.write ? writeMark : readMark);
        view.dispatch({ effects: setReferences.of(builder.finish()) });
      }

      destroy() {
        this.alive = false;
        if (this.timer !== null) window.clearTimeout(this.timer);
        if (this.refTimer !== null) window.clearTimeout(this.refTimer);
        client.close(uri);
        if (editorActions.get(path)?.language === rule.name) editorActions.delete(path);
        useAnalysis.getState().drop(path);
      }
    },
  );

  const extensions: Extension[] = [
    lexicalLanguage(rule.id, rule.lexical, rule.comments),
    indentUnit.of(' '.repeat(Number(rule.indent?.unit) || 4)),
    indentRules(rule),
    EditorState.languageData.of(() => [{ indentOnInput: /^\s*[}\])]$/, closeBrackets: { brackets: ['(', '[', '{', '"', "'"] } }]),
    closeBrackets(),
    // Highest, so its marks are the inner nodes and their colour wins over the lexical grammar's.
    Prec.highest(semanticField),
    foldField,
    referencesField,
    sync,
  ];

  if (options.look().folding) {
    extensions.push(providerFolds, codeFolding({ placeholderText: '⋯' }), foldGutter({ openText: '⌄', closedText: '›' }));
  }
  if (options.look().diagnostics && can('diagnostics')) extensions.push(lintGutter());
  if (options.run) extensions.push(runGutter(options.run));

  if (can('completion')) {
    extensions.push(
      autocompletion({
        override: [(context) => complete(client, uri, context, options)],
        activateOnTyping: true,
        icons: true,
        defaultKeymap: true,
      }),
    );
  }

  const hoverKeywords = new Set<string>([
    ...Object.entries(rule.lexical?.keywords ?? {}).flatMap(([, words]) => words),
  ]);
  if (can('hover')) {
    extensions.push(
      hoverTooltip(async (view, pos) => {
        const answer = await client
          .request<{ from: number; to: number; signature: string; doc: string } | null>('hover', { uri, offset: pos, settings: options.settings() })
          .catch(() => null);
        if (!answer) return null;
        return {
          pos: answer.from,
          end: answer.to,
          above: true,
          create: () => ({ dom: hoverDom(answer.signature, answer.doc, hoverKeywords) }),
        };
      }, { hoverTime: 350 }),
    );
  }

  const goToDefinition = async (view: EditorView, pos: number) => {
    if (!can('definition')) return false;
    const answer = await client
      .request<
        | { from: number; to: number }
        | { external: { names: string[]; simpleName: string } }
        | { references: Array<{ from: number; to: number }> }
        | null
      >('definition', { uri, offset: pos, settings: options.settings() })
      .catch(() => null);
    if (!answer) return true;
    if ('from' in answer) {
      select(view, answer.from, answer.to);
      return true;
    }
    if ('references' in answer) {
      // already at the declaration: go to the next use, the way IntelliJ offers them
      const after = answer.references.filter((r) => r.from > pos).concat(answer.references)[0];
      const next = answer.references.find((r) => r.from > view.state.selection.main.to) ?? after;
      if (next) select(view, next.from, next.to);
      return true;
    }
    if ('external' in answer && options.root) {
      const tails = can('locate') ? await client.request<string[]>('locate', { names: answer.external.names }).catch(() => []) : [];
      const found = tails.length ? await window.api.lang.locate(options.root, tails) : { ok: true, paths: [] };
      const target = found.paths[0];
      if (target) {
        pendingReveals.set(target, { symbol: answer.external.simpleName });
        navigate({ path: target, symbol: answer.external.simpleName }, path);
      } else {
        flash(view, `${answer.external.names[0] ?? answer.external.simpleName} is not in this folder — it comes from a library.`);
      }
    }
    return true;
  };

  extensions.push(
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos === null) return false;
        event.preventDefault();
        void goToDefinition(view, pos);
        return true;
      },
    }),
  );

  extensions.push(
    Prec.high(
      keymap.of([
        { key: 'F12', run: (view) => (void goToDefinition(view, view.state.selection.main.head), true) },
        { key: 'Mod-b', run: (view) => (void goToDefinition(view, view.state.selection.main.head), true) },
        { key: 'Shift-Alt-f', run: (view) => (void format(view), true) },
        { key: 'Mod-Alt-l', run: (view) => (void format(view), true) },
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...foldKeymap,
        ...lintKeymap,
      ]),
    ),
  );

  return extensions;
}

/** What the window around an editor can ask of it: the Format button, say. */
export const editorActions = new Map<string, { format(): Promise<boolean>; language: string }>();

async function complete(client: LanguageClient, uri: string, context: CompletionContext, options: SupportOptions): Promise<CompletionResult | null> {
  const before = context.matchBefore(/[\w$]*/);
  const charBefore = context.state.sliceDoc(Math.max(0, (before?.from ?? context.pos) - 1), before?.from ?? context.pos);
  const trigger = charBefore === '.' || charBefore === '@';
  if (!context.explicit && !trigger && (!before || before.from === before.to)) return null;
  // Not inside a comment or a string: completion there only gets in the way.
  const answer = await client
    .request<{ from: number; items: Array<{ label: string; type?: string; detail?: string; info?: string; apply?: string; snippet?: string; boost?: number }> } | null>(
      'complete',
      { uri, offset: context.pos, settings: options.settings() },
    )
    .catch(() => null);
  if (!answer || context.aborted) return null;
  const items: Completion[] = answer.items.slice(0, 400).map((item) => {
    const base: Completion = {
      label: item.label,
      type: item.type,
      detail: item.detail,
      info: item.info ? () => docDom(item.info!) : undefined,
      boost: item.boost,
    };
    if (item.snippet) return snippetCompletion(item.snippet, base);
    if (item.apply) base.apply = item.apply;
    return base;
  });
  return { from: answer.from, options: items, validFor: /^[\w$]*$/ };
}

function select(view: EditorView, from: number, to: number) {
  const end = Math.min(to, view.state.doc.length);
  const start = Math.min(from, end);
  view.dispatch({ selection: { anchor: start, head: end }, effects: EditorView.scrollIntoView(start, { y: 'center' }) });
  view.focus();
}

/** One change covering only what differs, so the caret and the undo stay sensible. */
function minimalChange(before: string, after: string) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let endA = before.length;
  let endB = after.length;
  while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  return { from: start, to: endA, insert: after.slice(start, endB) };
}

/** A small, transient word in the corner of the editor. */
function flash(view: EditorView, text: string) {
  const note = document.createElement('div');
  note.className = 'cm-flash';
  note.textContent = text;
  view.dom.appendChild(note);
  window.setTimeout(() => note.remove(), 3500);
}

/** Documentation as the provider wrote it: a little Markdown, rendered without HTML. */
function docDom(text: string): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'cm-doc';
  for (const block of text.split(/\n{2,}/)) {
    const p = document.createElement('p');
    renderInline(p, block);
    dom.appendChild(p);
  }
  return dom;
}

function renderInline(parent: HTMLElement, text: string) {
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (index > 0) parent.appendChild(document.createElement('br'));
    const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*|_[^_]+_)/);
    for (const part of parts) {
      if (!part) continue;
      let node: Node;
      if (part.startsWith('`') && part.endsWith('`')) {
        node = Object.assign(document.createElement('code'), { textContent: part.slice(1, -1) });
      } else if (part.startsWith('**')) {
        node = Object.assign(document.createElement('strong'), { textContent: part.slice(2, -2) });
      } else if (part.startsWith('_') && part.endsWith('_') && part.length > 2) {
        node = Object.assign(document.createElement('em'), { textContent: part.slice(1, -1) });
      } else {
        node = document.createTextNode(part);
      }
      parent.appendChild(node);
    }
  });
}

/**
 * The declaration, coloured by the same classes the editor uses — keywords
 * from the language's own grammar, types by their capital — then its
 * documentation under a rule. Built from text nodes only: nothing a provider
 * says can become markup.
 */
function hoverDom(signature: string, doc: string, keywords: Set<string>): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'cm-hover';
  const pre = document.createElement('pre');
  pre.className = 'cm-hover-signature';
  const lines = signature.split('\n');
  lines.forEach((line, index) => {
    // A first line that is only a qualified name is where it lives: shown quieter, above.
    if (lines.length > 1 && index === 0 && /^[\w.$]+$/.test(line)) {
      const where = document.createElement('div');
      where.className = 'cm-hover-where';
      where.textContent = line;
      dom.appendChild(where);
      return;
    }
    if (pre.childNodes.length) pre.appendChild(document.createTextNode('\n'));
    for (const part of line.split(/(\b[\w$]+\b|@[\w$]+)/)) {
      if (!part) continue;
      let cls = '';
      if (part.startsWith('@')) cls = 'tok-annotation';
      else if (keywords.has(part)) cls = 'tok-keyword';
      else if (/^[A-Z][\w$]*$/.test(part)) cls = 'tok-class';
      else if (/^\d/.test(part)) cls = 'tok-number';
      if (!cls) {
        pre.appendChild(document.createTextNode(part));
        continue;
      }
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = part;
      pre.appendChild(span);
    }
  });
  dom.appendChild(pre);
  if (doc) {
    const rule = document.createElement('div');
    rule.className = 'cm-hover-rule';
    dom.appendChild(rule);
    dom.appendChild(docDom(doc));
  }
  return dom;
}

/* --- indent guides: for every editor, whatever the language -------------- */

/**
 * Vertical guides at each indentation step, drawn as a background on the line
 * rather than as elements, so a long file costs nothing to scroll. A blank line
 * takes the guides of the lines around it, or every block would have a gap in it.
 */
export function indentGuides(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged || update.selectionSet) this.decorations = this.build(update.view);
      }
      build(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const unit = getIndentUnit(view.state) || 4;
        const tab = view.state.tabSize;
        const doc = view.state.doc;
        const widthOf = (text: string) => /^[ \t]*/.exec(text)![0].replace(/\t/g, ' '.repeat(tab)).length;
        const caretLine = doc.lineAt(view.state.selection.main.head);
        const caretLevel = Math.floor((caretLine.text.trim() ? widthOf(caretLine.text) : 0) / unit);
        for (const { from, to } of view.visibleRanges) {
          let pos = from;
          while (pos <= to) {
            const line = doc.lineAt(pos);
            let width: number;
            if (line.text.trim()) width = widthOf(line.text);
            else {
              // a blank line: the smaller of the nearest lines above and below
              let up = line.number - 1;
              while (up >= 1 && !doc.line(up).text.trim() && line.number - up < 50) up -= 1;
              let down = line.number + 1;
              while (down <= doc.lines && !doc.line(down).text.trim() && down - line.number < 50) down += 1;
              const a = up >= 1 ? widthOf(doc.line(up).text) : 0;
              const b = down <= doc.lines ? widthOf(doc.line(down).text) : 0;
              width = Math.min(a, b);
            }
            const levels = Math.floor(width / unit);
            if (levels > 0) {
              const active = caretLevel > 0 && caretLevel <= levels ? caretLevel : 0;
              builder.add(line.from, line.from, guideLine(levels, unit, active));
            }
            pos = line.to + 1;
          }
        }
        return builder.finish();
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

const guideCache = new Map<string, Decoration>();
function guideLine(levels: number, unit: number, active: number): Decoration {
  const key = `${levels}:${unit}:${active}`;
  let deco = guideCache.get(key);
  if (!deco) {
    const shown = Math.min(levels, 24);
    const images: string[] = [];
    const positions: string[] = [];
    for (let i = 0; i < shown; i += 1) {
      const colour = i + 1 === active ? 'var(--code-guide-active)' : 'var(--code-guide)';
      images.push(`linear-gradient(${colour}, ${colour})`);
      // 6px is CodeMirror's own padding at the start of a line
      positions.push(`calc(${i * unit}ch + 6px) 0`);
    }
    // Longhands only: the shorthand would reset the colour the current line is painted with.
    deco = Decoration.line({
      attributes: {
        style: `background-image: ${images.join(', ')}; background-position: ${positions.join(', ')}; background-size: 1px 100%; background-repeat: no-repeat`,
      },
    });
    guideCache.set(key, deco);
  }
  return deco;
}
