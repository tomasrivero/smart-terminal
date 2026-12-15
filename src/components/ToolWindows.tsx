import { useEffect, useRef, useState } from 'react';
import { asFilePanel, useStore } from '../state/store';
import { Popover } from './Popover';
import { useIsBuildProject } from './LanguageViews';
import { MkItem, MkMenu, MkSep, MkSub } from './MenuKit';
import { openAsProject, openProjectStructure, pickAndOpenProject } from '../lib/projectStructure';
import { allLeaves, leafOfTab } from '../state/layout';
import { openServices } from '../lib/languages/services';
import { frontFilesPanel } from '../lib/fileActions';
import { showDebugPanel, useDebug } from '../lib/debug';
import { useUsages } from '../lib/usages';
import type { Panel } from '../state/types';

/*
 * IntelliJ's tool window stripe, in the activity bar: Services (Spring Boot),
 * Find and Debug. A click shows the window, a click on the one in front sets
 * it aside, and a window set aside stays here, marked, to be brought back —
 * rather than in the dock with the sessions.
 */

type Tool = 'services' | 'usages' | 'debug';

export const TOOL_KINDS = new Set(['usages', 'debug']);
/** A tool window set aside lives in this stripe, not in the dock. */
export function isToolPanel(panel: Panel | undefined): boolean {
  return Boolean(panel && (TOOL_KINDS.has(panel.kind) || (panel.kind === 'extension' && panel.viewId === 'spring-boot')));
}

function panelOf(tool: Tool): Panel | undefined {
  const panels = Object.values(useStore.getState().panels);
  if (tool === 'services') return panels.find((panel) => panel.kind === 'extension' && panel.viewId === 'spring-boot');
  return panels.find((panel) => panel.kind === tool);
}

/**
 * A tool window sits under the editor, as IntelliJ docks them: one that came
 * back into the same section as the folder (beside the code, as a tab) is
 * moved down under it.
 */
function placeBelow(panelId: string) {
  const state = useStore.getState();
  const leaf = leafOfTab(state.layout, panelId);
  const files = frontFilesPanel();
  if (!leaf || !files) return;
  const filesLeaf = leafOfTab(state.layout, files);
  if (!filesLeaf) return;
  // Already in a section of its own, or beside another tool window: where it belongs.
  const besideCode = leaf.id === filesLeaf.id || leaf.tabs.some((id) => state.panels[id]?.kind === 'files' || state.sessions[id]);
  if (besideCode) state.moveTab(panelId, filesLeaf.id, 'bottom');
}

function toggle(tool: Tool) {
  const store = useStore.getState();
  const panel = panelOf(tool);
  if (panel) {
    const aside = store.minimized.find((entry) => entry.sessionId === panel.id);
    if (aside) {
      // Back where it was left; only when that section is gone does it go under the code, its default.
      const homeGone = !aside.leafId || !allLeaves(store.layout).some((leaf) => leaf.id === aside.leafId);
      const anchor = aside.anchor && allLeaves(store.layout).some((leaf) => leaf.id === aside.anchor!.leafId) ? aside.anchor : null;
      store.restoreMinimized(panel.id);
      if (homeGone && anchor) useStore.getState().moveTab(panel.id, anchor.leafId, anchor.side);
      else if (homeGone) placeBelow(panel.id);
      return;
    }
    const leaf = leafOfTab(store.layout, panel.id);
    if (leaf && leaf.active === panel.id) {
      store.minimizeSession(panel.id);
      return;
    }
    if (leaf) {
      // Wherever it was put, it stays: brought forward there.
      store.focusPanel(leaf.id, panel.id);
      return;
    }
  }
  const files = frontFilesPanel();
  if (tool === 'services') {
    if (files) openServices(files);
  } else if (tool === 'debug') {
    showDebugPanel(files);
  } else {
    store.openToolPanel('usages');
    const after = useStore.getState();
    const opened = Object.values(after.panels).find((one) => one.kind === 'usages');
    const filesLeaf = files ? leafOfTab(after.layout, files) : null;
    if (opened && filesLeaf) after.moveTab(opened.id, filesLeaf.id, 'bottom');
  }
}

