import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { EditorState, RangeSetBuilder, StateEffect, StateField, Transaction, Annotation, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from '@codemirror/view';
import { syntaxHighlighting } from '@codemirror/language';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { editorTheme, languageExtensions, previewHighlight } from './Editor';
import { tokenHighlight } from '../lib/languages/lexical';
import { chunksOf, kindOf, mapLine, revertChange, wordChanges, type Chunk, type Highlight, type Ignore, type Viewer } from '../lib/lineDiff';
import { minimalChange } from '../lib/languages/editorSupport';
import { revealLine } from '../lib/editorReveal';
import { asFilePanel, useStore } from '../state/store';
import { DIFF_TAB } from '../state/types';

/*
 * IntelliJ's diff, as a tab of the editor: the file as HEAD has it on the left,
 * read-only, and as it is now on the right, editable — the same buffer the
 * file's own tab edits. Between them, both sides' line numbers, a band joining
 * each change to where it lands on the other side, and » to take a change
 * back. Above, IntelliJ's toolbar: previous and next difference, jump to the
 * source, previous and next changed file, the viewer, what to ignore, how to
 * highlight, collapsing what did not change, and scrolling both together.
 */

/* --- decorations ------------------------------------------------------------ */

interface Look {
  chunks: Chunk[];
  side: 'left' | 'right';
  other: string[];
  highlight: Highlight;
  collapse: boolean;
  unified: boolean;
}

const setLook = StateEffect.define<Look>();
const fromOutside = Annotation.define<boolean>();

class FoldWidget extends WidgetType {
  constructor(readonly count: number, readonly at: number) {
    super();
  }
  eq(other: FoldWidget) {
    return other.count === this.count && other.at === this.at;
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = 'dt-fold';
    el.dataset.foldAt = String(this.at);
    el.textContent = `${this.count} unchanged lines`;
    return el;
  }
  get estimatedHeight() {
    return 22;
  }
  ignoreEvent() {
    return false;
  }
}

/** The lines HEAD had there, shown inside the unified view above what replaced them. */
class GoneWidget extends WidgetType {
  constructor(readonly lines: string[]) {
    super();
  }
  eq(other: GoneWidget) {
    return other.lines.join('\n') === this.lines.join('\n');
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = 'dt-gone';
    for (const line of this.lines) {
      const row = document.createElement('div');
      row.className = 'dt-gone-line';
      row.textContent = line || ' ';
      el.appendChild(row);
    }
    return el;
  }
}

/** Unchanged stretches longer than this many lines either side of a change fold away. */
const CONTEXT = 4;

function unchangedRuns(chunks: Chunk[], lines: number, side: 'left' | 'right'): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let at = 0;
  for (const chunk of chunks) {
    const from = side === 'left' ? chunk.aFrom : chunk.bFrom;
    const to = side === 'left' ? chunk.aTo : chunk.bTo;
    if (from - at > 0) runs.push([at, from]);
    at = to;
  }
  if (lines - at > 0) runs.push([at, lines]);
  return runs;
}

