import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { EditorState, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, lineNumbers, type DecorationSet } from '@codemirror/view';
import { syntaxHighlighting } from '@codemirror/language';
import { asFilePanel, useStore } from '../state/store';
import { frontFilesPanel } from '../lib/fileActions';
import { useUsages, findUsages, type UsageHit, type UsageSearch } from '../lib/usages';
import { revealLine } from '../lib/editorReveal';
import { editorTheme } from './Editor';
import { lexicalLanguage, tokenHighlight } from '../lib/languages/lexical';
import { languageFor } from '../lib/languages/host';

/*
 * The Find window: the searches as tabs, the usages as a tree grouped the way
 * IntelliJ groups them — kind of usage, module, package, class, method, line —
 * and the file of the one picked, previewed beside it with every usage marked.
 */

interface Grouping {
  kind: boolean;
  module: boolean;
  pkg: boolean;
  structure: boolean;
}

interface TreeNode {
  key: string;
  label: ReactNode;
  detail?: string;
  icon: 'kind' | 'module' | 'package' | 'class' | 'interface' | 'enum' | 'record' | 'method' | 'field' | 'line' | 'root' | 'file';
  count: number;
  children: TreeNode[];
  hit?: UsageHit;
}

/** IntelliJ's order: declarations and types first, then what code does with them. */
const KIND_ORDER = [
  'Usage in import',
  'Usage in extends/implements clause',
  'Field declaration',
  'Method return type',
  'Method parameter declaration',
  'Local variable declaration',
  'New instance creation',
  'Static member access',
  'Method call',
  'Method reference',
  'Type parameter',
  'Type cast',
  'instanceof check',
  'Class literal',
  'Annotation',
  'Catch clause parameter',
  'Usage in throws list',
  'Usage',
];

function group(hits: UsageHit[], grouping: Grouping): TreeNode[] {
  const levels: Array<(hit: UsageHit) => { key: string; label: string; icon: TreeNode['icon']; detail?: string } | null> = [];
  if (grouping.kind) levels.push((hit) => ({ key: `k:${hit.kind}`, label: hit.kind, icon: 'kind' }));
  if (grouping.module) levels.push((hit) => (hit.module ? { key: `m:${hit.module}`, label: hit.module, icon: 'module' } : null));
  if (grouping.pkg) levels.push((hit) => (hit.packageName ? { key: `p:${hit.packageName}`, label: hit.packageName, icon: 'package' } : null));
  if (grouping.structure) {
    levels.push((hit) => {
      const kind = (hit.typeKind ?? 'class') as TreeNode['icon'];
      return hit.type ? { key: `t:${hit.path}:${hit.type}`, label: hit.type.split('.').pop() ?? hit.type, icon: ['class', 'interface', 'enum', 'record'].includes(kind) ? kind : 'class' } : { key: `f:${hit.path}`, label: hit.relative.split('/').pop() ?? hit.relative, icon: 'file' };
    });
    levels.push((hit) => (hit.member ? { key: `x:${hit.path}:${hit.type}:${hit.member}`, label: hit.member, icon: hit.memberKind === 'field' || hit.memberKind === 'property' ? 'field' : 'method' } : null));
  } else {
    levels.push((hit) => ({ key: `f:${hit.path}`, label: hit.relative.split('/').pop() ?? hit.relative, icon: 'file', detail: hit.relative }));
  }
  const root: TreeNode[] = [];
  for (const hit of hits) {
    let siblings = root;
    let prefix = '';
    for (const level of levels) {
      const at = level(hit);
      if (!at) continue;
      prefix += `/${at.key}`;
      let node = siblings.find((one) => one.key === prefix);
      if (!node) {
        node = { key: prefix, label: at.label, icon: at.icon, detail: at.detail, count: 0, children: [] };
        siblings.push(node);
      }
      node.count += 1;
      siblings = node.children;
    }
    siblings.push({ key: `${prefix}/l:${hit.path}:${hit.from}:${hit.line}:${hit.column}`, label: hit.text, icon: 'line', count: 1, children: [], hit });
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.icon === 'kind' && b.icon === 'kind') return KIND_ORDER.indexOf(String(a.label)) - KIND_ORDER.indexOf(String(b.label));
      if (a.hit && b.hit) return a.hit.path === b.hit.path ? a.hit.line - b.hit.line : a.hit.path.localeCompare(b.hit.path);
      return String(a.label).localeCompare(String(b.label));
    });
    nodes.forEach((node) => sort(node.children));
  };
  sort(root);
  return root;
}

