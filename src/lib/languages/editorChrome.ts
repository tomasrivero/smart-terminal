import { Compartment, EditorSelection, RangeSet, RangeSetBuilder, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, gutterLineClass, lineNumbers, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { useDebug } from '../debug';
import { hasCapability, languageFor } from './host';
import { useStore } from '../../state/store';
import { openDiff } from '../../components/DiffDialog';
import { showMenu, type MenuEntry } from './editorSupport';

/*
 * What an editor has around its text, the way IntelliJ has it: the right
 * margin at column 120, and a gutter whose right click offers Git Blame,
 * bookmarks, soft wraps and what the gutter shows. ⌘ and the wheel change
 * the text size of every editor, as IntelliJ's "Change font size with
 * Command+Mouse Wheel" does.
 */

const blameCompartment = new Compartment();
const wrapCompartment = new Compartment();
const numbersCompartment = new Compartment();

/* --- the right margin ----------------------------------------------------- */

export function rightMargin(column: number): Extension {
  return ViewPlugin.fromClass(
    class {
      line: HTMLElement;
      constructor(readonly view: EditorView) {
        this.line = document.createElement('div');
        this.line.className = 'cm-right-margin';
        this.line.title = `Right margin: column ${column}`;
        view.scrollDOM.appendChild(this.line);
        this.place();
      }
      update(update: ViewUpdate) {
        if (update.geometryChanged || update.viewportChanged || update.docChanged) this.place();
      }
      place() {
        this.view.requestMeasure({
          read: (view) => {
            const content = view.contentDOM.getBoundingClientRect();
            const scroller = view.scrollDOM.getBoundingClientRect();
            const first = view.contentDOM.querySelector('.cm-line');
            const pad = first ? parseFloat(getComputedStyle(first).paddingLeft) || 0 : 6;
            return {
              left: content.left - scroller.left + view.scrollDOM.scrollLeft + pad + view.defaultCharacterWidth * column,
              height: Math.max(view.contentHeight, view.scrollDOM.clientHeight),
            };
          },
          write: (at) => {
            this.line.style.left = `${at.left}px`;
            this.line.style.height = `${at.height}px`;
          },
        });
      }
      destroy() {
        this.line.remove();
      }
    },
  );
}

/* --- bookmarks ----------------------------------------------------------- */

class BookmarkMarker extends GutterMarker {
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-bookmark-mark';
    el.title = 'Bookmark (F3 to remove)';
    el.innerHTML =
      '<svg width="11" height="12" viewBox="0 0 11 12"><path d="M1.5 1h8v10L5.5 8 1.5 11z" fill="currentColor"/></svg>';
    return el;
  }
}
const bookmarkMarker = new BookmarkMarker();
const toggleBookmark = StateEffect.define<number>();
const setBookmarks = StateEffect.define<number[]>();

const bookmarkField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setBookmarks)) {
        next = RangeSet.of(
          effect.value.filter((line) => line >= 1 && line <= tr.state.doc.lines).map((line) => bookmarkMarker.range(tr.state.doc.line(line).from)),
          true,
        );
      }
      if (effect.is(toggleBookmark)) {
        const from = tr.state.doc.lineAt(effect.value).from;
        let had = false;
        next.between(from, from, () => {
          had = true;
        });
        next = had ? next.update({ filter: (at) => at !== from }) : next.update({ add: [bookmarkMarker.range(from)], sort: true });
      }
    }
    return next;
  },
});

