import { useEffect, useState, type ReactNode } from 'react';
import { debugAction, evaluate, expandVariable, selectFrame, useDebug } from '../lib/debug';
import { useStore } from '../state/store';
import { revealLine } from '../lib/editorReveal';

/*
 * The Debug window, IntelliJ's shape: the controls down the left (resume,
 * step over, into, out, disconnect), the stack of the stopped thread, its
 * variables (an object opens to its fields), and an expression to evaluate.
 * F9, F8, F7 and ⇧F8 drive it from anywhere while a program is stopped.
 */

function Tool({ title, disabled, onClick, children, tint }: { title: string; disabled?: boolean; onClick(): void; children: ReactNode; tint?: string }) {
  return (
    <button className="dbg-tool" title={title} disabled={disabled} onClick={onClick}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke={tint ?? 'currentColor'} strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </svg>
    </button>
  );
}

function shortClass(name: string) {
  return name.split('.').pop() ?? name;
}

export function DebugPanel(_props: { panelId: string }) {
  const { paused, frames, frame, variables, note, sessions, evaluations, log, breakpoints } = useDebug();
  const [expr, setExpr] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const attached = Object.entries(sessions);
  const count = Object.values(breakpoints).reduce((sum, list) => sum + list.length, 0);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!useDebug.getState().paused) return;
      const target = event.target as HTMLElement;
      if (target.closest('input, textarea')) return;
      const map: Record<string, Parameters<typeof debugAction>[0]> = { F9: 'resume', F8: event.shiftKey ? 'out' : 'over', F7: 'into' };
      const action = map[event.key];
      if (!action) return;
      event.preventDefault();
      void debugAction(action);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return (
    <div className="dbg-panel">
      <div className="dbg-head">
        <span className="dbg-title">Debug</span>
        {attached.length ? (
          attached.map(([runId, one]) => (
            <span key={runId} className={`dbg-session${paused?.runId === runId ? ' is-paused' : ''}`}>
              <span className="dbg-dot" />
              {one.name}
              {one.port ? <small>:{one.port}</small> : null}
            </span>
          ))
        ) : (
          <span className="dbg-hint">Run a service with Debug: the debugger attaches by itself.</span>
        )}
        <span className="dbg-state">
          {paused ? `Paused in ${shortClass(paused.className)}.${paused.method}() at line ${paused.line} · ${paused.thread}` : attached.length ? 'Running' : ''}
        </span>
      </div>
      <div className="dbg-body">
        <div className="dbg-tools">
          <Tool title="Resume Program (F9)" disabled={!paused} onClick={() => void debugAction('resume')} tint="#5fb865">
            <path d="M4 3v10M7 3.2v9.6l6-4.8z" />
          </Tool>
          <Tool title="Step Over (F8)" disabled={!paused} onClick={() => void debugAction('over')}>
            <path d="M2.5 9a5.5 5.5 0 0 1 10.5-2M13.5 3.5V7.2H9.8M8 12.5h.01" />
          </Tool>
          <Tool title="Step Into (F7)" disabled={!paused} onClick={() => void debugAction('into')}>
            <path d="M8 2v7.5M5 6.5 8 9.5l3-3M8 13h.01" />
          </Tool>
          <Tool title="Step Out (⇧F8)" disabled={!paused} onClick={() => void debugAction('out')}>
            <path d="M8 10V2.5M5 5.5 8 2.5l3 3M8 13h.01" />
          </Tool>
          <span className="dbg-sep" />
          <Tool title="Disconnect: the program keeps running" disabled={!attached.length} onClick={() => void debugAction('detach')} tint="#e06c75">
            <path d="M5 5l6 6M11 5l-6 6" />
          </Tool>
          <Tool title={`Remove all ${count} breakpoints`} disabled={!count} onClick={() => useDebug.getState().clearAll()}>
            <circle cx="8" cy="8" r="4" fill="#e06c75" stroke="none" />
            <path d="M3 13 13 3" stroke="currentColor" />
          </Tool>
        </div>
        <div className="dbg-frames">
          <div className="dbg-section">Frames</div>
          {frames.length ? (
            frames.map((one) => (
              <div
                key={one.index}
                className={`dbg-frame${one.index === frame ? ' is-on' : ''}${one.path ? '' : ' is-library'}`}
                onClick={() => void selectFrame(one.index)}
                onDoubleClick={() => {
                  if (!one.path || !one.line) return;
                  const files = Object.values(useStore.getState().panels).find((panel) => panel.kind === 'files');
                  if (files) void useStore.getState().openFile(files.id, one.path).then(() => revealLine(one.path!, one.line!));
                }}
                title={`${one.className}.${one.method}`}
              >
                <span className="dbg-method">{one.method}</span>
                <span className="dbg-where">
                  {one.file}
                  {one.line ? `:${one.line}` : ''}
                </span>
                <span className="dbg-class">{one.className.split('.').slice(0, -1).join('.')}</span>
              </div>
            ))
          ) : (
            <div className="dbg-empty">{paused ? 'Reading the stack…' : 'The stack shows here when the program stops at a breakpoint.'}</div>
          )}
        </div>
        <div className="dbg-vars">
          <div className="dbg-eval">
            <input
              placeholder={paused ? 'Evaluate expression (⏎), e.g. overview.getClass()' : 'Evaluate expression — when stopped'}
              value={expr}
              disabled={!paused}
              onChange={(event) => setExpr(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && expr.trim()) {
                  void evaluate(expr);
                  setExpr('');
                }
              }}
            />
          </div>
          <div className="dbg-var-list">
            {evaluations.map((one, i) => (
              <div key={`e${i}`} className="dbg-var is-eval">
                <span className="dbg-badge is-eval">=</span>
                <span className="dbg-name">{one.expr}</span>
                <span className="dbg-value">{one.value}</span>
              </div>
            ))}
            {variables.map((one) => {
              const object = /^instance of /.test(one.value);
              const shown = open.has(one.name);
              return (
                <div key={one.name}>
                  <div
                    className="dbg-var"
                    onClick={() => {
                      if (!object) return;
                      const next = new Set(open);
                      if (shown) next.delete(one.name);
                      else {
                        next.add(one.name);
                        if (!one.fields) void expandVariable(one.name);
                      }
                      setOpen(next);
                    }}
                  >
                    <span className={`dbg-chevron${object ? '' : ' is-leaf'}${shown ? ' is-open' : ''}`}>›</span>
                    <span className={`dbg-badge${one.kind === 'argument' ? ' is-arg' : ''}`}>{one.kind === 'argument' ? 'p' : 'v'}</span>
                    <span className="dbg-name">{one.name}</span>
                    <span className="dbg-value">{one.value.replace(/^instance of /, '')}</span>
                  </div>
                  {shown &&
                    (one.fields ?? []).map((field) => (
                      <div key={field.name} className="dbg-var is-field">
                        <span className="dbg-chevron is-leaf">›</span>
                        <span className="dbg-badge is-field">f</span>
                        <span className="dbg-name">{field.name}</span>
                        <span className="dbg-value">{field.value}</span>
                      </div>
                    ))}
                </div>
              );
            })}
            {paused && !variables.length && <div className="dbg-empty">{note ?? 'No variables here. Compiled without debug information (-g), the JVM cannot name them.'}</div>}
            {!paused && <div className="dbg-empty">{log.length ? log[log.length - 1] : 'Click the margin of a line to put a breakpoint there.'}</div>}
          </div>
        </div>
      </div>
    </div>
  );
}
