import { create } from 'zustand';
import type { DebugEvent } from '../global';
import { asFilePanel, useStore } from '../state/store';
import { allLeaves, leafOfTab } from '../state/layout';
import { clientFor, hasCapability, languageFor, languageRules } from './languages/host';
import { revealLine } from './editorReveal';
import { toolPanelOf } from './usages';
import { placeTool } from './toolDock';

/*
 * Breakpoints and the debugger, on the renderer's side.
 *
 * Breakpoints are kept per file (by line) and saved, so they are there the
 * next time. Each is sent to the debugger as the class its line belongs to,
 * which the language works out. When the program stops, the file is opened at
 * the line, the line is marked, and the Debug window shows the stack and the
 * variables.
 */

export interface Breakpoint {
  line: number;
  enabled: boolean;
}

export interface Frame {
  index: number;
  className: string;
  method: string;
  file: string;
  line: number | null;
  path?: string | null;
}

export interface Variable {
  name: string;
  value: string;
  kind: string;
  fields?: Array<{ name: string; value: string }>;
}

interface DebugState {
  breakpoints: Record<string, Breakpoint[]>;
  sessions: Record<string, { name: string; port?: number; dir?: string | null }>;
  active: string | null;
  paused: { runId: string; thread: string; className: string; method: string; line: number; path: string | null; reason: string } | null;
  frames: Frame[];
  frame: number;
  variables: Variable[];
  note: string | null;
  log: string[];
  evaluations: Array<{ expr: string; value: string }>;
  toggle(path: string, line: number): void;
  setEnabled(path: string, line: number, enabled: boolean): void;
  remove(path: string, line: number): void;
  moveAll(path: string, lines: Array<[number, number]>): void;
  clearAll(): void;
}

const KEY = 'st.breakpoints';
function saved(): Record<string, Breakpoint[]> {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

export const useDebug = create<DebugState>((set, get) => ({
  breakpoints: saved(),
  sessions: {},
  active: null,
  paused: null,
  frames: [],
  frame: 1,
  variables: [],
  note: null,
  log: [],
  evaluations: [],
  toggle(path, line) {
    const list = get().breakpoints[path] ?? [];
    const next = list.some((bp) => bp.line === line) ? list.filter((bp) => bp.line !== line) : [...list, { line, enabled: true }].sort((a, b) => a.line - b.line);
    set({ breakpoints: { ...get().breakpoints, [path]: next } });
  },
  setEnabled(path, line, enabled) {
    set({ breakpoints: { ...get().breakpoints, [path]: (get().breakpoints[path] ?? []).map((bp) => (bp.line === line ? { ...bp, enabled } : bp)) } });
  },
  remove(path, line) {
    set({ breakpoints: { ...get().breakpoints, [path]: (get().breakpoints[path] ?? []).filter((bp) => bp.line !== line) } });
  },
  /** Lines moved by an edit: [old, new] pairs, the rest kept. */
  moveAll(path, lines) {
    const map = new Map(lines);
    const list = (get().breakpoints[path] ?? []).map((bp) => ({ ...bp, line: map.get(bp.line) ?? bp.line }));
    const seen = new Set<number>();
    set({ breakpoints: { ...get().breakpoints, [path]: list.filter((bp) => (seen.has(bp.line) ? false : (seen.add(bp.line), true))) } });
  },
  clearAll() {
    set({ breakpoints: {} });
  },
}));

/* --- breakpoints → the debugger ---------------------------------------------- */

const classCache = new Map<string, { at: number; classes: Map<number, string | null> }>();

async function classesFor(path: string, lines: number[]): Promise<Map<number, string | null>> {
  const read = await window.api.lang.heads([{ path }]);
  const file = read.ok ? read.files[0] : null;
  const stamp = file?.mtimeMs ?? 0;
  const held = classCache.get(path);
  if (held && held.at === stamp && lines.every((line) => held.classes.has(line))) return held.classes;
  const rule = languageFor(path);
  const classes = new Map<number, string | null>(held?.at === stamp ? held.classes : []);
  if (rule && hasCapability(rule, 'classAt') && file?.text != null) {
    const answer = await clientFor(rule).request<Array<string | null>>('classAt', { path, text: file.text, lines }).catch(() => null);
    lines.forEach((line, i) => classes.set(line, answer?.[i] ?? null));
  }
  classCache.set(path, { at: stamp, classes });
  return classes;
}

let syncTimer: number | null = null;
async function syncNow() {
  const all = useDebug.getState().breakpoints;
  const list: Array<{ className: string; line: number }> = [];
  for (const [path, bps] of Object.entries(all)) {
    const lines = bps.filter((bp) => bp.enabled).map((bp) => bp.line);
    if (!lines.length) continue;
    const classes = await classesFor(path, lines);
    for (const line of lines) {
      const className = classes.get(line);
      if (className) list.push({ className, line });
    }
  }
  await window.api.debug.breakpoints(list);
}

/** Breakpoints saved, and sent to every attached debugger a moment after they change. */
useDebug.subscribe((state, before) => {
  if (state.breakpoints === before.breakpoints) return;
  localStorage.setItem(KEY, JSON.stringify(state.breakpoints));
  if (syncTimer) window.clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => void syncNow(), 250);
});