const bookmarkKey = (path: string) => `st.bookmarks:${path}`;
function savedBookmarks(path: string): number[] {
  try {
    const value = JSON.parse(localStorage.getItem(bookmarkKey(path)) ?? '[]');
    return Array.isArray(value) ? value.filter((n) => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}
function bookmarkLines(view: EditorView): number[] {
  const lines: number[] = [];
  view.state.field(bookmarkField).between(0, view.state.doc.length, (from) => {
    lines.push(view.state.doc.lineAt(from).number);
  });
  return lines;
}

/* --- git blame ------------------------------------------------------------ */

interface BlameLine {
  sha: string;
  line: number;
  author: string;
  time: number;
  summary: string;
}

class BlameMarker extends GutterMarker {
  constructor(readonly row: BlameLine, readonly oldest: number, readonly newest: number) {
    super();
  }
  eq(other: BlameMarker) {
    return other.row.sha === this.row.sha && other.row.line === this.row.line;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-blame-mark';
    const fresh = /^0+$/.test(this.row.sha);
    const date = fresh ? '' : new Date(this.row.time).toISOString().slice(0, 10);
    el.textContent = fresh ? 'Not committed' : `${date}  ${this.row.author}`;
    // Newer is brighter, as IntelliJ shades its annotations.
    const age = this.newest > this.oldest ? (this.row.time - this.oldest) / (this.newest - this.oldest) : 1;
    el.style.opacity = String(0.45 + 0.55 * (fresh ? 1 : age));
    el.title = fresh ? 'Changed here, not committed yet' : `${this.row.sha.slice(0, 8)} · ${this.row.author} · ${new Date(this.row.time).toLocaleString()}\n${this.row.summary}\n\nClick for the commit's changes`;
    el.dataset.sha = fresh ? '' : this.row.sha;
    return el;
  }
}

/*
 * ⌘-wheel: a trackpad sends dozens of small steps a second. They are added up
 * — half a point per 40px of scroll, the way a wheel's notch is — and the size
 * is shown at once on the editors, then kept in the settings when the gesture
 * rests, rather than the whole app redrawn for every step.
 */
let zoomDelta = 0;
let zoomSize: number | null = null;
let zoomCommit: ReturnType<typeof setTimeout> | null = null;
function zoomBy(deltaY: number) {
  zoomDelta += Math.abs(deltaY) < 8 ? deltaY * 4 : deltaY;
  const steps = Math.trunc(zoomDelta / 40);
  if (!steps) return;
  zoomDelta -= steps * 40;
  const current = zoomSize ?? useStore.getState().settings.editorFontSize;
  const next = Math.round(Math.min(28, Math.max(8, current - steps * 0.5)) * 2) / 2;
  if (next === current) return;
  zoomSize = next;
  document.documentElement.style.setProperty('--editor-size', `${next}px`);
  if (zoomCommit) clearTimeout(zoomCommit);
  zoomCommit = setTimeout(() => {
    const size = zoomSize;
    zoomSize = null;
    zoomDelta = 0;
    if (size != null) useStore.getState().updateSettings({ editorFontSize: size });
  }, 180);
}

function blameGutter(rows: BlameLine[], repo: string): Extension {
  const byLine = new Map(rows.map((row) => [row.line, row]));
  const times = rows.filter((row) => row.time).map((row) => row.time);
  // A loop, not a spread: a file of a hundred thousand lines is more arguments than a call takes.
  let oldest = Infinity;
  let newest = -Infinity;
  for (const time of times) {
    if (time < oldest) oldest = time;
    if (time > newest) newest = time;
  }
  return gutter({
    class: 'cm-blame-gutter',
    lineMarker(view, line) {
      const number = view.state.doc.lineAt(line.from).number;
      const row = byLine.get(number);
      // Only the first line of a run from one commit is labelled: the rest would repeat it.
      const above = byLine.get(number - 1);
      if (!row || (above && above.sha === row.sha)) return null;
      return new BlameMarker(row, oldest, newest);
    },
    domEventHandlers: {
      click(_view, _line, event) {
        const sha = (event.target as HTMLElement).closest<HTMLElement>('.cm-blame-mark')?.dataset.sha;
        if (!sha) return false;
        void window.api.git.call('diff', repo, { sha }).then((answer) => {
          const patch = (answer as { patch?: string }).patch;
          if (answer.ok && patch) openDiff({ title: `Commit ${sha.slice(0, 8)}`, patch, leftLabel: 'Before', rightLabel: 'After' });
        });
        return true;
      },
    },
  });
}

async function annotate(view: EditorView, path: string): Promise<string | null> {
  const dir = path.slice(0, path.lastIndexOf('/'));
  const root = await window.api.git.call('root', dir);
  const repo = (root as { value?: string }).value;
  if (!root.ok || !repo) return 'This file is not in a git repository.';
  const answer = (await window.api.git.call('blame', repo, { file: path })) as { ok: boolean; lines?: BlameLine[]; error?: string };
  if (!answer.ok || !answer.lines) return answer.error ?? 'git could not annotate this file (is it committed?).';
  view.dispatch({ effects: blameCompartment.reconfigure(blameGutter(answer.lines, repo)) });
  blamed.add(view);
  return null;
}
const blamed = new WeakSet<EditorView>();

/* --- the gutter's menu, and the wheel -------------------------------------- */

/** The breakpoint entries a line's gutter menu starts with, as IntelliJ's does. */
function breakpointEntries(path: string, line: number): MenuEntry[] {
  const debug = useDebug.getState();
  const bp = (debug.breakpoints[path] ?? []).find((one) => one.line === line);
  const any = (debug.breakpoints[path] ?? []).length > 0;
  const entries: MenuEntry[] = bp
    ? [
        { label: 'Remove Breakpoint', hint: '', enabled: true, icon: 'trash', run: () => useDebug.getState().remove(path, line) },
        { label: bp.enabled ? 'Disable Breakpoint' : 'Enable Breakpoint', hint: '', enabled: true, run: () => useDebug.getState().setEnabled(path, line, !bp.enabled) },
      ]
    : [{ label: 'Add Breakpoint', hint: '', enabled: true, run: () => useDebug.getState().toggle(path, line) }];
  if (any) entries.push({ label: 'Remove All Breakpoints in This File', hint: '', enabled: true, run: () => useDebug.setState({ breakpoints: { ...useDebug.getState().breakpoints, [path]: [] } }) });
  return [...entries, 'separator'];
}

function gutterMenu(path: string, flash: (view: EditorView, text: string) => void) {
  return EditorView.domEventHandlers({
    contextmenu(event, view) {
      if (!(event.target as HTMLElement).closest('.cm-gutters')) return false;
      event.preventDefault();
      const block = view.lineBlockAtHeight(event.clientY - view.documentTop);
      const line = view.state.doc.lineAt(block.from);
      let marked = false;
      view.state.field(bookmarkField).between(line.from, line.from, () => {
        marked = true;
      });
      const style = useStore.getState().settings.codeStyle;
      const set = (patch: Partial<typeof style>) => useStore.getState().updateSettings({ codeStyle: { ...useStore.getState().settings.codeStyle, ...patch } });
      const current = wrapCompartment.get(view.state);
      const wrapped = Boolean(current) && !(Array.isArray(current) && current.length === 0);
      const entries: MenuEntry[] = [
        ...(debuggable(path) ? breakpointEntries(path, line.number) : []),
        blamed.has(view)
          ? {
              label: 'Close Annotations',
              hint: '',
              enabled: true,
              icon: 'git',
              run: () => {
                view.dispatch({ effects: blameCompartment.reconfigure([]) });
                blamed.delete(view);
              },
            }
          : { label: 'Annotate with Git Blame', hint: '', enabled: true, icon: 'git', run: async () => {
              const problem = await annotate(view, path);
              if (problem) flash(view, problem);
            } },
        'separator',
        {
          label: marked ? 'Remove Bookmark' : 'Add Bookmark',
          hint: 'F3',
          enabled: true,
          icon: 'bookmark',
          run: () => {
            view.dispatch({ effects: toggleBookmark.of(line.from) });
            localStorage.setItem(bookmarkKey(path), JSON.stringify(bookmarkLines(view)));
          },
        },
        'separator',
        {
          label: 'Soft-Wrap',
          hint: '',
          enabled: true,
          checked: wrapped,
          run: () => view.dispatch({ effects: wrapCompartment.reconfigure(wrapped ? [] : EditorView.lineWrapping) }),
        },
        'separator',
        {
          label: 'Appearance',
          hint: '',
          enabled: true,
          submenu: [
            { label: 'Show Line Numbers', hint: '', enabled: true, checked: style.lineNumbers, run: () => set({ lineNumbers: !style.lineNumbers }) },
            { label: 'Show Right Margin', hint: '', enabled: true, checked: style.showRightMargin, run: () => set({ showRightMargin: !style.showRightMargin }) },
            { label: 'Show Indent Guides', hint: '', enabled: true, checked: style.indentGuides, run: () => set({ indentGuides: !style.indentGuides }) },
            { label: 'Show Folding Arrows', hint: '', enabled: true, checked: style.folding, run: () => set({ folding: !style.folding }) },
            { label: 'Soft-Wrap Every Editor', hint: '', enabled: true, checked: style.softWrap, run: () => set({ softWrap: !style.softWrap }) },
          ],
        },
        {
          label: 'Configure Editor…',
          hint: '',
          enabled: true,
          run: () => void import('../../components/AppearancePanel').then((m) => m.openSettingsOn('code')),
        },
      ];
      showMenu(view, event.clientX, event.clientY, entries);
      return true;
    },
    wheel(event) {
      if (!(event.metaKey || event.ctrlKey)) return false;
      event.preventDefault();
      zoomBy(event.deltaY);
      return true;
    },
  });
}


/* --- breakpoints and the line the program stopped at ------------------------------ */

class BreakpointMarker extends GutterMarker {
  constructor(readonly enabled: boolean) {
    super();
  }
  eq(other: BreakpointMarker) {
    return other.enabled === this.enabled;
  }
  toDOM() {
    const el = document.createElement('span');
    el.className = `cm-bp${this.enabled ? '' : ' is-off'}`;
    el.title = this.enabled ? 'Line breakpoint\nClick to remove · right-click to edit' : 'Disabled breakpoint\nRight-click to enable';
    return el;
  }
}
class ExecMarker extends GutterMarker {
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-exec-arrow';
    el.title = 'The program is stopped here';
    el.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 3.5h5V1l5 5-5 5V8.5H1z" fill="currentColor"/></svg>';
    return el;
  }
}
const bpOn = new BreakpointMarker(true);
const bpOff = new BreakpointMarker(false);
const execMarker = new ExecMarker();

const setBreakpointLines = StateEffect.define<Array<{ line: number; enabled: boolean }>>();
const setExecLine = StateEffect.define<number | null>();

const breakpointField = StateField.define<{ markers: RangeSet<GutterMarker>; lines: DecorationSet; exec: number | null }>({
  create: () => ({ markers: RangeSet.empty, lines: Decoration.none, exec: null }),
  update(value, tr) {
    let { markers, lines, exec } = value;
    markers = markers.map(tr.changes);
    lines = lines.map(tr.changes);
    if (exec != null && tr.docChanged) exec = null;
    for (const effect of tr.effects) {
      if (effect.is(setBreakpointLines)) {
        const doc = tr.state.doc;
        const list = effect.value.filter((bp) => bp.line >= 1 && bp.line <= doc.lines).sort((a, b) => a.line - b.line);
        markers = RangeSet.of(list.map((bp) => (bp.enabled ? bpOn : bpOff).range(doc.line(bp.line).from)));
        const builder = new RangeSetBuilder<Decoration>();
        for (const bp of list) if (bp.enabled) builder.add(doc.line(bp.line).from, doc.line(bp.line).from, Decoration.line({ class: 'cm-bp-line' }));
        lines = builder.finish();
      }
      if (effect.is(setExecLine)) exec = effect.value;
    }
    return { markers, lines, exec };
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.lines),
    EditorView.decorations.from(field, (value) => {
      if (value.exec == null) return Decoration.none;
      return Decoration.set([Decoration.line({ class: 'cm-exec-line' }).range(value.exec)]);
    }),
  ],
});