const ICON_COLOR: Record<string, string> = { class: '#548af7', interface: '#5fb865', enum: '#c77dbb', record: '#e5a13a', method: '#e0766c', field: '#d9a343' };

function NodeIcon({ icon }: { icon: TreeNode['icon'] }) {
  if (icon === 'line' || icon === 'root') return null;
  if (icon === 'kind')
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
        <circle cx="7" cy="7" r="4.3" />
        <path d="m10.2 10.2 3.6 3.6" />
      </svg>
    );
  if (icon === 'module')
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="#6aa1f0" strokeWidth="1.3">
        <path d="M1.8 4.2h4.4l1.4 1.5h6.6v7.6H1.8z" />
        <rect x="9" y="8.5" width="3" height="3" fill="#6aa1f0" stroke="none" />
      </svg>
    );
  if (icon === 'package' || icon === 'file')
    return (
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
        {icon === 'package' ? <path d="M1.8 4.2h4.4l1.4 1.5h6.6v7.6H1.8zM5 9h6" /> : <path d="M4 1.8h5.2L12.5 5v9.2h-8.5zM9 2v3.3h3.3" />}
      </svg>
    );
  const letter = icon === 'interface' ? 'I' : icon === 'enum' ? 'E' : icon === 'record' ? 'R' : icon === 'method' ? 'm' : icon === 'field' ? 'f' : 'C';
  return (
    <span className="us-badge" style={{ background: ICON_COLOR[icon] ?? ICON_COLOR.class }}>
      {letter}
    </span>
  );
}

/** The line, trimmed, with the name in it marked. */
function LineText({ hit, name }: { hit: UsageHit; name: string }) {
  const lead = hit.text.length - hit.text.trimStart().length;
  const text = hit.text.trim();
  const at = hit.column - lead;
  if (at < 0 || text.slice(at, at + name.length) !== name) return <span className="us-code">{text}</span>;
  return (
    <span className="us-code">
      {text.slice(0, at)}
      <b className="us-match">{name}</b>
      {text.slice(at + name.length)}
    </span>
  );
}

const setMarks = StateEffect.define<{ ranges: Array<[number, number]>; current: [number, number] | null }>();
const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (!effect.is(setMarks)) continue;
      const builder = new RangeSetBuilder<Decoration>();
      const all = [...effect.value.ranges].sort((a, b) => a[0] - b[0]);
      for (const [from, to] of all) {
        if (from < 0 || to > tr.state.doc.length || from >= to) continue;
        const current = effect.value.current && effect.value.current[0] === from;
        builder.add(from, to, Decoration.mark({ class: current ? 'us-mark is-current' : 'us-mark' }));
      }
      return builder.finish();
    }
    return value.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

function Preview({ hit, hits }: { hit: UsageHit | null; hits: UsageHit[] }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const shownPath = useRef<string | null>(null);
  useEffect(() => {
    if (!host.current || !hit) return;
    let alive = true;
    void (async () => {
      if (shownPath.current !== hit.path || !view.current) {
        const read = await window.api.lang.heads([{ path: hit.path }]);
        const text = read.ok ? read.files[0]?.text ?? '' : '';
        if (!alive || !host.current) return;
        view.current?.destroy();
        const rule = languageFor(hit.path);
        view.current = new EditorView({
          parent: host.current,
          state: EditorState.create({
            doc: text,
            extensions: [
              lineNumbers(),
              editorTheme,
              syntaxHighlighting(tokenHighlight),
              ...(rule ? [lexicalLanguage(rule.name, rule.lexical, rule.comments)] : []),
              EditorState.readOnly.of(true),
              EditorView.editable.of(false),
              marksField,
            ],
          }),
        });
        shownPath.current = hit.path;
      }
      const v = view.current!;
      const doc = v.state.doc;
      const rangeOf = (one: UsageHit): [number, number] => {
        if (one.from >= 0) return [one.from, one.to];
        const line = doc.line(Math.min(Math.max(1, one.line), doc.lines));
        return [line.from + one.column, line.from + one.column + (one.to - one.from > 0 ? one.to - one.from : 0)];
      };
      const ranges = hits.filter((one) => one.path === hit.path && one.from >= 0).map(rangeOf);
      const current = rangeOf(hit);
      v.dispatch({
        effects: [setMarks.of({ ranges, current: hit.from >= 0 ? current : null }), EditorView.scrollIntoView(Math.min(current[0], doc.length), { y: 'center' })],
      });
    })();
    return () => {
      alive = false;
    };
  }, [hit, hits]);
  useEffect(() => () => view.current?.destroy(), []);
  return (
    <div className="us-preview">
      {hit ? <div className="us-preview-head">{hit.relative}</div> : <div className="us-empty">Pick a usage to see it here.</div>}
      <div ref={host} className="us-preview-code" style={{ display: hit ? undefined : 'none' }} />
    </div>
  );
}