/* --- where a class lives ------------------------------------------------------ */

/** Found classes, per run folder and name. A miss is not kept: the folder may open, or the provider start, later. */
const located = new Map<string, string>();
async function pathOf(className: string, dir: string | null = null): Promise<string | null> {
  const outer = className.split('$')[0];
  const cacheKey = `${dir ?? ''}|${outer}`;
  if (located.has(cacheKey)) return located.get(cacheKey)!;
  const rule = languageRules().find((one) => hasCapability(one, 'locate'));
  if (!rule) return null;
  const tails = await clientFor(rule).request<string[]>('locate', { names: [outer] }).catch(() => []);
  const all = [...new Set(Object.values(useStore.getState().panels).map((panel) => asFilePanel(panel)?.root).filter(Boolean) as string[])];
  // The project the JVM was started from first, then the others.
  const ownsRun = (root: string) => Boolean(dir && (dir === root || dir.startsWith(`${root}/`) || root.startsWith(`${dir}/`)));
  const roots = [...all.filter(ownsRun), ...all.filter((root) => !ownsRun(root))];
  let found: string | null = null;
  for (const root of roots) {
    const answer = tails.length ? await window.api.lang.locate(root, tails) : null;
    found = answer?.paths[0] ?? null;
    if (found) break;
  }
  if (!found) {
    // Not the project's: the JDK's or a library's source.
    const library = await window.api.lang.librarySource([outer], null).catch(() => null);
    found = library?.ok ? library.path : null;
  }
  if (found) located.set(cacheKey, found);
  return found;
}

function filesPanelFor(path: string, dir: string | null = null): string | null {
  const state = useStore.getState();
  let best: { id: string; length: number } | null = null;
  for (const [id, panel] of Object.entries(state.panels)) {
    const root = asFilePanel(panel)?.root;
    if (root && path.startsWith(`${root}/`) && (!best || root.length > best.length)) best = { id, length: root.length };
  }
  if (best) return best.id;
  // A library's or the JDK's file: the folder of the run that stopped there, not whichever folder is first.
  if (dir) {
    const owner = Object.entries(state.panels).find(([, panel]) => {
      const root = asFilePanel(panel)?.root;
      return root && (dir === root || dir.startsWith(`${root}/`) || root.startsWith(`${dir}/`));
    });
    if (owner) return owner[0];
  }
  return Object.values(state.panels).find((panel) => panel.kind === 'files')?.id ?? null;
}

/** Show the Debug window under the folder, opening it the first time. */
export function showDebugPanel(filesPanelId: string | null) {
  const store = useStore.getState();
  const root = filesPanelId ? asFilePanel(store.panels[filesPanelId])?.root ?? '' : '';
  const existing = toolPanelOf(store.panels, 'debug', root);
  if (existing && placeTool(filesPanelId, existing.id)) return;
  if (existing && allLeaves(store.layout).some((leaf) => leaf.tabs.includes(existing.id))) {
    const leaf = leafOfTab(store.layout, existing.id);
    if (leaf) store.focusPanel(leaf.id, existing.id);
    return;
  }
  store.openToolPanel('debug', root || undefined);
  const after = useStore.getState();
  const opened = toolPanelOf(after.panels, 'debug', root);
  if (opened && placeTool(filesPanelId, opened.id, true)) return;
  const filesLeaf = filesPanelId ? leafOfTab(after.layout, filesPanelId) : null;
  // Beside Services when it is open, the way IntelliJ stacks its bottom windows; under the folder otherwise.
  const services = Object.values(after.panels).find((panel) => panel.kind === 'extension' && panel.viewId === 'spring-boot' && (!root || panel.root === root));
  const servicesLeaf = services ? leafOfTab(after.layout, services.id) : null;
  if (opened && servicesLeaf) after.moveTab(opened.id, servicesLeaf.id, 'center');
  else if (opened && filesLeaf) after.moveTab(opened.id, filesLeaf.id, 'bottom');
}

/* --- driving it ------------------------------------------------------------------- */

export async function debugAction(action: 'resume' | 'over' | 'into' | 'out' | 'detach') {
  const runId = useDebug.getState().paused?.runId ?? useDebug.getState().active ?? undefined;
  if (action !== 'detach') useDebug.setState({ paused: null, frames: [], variables: [] });
  await window.api.debug.command({ runId, action });
}

export async function refreshStack() {
  const paused = useDebug.getState().paused;
  if (!paused) return;
  const [frames, locals] = await Promise.all([
    window.api.debug.command({ runId: paused.runId, action: 'frames' }),
    window.api.debug.command({ runId: paused.runId, action: 'locals' }),
  ]);
  const withPaths = await Promise.all((frames.frames ?? []).map(async (frame) => ({ ...frame, path: frame.className.startsWith('java.') || frame.className.startsWith('jdk.') || frame.className.startsWith('sun.') ? null : await pathOf(frame.className, runDir(paused.runId)) })));
  useDebug.setState({ frames: withPaths, frame: 1, variables: locals.variables ?? [], note: locals.note ?? null });
}