function buildDecorations(state: EditorState, look: Look | null): DecorationSet {
  if (!look) return Decoration.none;
  const doc = state.doc;
  const marks: Array<{ from: number; to: number; deco: Decoration }> = [];
  const lineAt = (index: number) => doc.line(Math.min(doc.lines, Math.max(1, index + 1)));
  for (const chunk of look.chunks) {
    const kind = kindOf(chunk);
    const from = look.side === 'left' ? chunk.aFrom : chunk.bFrom;
    const to = look.side === 'left' ? chunk.aTo : chunk.bTo;
    const tone = kind === 'change' ? 'change' : look.side === 'left' ? 'del' : 'add';
    if (from === to) {
      // Nothing on this side: a thin line where the other side's lines would be.
      if (from < doc.lines) marks.push({ from: lineAt(from).from, to: lineAt(from).from, deco: Decoration.line({ class: `dt-gap-above is-${kind}` }) });
      else marks.push({ from: lineAt(doc.lines - 1).from, to: lineAt(doc.lines - 1).from, deco: Decoration.line({ class: `dt-gap-below is-${kind}` }) });
    } else if (look.highlight !== 'none') {
      for (let index = from; index < to && index < doc.lines; index += 1) {
        const line = lineAt(index);
        marks.push({ from: line.from, to: line.from, deco: Decoration.line({ class: `dt-line is-${tone}` }) });
      }
    } else {
      for (let index = from; index < to && index < doc.lines; index += 1) {
        const line = lineAt(index);
        marks.push({ from: line.from, to: line.from, deco: Decoration.line({ class: `dt-line-quiet is-${tone}` }) });
      }
    }
    // The words that changed, inside each pair of changed lines.
    if (kind === 'change' && look.highlight === 'words') {
      const pairs = Math.min(chunk.aTo - chunk.aFrom, chunk.bTo - chunk.bFrom);
      for (let i = 0; i < pairs; i += 1) {
        const mine = from + i;
        if (mine >= doc.lines) break;
        const line = lineAt(mine);
        const theirs = look.other[(look.side === 'left' ? chunk.bFrom : chunk.aFrom) + i] ?? '';
        const changes = look.side === 'left' ? wordChanges(line.text, theirs).del : wordChanges(theirs, line.text).add;
        // A line rewritten from end to end says nothing more with every word lit.
        const lit = changes.reduce((sum, [a, b]) => sum + (b - a), 0);
        if (lit > line.text.trim().length * 0.8) continue;
        for (const [a, b] of changes) {
          if (b > a && line.text.slice(a, b).trim()) marks.push({ from: line.from + a, to: line.from + b, deco: Decoration.mark({ class: `dt-word is-${look.side === 'left' ? 'del' : 'add'}` }) });
        }
      }
    }
    // Unified: what HEAD had, shown above what replaced it.
    if (look.unified && look.side === 'right' && chunk.aTo > chunk.aFrom) {
      const gone = look.other.slice(chunk.aFrom, chunk.aTo);
      const at = chunk.bFrom < doc.lines ? lineAt(chunk.bFrom).from : doc.length;
      marks.push({ from: at, to: at, deco: Decoration.widget({ widget: new GoneWidget(gone), block: true, side: chunk.bFrom < doc.lines ? -1 : 1 }) });
    }
  }
  if (look.collapse) {
    for (const [from, to] of unchangedRuns(look.chunks, doc.lines, look.side)) {
      const start = from === 0 ? 0 : from + CONTEXT;
      const end = to === doc.lines ? to : to - CONTEXT;
      if (end - start < 3) continue;
      const a = lineAt(start).from;
      const b = lineAt(end - 1).to;
      marks.push({ from: a, to: b, deco: Decoration.replace({ widget: new FoldWidget(end - start, start), block: true }) });
    }
  }
  marks.sort((x, y) => x.from - y.from || x.to - y.to);
  const builder = new RangeSetBuilder<Decoration>();
  // Line decorations first at a position, then marks, as RangeSetBuilder wants them in order.
  for (const mark of marks) builder.add(mark.from, mark.to, mark.deco);
  return builder.finish();
}