const ICONS: Record<Tool, React.ReactElement> = {
  services: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <rect x="2.5" y="3" width="13" height="12" rx="2.5" />
      <path d="M7.5 6.5v5l4-2.5z" />
    </svg>
  ),
  usages: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <circle cx="8" cy="8" r="4.8" />
      <path d="m11.6 11.6 3.9 3.9" />
    </svg>
  ),
  debug: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <path d="M5.8 7c0-1.9 1.4-3.3 3.2-3.3s3.2 1.4 3.2 3.3v3.6c0 1.9-1.4 3.4-3.2 3.4s-3.2-1.5-3.2-3.4z" />
      <path d="M9 8v5.5M2.5 9h3.3M12.2 9h3.3M3.4 5.2l2.4 1.6M14.6 5.2l-2.4 1.6M3.4 13.4l2.4-1.4M14.6 13.4l-2.4-1.4M7.4 4 6.2 2.5M10.6 4l1.2-1.5" />
    </svg>
  ),
};

export function ToolWindowButtons() {
  const panels = useStore((s) => s.panels);
  const layout = useStore((s) => s.layout);
  const minimized = useStore((s) => s.minimized);
  const hasSpring = useStore((s) => Boolean(s.extensions.workbench) && Object.values(s.panels).some((p) => p.kind === 'extension' && p.viewId === 'spring-boot'));
  const searches = useUsages((s) => s.searches.length);
  const paused = useDebug((s) => Boolean(s.paused));
  const attached = useDebug((s) => Object.keys(s.sessions).length);
  void panels;
  const stateOf = (tool: Tool) => {
    const panel = panelOf(tool);
    if (!panel) return 'closed';
    if (minimized.some((entry) => entry.sessionId === panel.id)) return 'aside';
    const leaf = allLeaves(layout).find((one) => one.tabs.includes(panel.id));
    return leaf?.active === panel.id ? 'front' : 'open';
  };
  const items: Array<{ tool: Tool; label: string; show: boolean; badge?: string | null }> = [
    { tool: 'usages', label: 'Find', show: true, badge: searches ? String(searches) : null },
    { tool: 'debug', label: 'Debug', show: true, badge: paused ? '❚❚' : attached ? '●' : null },
    { tool: 'services', label: 'Services', show: hasSpring || Boolean(panelOf('services')) || true },
  ];
  return (
    <div className="tool-stripe" role="toolbar" aria-label="Tool windows">
      {items
        .filter((item) => item.show)
        .map((item) => {
          const state = stateOf(item.tool);
          return (
            <button
              key={item.tool}
              className={`activity tool-window is-${state}`}
              data-tip={`${item.label}${state === 'aside' ? ' — set aside, click to bring back' : state === 'front' ? ' — click to set aside' : ''}`}
              aria-label={item.label}
              aria-pressed={state === 'front'}
              onClick={() => toggle(item.tool)}
            >
              {ICONS[item.tool]}
              <span className="tool-window-label">{item.label}</span>
              {item.badge && <span className={`tool-window-badge${item.tool === 'debug' && paused ? ' is-paused' : ''}`}>{item.badge}</span>}
            </button>
          );
        })}
    </div>
  );
}

/* --- the top of the stripe: Project, Commit, Structure, and the rest ------------------ */


type Side = 'project' | 'commit' | 'structure';

function sideToggle(which: Side) {
  const store = useStore.getState();
  const id = frontFilesPanel();
  if (!id) return;
  const panel = asFilePanel(store.panels[id]);
  if (!panel) return;
  const view = panel.sideView ?? 'explorer';
  if (which === 'structure') {
    store.patchPanel(id, { structureBelow: !panel.structureBelow || Boolean(panel.treeHidden), treeHidden: false });
    return;
  }
  const wanted = which === 'project' ? 'explorer' : 'commit';
  // The window in front is folded away by its own button; another one takes its place.
  if (!panel.treeHidden && view === wanted) store.patchPanel(id, { treeHidden: true });
  else store.patchPanel(id, { treeHidden: false, sideView: wanted });
}