/** Pick a frame of the stack: its variables, and its line in the editor. */
export async function selectFrame(index: number) {
  const state = useDebug.getState();
  if (!state.paused || index === state.frame) return;
  const delta = index - state.frame;
  await window.api.debug.command({ runId: state.paused.runId, action: delta > 0 ? 'up' : 'down', count: Math.abs(delta) });
  const locals = await window.api.debug.command({ runId: state.paused.runId, action: 'locals' });
  useDebug.setState({ frame: index, variables: locals.variables ?? [], note: locals.note ?? null });
  const frame = state.frames.find((one) => one.index === index);
  if (frame?.path && frame.line) openAt(frame.path, frame.line);
}

export async function expandVariable(name: string) {
  const paused = useDebug.getState().paused;
  if (!paused) return;
  const answer = await window.api.debug.command({ runId: paused.runId, action: 'dump', expr: name });
  useDebug.setState({ variables: useDebug.getState().variables.map((v) => (v.name === name ? { ...v, fields: answer.fields ?? [] } : v)) });
}

export async function evaluate(expr: string) {
  const paused = useDebug.getState().paused;
  if (!paused || !expr.trim()) return;
  const answer = await window.api.debug.command({ runId: paused.runId, action: 'eval', expr });
  useDebug.setState({ evaluations: [{ expr, value: answer.value ?? answer.error ?? '' }, ...useDebug.getState().evaluations].slice(0, 30) });
}

function runDir(runId: string | undefined): string | null {
  return (runId && useDebug.getState().sessions[runId]?.dir) || null;
}

function openAt(path: string, line: number) {
  const panelId = filesPanelFor(path, runDir(useDebug.getState().paused?.runId));
  if (!panelId) return;
  void useStore.getState().openFile(panelId, path).then(() => revealLine(path, line));
}

/* --- what the debugger says ------------------------------------------------------- */

let listening = false;
/*
 * F9 resume, F8 step over, ⇧F8 step out, F7 step into — once for the app,
 * while a program is paused. Kept here rather than in each Debug window: with
 * one per project, two on screen stepped twice per key.
 */
function onDebugKey(event: KeyboardEvent) {
  if (!useDebug.getState().paused) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.('input, textarea, .xterm')) return;
  const map: Record<string, Parameters<typeof debugAction>[0]> = { F9: 'resume', F8: event.shiftKey ? 'out' : 'over', F7: 'into' };
  const action = map[event.key];
  if (!action) return;
  event.preventDefault();
  void debugAction(action);
}

export function listenToDebugger() {
  if (listening) return;
  listening = true;
  window.addEventListener('keydown', onDebugKey, true);
  void window.api.debug.sessions().then((answer) => {
    const sessions: DebugState['sessions'] = {};
    for (const one of answer.sessions ?? []) sessions[one.runId] = { name: one.name, port: one.port, dir: one.dir ?? null };
    useDebug.setState({ sessions, active: answer.sessions?.[0]?.runId ?? null });
  });
  // Breakpoints made before this launch reach whatever is attached.
  void syncNow();
  window.api.debug.onEvent((event: DebugEvent) => {
    const state = useDebug.getState();
    if (event.type === 'attached') {
      useDebug.setState({ sessions: { ...state.sessions, [event.runId]: { name: event.name ?? 'JVM', port: event.port, dir: event.dir ?? null } }, active: event.runId, log: [...state.log, `Connected to ${event.name ?? 'the JVM'} on :${event.port}`].slice(-200) });
      void syncNow();
    } else if (event.type === 'detached') {
      const sessions = { ...state.sessions };
      delete sessions[event.runId];
      useDebug.setState({
        sessions,
        active: state.active === event.runId ? (Object.keys(sessions)[0] ?? null) : state.active,
        paused: state.paused?.runId === event.runId ? null : state.paused,
        log: [...state.log, `Disconnected from ${event.name ?? 'the JVM'}`].slice(-200),
      });
    } else if (event.type === 'paused' && event.className && event.line) {
      void (async () => {
        const path = await pathOf(event.className!, event.dir ?? null);
        useDebug.setState({
          active: event.runId,
          paused: { runId: event.runId, thread: event.thread ?? '', className: event.className!, method: event.method ?? '', line: event.line!, path, reason: event.reason ?? '' },
        });
        const panelId = path ? filesPanelFor(path, event.dir ?? null) : null;
        showDebugPanel(panelId);
        if (path) openAt(path, event.line!);
        window.focus();
        await refreshStack();
      })();
    } else if (event.type === 'resumed') {
      if (state.paused?.runId === event.runId) useDebug.setState({ paused: null, frames: [], variables: [] });
    } else if (event.type === 'output' && event.text?.trim()) {
      useDebug.setState({ log: [...state.log, event.text.trim()].slice(-200) });
    } else if (event.type === 'error') {
      useDebug.setState({ log: [...state.log, event.message ?? 'The debugger failed.'].slice(-200) });
    }
  });
}