function linesIn(view: EditorView): Array<{ line: number; enabled: boolean }> {
  const out: Array<{ line: number; enabled: boolean }> = [];
  view.state.field(breakpointField).markers.between(0, view.state.doc.length, (from, _to, marker) => {
    out.push({ line: view.state.doc.lineAt(from).number, enabled: (marker as BreakpointMarker).enabled });
  });
  return out;
}

function breakpoints(path: string): Extension {
  const toggleAt = (view: EditorView, pos: number) => {
    useDebug.getState().toggle(path, view.state.doc.lineAt(pos).number);
    return true;
  };
  return [
    breakpointField,
    gutter({
      class: 'cm-breakpoint-gutter',
      markers: (view) => {
        const state = view.state.field(breakpointField);
        if (state.exec == null) return state.markers;
        return RangeSet.of([...(() => {
          const list: Array<ReturnType<GutterMarker['range']>> = [];
          state.markers.between(0, view.state.doc.length, (from, _to, marker) => {
            if (from !== state.exec) list.push(marker.range(from));
          });
          return list;
        })(), execMarker.range(state.exec)], true);
      },
      initialSpacer: () => bpOn,
      domEventHandlers: {
        mousedown: (view, line, event) => ((event as MouseEvent).button === 0 ? toggleAt(view, line.from) : false),
      },
    }),
    ViewPlugin.fromClass(
      class {
        stop: () => void;
        pushing = false;
        timer: number | null = null;
        constructor(readonly view: EditorView) {
          const apply = () => {
            const state = useDebug.getState();
            const list = state.breakpoints[path] ?? [];
            const exec = state.paused?.path === path ? state.paused.line : null;
            const now = linesIn(view);
            const effects: StateEffect<unknown>[] = [];
            if (JSON.stringify(now) !== JSON.stringify(list.map((bp) => ({ line: bp.line, enabled: bp.enabled })))) effects.push(setBreakpointLines.of(list));
            const execFrom = exec != null && exec <= view.state.doc.lines ? view.state.doc.line(exec).from : null;
            if (execFrom !== view.state.field(breakpointField).exec) effects.push(setExecLine.of(execFrom));
            if (effects.length) queueMicrotask(() => view.dispatch({ effects }));
          };
          apply();
          // Only this file's breakpoints and the stop matter here, not every line the debugger logs.
          this.stop = useDebug.subscribe((state, prev) => {
            if (state.breakpoints[path] !== prev.breakpoints[path] || state.paused !== prev.paused) apply();
          });
        }
        update(update: ViewUpdate) {
          // An edit moves the breakpoints with their lines; the new lines are kept.
          if (!update.docChanged) return;
          if (this.timer) window.clearTimeout(this.timer);
          this.timer = window.setTimeout(() => {
            const lines = linesIn(this.view);
            const before = useDebug.getState().breakpoints[path] ?? [];
            if (JSON.stringify(lines) !== JSON.stringify(before.map((bp) => ({ line: bp.line, enabled: bp.enabled })))) {
              useDebug.setState({ breakpoints: { ...useDebug.getState().breakpoints, [path]: lines } });
            }
          }, 400);
        }
        destroy() {
          this.stop();
          if (this.timer) window.clearTimeout(this.timer);
        }
      },
    ),
  ];
}