const lookField = StateField.define<{ look: Look | null; decorations: DecorationSet }>({
  create: () => ({ look: null, decorations: Decoration.none }),
  update(value, tr) {
    let look = value.look;
    for (const effect of tr.effects) if (effect.is(setLook)) look = effect.value;
    if (look === value.look && !tr.docChanged) return value;
    if (look === value.look && tr.docChanged) return { look, decorations: value.decorations.map(tr.changes) };
    return { look, decorations: buildDecorations(tr.state, look) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

/** A file name that speaks the same language but is not the file, so the left side never stands in for it. */
function headPathOf(path: string) {
  return path.replace(/(\.[^./]+)$/, '.HEAD$1');
}

/* --- the tab ------------------------------------------------------------------ */

export function DiffTab({ panelId, path }: { panelId: string; path: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const buffer = useStore((s) => s.buffers[path]);
  const [head, setHead] = useState<{ text: string; sha: string | null; missing: boolean; repo: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [viewer, setViewer] = useState<Viewer>('side');
  const [ignore, setIgnore] = useState<Ignore>('none');
  const [highlight, setHighlight] = useState<Highlight>('words');
  const [collapse, setCollapse] = useState(false);
  const [sync, setSync] = useState(true);
  const [current, setCurrent] = useState(-1);
  const [changed, setChanged] = useState<string[]>([]);
  const [geometry, setGeometry] = useState(0);
  const leftHost = useRef<HTMLDivElement>(null);
  const rightHost = useRef<HTMLDivElement>(null);
  const middle = useRef<HTMLDivElement>(null);
  const leftView = useRef<EditorView | null>(null);
  const rightView = useRef<EditorView | null>(null);
  const pushed = useRef<string | null>(null);
  const syncing = useRef(false);
  const name = path.split('/').pop() ?? path;
  const loading = !buffer || buffer.loading;
  const right = buffer?.text ?? '';
  const left = head?.text ?? '';

  // HEAD's copy, and the repository's other changed files for ← and →.
  useEffect(() => {
    let alive = true;
    setHead(null);
    setProblem(null);
    void (async () => {
      const found = (await window.api.git.call('root', path.slice(0, path.lastIndexOf('/')) || '/')) as { ok: boolean; value?: unknown };
      const repo = found.ok && typeof found.value === 'string' ? found.value : null;
      if (!repo) {
        if (alive) setProblem('This file is not in a git repository.');
        return;
      }
      const read = (await window.api.git.call('show-file', repo, { file: path })) as { ok: boolean; text?: string; sha?: string | null; missing?: boolean; error?: string };
      if (!alive) return;
      if (!read.ok) setProblem(read.error ?? 'git could not read the file as HEAD has it.');
      else setHead({ text: read.text ?? '', sha: read.sha ?? null, missing: Boolean(read.missing), repo });
      void useStore.getState().refreshRepo(repo, 'status');
    })();
    return () => {
      alive = false;
    };
  }, [path]);

  const repoFiles = useStore((s) => (head ? s.repos[head.repo]?.files : undefined));
  useEffect(() => {
    if (!head || !repoFiles) return;
    setChanged(repoFiles.map((file: { path: string }) => `${head.repo}/${file.path}`));
  }, [head, repoFiles]);

  const chunks = useMemo(() => (head && !loading ? chunksOf(left, right, ignore) : []), [head, loading, left, right, ignore]);

  const look = useCallback(
    (side: 'left' | 'right'): Look => ({
      chunks,
      side,
      other: (side === 'left' ? right : left).split('\n'),
      highlight,
      collapse,
      unified: viewer === 'unified',
    }),
    [chunks, left, right, highlight, collapse, viewer],
  );

  // The two editors: built once per file and viewer; text and look are pushed into them.
  useEffect(() => {
    if (!head || loading) return;
    const common = (forPath: string, editable: boolean): Extension[] => [
      syntaxHighlighting(tokenHighlight),
      syntaxHighlighting(previewHighlight),
      editorTheme,
      ...languageExtensions(forPath, editable ? root : null),
      lookField,
      EditorState.readOnly.of(!editable),
      EditorView.editable.of(editable),
      EditorView.domEventHandlers({
        mousedown(event, view) {
          const fold = (event.target as HTMLElement).closest<HTMLElement>('.dt-fold');
          if (!fold) return false;
          setCollapse(false);
          void view;
          return true;
        },
      }),
    ];
    const rightEditor = new EditorView({
      parent: rightHost.current!,
      state: EditorState.create({
        doc: right,
        extensions: [
          ...common(path, true),
          history(),
          keymap.of([
            { key: 'Mod-s', preventDefault: true, run: () => (void useStore.getState().saveBuffer(path), true) },
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.some((tr) => tr.annotation(fromOutside))) {
              const typed = update.state.doc.toString();
              pushed.current = typed;
              useStore.getState().editBuffer(path, typed);
            }
            if (update.geometryChanged || update.viewportChanged) setGeometry((n) => n + 1);
          }),
        ],
      }),
    });
    rightView.current = rightEditor;
    let leftEditor: EditorView | null = null;
    if (viewer === 'side') {
      leftEditor = new EditorView({
        parent: leftHost.current!,
        state: EditorState.create({
          doc: left,
          extensions: [
            ...common(headPathOf(path), false),
            EditorView.updateListener.of((update) => {
              if (update.geometryChanged || update.viewportChanged) setGeometry((n) => n + 1);
            }),
          ],
        }),
      });
    }
    leftView.current = leftEditor;
    // The middle column reads the editors' measured lines: drawn again once they have measured, and when they resize.
    const kick = () => setGeometry((n) => n + 1);
    const measured = () => {
      rightEditor.requestMeasure({ read: () => null, write: kick });
      leftEditor?.requestMeasure({ read: () => null, write: kick });
    };
    measured();
    const frame = requestAnimationFrame(() => requestAnimationFrame(measured));
    const resized = new ResizeObserver(kick);
    resized.observe(rightEditor.scrollDOM);
    if (leftEditor) resized.observe(leftEditor.scrollDOM);
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      rightEditor.destroy();
      leftEditor?.destroy();
      rightView.current = null;
      leftView.current = null;
    };
    // Rebuilt on another file, another HEAD or another viewer — never on typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, head, loading, viewer, root]);

  // Text that changed elsewhere — the file's own tab, a session — comes in without losing the caret.
  useEffect(() => {
    const view = rightView.current;
    if (!view) return;
    if (right === pushed.current) return;
    const now = view.state.doc.toString();
    if (now === right) return;
    const change = minimalChange(now, right);
    view.dispatch({ changes: change, annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)] });
  }, [right]);

  // The look: chunks, highlighting, folding — into both editors.
  useEffect(() => {
    rightView.current?.dispatch({ effects: setLook.of(look('right')) });
    leftView.current?.dispatch({ effects: setLook.of(look('left')) });
    setGeometry((n) => n + 1);
  }, [look]);

  // Scrolling together: the other side follows to the line that faces the one at the top.
  useEffect(() => {
    const a = leftView.current;
    const b = rightView.current;
    if (!a || !b) return;
    const follow = (from: EditorView, to: EditorView, fromSide: 'left' | 'right') => () => {
      setGeometry((n) => n + 1);
      if (!sync || syncing.current) return;
      syncing.current = true;
      const top = from.scrollDOM.scrollTop;
      const block = from.lineBlockAtHeight(top);
      const line = from.state.doc.lineAt(block.from).number - 1;
      const within = top - block.top;
      const mapped = mapLine(chunks, line, fromSide);
      const target = to.state.doc.line(Math.min(to.state.doc.lines, mapped + 1));
      to.scrollDOM.scrollTop = to.lineBlockAt(target.from).top + within;
      requestAnimationFrame(() => {
        syncing.current = false;
      });
    };
    const onLeft = follow(a, b, 'left');
    const onRight = follow(b, a, 'right');
    a.scrollDOM.addEventListener('scroll', onLeft);
    b.scrollDOM.addEventListener('scroll', onRight);
    return () => {
      a.scrollDOM.removeEventListener('scroll', onLeft);
      b.scrollDOM.removeEventListener('scroll', onRight);
    };
  }, [chunks, sync, head, viewer, loading]);

  // The unified view scrolls on its own; the middle column still follows it.
  useEffect(() => {
    const b = rightView.current;
    if (!b || viewer !== 'unified') return;
    const onScroll = () => setGeometry((n) => n + 1);
    b.scrollDOM.addEventListener('scroll', onScroll);
    return () => b.scrollDOM.removeEventListener('scroll', onScroll);
  }, [viewer, head, loading]);

  /** To a difference: both sides brought to it, the right's caret at its first line. */
  const goTo = useCallback(
    (index: number) => {
      const chunk = chunks[index];
      const b = rightView.current;
      if (!chunk || !b) return;
      setCurrent(index);
      const line = b.state.doc.line(Math.min(b.state.doc.lines, chunk.bFrom + 1));
      b.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
      b.focus();
    },
    [chunks],
  );

  /** » : the change taken back — the right side gets the left's lines there. */
  const takeBack = useCallback(
    (chunk: Chunk) => {
      const b = rightView.current;
      if (!b) return;
      b.dispatch({ changes: revertChange(b.state.doc.toString(), left, chunk), userEvent: 'input.revert' });
    },
    [left],
  );

  const jumpToSource = useCallback(() => {
    const b = rightView.current;
    const line = b ? b.state.doc.lineAt(b.state.selection.main.head).number : 1;
    revealLine(path, line);
    void useStore.getState().openFile(panelId, path);
  }, [panelId, path]);

  /** ← and →: the previous or next changed file, in this same tab. */
  const otherFile = useCallback(
    (step: number) => {
      const at = changed.indexOf(path);
      const next = changed[at + step];
      if (at < 0 || !next) return;
      const store = useStore.getState();
      const panel = asFilePanel(store.panels[panelId]);
      if (!panel) return;
      const entry = `${DIFF_TAB}${next}`;
      const open = panel.open.includes(entry) ? panel.open.filter((one) => one !== `${DIFF_TAB}${path}`) : panel.open.map((one) => (one === `${DIFF_TAB}${path}` ? entry : one));
      store.patchPanel(panelId, { open, active: entry });
      void store.ensureBuffer(next);
    },
    [changed, panelId, path],
  );

  // IntelliJ's keys: F7 and ⇧F7 through the differences, ⌘↓ to the source.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const host = rightHost.current?.closest('.dt');
      if (!host || !host.contains(document.activeElement)) return;
      if (event.key === 'F7') {
        event.preventDefault();
        goTo(event.shiftKey ? Math.max(0, current - 1) : Math.min(chunks.length - 1, current + 1));
      } else if (event.metaKey && event.key === 'ArrowDown') {
        event.preventDefault();
        jumpToSource();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goTo, current, chunks.length, jumpToSource]);

  const at = changed.indexOf(path);
  const count = chunks.length;

  return (
    <div className={`dt${viewer === 'unified' ? ' is-unified' : ''}`}>
      <div className="dt-bar">
        <ToolButton tip="Previous Difference ⇧F7" disabled={!count || current <= 0} onClick={() => goTo(Math.max(0, current - 1))}>
          <path d="M8 13V3M4 7l4-4 4 4" />
        </ToolButton>
        <ToolButton tip="Next Difference F7" disabled={!count || current >= count - 1} onClick={() => goTo(Math.min(count - 1, current + 1))}>
          <path d="M8 3v10M4 9l4 4 4-4" />
        </ToolButton>
        <ToolButton tip="Jump to Source ⌘↓" onClick={jumpToSource}>
          <path d="M10.5 3.2l2.3 2.3L6 12.3l-2.9.6.6-2.9z" />
        </ToolButton>
        <span className="dt-sep" />
        <ToolButton tip="Compare Previous File" disabled={at <= 0} onClick={() => otherFile(-1)}>
          <path d="M13 8H3M7 4 3 8l4 4" />
        </ToolButton>
        <ToolButton tip="Compare Next File" disabled={at < 0 || at >= changed.length - 1} onClick={() => otherFile(1)}>
          <path d="M3 8h10M9 4l4 4-4 4" />
        </ToolButton>
        <Choice<Viewer> value={viewer} onChange={setViewer} options={[['side', 'Side-by-side viewer'], ['unified', 'Unified viewer']]} />
        <span className="dt-sep" />
        <Choice<Ignore> value={ignore} onChange={setIgnore} options={[['none', 'Do not ignore'], ['trim', 'Trim whitespaces'], ['whitespace', 'Ignore whitespaces'], ['blank', 'Ignore whitespaces and empty lines']]} />
        <Choice<Highlight> value={highlight} onChange={setHighlight} options={[['words', 'Highlight words'], ['lines', 'Highlight lines'], ['none', 'Do not highlight']]} />
        <ToolButton tip={collapse ? 'Expand Unchanged Fragments' : 'Collapse Unchanged Fragments'} on={collapse} onClick={() => setCollapse(!collapse)}>
          <path d="M4 3l4 4 4-4M4 13l4-4 4 4" />
        </ToolButton>
        {viewer === 'side' && (
          <ToolButton tip="Synchronize Scrolling" on={sync} onClick={() => setSync(!sync)}>
            <path d="M5 2.5v11M2.5 5 5 2.5 7.5 5M11 13.5v-11M8.5 11l2.5 2.5 2.5-2.5" />
          </ToolButton>
        )}
        <span className="dt-spacer" />
        <span className="dt-count">{loading || !head ? '' : count === 0 ? 'No differences' : `${count} difference${count === 1 ? '' : 's'}`}</span>
      </div>
      {viewer === 'side' && (
        <div className="dt-titles">
          <span className="dt-title is-left">
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></svg>
            <b>{head?.missing ? 'New file' : head?.sha ?? 'HEAD'}</b>
            <span>{name}</span>
          </span>
          <span className="dt-title is-right">Current version</span>
        </div>
      )}
      {problem ? (
        <div className="files-empty"><p>{problem}</p></div>
      ) : !head || loading ? (
        <div className="files-empty"><p>Reading the changes…</p></div>
      ) : (
        <div className="dt-body">
          {viewer === 'side' && <div className="dt-side is-left" ref={leftHost} />}
          {viewer === 'side' ? (
            <Middle refEl={middle} views={() => [leftView.current, rightView.current]} chunks={chunks} tick={geometry} onTakeBack={takeBack} current={current} />
          ) : (
            <Numbers views={() => [null, rightView.current]} chunks={chunks} tick={geometry} />
          )}
          <div className="dt-side is-right" ref={rightHost} />
        </div>
      )}
    </div>
  );
}

/** Where line `index` (0-based) of a view starts and ends, in the view's own visible coordinates. */
function span(view: EditorView, from: number, to: number) {
  const doc = view.state.doc;
  const scroll = view.scrollDOM.scrollTop;
  const pad = view.documentPadding.top;
  if (from >= to) {
    const at = from < doc.lines ? view.lineBlockAt(doc.line(from + 1).from).top : view.lineBlockAt(doc.line(doc.lines).from).bottom;
    return { top: at + pad - scroll, bottom: at + pad - scroll };
  }
  const first = view.lineBlockAt(doc.line(Math.min(doc.lines, from + 1)).from);
  const last = view.lineBlockAt(doc.line(Math.min(doc.lines, to)).from);
  return { top: first.top + pad - scroll, bottom: last.bottom + pad - scroll };
}

/** The visible lines of a view: their numbers and where they are. */
function visibleLines(view: EditorView) {
  const scroll = view.scrollDOM.scrollTop;
  const pad = view.documentPadding.top;
  const out: Array<{ n: number; top: number; height: number }> = [];
  for (const block of view.viewportLineBlocks) {
    if (block.type !== 0) continue; // a folded stretch: no number
    const top = block.top + pad - scroll;
    if (top + block.height < -40 || top > view.scrollDOM.clientHeight + 40) continue;
    out.push({ n: view.state.doc.lineAt(block.from).number, top, height: block.height });
  }
  return out;
}

const changedOn = (chunks: Chunk[], side: 'left' | 'right') => {
  const set = new Set<number>();
  for (const chunk of chunks) for (let i = side === 'left' ? chunk.aFrom : chunk.bFrom; i < (side === 'left' ? chunk.aTo : chunk.bTo); i += 1) set.add(i + 1);
  return set;
};

/**
 * The column between the two sides: the left's line numbers and the right's,
 * and for each change a band from where it is on the left to where it is on
 * the right, with » on the left to take it back.
 */
type Views = () => [EditorView | null, EditorView | null];

function Middle({ refEl, views, chunks, tick, onTakeBack, current }: { refEl: React.RefObject<HTMLDivElement | null>; views: Views; chunks: Chunk[]; tick: number; onTakeBack(chunk: Chunk): void; current: number }) {
  // The editors as they are now: a view kept from an earlier render may have been rebuilt since.
  const [left, right] = views();
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const el = refEl.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.observe(el);
    setHeight(el.clientHeight);
    return () => observer.disconnect();
  }, [refEl]);
  void tick;
  if (!left || !right) return <div className="dt-middle" ref={refEl} />;
  const leftOn = changedOn(chunks, 'left');
  const rightOn = changedOn(chunks, 'right');
  const W = 112;
  const bandFrom = 46;
  const bandTo = 66;
  return (
    <div className="dt-middle" ref={refEl}>
      <svg className="dt-bands" width={W} height={height} viewBox={`0 0 ${W} ${height}`}>
        {chunks.map((chunk, i) => {
          const a = span(left, chunk.aFrom, chunk.aTo);
          const b = span(right, chunk.bFrom, chunk.bTo);
          if ((a.bottom < 0 && b.bottom < 0) || (a.top > height && b.top > height)) return null;
          const kind = kindOf(chunk);
          const c = (bandFrom + bandTo) / 2;
          const d = `M0 ${a.top} L${bandFrom} ${a.top} C${c} ${a.top} ${c} ${b.top} ${bandTo} ${b.top} L${W} ${b.top} L${W} ${b.bottom} L${bandTo} ${b.bottom} C${c} ${b.bottom} ${c} ${a.bottom} ${bandFrom} ${a.bottom} L0 ${a.bottom} Z`;
          return <path key={i} d={d} className={`dt-band is-${kind}${i === current ? ' is-current' : ''}`} />;
        })}
      </svg>
      {visibleLines(left).map((line) => (
        <span key={`a${line.n}`} className={`dt-n is-left${leftOn.has(line.n) ? ' is-on' : ''}`} style={{ top: line.top, height: line.height, lineHeight: `${line.height}px` }}>
          {line.n}
        </span>
      ))}
      {visibleLines(right).map((line) => (
        <span key={`b${line.n}`} className={`dt-n is-right${rightOn.has(line.n) ? ' is-on' : ''}`} style={{ top: line.top, height: line.height, lineHeight: `${line.height}px` }}>
          {line.n}
        </span>
      ))}
      {chunks.map((chunk, i) => {
        const a = span(left, chunk.aFrom, chunk.aTo);
        if (a.top < -20 || a.top > height) return null;
        return (
          <button key={`t${i}`} className="dt-take" style={{ top: a.top }} data-tip="Revert: take the change back" aria-label="Revert this change" onClick={() => onTakeBack(chunk)}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M3 4l4 4-4 4M9 4l4 4-4 4" /></svg>
          </button>
        );
      })}
    </div>
  );
}

/** The unified view's gutter: the current version's line numbers, a change marked. */
function Numbers({ views, chunks, tick }: { views: Views; chunks: Chunk[]; tick: number }) {
  void tick;
  const view = views()[1];
  if (!view) return <div className="dt-numbers" />;
  const on = changedOn(chunks, 'right');
  return (
    <div className="dt-numbers">
      {visibleLines(view).map((line) => (
        <span key={line.n} className={`dt-n${on.has(line.n) ? ' is-on' : ''}`} style={{ top: line.top, height: line.height, lineHeight: `${line.height}px` }}>
          {line.n}
        </span>
      ))}
    </div>
  );
}

function ToolButton({ tip, onClick, disabled, on, children }: { tip: string; onClick(): void; disabled?: boolean; on?: boolean; children: React.ReactNode }) {
  return (
    <button className={`dt-tool${on ? ' is-on' : ''}`} data-tip={tip} aria-label={tip} disabled={disabled} onClick={onClick}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </svg>
    </button>
  );
}

function Choice<T extends string>({ value, options, onChange }: { value: T; options: Array<[T, string]>; onChange(value: T): void }) {
  return (
    <span className="dt-choice">
      <select value={value} onChange={(event) => onChange(event.target.value as T)}>
        {options.map(([key, label]) => (
          <option key={key} value={key}>
            {label}
          </option>
        ))}
      </select>
      <svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><path d="M2.5 4.5h7L6 8.5z" /></svg>
    </span>
  );
}
