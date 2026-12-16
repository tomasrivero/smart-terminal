import { asFilePanel, useStore } from '../state/store';
import { allLeaves, allTabs, insertTab, leafOfTab, removeTab } from '../state/layout';

/*
 * The strip at the foot of a code folder where its tool windows live —
 * Services, Find, Debug — as tabs, the way IntelliJ docks them. A tool can be
 * taken out into the workbench (a pane of its own, moved anywhere) and put
 * back in.
 */

type State = ReturnType<typeof useStore.getState>;

function inWorkbench(state: State, toolId: string) {
  return allTabs(state.layout).includes(toolId) || state.minimized.some((entry) => entry.sessionId === toolId);
}

/** The folder whose strip holds this tool, if it is docked. */
export function dockOwner(toolId: string, state: State = useStore.getState()): string | null {
  if (inWorkbench(state, toolId)) return null;
  for (const [id, panel] of Object.entries(state.panels)) if (asFilePanel(panel)?.dockTools?.includes(toolId)) return id;
  return null;
}

/** Whether a folder shows a stripe, and so has a strip to dock into. */
export function hasDock(filesId: string | null): boolean {
  return Boolean(filesId && document.querySelector(`[data-stripe-for="${CSS.escape(filesId)}"]`));
}

/** Into the folder's strip, in front: out of the workbench if it was there. */
export function dockTool(filesId: string, toolId: string) {
  useStore.setState((prev) => {
    const files = asFilePanel(prev.panels[filesId]);
    if (!files || !prev.panels[toolId]) return prev;
    const panels = { ...prev.panels };
    // Docked in one folder only.
    for (const [id, panel] of Object.entries(panels)) {
      const other = asFilePanel(panel);
      if (id !== filesId && other?.dockTools?.includes(toolId)) panels[id] = { ...other, dockTools: other.dockTools.filter((one) => one !== toolId), dockShown: other.dockShown === toolId ? null : other.dockShown };
    }
    panels[filesId] = { ...files, dockTools: [...new Set([...(files.dockTools ?? []), toolId])], dockShown: toolId };
    const layout = allTabs(prev.layout).includes(toolId) ? removeTab(prev.layout, toolId) : prev.layout;
    const leaves = allLeaves(layout);
    const activeLeafId = leaves.some((leaf) => leaf.id === prev.activeLeafId) ? prev.activeLeafId : (leafOfTab(layout, filesId)?.id ?? leaves[0]?.id ?? '');
    return { panels, layout, activeLeafId, minimized: prev.minimized.filter((entry) => entry.sessionId !== toolId) };
  });
  // Saved with the workspace, like any change to a panel.
  useStore.getState().patchPanel(filesId, {});
}

/** The folder's own terminal, as a tab of its strip beside Services and Find. Not a panel: the folder's shell. */
export const DOCK_TERMINAL = '@terminal';

/** The stripe's Terminal button: open it into the strip, bring it forward, or fold the strip. */
export async function toggleDockTerminal(filesId: string) {
  const files = asFilePanel(useStore.getState().panels[filesId]);
  if (!files) return;
  if (!files.terminalId) {
    await useStore.getState().togglePanelTerminal(filesId);
    return;
  }
  toggleDocked(filesId, DOCK_TERMINAL);
}

/** Git, the same way: a tab of the strip, not of the editor. */
export const DOCK_GIT = '@git';

export async function toggleDockGit(filesId: string) {
  const files = asFilePanel(useStore.getState().panels[filesId]);
  if (!files) return;
  if (!files.gitOpen) {
    await useStore.getState().openGit(filesId);
    return;
  }
  toggleDocked(filesId, DOCK_GIT);
}

/** What the strip shows once one of its tabs goes: the last tool still there. */
function nextShown(filesId: string, going: string) {
  const files = asFilePanel(useStore.getState().panels[filesId]);
  if (!files || files.dockShown !== going) return;
  const tools = (files.dockTools ?? []).filter((id) => useStore.getState().panels[id]);
  const rest = [...tools, ...(files.terminalId ? [DOCK_TERMINAL] : []), ...(files.gitOpen ? [DOCK_GIT] : [])].filter((id) => id !== going);
  useStore.getState().patchPanel(filesId, { dockShown: rest[rest.length - 1] ?? null });
}

export function closeDockGit(filesId: string) {
  nextShown(filesId, DOCK_GIT);
  useStore.getState().closeGit(filesId);
}

/** Its tab's cross: the shell is closed, as the terminal's own cross always did. */
export function closeDockTerminal(filesId: string) {
  const files = asFilePanel(useStore.getState().panels[filesId]);
  if (!files?.terminalId) return;
  nextShown(filesId, DOCK_TERMINAL);
  void useStore.getState().togglePanelTerminal(filesId);
}

/** Bring a docked tool to the front of its strip, or fold the strip when it already is. */
export function toggleDocked(filesId: string, toolId: string) {
  const files = asFilePanel(useStore.getState().panels[filesId]);
  if (!files) return;
  useStore.getState().patchPanel(filesId, { dockShown: files.dockShown === toolId ? null : toolId });
}

export function showDocked(filesId: string, toolId: string) {
  useStore.getState().patchPanel(filesId, { dockShown: toolId });
}

/** Close a tab of the strip: the window goes, as closing its tab anywhere does. */
export function closeDocked(filesId: string, toolId: string) {
  const files = asFilePanel(useStore.getState().panels[filesId]);
  if (!files) return;
  nextShown(filesId, toolId);
  useStore.getState().patchPanel(filesId, { dockTools: (files.dockTools ?? []).filter((one) => one !== toolId) });
  useStore.setState((prev) => {
    const panels = { ...prev.panels };
    delete panels[toolId];
    return { panels };
  });
}

/** Out of the folder, into the workbench: a pane under the folder, to be moved anywhere from there. */
export function undockTool(filesId: string, toolId: string) {
  const state = useStore.getState();
  const files = asFilePanel(state.panels[filesId]);
  const filesLeaf = leafOfTab(state.layout, filesId);
  if (!files || !filesLeaf) return;
  nextShown(filesId, toolId);
  state.patchPanel(filesId, { dockTools: (files.dockTools ?? []).filter((one) => one !== toolId) });
  useStore.setState((prev) => ({ layout: insertTab(prev.layout, filesLeaf.id, toolId), activeLeafId: filesLeaf.id }));
  useStore.getState().moveTab(toolId, filesLeaf.id, 'bottom');
}

/** The folder a tool window belongs to: the one open on its project. */
export function folderOfTool(toolId: string): string | null {
  const state = useStore.getState();
  const tool = state.panels[toolId] as { root?: string } | undefined;
  const root = tool?.root ?? '';
  if (!root) return null;
  return Object.values(state.panels).find((panel) => panel.kind === 'files' && asFilePanel(panel)?.root === root)?.id ?? null;
}

/**
 * Where a tool window goes when something opens it — a run, a search, a stop
 * at a breakpoint: into its folder's strip, unless it was taken out into the
 * workbench, where it is brought forward instead.
 */
export function placeTool(filesId: string | null, toolId: string, fresh = false): boolean {
  const state = useStore.getState();
  const owner = dockOwner(toolId, state);
  if (owner) {
    showDocked(owner, toolId);
    return true;
  }
  // Taken out on purpose: it stays out. Only one just made goes into the strip.
  if (inWorkbench(state, toolId) && !fresh) return false;
  if (!filesId || !hasDock(filesId)) return false;
  dockTool(filesId, toolId);
  return true;
}