/** A line's number clicked: the whole line selected, or with shift, everything from the selection to it. */
function selectLineAt(view: EditorView, line: { from: number }, event: Event) {
  const mouse = event as MouseEvent;
  if (mouse.button !== 0) return false;
  const doc = view.state.doc;
  const clicked = doc.lineAt(line.from);
  const end = clicked.number < doc.lines ? doc.line(clicked.number + 1).from : clicked.to;
  const anchor = view.state.selection.main.anchor;
  // The caret stays on the line clicked: a selection ending at the next line's start put it (and its highlight) one line down.
  const range = mouse.shiftKey
    ? anchor <= clicked.from
      ? EditorSelection.range(doc.lineAt(anchor).from, clicked.to)
      : EditorSelection.range(doc.lineAt(anchor).number < doc.lines ? doc.line(doc.lineAt(anchor).number + 1).from : doc.length, clicked.from)
    : EditorSelection.range(end, clicked.from);
  view.dispatch({ selection: range, userEvent: 'select.pointer' });
  view.focus();
  mouse.preventDefault();
  return true;
}

/* The line under the mouse in the gutter: its number lights up, and its breakpoint spot shows where one would go. */
const setHover = StateEffect.define<number | null>();
const hoverMarker = new (class extends GutterMarker {
  elementClass = 'cm-gutter-hover';
})();
const hoverField = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setHover)) return effect.value;
    return value == null || !tr.docChanged ? value : tr.changes.mapPos(value);
  },
  provide: (field) => gutterLineClass.from(field, (at) => (at == null ? RangeSet.empty : RangeSet.of([hoverMarker.range(at)]))),
});
const hoverLine: Extension = [
  hoverField,
  EditorView.domEventHandlers({
    mousemove(event, view) {
      const inGutter = (event.target as HTMLElement).closest('.cm-gutters');
      const at = inGutter ? view.lineBlockAtHeight(event.clientY - view.documentTop).from : null;
      if (at !== view.state.field(hoverField)) view.dispatch({ effects: setHover.of(at) });
      return false;
    },
    mouseleave(_event, view) {
      if (view.state.field(hoverField) != null) view.dispatch({ effects: setHover.of(null) });
      return false;
    },
  }),
];

