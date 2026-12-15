import { useEffect, useMemo, useRef, useState } from 'react';
import type { DirEntry, GitFile, IconSpec, WorkbenchContributions } from '../global';
import { asFilePanel, useStore } from '../state/store';
import { CodeIcon, badgeOverlay } from './CodeIcon';
import {
  describable,
  describedLook,
  gitMarkFor,
  iconById,
  ruleLook,
  useDescribed,
  useMarkers,
  type DescribedSymbol,
  type EntryLook,
  type GitMark,
} from '../lib/languages/explorer';
import { clientFor, hasCapability, languageById, languageFor } from '../lib/languages/host';
import { settingsFor } from '../lib/languages/config';
import { symbolPath, useAnalysis, type OutlineSymbol, pendingReveals } from '../lib/languages/analysisStore';
import { editorActions } from '../lib/languages/editorSupport';

/**
 * The explorer's language-aware parts, kept out of FilesPanel so the panel
 * stays a file tree that happens to ask: what an entry looks like, what git
 * says about it, the views a language contributes, the outline of the open
 * file, and the menu entries extensions add. None of it knows a language.
 */

const NO_FILES: GitFile[] = [];
/** Fixed, for the same reason: a fresh empty list on every read is a store that never settles. */
const NO_VIEWS: WorkbenchContributions['views'] = [];

/* --- git ----------------------------------------------------------------- */

const gitIndexes = new WeakMap<GitFile[], { byPath: Map<string, GitMark>; dirs: Map<string, GitMark['tone']>; deleted: Map<string, GitFile[]> }>();

/** Every changed path, and every folder with something changed under it, once per status. */
function gitIndex(files: GitFile[]) {
  let index = gitIndexes.get(files);
  if (index) return index;
  const byPath = new Map<string, GitMark>();
  const dirs = new Map<string, GitMark['tone']>();
  const deleted = new Map<string, GitFile[]>();
  for (const file of files) {
    const mark = gitMarkFor(file.letter, file.untracked, file.conflicted);
    if (!mark) continue;
    byPath.set(file.absolute, mark);
    if (mark.tone === 'deleted') {
      const parent = file.absolute.slice(0, file.absolute.lastIndexOf('/'));
      deleted.set(parent, [...(deleted.get(parent) ?? []), file]);
    }
    let at = file.absolute.lastIndexOf('/');
    while (at > 0) {
      const dir = file.absolute.slice(0, at);
      const before = dirs.get(dir);
      // a conflict anywhere below outranks everything; then additions show over modifications
      if (!before || mark.tone === 'conflict' || (before !== 'conflict' && mark.tone === 'untracked')) dirs.set(dir, mark.tone);
      at = file.absolute.lastIndexOf('/', at - 1);
    }
  }
  index = { byPath, dirs, deleted };
  gitIndexes.set(files, index);
  return index;
}

function useGitFiles(panelId: string): GitFile[] {
  return useStore((s) => {
    const panel = asFilePanel(s.panels[panelId]);
    const gitRoot = panel?.kind === 'files' ? panel.gitRoot : null;
    return gitRoot ? (s.repos[gitRoot]?.files ?? NO_FILES) : NO_FILES;
  });
}

/** Files git says were deleted from this folder: shown as ghosts, so a deletion is not invisible. */
export function useDeletedIn(panelId: string, dir: string): GitFile[] {
  const files = useGitFiles(panelId);
  const on = useStore((s) => s.settings.codeStyle.explorerGit);
  if (!on || !files.length) return NO_FILES;
  return gitIndex(files).deleted.get(dir) ?? NO_FILES;
}

/* --- what an entry looks like ------------------------------------------- */

export interface RowLook {
  icon: IconSpec | null;
  label: string;
  hint?: string;
  tooltip?: string;
  git: GitMark | null;
  /** For a folder: the strongest change somewhere under it. */
  gitBelow: GitMark['tone'] | null;
  errors: number;
  symbols?: DescribedSymbol[];
}

