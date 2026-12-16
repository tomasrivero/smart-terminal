import { useEffect, useState } from 'react';
import type { BuildTask } from '../global';
import { GREEN_FOR_MS, buildTook } from '../lib/buildStatus';

/** Whether a build still deserves a mark: running, failed, or green until it goes stale. */
export function useMarked(task: BuildTask | null): BuildTask | null {
  const [, tick] = useState(0);
  const left = task?.status === 'done' && task.endedAt ? task.endedAt + GREEN_FOR_MS - Date.now() : null;
  useEffect(() => {
    if (left === null || left <= 0) return;
    const timer = window.setTimeout(() => tick((n) => n + 1), left + 50);
    return () => window.clearTimeout(timer);
  }, [left]);
  if (!task || task.status === 'cancelled') return null;
  if (task.status === 'done' && (left === null || left <= 0)) return null;
  return task;
}

export function buildWords(task: BuildTask) {
  return task.status === 'running'
    ? `${task.title} — building…`
    : task.status === 'done'
      ? `${task.title} — build successful in ${buildTook(task)}`
      : `${task.title} — build failed after ${buildTook(task)}`;
}

/** A module's build, beside its name in the tree: a spinner, a green tick or a red cross. */
export function BuildMark({ task, onClick }: { task: BuildTask | null; onClick?: () => void }) {
  const shown = useMarked(task);
  if (!shown) return null;
  return (
    <span
      className={`build-mark is-${shown.status}`}
      title={buildWords(shown)}
      aria-label={buildWords(shown)}
      onClick={onClick ? (event) => { event.stopPropagation(); onClick(); } : undefined}
    >
      {shown.status === 'running' ? (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M8 2a6 6 0 1 1-6 6" /></svg>
      ) : shown.status === 'done' ? (
        <svg width="12" height="12" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="m4.8 8.2 2.2 2.2 4.2-4.6" fill="none" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="m5.5 5.5 5 5m0-5-5 5" fill="none" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" /></svg>
      )}
    </span>
  );
}
