import { useEffect, useMemo, useRef, useState } from 'react';
import type { BuildTask } from '../global';
import { asFilePanel, useStore } from '../state/store';
import { revealLine } from '../lib/editorReveal';
import { belongsTo, rememberBuild, useBuildStatus } from '../lib/buildStatus';

/*
 * IntelliJ's Build window, docked at the foot of a folder: the builds run on
 * this project — Build Module, Rebuild, tests, an install — newest first, and
 * the one picked with its output as it comes. Errors are red, and a file and
 * line in them opens there. Started from a menu, the window opens by itself,
 * so a build is never something that ran out of sight.
 */

/** `/abs/File.java:[47,38]` (Maven), `/abs/File.java:47:` (javac, Gradle), `File.kt: (12, 5)` (Kotlin). */
const LOCATION = /(\/[^\s:[\]()]+\.(?:java|kt|kts|groovy|scala|xml|properties|yml|yaml))(?::\[(\d+)(?:,(\d+))?\]|:(\d+)(?::(\d+))?|: \((\d+), (\d+)\))/;

export function locationIn(line: string): { file: string; line: number; column: number | null; at: number; length: number } | null {
  const match = LOCATION.exec(line);
  if (!match) return null;
  const row = Number(match[2] ?? match[4] ?? match[6]);
  const column = match[3] ?? match[5] ?? match[7];
  return { file: match[1], line: row, column: column ? Number(column) : null, at: match.index, length: match[0].length };
}


function seconds(task: BuildTask, now: number) {
  const ms = (task.endedAt ?? now) - task.startedAt;
  return ms < 60_000 ? `${Math.max(0, Math.round(ms / 100) / 10)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

export function BuildWindow({ panelId, actions }: { panelId: string; actions?: React.ReactNode }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? '');
  const [tasks, setTasks] = useState<BuildTask[]>([]);
  const origins = useBuildStatus((s) => s.origins);
  const [picked, setPicked] = useState<string | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [now, setNow] = useState(Date.now());
  const outRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useEffect(() => {
    void window.api.tasks.list().then((answer) => setTasks(answer.tasks ?? []));
    return window.api.tasks.onChanged((task) => {
      setTasks((prev) => {
        if ('gone' in task && task.gone) return prev.filter((t) => t.id !== task.id);
        const full = task as BuildTask;
        return [full, ...prev.filter((t) => t.id !== full.id)];
      });
    });
  }, []);

  const mine = useMemo(() => tasks.filter((task) => belongsTo(task, root, panelId)).sort((a, b) => b.startedAt - a.startedAt), [tasks, root, panelId, origins]);
  // The newest build is the one shown, until another is picked; a new one taking over when it starts.
  const newest = mine[0]?.id ?? null;
  const lastNewest = useRef<string | null>(null);
  useEffect(() => {
    if (newest && newest !== lastNewest.current) {
      lastNewest.current = newest;
      setPicked(newest);
      follow.current = true;
    }
  }, [newest]);
  const current = mine.find((task) => task.id === picked) ?? mine[0] ?? null;

  // Its output: read as it grows while running, once more when it ends.
  useEffect(() => {
    if (!current) {
      setLines([]);
      return;
    }
    let alive = true;
    const read = () => void window.api.tasks.output(current.id).then((answer) => alive && setLines(answer.lines ?? []));
    read();
    if (current.status !== 'running') return () => void (alive = false);
    const timer = window.setInterval(() => {
      read();
      setNow(Date.now());
    }, 600);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [current?.id, current?.status]);

  useEffect(() => {
    const el = outRef.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const open = (file: string, line: number, column: number | null) => {
    revealLine(file, line, column);
    void useStore.getState().openFile(panelId, file);
  };

  const rerun = (task: BuildTask) => {
    const [word, ...args] = task.command.split(' ');
    const tool = word === 'gradle' ? 'gradle' : 'mvn';
    void window.api.tasks.start({ tool, args, cwd: task.cwd, title: task.title }).then((answer) => {
      const origin = useBuildStatus.getState().origins[task.id];
      if (answer.ok && answer.task && origin) rememberBuild(answer.task.id, origin);
      if (!answer.ok) setLines((prev) => [...prev, `[app] ${answer.error ?? 'It could not start again.'}`]);
    });
  };

  const errors = lines.filter((line) => /^\[ERROR\]|error:|FAILURE|BUILD FAILED/.test(line)).length;

  return (
    <div className="bw">
      <div className="bw-head">
        <span className="bw-title">Build</span>
        {current && (
          <span className={`bw-status is-${current.status}`}>
            {current.status === 'running' ? 'Building…' : current.status === 'done' ? 'Build successful' : current.status === 'failed' ? `Build failed${errors ? ` · ${errors} error line${errors === 1 ? '' : 's'}` : ''}` : current.status}
            <em>{seconds(current, now)}</em>
          </span>
        )}
        <span className="bw-spacer" />
        {current?.status === 'running' && (
          <button className="bw-btn" data-tip="Stop the build" onClick={() => void window.api.tasks.cancel(current.id)}>
            <svg width="13" height="13" viewBox="0 0 16 16"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" /></svg>
          </button>
        )}
        {current && current.status !== 'running' && (
          <button className="bw-btn" data-tip="Run this build again" onClick={() => rerun(current)}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M12.5 6.5A4.8 4.8 0 1 0 13 9.5" /><path d="M13 3.5v3h-3" /></svg>
          </button>
        )}
        {actions && <span className="tool-head-actions">{actions}</span>}
      </div>
      {!mine.length ? (
        <div className="bw-empty">
          <p>No build has run on this project yet.</p>
          <p className="faint">Right-click a module: Build Module, Rebuild Module, Run 'All Tests' or Install Module. Its progress and errors show here.</p>
        </div>
      ) : (
        <div className="bw-body">
          <div className="bw-list" role="listbox" aria-label="Builds">
            {mine.map((task) => (
              <button key={task.id} role="option" aria-selected={task.id === current?.id} className={`bw-item${task.id === current?.id ? ' is-on' : ''}`} onClick={() => { setPicked(task.id); follow.current = true; }}>
                <span className={`bw-dot is-${task.status}`} />
                <span className="bw-item-name">{task.title}</span>
                <span className="bw-item-time">{seconds(task, now)}</span>
              </button>
            ))}
          </div>
          <div className="bw-out" ref={outRef} onScroll={(event) => {
            const el = event.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}>
            {current && <div className="bw-cmd">$ {current.command}</div>}
            {lines.map((line, index) => {
              const where = locationIn(line);
              const tone = /^\[ERROR\]|error:|BUILD FAILED|FAILURE/.test(line) ? ' is-error' : /^\[WARNING\]|warning:/.test(line) ? ' is-warn' : /BUILD SUCCESS|SUCCESS \[/.test(line) ? ' is-ok' : '';
              if (!where) return <div key={index} className={`bw-line${tone}`}>{line}</div>;
              return (
                <div key={index} className={`bw-line${tone}`}>
                  {line.slice(0, where.at)}
                  <button className="bw-link" title="Open at this line" onClick={() => open(where.file, where.line, where.column)}>
                    {line.slice(where.at, where.at + where.length)}
                  </button>
                  {line.slice(where.at + where.length)}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