function SearchView({ search }: { search: UsageSearch }) {
  const [grouping, setGrouping] = useState<Grouping>({ kind: true, module: true, pkg: true, structure: true });
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [picked, setPicked] = useState(false);
  const [query, setQuery] = useState(search.name);
  const [narrow, setNarrow] = useState('');
  const [showPreview, setShowPreview] = useState(true);
  const [split, setSplit] = useState(0.44);
  // Narrowed without searching again: by the line's text, the file or its folder.
  const shown = useMemo(() => {
    const want = narrow.trim().toLowerCase();
    if (!want) return search.hits;
    return search.hits.filter((hit) => hit.text.toLowerCase().includes(want) || hit.relative.toLowerCase().includes(want) || (hit.type ?? '').toLowerCase().includes(want) || hit.kind.toLowerCase().includes(want));
  }, [search.hits, narrow]);
  const tree = useMemo(() => group(shown, grouping), [shown, grouping]);
  const body = useRef<HTMLDivElement>(null);

  const rows: Array<{ node: TreeNode; depth: number }> = [];
  const visit = (nodes: TreeNode[], depth: number) => {
    for (const node of nodes) {
      rows.push({ node, depth });
      if (node.children.length && !closed.has(node.key)) visit(node.children, depth + 1);
    }
  };
  const rootNode: TreeNode = { key: 'root', label: narrow.trim() ? `Usages in Project Files matching “${narrow.trim()}”` : 'Usages in Project Files', icon: 'root', count: shown.length, children: tree };
  visit([rootNode], 0);
  const lineRows = rows.filter((row) => row.node.hit);
  const selectedHit = rows.find((row) => row.node.key === selected)?.node.hit ?? null;

  const open = (hit: UsageHit) => {
    void useStore.getState().openFile(search.filesPanelId, hit.path).then(() => revealLine(hit.path, hit.line, hit.column + 1, hit.column + 1 + search.name.length));
  };
  const step = (delta: number) => {
    if (!lineRows.length) return;
    const at = lineRows.findIndex((row) => row.node.key === selected);
    const next = lineRows[(at + delta + lineRows.length) % lineRows.length];
    setPicked(true);
    setSelected(next.node.key);
    requestAnimationFrame(() => body.current?.querySelector('.us-row.is-selected')?.scrollIntoView({ block: 'nearest' }));
  };
  useEffect(() => {
    // The first usage in the tree, so the preview is never empty for nothing — and kept the first
    // while results still arrive and reorder, unless one was picked.
    if (picked || !lineRows[0]) return;
    if (selected !== lineRows[0].node.key) setSelected(lineRows[0].node.key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search.hits.length, search.loading, grouping]);

  const tool = (title: string, on: boolean | null, onClick: () => void, glyph: ReactNode) => (
    <button className={`us-tool${on ? ' is-on' : ''}`} title={title} aria-pressed={on ?? undefined} onClick={onClick}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
        {glyph}
      </svg>
    </button>
  );
  const allKeys = () => rows.filter((row) => row.node.children.length).map((row) => row.node.key);

  const again = () => {
    const wanted = query.trim();
    if (!wanted) return;
    void findUsages({ filesPanelId: search.filesPanelId, name: wanted, path: search.targetPath, qualified: wanted === search.name ? search.qualified : null });
  };
  return (
    <div className="us-shell">
    <div className="us-query">
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
        <circle cx="7" cy="7" r="4.3" />
        <path d="m10.2 10.2 3.6 3.6" />
      </svg>
      <span className="us-query-label">Usages of</span>
      <input value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => event.key === 'Enter' && again()} spellCheck={false} />
      {search.qualified && query === search.name && <span className="us-query-qualified">{search.qualified}</span>}
      <button className="ghost-btn tiny" disabled={!query.trim()} onClick={again}>
        Find
      </button>
      <span className="us-query-sep" />
      <span className="us-query-label">Filter results</span>
      <input className="us-narrow" placeholder="text, file or folder" value={narrow} onChange={(event) => setNarrow(event.target.value)} spellCheck={false} />
      {narrow && (
        <span className="us-query-count">
          {shown.length} of {search.hits.length}
        </span>
      )}
    </div>
    <div className="us-view">
      <div className="us-tools">
        {tool('Rerun', null, () => void findUsages({ filesPanelId: search.filesPanelId, name: search.name, path: search.targetPath, qualified: search.qualified }), <path d="M13.2 8A5.2 5.2 0 1 1 11.6 4.3M13.4 2.3v2.9h-2.9" />)}
        {tool('Previous usage (⌘⌥↑)', null, () => step(-1), <path d="M8 13V3M4 7l4-4 4 4" />)}
        {tool('Next usage (⌘⌥↓)', null, () => step(1), <path d="M8 3v10M4 9l4 4 4-4" />)}
        <span className="us-tools-sep" />
        {tool('Group by kind of usage', grouping.kind, () => setGrouping((g) => ({ ...g, kind: !g.kind })), <><circle cx="7" cy="7" r="4.3" /><path d="m10.2 10.2 3.6 3.6" /></>)}
        {tool('Group by module', grouping.module, () => setGrouping((g) => ({ ...g, module: !g.module })), <><path d="M1.8 4.2h4.4l1.4 1.5h6.6v7.6H1.8z" /><rect x="9" y="8.5" width="3" height="3" /></>)}
        {tool('Group by package', grouping.pkg, () => setGrouping((g) => ({ ...g, pkg: !g.pkg })), <path d="M1.8 4.2h4.4l1.4 1.5h6.6v7.6H1.8zM5 9h6" />)}
        {tool('Group by class and method', grouping.structure, () => setGrouping((g) => ({ ...g, structure: !g.structure })), <><circle cx="8" cy="8" r="5" /><path d="M10 6.3a2.6 2.6 0 1 0 0 3.4" /></>)}
        <span className="us-tools-sep" />
        {tool('Expand all', null, () => setClosed(new Set()), <path d="M4 6l4-3.5L12 6M4 10l4 3.5 4-3.5" />)}
        {tool('Collapse all', null, () => setClosed(new Set(allKeys().filter((key) => key !== 'root'))), <path d="M4 3l4 3.5L12 3M4 13l4-3.5 4 3.5" />)}
        {tool('Preview', showPreview, () => setShowPreview((v) => !v), <><rect x="2" y="2.5" width="12" height="11" rx="1.2" /><path d="M8.5 2.5v11" /></>)}
      </div>
      <div className="us-split" style={{ gridTemplateColumns: showPreview ? `${Math.round(split * 100)}% 5px minmax(0,1fr)` : 'minmax(0,1fr)' }}>
        <div
          className="us-tree"
          ref={body}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              step(1);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              step(-1);
            } else if (event.key === 'Enter' && selectedHit) open(selectedHit);
          }}
        >
          {rows.map(({ node, depth }) => {
            const folded = closed.has(node.key);
            const isSelected = selected === node.key;
            return (
              <div
                key={node.key}
                className={`us-row${isSelected ? ' is-selected' : ''}${node.icon === 'root' ? ' is-root' : ''}`}
                style={{ paddingLeft: 8 + depth * 16 }}
                onClick={() => {
                  setPicked(true);
                  setSelected(node.key);
                  if (node.children.length && !node.hit) {
                    // A click on a group's arrow folds it; elsewhere it is picked.
                  }
                }}
                onDoubleClick={() => (node.hit ? open(node.hit) : setClosed((c) => new Set(c.has(node.key) ? [...c].filter((k) => k !== node.key) : [...c, node.key])))}
              >
                {node.children.length ? (
                  <span
                    className={`us-chevron${folded ? '' : ' is-open'}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      setClosed((c) => new Set(c.has(node.key) ? [...c].filter((k) => k !== node.key) : [...c, node.key]));
                    }}
                  >
                    <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                      <path d="m3.5 2 3 3-3 3" />
                    </svg>
                  </span>
                ) : (
                  <span className="us-chevron" />
                )}
                <span className="us-icon">
                  <NodeIcon icon={node.icon} />
                </span>
                {node.hit ? (
                  <>
                    <span className="us-line-no">{node.hit.line}</span>
                    <LineText hit={node.hit} name={search.name} />
                  </>
                ) : (
                  <>
                    <span className={`us-label${node.icon === 'root' || node.icon === 'kind' ? ' is-strong' : ''}`}>{node.label}</span>
                    <span className="us-count">
                      {node.count} {node.count === 1 ? 'result' : 'results'}
                    </span>
                  </>
                )}
              </div>
            );
          })}
          {search.loading && <div className="us-status">{search.progress}</div>}
          {!search.loading && !search.hits.length && <div className="us-status">No usages of {search.name} in this folder.</div>}
          {search.note && <div className="us-status is-note">{search.note}</div>}
        </div>
        {showPreview && (
          <>
            <div
              className="us-divider"
              onPointerDown={(event) => {
                const box = (event.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
                event.currentTarget.setPointerCapture(event.pointerId);
                const move = (e: PointerEvent) => setSplit(Math.min(0.8, Math.max(0.2, (e.clientX - box.left) / box.width)));
                const up = () => {
                  window.removeEventListener('pointermove', move);
                  window.removeEventListener('pointerup', up);
                };
                window.addEventListener('pointermove', move);
                window.addEventListener('pointerup', up);
              }}
            />
            <Preview hit={selectedHit} hits={search.hits} />
          </>
        )}
      </div>
    </div>
    </div>
  );
}

/** An empty Find window: a name to look for, and how else it fills. */
function EmptyFind({ root: own }: { root: string }) {
  const [name, setName] = useState('');
  // The folder this window belongs to; one opened from no folder searches the one in front.
  const files = (own && Object.values(useStore.getState().panels).find((one) => one.kind === 'files' && asFilePanel(one)?.root === own)?.id) || frontFilesPanel();
  const root = files ? asFilePanel(useStore.getState().panels[files])?.root ?? null : null;
  const go = () => {
    const wanted = name.trim();
    if (!wanted || !files) return;
    // Where it is declared is not known from a typed name; the search starts from the open file's language.
    const active = asFilePanel(useStore.getState().panels[files])?.active ?? '';
    const path = active && !active.startsWith('::') ? active : `${root}/Untitled.java`;
    void findUsages({ filesPanelId: files, name: wanted, path, declaration: null, qualified: null });
  };
  return (
    <div className="us-empty-find">
      <div className="us-empty-title">Find Usages</div>
      <div className="us-empty-row">
        <input
          autoFocus
          placeholder={root ? 'A class, method or field name, e.g. OverviewView' : 'Open a code folder first'}
          disabled={!root}
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => event.key === 'Enter' && go()}
        />
        <button className="primary-btn" disabled={!root || !name.trim()} onClick={go}>
          Find
        </button>
      </div>
      <ul className="us-empty-help">
        <li>
          In the editor: right-click a name → <b>Find Usages</b>, or <kbd>⌥F7</kbd> with the caret on it.
        </li>
        <li>
          In the tree: right-click a Java file → <b>Find Usages</b> of its class.
        </li>
        <li>Each search stays as a tab here, grouped by kind of usage, module, package, class and method, with the code beside.</li>
      </ul>
    </div>
  );
}

export function UsagesPanel({ panelId, actions }: { panelId: string; actions?: ReactNode }) {
  const { searches: all, active, setActive, close } = useUsages();
  // This project's searches; a Find window opened from no folder shows them all.
  const root = useStore((s) => (s.panels[panelId]?.kind === 'usages' ? (s.panels[panelId] as { root?: string }).root ?? '' : ''));
  const searches = useMemo(() => (root ? all.filter((one) => one.root === root) : all), [all, root]);
  const current = searches.find((one) => one.id === active) ?? searches[searches.length - 1] ?? null;
  return (
    <div className="us-panel">
      <div className="us-tabs">
        <span className="us-title">Find</span>
        {searches.map((one) => (
          <div key={one.id} className={`us-tab${one.id === current?.id ? ' is-on' : ''}`} onClick={() => setActive(one.id)} title={one.title}>
            <span>{one.title.length > 48 ? `…${one.title.slice(-46)}` : one.title}</span>
            {one.loading && <span className="us-spin" />}
            <button
              className="us-tab-x"
              onClick={(event) => {
                event.stopPropagation();
                close(one.id);
              }}
              aria-label="Close"
            >
              ×
            </button>
          </div>
        ))}
        {current && <span className="us-total">{current.loading ? current.progress : `${current.hits.length} ${current.hits.length === 1 ? 'result' : 'results'}`}</span>}
        {actions && <span className="tool-head-actions">{actions}</span>}
      </div>
      {current ? <SearchView key={current.id} search={current} /> : <EmptyFind root={root} />}
    </div>
  );
}
