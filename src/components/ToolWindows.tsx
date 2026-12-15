import { useStore } from '../state/store';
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

function toggle(tool: Tool) {
  const store = useStore.getState();
  const panel = panelOf(tool);
  if (panel) {
    if (store.minimized.some((entry) => entry.sessionId === panel.id)) {
      store.restoreMinimized(panel.id);
      return;
    }
    const leaf = leafOfTab(store.layout, panel.id);
    if (leaf && leaf.active === panel.id) {
      store.minimizeSession(panel.id);
      return;
    }
    if (leaf) {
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
