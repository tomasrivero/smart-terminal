import { Compartment, RangeSet, StateEffect, StateField, type Extension } from '@codemirror/state';
import { EditorView, GutterMarker, ViewPlugin, gutter, lineNumbers, type ViewUpdate } from '@codemirror/view';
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

function blameGutter(rows: BlameLine[], repo: string): Extension {
  const byLine = new Map(rows.map((row) => [row.line, row]));
  const times = rows.filter((row) => row.time).map((row) => row.time);
  const oldest = Math.min(...times);
  const newest = Math.max(...times);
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
      const store = useStore.getState();
      const size = store.settings.editorFontSize;
      // A trackpad sends many small steps, a wheel a few large ones: both move half a point at a time.
      const next = Math.round(Math.min(28, Math.max(8, size + (event.deltaY < 0 ? 0.5 : -0.5))) * 2) / 2;
      if (next !== size) store.updateSettings({ editorFontSize: next });
      return true;
    },
  });
}

/** Everything above, for an editor on `path`. */
export function editorChrome(path: string, flash: (view: EditorView, text: string) => void): Extension {
  const style = useStore.getState().settings.codeStyle;
  return [
    numbersCompartment.of(style.lineNumbers === false ? [] : lineNumbers()),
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