const SIDE_ICONS: Record<Side, React.ReactElement> = {
  project: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M2.5 4.5h4.6l1.6 1.7h6.8v8.3h-13z" />
    </svg>
  ),
  commit: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <circle cx="9" cy="9" r="2.8" />
      <path d="M1.8 9h4.4M11.8 9h4.4" />
    </svg>
  ),
  structure: (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <rect x="2.5" y="2.5" width="5" height="4" rx="1" />
      <rect x="9.5" y="7" width="6" height="3.6" rx="1" />
      <rect x="9.5" y="12" width="6" height="3.6" rx="1" />
      <path d="M5 6.5v7h4.5M5 8.8h4.5" />
    </svg>
  ),
};

export function ToolWindowTop() {
  const panels = useStore((s) => s.panels);
  const layout = useStore((s) => s.layout);
  const activeLeafId = useStore((s) => s.activeLeafId);
  void panels;
  void layout;
  void activeLeafId;
  const id = frontFilesPanel();
  const panel = id ? asFilePanel(useStore.getState().panels[id]) : null;
  const view = panel?.sideView ?? 'explorer';
  const stateOf = (which: Side) => {
    if (!panel || panel.treeHidden) return 'closed';
    if (which === 'structure') return panel.structureBelow || view === 'outline' ? 'front' : 'closed';
    return (which === 'project' ? view === 'explorer' || view === 'search' : view === 'commit') ? 'front' : 'closed';
  };
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [recents, setRecents] = useState<import('../global').RecentProject[]>([]);
  useEffect(() => {
    if (open) void window.api.project.recents().then((answer) => setRecents(answer.recents));
  }, [open]);
  const items: Array<[Side, string, string]> = [
    ['project', 'Project', 'Project — the folder\'s tree'],
    ['commit', 'Commit', 'Commit — the changes, and the message'],
    ['structure', 'Structure', 'Structure of the open file'],
  ];
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  return (
    <div className="tool-stripe is-top" role="toolbar" aria-label="Side windows">
      {items.map(([which, label, tip]) => {
        const state = stateOf(which);
        return (
          <button key={which} className={`activity tool-window is-${state}`} data-tip={tip} aria-label={label} aria-pressed={state === 'front'} disabled={!panel} onClick={() => sideToggle(which)}>
            {SIDE_ICONS[which]}
            <span className="tool-window-label">{label}</span>
          </button>
        );
      })}
      <button ref={more} className="activity tool-window is-closed is-more" data-tip="More tool windows" aria-label="More tool windows" onClick={() => setOpen((o) => !o)}>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor">
          <circle cx="4" cy="9" r="1.4" />
          <circle cx="9" cy="9" r="1.4" />
          <circle cx="14" cy="9" r="1.4" />
        </svg>
      </button>
      {open && (
        <Popover anchorEl={more.current} onClose={() => setOpen(false)} menu>
          <MkMenu>
            <MkItem icon="build" label="Open Project…" onClick={run(() => void pickAndOpenProject(null, useStore.getState().homedir))} />
            <MkSub icon="history" label="Open Recent">
              {recents.length ? (
                recents.map((one) => <MkItem key={one.file} label={one.name} detail={one.file.split('/').slice(-3, -1).join('/')} onClick={run(() => void openAsProject(one.file))} />)
              ) : (
                <MkItem label="No recent projects" disabled onClick={() => {}} />
              )}
            </MkSub>
            {id && panel?.root && <MkItem icon="build" label="Project Structure…" shortcut="⌘;" onClick={run(() => openProjectStructure(panel.root!))} />}
            <MkSep />
            <MkItem icon="search" label="Search in Files" shortcut="⇧⌘F" disabled={!id} onClick={run(() => id && useStore.getState().patchPanel(id, { sideView: 'search', treeHidden: false }))} />
            <MkItem icon="usages" label="Find" onClick={run(() => toggle('usages'))} />
            <MkItem icon="git" label="Git" disabled={!id} onClick={run(() => id && void useStore.getState().openGit(id))} />
            <MkItem icon="terminal" label="Terminal" disabled={!id} onClick={run(() => id && void useStore.getState().togglePanelTerminal(id))} />
            <MkSep />
            <MkItem icon="debug" label="Debug" onClick={run(() => toggle('debug'))} />
            <MkItem icon="run" label="Services" onClick={run(() => toggle('services'))} />
            <MkSep />
            <MkItem icon="build" label="Extensions" onClick={run(() => useStore.getState().openExtensions())} />
            <MkItem icon="trash" label="Housekeeping" onClick={run(() => useStore.getState().openHousekeeping())} />
          </MkMenu>
        </Popover>
      )}
    </div>
  );
}