export function useRowLook(panelId: string, entry: DirEntry, expanded: boolean): RowLook {
  const workbench = useStore((s) => s.extensions.workbench);
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const style = useStore((s) => s.settings.codeStyle);
  const languageConfig = useStore((s) => s.settings.languageConfig);
  const files = useGitFiles(panelId);
  const relative = entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.name;

  const markerNames = useMemo(() => [...new Set((workbench?.markers ?? []).map((m) => m.file))], [workbench]);
  const markers = useMarkers(entry.path, entry.isDirectory && Boolean(workbench?.markers.length), markerNames);
  const wantsContent = !entry.isDirectory && style.explorerContent && describable(workbench, entry.name);
  const answer = useDescribed(entry.path, wantsContent);
  void languageConfig;

  let look: EntryLook | null = ruleLook(workbench, entry.name, relative, entry.isDirectory);
  if (entry.isDirectory && markers?.length) {
    const marker = workbench?.markers.find((m) => markers.includes(m.file));
    if (marker) look = { icon: iconById(workbench, marker.icon), hint: [marker.label, look?.hint].filter(Boolean).join(' · ') };
  }
  const fromContent = wantsContent ? describedLook(workbench, answer) : null;
  if (fromContent?.icon) {
    const overlay = badgeOverlay(fromContent.badges);
    look = { ...fromContent, icon: overlay && !fromContent.icon.overlay ? { ...fromContent.icon, overlay } : fromContent.icon };
  }

  let git: GitMark | null = null;
  let gitBelow: GitMark['tone'] | null = null;
  if (style.explorerGit && files.length) {
    const index = gitIndex(files);
    git = index.byPath.get(entry.path) ?? null;
    if (entry.isDirectory && !expanded) gitBelow = index.dirs.get(entry.path) ?? null;
    else if (entry.isDirectory) gitBelow = index.dirs.get(entry.path) ?? null;
  }
  return {
    icon: look?.icon ?? null,
    label: look?.label ?? entry.name,
    hint: look?.hint,
    tooltip: look?.tooltip ? `${look.tooltip}\n${entry.path}` : entry.path,
    git,
    gitBelow,
    errors: look?.errors ?? 0,
    symbols: style.explorerMembers ? look?.symbols : undefined,
  };
}

/** The letter git gives a row, at its end, in the colour of what happened. */
export function GitLetter({ mark }: { mark: GitMark }) {
  return <span className={`files-git is-${mark.tone}`} title={gitTitle(mark.tone)}>{mark.letter}</span>;
}

function gitTitle(tone: GitMark['tone']) {
  return {
    added: 'Added',
    modified: 'Modified',
    deleted: 'Deleted',
    untracked: 'New — not in git yet',
    conflict: 'In conflict',
    renamed: 'Renamed',
  }[tone];
}

/* --- symbols: the outline, the breadcrumbs, members in the tree --------- */

/** How a kind of symbol is drawn: the same vocabulary for every language (LSP's SymbolKind, roughly). */
const SYMBOL_ICONS: Record<string, IconSpec> = {
  class: { shape: 'circle', letter: 'C', color: '#3d8fd1' },
  interface: { shape: 'circle', letter: 'I', color: '#4fa356' },
  enum: { shape: 'circle', letter: 'E', color: '#c39a1d' },
  record: { shape: 'circle', letter: 'R', color: '#8a63c7' },
  annotation: { shape: 'circle', letter: '@', color: '#2f9e9e' },
  method: { shape: 'circle', letter: 'm', color: '#c2588f' },
  function: { shape: 'circle', letter: 'ƒ', color: '#c2588f' },
  constructor: { shape: 'circle', letter: 'c', color: '#c2588f' },
  field: { shape: 'circle', letter: 'f', color: '#d9822b' },
  property: { shape: 'circle', letter: 'f', color: '#d9822b' },
  constant: { shape: 'circle', letter: 'k', color: '#d9822b' },
  enumMember: { shape: 'circle', letter: 'e', color: '#c39a1d' },
  variable: { shape: 'circle', letter: 'v', color: '#8b94a5' },
  module: { shape: 'cube', color: '#c27c2c' },
  namespace: { shape: 'package', color: '#c9a26b' },
  typeParameter: { shape: 'circle', letter: 'T', color: '#2f9e9e' },
};

