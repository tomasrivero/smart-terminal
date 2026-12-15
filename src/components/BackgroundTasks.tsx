import { useEffect, useRef, useState } from 'react';
import type { BuildTask } from '../global';
import { useProjectEpoch } from '../lib/languages/analysisStore';
import { forgetDescriptions } from '../lib/languages/explorer';

/**
 * Background Tasks: the builds the app is running — Build Module, a Maven
 * sync — each with its bar, what it is doing now, and a way to stop it, the
 * way an IDE shows them in the corner of its window. Several run at once.
 */
export function BackgroundTasks() {
  const [tasks, setTasks] = useState<BuildTask[]>([]);
  const [open, setOpen] = useState(false);
  const [looking, setLooking] = useState<string | null>(null);

  useEffect(() => {
    void window.api.tasks.list().then((answer) => setTasks(answer.tasks ?? []));
    return window.api.tasks.onChanged((task) => {
      setTasks((prev) => {
        if ('gone' in task && task.gone) return prev.filter((t) => t.id !== task.id);
        const full = task as BuildTask;
        const before = prev.find((t) => t.id === full.id);
        // A build that may have changed the project's shape: the views read it again.
        if (before?.status === 'running' && full.status !== 'running' && full.reload) {
          forgetDescriptions();
          useProjectEpoch.getState().bump();
        }
        const rest = prev.filter((t) => t.id !== full.id);
        return [full, ...rest].sort((a, b) => b.startedAt - a.startedAt);
      });
    });
  }, []);

  const running = tasks.filter((t) => t.status === 'running');
  if (!tasks.length) return null;
  const lead = running[0] ?? tasks[0];

  return (
    <div className="bg-tasks">
      {open && (
        <div className="bg-tasks-panel" role="dialog" aria-label="Background Tasks">
          <div className="bg-tasks-head">
            <span>Background Tasks</span>
            <button className="bg-tasks-x" aria-label="Hide" onClick={() => setOpen(false)}>—</button>
          </div>
          <div className="bg-tasks-list">
            {tasks.map((task) => (
              <TaskRow key={task.id} task={task} looking={looking === task.id} onLook={() => setLooking(looking === task.id ? null : task.id)} />
            ))}
          </div>
        </div>
      )}
      <button className={`bg-tasks-pill is-${lead.status}`} onClick={() => setOpen((o) => !o)} title="Background Tasks">
        <span className="bg-tasks-title">{describe(lead)}</span>
        {lead.status === 'running' && <Bar task={lead} small />}
        {running.length > 1 && <span className="bg-tasks-more">+{running.length - 1}</span>}
        {lead.status !== 'running' && <span className="bg-tasks-state">{word(lead)}</span>}
      </button>
    </div>
  );
}

function describe(task: BuildTask) {
  if (task.status !== 'running') return task.title;
  return `${task.title}${task.module ? ` — ${task.module}` : ''}`;
}

function word(task: BuildTask) {
  if (task.status === 'done') return task.result === 'failure' ? 'failed' : 'done';
  if (task.status === 'cancelled') return 'cancelled';
  if (task.status === 'failed') return 'failed';
  return '';
}

function Bar({ task, small = false }: { task: BuildTask; small?: boolean }) {
  // A reactor says how far along it is; a single module only that it is going.
  const known = task.total > 0;
  const pct = known ? Math.min(100, Math.round((task.done / task.total) * 100)) : 0;
  return (
    <span className={`bg-bar${small ? ' is-small' : ''}${known ? '' : ' is-busy'}`}>
      <span style={known ? { width: `${Math.max(4, pct)}%` } : undefined} />
    </span>
  );
}

function TaskRow({ task, looking, onLook }: { task: BuildTask; looking: boolean; onLook(): void }) {
  const [lines, setLines] = useState<string[]>([]);
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (!looking) return;
    let alive = true;
    const read = () => void window.api.tasks.output(task.id).then((answer) => alive && setLines(answer.lines ?? []));
    read();
    const timer = task.status === 'running' ? window.setInterval(read, 700) : null;
    return () => {
      alive = false;
      if (timer) window.clearInterval(timer);
    };
  }, [looking, task.id, task.status]);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);
  const seconds = Math.round(((task.endedAt ?? Date.now()) - task.startedAt) / 1000);
  return (
    <div className={`bg-task is-${task.status}`}>
      <div className="bg-task-top">
        <span className="bg-task-title" title={`${task.command}\n${task.cwd}`}>{task.title}</span>
        {task.status === 'running' ? (
          <button className="bg-task-btn" title="Cancel" aria-label="Cancel" onClick={() => void window.api.tasks.cancel(task.id)}>✕</button>
        ) : (
          <button className="bg-task-btn" title="Dismiss" aria-label="Dismiss" onClick={() => void window.api.tasks.dismiss(task.id)}>✕</button>
        )}
      </div>
      {task.status === 'running' ? <Bar task={task} /> : null}
      <div className="bg-task-sub">
        {task.status === 'running'
          ? `${task.stage ?? 'Starting…'}${task.total ? ` [${Math.min(task.done + 1, task.total)}/${task.total}]` : ''}`
          : `${word(task)} in ${seconds}s${task.error ? ` — ${task.error}` : ''}`}
        <button className="link-btn" onClick={onLook}>{looking ? 'hide output' : 'output'}</button>
      </div>
      {looking && <pre ref={box} className="bg-task-out">{lines.slice(-300).join('\n')}</pre>}
    </div>
  );
}