/*
 * The stripe belongs to code: shown while the pane in front is a code project
 * (a folder a language recognises as its project) or one of its tool windows,
 * and gone over a terminal, a monitor or a plain folder.
 */
const NO_FILES: never[] = [];
const NO_FORCED: Record<string, 'on' | 'off'> = {};
export function useCodeContext(): boolean {
  const front = useStore((s) => {
    const leaf = allLeaves(s.layout).find((one) => one.id === s.activeLeafId);
    return leaf?.active ? s.panels[leaf.active] ?? null : null;
  });
  const lastRoot = useStore((s) => {
    // A tool window in front still belongs to the project it was opened from.
    const files = Object.values(s.panels).find((panel) => panel.kind === 'files' && asFilePanel(panel)?.root);
    return files ? asFilePanel(files)?.root ?? '' : '';
  });
  const projectFiles = useStore((s) => s.extensions.workbench?.projectFiles ?? NO_FILES);
  const root = front?.kind === 'files' ? asFilePanel(front)?.root ?? '' : '';
  const forced = useStore((s) => s.settings.codeAssistance ?? NO_FORCED);
  const isProject = useIsBuildProject(root, projectFiles);
  const toolProject = useIsBuildProject(isToolPanel(front ?? undefined) ? lastRoot : '', projectFiles);
  if (!front) return false;
  const decide = (folder: string, detected: boolean) => (forced[folder] === 'on' ? true : forced[folder] === 'off' ? false : detected);
  if (front.kind === 'files') return Boolean(root) && decide(root, isProject);
  return isToolPanel(front) && decide(lastRoot, toolProject);
}

/** Code Assistance for one folder: Auto (what it is decides), On, or Off. */
export function CodeAssistanceButton({ panelId }: { panelId: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const projectFiles = useStore((s) => s.extensions.workbench?.projectFiles ?? NO_FILES);
  const detected = useIsBuildProject(root, projectFiles);
  const forced = useStore((s) => s.settings.codeAssistance?.[root] ?? null);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const on = forced === 'on' || (forced !== 'off' && detected);
  const set = (value: 'on' | 'off' | null) => {
    setOpen(false);
    const all = { ...(useStore.getState().settings.codeAssistance ?? {}) };
    if (value) all[root] = value;
    else delete all[root];
    useStore.getState().updateSettings({ codeAssistance: all });
  };
  if (!root) return null;
  return (
    <>
      <button
        ref={anchor}
        className={`files-tool${on ? ' is-on' : ''}`}
        aria-label="Code Assistance"
        title={`Code Assistance: ${on ? 'on' : 'off'}${forced ? ' (set for this folder)' : detected ? ' (a code project)' : ' (not a code project)'}`}
        onClick={() => setOpen((o) => !o)}
      >
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5.5 4 1.8 8l3.7 4M10.5 4l3.7 4-3.7 4" />
        </svg>
      </button>
      {open && (
        <Popover anchorEl={anchor.current} onClose={() => setOpen(false)} menu>
          <MkMenu>
            <div className="mk-heading">
              <span className="mk-heading-title">Code Assistance</span>
              <span className="mk-heading-detail">{root.split('/').pop()}</span>
            </div>
            <MkItem label="Auto" detail={detected ? 'a code project: on' : 'not a code project: off'} checked={!forced} onClick={() => set(null)} />
            <MkItem label="On for this folder" checked={forced === 'on'} onClick={() => set('on')} />
            <MkItem label="Off for this folder" checked={forced === 'off'} onClick={() => set('off')} />
          </MkMenu>
        </Popover>
      )}
    </>
  );
}

/** The stripe on its own, for when the sidebar is folded away: there over code, absent otherwise. */
export function CodeRail() {
  const code = useCodeContext();
  if (!code) return null;
  return (
    <nav className="tool-rail" aria-label="Tool windows">
      <ToolWindowTop />
      <span className="activity-spacer" />
      <ToolWindowButtons />
    </nav>
  );
}