export function SymbolIcon({ kind, size = 13 }: { kind: string; size?: number }) {
  return <CodeIcon spec={SYMBOL_ICONS[kind] ?? { shape: 'circle', letter: '·', color: '#8b94a5' }} size={size} />;
}

/** A file's members under it in the tree, when that is switched on. */
export function MemberRows({ symbols, depth, path, panelId }: { symbols: DescribedSymbol[]; depth: number; path: string; panelId: string }) {
  const openFile = useStore((s) => s.openFile);
  return (
    <>
      {symbols.map((symbol, index) => (
        <div key={`${symbol.name}-${index}`}>
          <div
            className={`files-row is-member${symbol.deprecated ? ' is-deprecated' : ''}`}
            style={{ paddingLeft: 6 + depth * 12 }}
            title={`${symbol.name}${symbol.detail ? ` ${symbol.detail}` : ''}`}
            onClick={() => {
              pendingReveals.set(path, { from: symbol.from, to: symbol.to });
              void openFile(panelId, path);
              revealNow(path, symbol.from, symbol.to);
            }}
          >
            <span className="files-chevron" />
            <SymbolIcon kind={symbol.kind} />
            <span className="files-name">{symbol.name}</span>
            {symbol.detail && <span className="files-hint">{symbol.detail}</span>}
          </div>
          {symbol.children?.length > 0 && <MemberRows symbols={symbol.children} depth={depth + 1} path={path} panelId={panelId} />}
        </div>
      ))}
    </>
  );
}

/** Put the caret on a range of an open file now, when its editor is already up. */
let revealHook: ((path: string, from: number, to: number) => boolean) | null = null;
export function setRevealHook(fn: typeof revealHook) {
  revealHook = fn;
}
function revealNow(path: string, from: number, to: number) {
  if (revealHook?.(path, from, to)) pendingReveals.delete(path);
}

/** The structure of the open file, the way IntelliJ's Structure view shows it. */
export function OutlineView({ panelId }: { panelId: string }) {
  const path = useStore((s) => asFilePanel(s.panels[panelId])?.active ?? null);
  const analysis = useAnalysis((s) => (path ? s.files[path] : undefined));
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  if (!path || path === '__git__') return <p className="files-note" style={{ padding: 12 }}>Open a file to see its structure.</p>;
  if (!analysis) {
    return (
      <p className="files-note" style={{ padding: 12 }}>
        {languageFor(path) ? 'Reading the file…' : 'No installed language extension reads this kind of file.'}
      </p>
    );
  }
  const active = new Set(symbolPath(analysis.symbols, analysis.cursor).map((s) => `${s.selFrom}`));
  const match = (symbol: OutlineSymbol): boolean =>
    !filter || symbol.name.toLowerCase().includes(filter.toLowerCase()) || symbol.children.some(match);
  const rows: React.ReactNode[] = [];
  const walk = (symbols: OutlineSymbol[], depth: number) => {
    for (const symbol of symbols) {
      if (!match(symbol)) continue;
      const key = `${symbol.selFrom}`;
      const has = symbol.children.length > 0;
      const shut = collapsed.has(key) && !filter;
      rows.push(
        <div
          key={key + symbol.name}
          className={`files-row${active.has(key) ? ' is-open' : ''}${symbol.deprecated ? ' is-deprecated' : ''}`}
          style={{ paddingLeft: 6 + depth * 12 }}
          title={symbol.detail ? `${symbol.name} ${symbol.detail}` : symbol.name}
          onClick={() => revealNow(path, symbol.selFrom, symbol.selTo)}
        >
          {has ? (
            <svg
              className={`files-chevron${shut ? '' : ' is-open'}`}
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              onClick={(event) => {
                event.stopPropagation();
                setCollapsed((prev) => {
                  const next = new Set(prev);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                });
              }}
            >
              <path d="M4.5 2.5L8 6l-3.5 3.5" />
            </svg>
          ) : (
            <span className="files-chevron" />
          )}
          <SymbolIcon kind={symbol.kind} />
          <span className="files-name">{symbol.name}</span>
          {symbol.detail && <span className="files-hint">{symbol.detail}</span>}
        </div>,
      );
      if (has && !shut) walk(symbol.children, depth + 1);
    }
  };
  walk(analysis.symbols, 0);
  return (
    <div className="files-outline">
      <div className="files-find">
        <input className="files-find-input" type="search" placeholder="Filter members" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="files-tree-scroll">
        {rows.length ? rows : <p className="files-note" style={{ padding: 12 }}>{filter ? 'Nothing is called that.' : 'Nothing declared yet.'}</p>}
      </div>
    </div>
  );
}

