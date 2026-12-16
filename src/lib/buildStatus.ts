import { create } from 'zustand';
import type { BuildTask } from '../global';

/*
 * The builds running and run, known everywhere at once: the Build window, its
 * stripe button, the module's row in the tree. A build that finished out of
 * sight is still told — green when it went through, red when it did not — so
 * nobody finds out late that the module they are about to run never built.
 */

interface Origin {
  /** The folder it was asked in. */
  panelId: string;
  /** The module it builds — not always where it runs: a module of a reactor is built from the root with `-pl`. */
  module: string;
}

interface BuildStatus {
  tasks: BuildTask[];
  origins: Record<string, Origin>;
}

export const useBuildStatus = create<BuildStatus>(() => ({ tasks: [], origins: {} }));

/** Where a build started from this app came from: its folder and its module. */
export function rememberBuild(taskId: string, origin: Origin) {
  useBuildStatus.setState((s) => ({ origins: { ...s.origins, [taskId]: origin } }));
}

let started = false;
const endListeners = new Set<(task: BuildTask) => void>();

/** Starts listening, once, the first time anything asks. */
export function watchBuilds() {
  if (started || typeof window === 'undefined' || !window.api?.tasks) return;
  started = true;
  void window.api.tasks.list().then((answer) => {
    const known = new Map(useBuildStatus.getState().tasks.map((t) => [t.id, t]));
    for (const task of answer.tasks ?? []) if (!known.has(task.id)) known.set(task.id, task);
    useBuildStatus.setState({ tasks: [...known.values()] });
  });
  window.api.tasks.onChanged((task) => {
    const prev = useBuildStatus.getState().tasks;
    if ('gone' in task && task.gone) {
      useBuildStatus.setState({ tasks: prev.filter((t) => t.id !== task.id) });
      return;
    }
    const full = task as BuildTask;
    const before = prev.find((t) => t.id === full.id);
    useBuildStatus.setState({ tasks: [full, ...prev.filter((t) => t.id !== full.id)] });
    if (full.status !== 'running' && (!before || before.status === 'running')) for (const fn of endListeners) fn(full);
  });
}

/** Told when a build ends: done, failed or cancelled. */
export function onBuildEnded(fn: (task: BuildTask) => void) {
  watchBuilds();
  endListeners.add(fn);
  return () => void endListeners.delete(fn);
}

export const inProject = (task: BuildTask, root: string) =>
  Boolean(root) && (task.cwd === root || task.cwd.startsWith(`${root}/`) || root.startsWith(`${task.cwd}/`));

/** This folder's build: run in its project, or asked from it — a sibling module the root pom lists. */
export function belongsTo(task: BuildTask, root: string, panelId?: string) {
  const origin = useBuildStatus.getState().origins[task.id];
  return (panelId !== undefined && origin?.panelId === panelId) || inProject(task, root);
}

const newestOf = (tasks: BuildTask[], keep: (task: BuildTask) => boolean) => {
  let best: BuildTask | null = null;
  for (const task of tasks) if (keep(task) && (!best || task.startedAt > best.startedAt)) best = task;
  return best;
};

/** The project's newest build. */
export function useProjectBuild(root: string | null | undefined, panelId?: string): BuildTask | null {
  watchBuilds();
  return useBuildStatus((s) => (root ? newestOf(s.tasks, (task) => (panelId !== undefined && s.origins[task.id]?.panelId === panelId) || inProject(task, root)) : null));
}

/** The module a build is of: as it was asked, or where it ran — unless it ran a reactor's `-pl` from the root, which is not the root's. */
function moduleOf(task: BuildTask, origins: Record<string, Origin>) {
  return origins[task.id]?.module ?? (/(^|\s)-pl\s/.test(task.command) ? null : task.cwd);
}

/** The newest build run in this very folder: a module's own. */
export function useModuleBuild(dir: string | null | undefined): BuildTask | null {
  watchBuilds();
  return useBuildStatus((s) => (dir ? newestOf(s.tasks, (task) => moduleOf(task, s.origins) === dir) : null));
}

/** How long a successful build stays marked green: long enough to be seen, not so long it goes stale. */
export const GREEN_FOR_MS = 10 * 60_000;

export function buildTook(task: BuildTask) {
  const ms = (task.endedAt ?? Date.now()) - task.startedAt;
  return ms < 60_000 ? `${Math.max(0, Math.round(ms / 100) / 10)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}