/** Breakpoints go on lines of a language that can name their class for the debugger. */
function debuggable(path: string) {
  return hasCapability(languageFor(path), 'classAt');
}

/** Everything above, for an editor on `path`. */
export function editorChrome(path: string, flash: (view: EditorView, text: string) => void): Extension {
  const style = useStore.getState().settings.codeStyle;
  return [
    // A click on a line's number selects the line, shift-click up to it; breakpoints go in the column beside the numbers.
    numbersCompartment.of(style.lineNumbers === false ? [] : lineNumbers({ domEventHandlers: { mousedown: selectLineAt } })),
    hoverLine,
    ...(debuggable(path) ? [breakpoints(path)] : []),
    wrapCompartment.of(style.softWrap ? EditorView.lineWrapping : []),
    blameCompartment.of([]),
    style.showRightMargin === false ? [] : rightMargin(style.rightMargin || 120),
    bookmarkField,
    gutter({ class: 'cm-bookmark-gutter', markers: (view) => view.state.field(bookmarkField) }),
    gutterMenu(path, flash),
    ViewPlugin.fromClass(
      class {
        constructor(view: EditorView) {
          const lines = savedBookmarks(path);
          if (lines.length) queueMicrotask(() => view.dispatch({ effects: setBookmarks.of(lines) }));
        }
      },
    ),
    EditorView.domEventHandlers({
      keydown(event, view) {
        if (event.key !== 'F3' || event.metaKey || event.ctrlKey || event.altKey) return false;
        event.preventDefault();
        view.dispatch({ effects: toggleBookmark.of(view.state.selection.main.head) });
        localStorage.setItem(bookmarkKey(path), JSON.stringify(bookmarkLines(view)));
        return true;
      },
    }),
  ];
}