/** The symbols the caret is inside, after the file's own breadcrumbs. */
export function SymbolCrumbs({ path }: { path: string }) {
  const analysis = useAnalysis((s) => s.files[path]);
  if (!analysis) return null;
  const chain = symbolPath(analysis.symbols, analysis.cursor);
  if (!chain.length) return null;
  return (
    <>
      {chain.map((symbol) => (
        <span key={`${symbol.selFrom}`} className="file-crumb-symbol" onClick={() => revealNow(path, symbol.selFrom, symbol.selTo)}>
          <i>›</i>
          <SymbolIcon kind={symbol.kind} size={11} />
          {symbol.name}
        </span>
      ))}
    </>
  );
}

/** The language, its problems, and Format, in the status bar under a file. */
export function LanguageStatus({ path }: { path: string }) {
  const analysis = useAnalysis((s) => s.files[path]);
  const rule = languageFor(path);
  if (!rule) return null;
  return (
    <span className="files-lang-status">
      {analysis && (analysis.errors > 0 || analysis.warnings > 0) ? (
        <span className="files-problems" title="Errors and warnings in this file (F8 goes to the next)">
          {analysis.errors > 0 && <span className="is-error">● {analysis.errors}</span>}
          {analysis.warnings > 0 && <span className="is-warning">▲ {analysis.warnings}</span>}
        </span>
      ) : analysis && !analysis.busy ? (
        <span className="files-problems is-clean" title="No problems found">✓</span>
      ) : null}
      {analysis?.problem && <span className="files-problems is-warning" title={analysis.problem}>provider stopped</span>}
      {hasCapability(rule, 'format') && (
        <button className="link-btn" title="Format the file (⇧⌥F or ⌥⌘L)" onClick={() => void editorActions.get(path)?.format()}>
          Format
        </button>
      )}
      <span className="files-lang-name" title={`Read by the ${rule.name} extension`}>{rule.name}</span>
    </span>
  );
}

/* --- views a language contributes: packages, project --------------------- */

interface ViewNode {
  id: string;
  label: string;
  detail?: string;
  icon: string | null;
  path?: string;
  isDirectory?: boolean;
  describe?: boolean;
  expanded?: boolean;
  children: ViewNode[] | null;
}

const ROW_HEIGHT = 22;

/**
 * A view a language contributes, as a virtualised tree: only the rows on
 * screen are in the document, so a project with ten thousand classes scrolls
 * like one with ten. The structure is the provider's, worked out in its worker
 * from a bounded walk the main process did; nothing here knows what a package is.
 */
