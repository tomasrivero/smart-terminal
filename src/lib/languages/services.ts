import { useStore, asFilePanel } from '../../state/store';
import { placeTool } from '../toolDock';
import { allLeaves, leafOfTab } from '../../state/layout';

/**
 * Services: the applications of a folder, run the way IntelliJ's Services
 * window runs them — what the Spring Boot extension already does, docked
 * under the editor instead of being a tab somewhere else.
 *
 * The runs belong to the app, not to the panel showing them, so starting one
 * from here (the ▶ beside a `main`) and watching it there are the same run.
 */

/** The Spring Boot extension's view, when it is installed and on. */
function servicesView() {
  return useStore.getState().extensions.panels.find((panel) => panel.from === 'spring-boot' && !panel.error) ?? null;
}

export function servicesAvailable(): boolean {
  return Boolean(servicesView());
}

/** The Databases extension's view, when it is installed and on. */
function databasesView() {
  return useStore.getState().extensions.panels.find((panel) => panel.from === 'databases' && !panel.error) ?? null;
}

export function databasesAvailable(): boolean {
  return Boolean(databasesView());
}

/** Open the Services window under the files panel, or bring it forward. Null on success, else why not. */
export function openServices(filesPanelId: string): string | null {
  const view = servicesView();
  if (!view) return 'Install the Spring Boot extension to run services from here.';
  return openFolderView(filesPanelId, view.id);
}

/**
 * The folder's Database window, as IntelliJ's: the Databases extension docked
 * at the foot of the folder. Its button in the activity bar still opens it
 * anywhere else; this one belongs to the folder.
 */
export function openDatabases(filesPanelId: string): string | null {
  const view = databasesView();
  if (!view) return 'Install the Databases extension to browse databases from here.';
  return openFolderView(filesPanelId, view.id);
}

/** The JavaScript extension's view: Angular, npm and Node applications, the frontend's Services. */
function javascriptView() {
  return useStore.getState().extensions.panels.find((panel) => panel.from === 'javascript' && !panel.error) ?? null;
}

export function javascriptAvailable(): boolean {
  return Boolean(javascriptView());
}

/** The folder's JavaScript window: its Angular, npm and Node applications, docked at its foot. */
export function openJavaScript(filesPanelId: string): string | null {
  const view = javascriptView();
  if (!view) return 'Install the JavaScript extension to run Angular, npm and Node applications from here.';
  return openFolderView(filesPanelId, view.id);
}

/** An extension's view opened for a folder, docked under it, or brought forward where it already is. */
function openFolderView(filesPanelId: string, viewId: string): string | null {
  const store = useStore.getState();
  const files = asFilePanel(store.panels[filesPanelId]);
  const root = files?.root ?? null;
  const view = { id: viewId };
  if (!root) return 'Open a folder first.';
  const existing = Object.values(store.panels).find((panel) => panel.kind === 'extension' && panel.viewId === view.id && panel.root === root);
  // Docked in the folder: brought to the front of its strip.
  if (existing && placeTool(filesPanelId, existing.id)) return null;
  const placed = existing ? allLeaves(store.layout).some((leaf) => leaf.tabs.includes(existing.id)) : false;
  if (existing && placed) {
    const leaf = leafOfTab(store.layout, existing.id);
    if (leaf) store.focusPanel(leaf.id, existing.id);
    return null;
  }
  store.openExtensionView(view.id, root);
  const after = useStore.getState();
  const opened = Object.values(after.panels).find((panel) => panel.kind === 'extension' && panel.viewId === view.id && panel.root === root);
  if (opened && placeTool(filesPanelId, opened.id, true)) return null;
  const filesLeaf = leafOfTab(after.layout, filesPanelId);
  // Below the folder it belongs to, the way a Services window sits under the editor.
  if (opened && filesLeaf) after.moveTab(opened.id, filesLeaf.id, 'bottom');
  return null;
}

/**
 * Start the application in `dir` from this folder, with what was saved for it
 * (profile, JDK, arguments), and show Services. The Spring Boot extension's
 * own discovery decides whether `dir` is an application of this folder.
 */
export async function runService(filesPanelId: string, dir: string, { debug = false } = {}): Promise<string | null> {
  const root = asFilePanel(useStore.getState().panels[filesPanelId])?.root ?? null;
  if (!root) return 'Open a folder first.';
  if (!servicesAvailable()) return 'Install the Spring Boot extension to run services from here.';
  const problem = openServices(filesPanelId);
  if (problem) return problem;
  const configs = (await window.api.spring.call('configs', { root })) as { ok: boolean; configs?: Record<string, unknown> };
  const config = { ...((configs.ok ? configs.configs?.[dir] : null) ?? {}), listed: true } as Record<string, unknown>;
  // Run is added: the service stays in Services after it stops, the way a run configuration does.
  await window.api.spring.call('saveConfig', { root, app: dir, config }).catch(() => null);
  const started = (await window.api.spring.call('start', { root, app: { dir }, config, debug })) as { ok: boolean; error?: string };
  return started.ok ? null : (started.error ?? 'It could not be started.');
}

/** The module a source file belongs to: the nearest folder above it with a build file, as the explorer probed it. */
export function moduleOf(path: string): string | null {
  const at = path.indexOf('/src/');
  return at > 0 ? path.slice(0, at) : null;
}