export function ContributedView({ panelId, viewId }: { panelId: string; viewId: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const workbench = useStore((s) => s.extensions.workbench);
  const languageConfig = useStore((s) => s.settings.languageConfig);
  const openFile = useStore((s) => s.openFile);
  const activePath = useStore((s) => asFilePanel(s.panels[panelId])?.active ?? null);
  const view = workbench?.views.find((v) => v.id === viewId);
  const [nodes, setNodes] = useState<ViewNode[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [reload, setReload] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!view || !root) return;
    let alive = true;
    const rule = languageById(view.language);
    const files = workbench?.projectFiles.find((pf) => pf.language === view.language);
    if (!rule || !hasCapability(rule, 'project') || !files) {
      setProblem('The extension that adds this view is not on.');
      return;
    }
    setProblem(null);
    void (async () => {
      const walked = await window.api.lang.walk(root, { extensions: files.extensions, names: files.names, read: files.read });
      if (!alive) return;
      if (!walked.ok) {
        setProblem(walked.error ?? 'The folder could not be read.');
        return;
      }
      try {
        const answer = await clientFor(rule).request<{ views: Record<string, ViewNode[]> }>('project', {
          root,
          files: walked.files,
          buildFiles: walked.buildFiles,
          settings: settingsFor(rule.from, workbench, languageConfig),
        });
        if (!alive) return;
        const list = answer?.views?.[viewId] ?? [];
        setNodes(list);
        // what the provider wants open to begin with
        const initial = new Set<string>();
        const visit = (items: ViewNode[]) => items.forEach((n) => {
          if (n.expanded) initial.add(n.id);
          if (n.children) visit(n.children);
        });
        visit(list);
        setOpen((prev) => (prev.size ? prev : initial));
        if (walked.cut) setProblem('This folder is very large: the view shows the first part of it.');
      } catch (error) {
        if (alive) setProblem(String((error as Error).message));
      }
    })();
    return () => {
      alive = false;
    };
  }, [root, viewId, view, workbench, languageConfig, reload]);

  // Something was created, renamed or removed under the folder: read it again, a moment later.
  useEffect(() => {
    let timer: number | null = null;
    const stop = window.api.git.onChanged(({ root: changed, kind }) => {
      if (kind !== 'tree' || !(root.startsWith(changed) || changed.startsWith(root))) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => setReload((n) => n + 1), 800);
    });
    return () => {
      stop();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [root]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.observe(el);
    setHeight(el.clientHeight);
    return () => observer.disconnect();
  }, []);

  const flat = useMemo(() => {
    const out: Array<{ node: ViewNode; depth: number }> = [];
    const walk = (items: ViewNode[], depth: number) => {
      for (const node of items) {
        out.push({ node, depth });
        if (node.children && open.has(node.id)) walk(node.children, depth + 1);
      }
    };
    walk(nodes ?? [], 0);
    return out;
  }, [nodes, open]);

  if (problem && !nodes) return <p className="files-note" style={{ padding: 12 }}>{problem}</p>;
  if (!nodes) return <p className="files-note" style={{ padding: 12 }}>Reading the project…</p>;

  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 10);
  const last = Math.min(flat.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + 10);
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="files-tree-scroll" ref={scroller} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      {problem && <p className="files-find-note">{problem}</p>}
      <div style={{ height: flat.length * ROW_HEIGHT, position: 'relative' }}>
        {flat.slice(first, last).map(({ node, depth }, i) => (
          <ViewRow
            key={node.id}
            node={node}
            depth={depth}
            top={(first + i) * ROW_HEIGHT}
            open={open.has(node.id)}
            selected={Boolean(node.path && node.path === activePath)}
            workbench={workbench}
            onToggle={() => toggle(node.id)}
            onOpen={() => node.path && !node.isDirectory && node.children === null && void openFile(panelId, node.path)}
          />
        ))}
      </div>
    </div>
  );
}

function ViewRow({
  node,
  depth,
  top,
  open,
  selected,
  workbench,
  onToggle,
  onOpen,
}: {
  node: ViewNode;
  depth: number;
  top: number;
  open: boolean;
  selected: boolean;
  workbench: WorkbenchContributions | undefined;
  onToggle(): void;
  onOpen(): void;
}) {
  const style = useStore((s) => s.settings.codeStyle);
  const described = useDescribed(node.path ?? '', Boolean(node.describe && node.path && style.explorerContent));
  const look = node.describe ? describedLook(workbench, described) : null;
  const icon = look?.icon ?? iconById(workbench, node.icon) ?? (node.isDirectory || node.children ? iconById(workbench, 'java-package') : null);
  const overlay = badgeOverlay(look?.badges);
  const hasChildren = Boolean(node.children && node.children.length);
  return (
    <div
      className={`files-row${selected ? ' is-open' : ''}`}
      style={{ position: 'absolute', top, left: 0, right: 0, height: ROW_HEIGHT, paddingLeft: 6 + depth * 12 }}
      title={look?.tooltip ?? node.path ?? node.label}
      onClick={() => (node.children ? onToggle() : onOpen())}
    >
      {hasChildren ? (
        <svg className={`files-chevron${open ? ' is-open' : ''}`} width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M4.5 2.5L8 6l-3.5 3.5" />
        </svg>
      ) : (
        <span className="files-chevron" />
      )}
      {icon ? <CodeIcon spec={overlay && !icon.overlay ? { ...icon, overlay } : icon} open={open} /> : <span style={{ width: 14 }} />}
      <span className="files-name">{look?.label ?? node.label}</span>
      {node.detail && <span className="files-hint">{node.detail}</span>}
      {look && (look.errors ?? 0) > 0 && <span className="files-errors" title="Errors in this file">{look.errors}</span>}
    </div>
  );
}

const NO_PROJECT_FILES: WorkbenchContributions['projectFiles'] = [];

/**
 * Which languages call this folder one of their projects: a build file they
 * name (`pom.xml`, `build.gradle`…) in the folder itself or in a folder above
 * it, so a module opened on its own still counts. Asked once per folder.
 */
const projectLanguageCache = new Map<string, Set<string>>();
function useProjectLanguages(root: string, projectFiles: WorkbenchContributions['projectFiles']): Set<string> {
  const key = `${root}\0${projectFiles.map((pf) => pf.language + ':' + pf.names.join(',')).join('|')}`;
  const [found, setFound] = useState<Set<string>>(() => projectLanguageCache.get(key) ?? new Set());
  useEffect(() => {
    const known = projectLanguageCache.get(key);
    if (known) {
      setFound(known);
      return;
    }
    if (!root || !projectFiles.length) return;
    let alive = true;
    const dirs: string[] = [];
    let at = root;
    for (let i = 0; i < 6 && at && at !== '/'; i += 1) {
      dirs.push(at);
      at = at.slice(0, at.lastIndexOf('/'));
    }
    const names = [...new Set(projectFiles.flatMap((pf) => pf.names))];
    void window.api.lang.probe(dirs, names).then((answer) => {
      if (!alive) return;
      const langs = new Set<string>();
      for (const pf of projectFiles) {
        if (dirs.some((dir) => (answer.found?.[dir] ?? []).some((name) => pf.names.includes(name)))) langs.add(pf.language);
      }
      projectLanguageCache.set(key, langs);
      setFound(langs);
    });
    return () => {
      alive = false;
    };
  }, [key, root, projectFiles]);
  return found;
}

/** The views on offer: the folder as it is, then each one an installed language adds — when it is that language's project. */
export function ExplorerViews({ panelId }: { panelId: string }) {
  const views = useStore((s) => s.extensions.workbench?.views ?? NO_VIEWS);
  const current = useStore((s) => asFilePanel(s.panels[panelId])?.explorerView ?? 'files');
  const patch = useStore((s) => s.patchPanel);
  const off = useStore((s) => s.settings.languagesOff);
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const projectFiles = useStore((s) => s.extensions.workbench?.projectFiles ?? NO_PROJECT_FILES);
  const languages = useProjectLanguages(root, projectFiles);
  // Only for a folder that is a project of that language, or sits inside one: a plain folder is just files.
  const live = views.filter((view) => !off.includes(view.language) && languages.has(view.language));
  useEffect(() => {
    if (current !== 'files' && !live.some((view) => view.id === current)) patch(panelId, { explorerView: 'files' });
  }, [current, live, panelId, patch]);
  if (!live.length) return null;
  return (
    <div className="files-views" role="tablist" aria-label="How to show this folder">
      {[{ id: 'files', title: 'Files' }, ...live].map((view) => (
        <button
          key={view.id}
          role="tab"
          aria-selected={current === view.id}
          className={`files-view-btn${current === view.id ? ' is-on' : ''}`}
          onClick={() => patch(panelId, { explorerView: view.id })}
        >
          <ViewGlyph id={view.id} />
          {view.title}
        </button>
      ))}
    </div>
  );
}

/** A small picture for each way of looking at the folder. */
function ViewGlyph({ id }: { id: string }) {
  const common = { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  if (id === 'files') return <svg {...common}><path d="M1.8 3.6h4.2l1.3 1.6h6.9v7.8H1.8z" /></svg>;
  if (id === 'packages') return <svg {...common}><path d="M1.8 3.6h4.2l1.3 1.6h6.9v7.8H1.8z" /><circle cx="8.6" cy="9.2" r="1.6" /></svg>;
  return <svg {...common}><path d="M8 1.6 14 4.8v6.4L8 14.4 2 11.2V4.8z" /><path d="M2 4.8 8 8l6-3.2M8 8v6.4" /></svg>;
}

/* --- menu entries extensions add ---------------------------------------- */

type MenuItem = WorkbenchContributions['menus'][number];

/** The entries that apply to this row: a folder pattern for folders, a file pattern for files. */
export function contributedMenu(workbench: WorkbenchContributions | undefined, entry: DirEntry): MenuItem[] {
  if (!workbench) return [];
  const off = useStore.getState().settings.languagesOff;
  const dir = entry.isDirectory ? entry.path : entry.path.slice(0, entry.path.lastIndexOf('/'));
  return workbench.menus.filter((item) => {
    if (item.language && (off.includes(item.language) || !languageById(item.language))) return false;
    if (item.when.file) {
      if (entry.isDirectory) return false;
      try {
        return new RegExp(item.when.file).test(entry.path);
      } catch {
        return false;
      }
    }
    if (item.when.folder) {
      try {
        return new RegExp(item.when.folder).test(dir);
      } catch {
        return false;
      }
    }
    return false;
  });
}

/**
 * Run an entry: ask the provider, then do what it answered — from a fixed
 * vocabulary, so an extension can propose a file or a folder or some text for
 * the clipboard, and the app is the one that does it, the same way it does
 * everything else in the tree.
 */
export async function runContributed(
  item: MenuItem,
  entry: DirEntry,
  panelId: string,
  name: string | null,
): Promise<string | null> {
  const rule = languageById(item.language) ?? languageFor(entry.path);
  if (!rule) return 'The extension that adds this is not on.';
  const store = useStore.getState();
  const root = asFilePanel(store.panels[panelId])?.root ?? '';
  const dir = entry.isDirectory ? entry.path : entry.path.slice(0, entry.path.lastIndexOf('/'));
  const settings = settingsFor(rule.from, store.extensions.workbench, store.settings.languageConfig);
  let text: string | undefined;
  if (!entry.isDirectory) {
    const read = await window.api.files.read(entry.path);
    text = 'text' in read ? (read as { text?: string }).text : undefined;
  }
  let answer: { fileName?: string; text?: string; folder?: string; clipboard?: string; error?: string } | null;
  try {
    answer = await clientFor(rule).request(item.command, {
      ...item.args,
      name,
      path: entry.path,
      dir,
      root,
      dirRelative: dir,
      text,
      settings,
    });
  } catch (error) {
    return String((error as Error).message);
  }
  if (!answer) return 'The extension had nothing to do here.';
  if (answer.error) return answer.error;
  if (answer.clipboard !== undefined) {
    await navigator.clipboard.writeText(answer.clipboard);
    return null;
  }
  if (answer.folder) {
    let at = dir;
    for (const part of answer.folder.split('/').filter(Boolean)) {
      const problem = await store.createEntry(panelId, at, part, 'folder');
      // already there is fine: go on into it
      if (problem && !/exists|already/i.test(problem)) return problem;
      at = `${at}/${part}`;
    }
    return null;
  }
  if (answer.fileName && answer.text !== undefined) {
    // Created empty, written, and only then opened: the editor opens on the template, not on nothing.
    const created = await window.api.files.create(dir, answer.fileName, 'file');
    if (!created.ok) return created.error ?? 'It could not be created.';
    const target = created.path ?? `${dir}/${answer.fileName}`;
    const written = await window.api.files.write(target, answer.text, { force: true });
    if (!written.ok) return written.error ?? 'It could not be written.';
    const panel = asFilePanel(useStore.getState().panels[panelId]);
    if (panel?.kind === 'files' && !panel.expanded.includes(dir)) useStore.getState().toggleDir(panelId, dir);
    await useStore.getState().loadDir(dir);
    await useStore.getState().openFile(panelId, target);
    return null;
  }
  return null;
}

export { iconById };
