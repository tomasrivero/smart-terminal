import { useEffect, useMemo, useState } from 'react';
import { create } from 'zustand';
import { useStore } from '../state/store';
import { Ico } from './gitIcons';
import { agoShort } from '../lib/jenkinsTree';

/**
 * Push, confirmed first, the way IntelliJ asks: what goes where, every commit
 * that will leave this machine, and what each one changed — and Cancel, for
 * the moment somebody sees a commit they did not mean to send.
 *
 * Opened from anywhere that pushes (the git panel's bar, the branch menu); one
 * dialog for the whole window.
 */

interface OutgoingCommit {
  sha: string;
  author: string;
  date: string;
  subject: string;
  body: string;
  files: number;
  added: number;
  removed: number;
}

interface Outgoing {
  ok: boolean;
  error?: string;
  branch: string;
  upstream: string | null;
  remote: string;
  commits: OutgoingCommit[];
  more: boolean;
}

interface CommitFile {
  path: string;
  name: string;
  added: number | null;
  removed: number | null;
}

const usePush = create<{ root: string | null; open(root: string): void; close(): void }>((set) => ({
  root: null,
  open: (root) => set({ root }),
  close: () => set({ root: null }),
}));

/** Ask before pushing `root`'s current branch. */
export function askToPush(root: string) {
  usePush.getState().open(root);
}

export function PushDialog() {
  const root = usePush((s) => s.root);
  if (!root) return null;
  return <PushDialogBody key={root} root={root} />;
}

function PushDialogBody({ root }: { root: string }) {
  const close = usePush((s) => s.close);
  const gitDo = useStore((s) => s.gitDo);
  const [out, setOut] = useState<Outgoing | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [files, setFiles] = useState<CommitFile[] | null>(null);
  const [pushing, setPushing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    window.api.git.call('outgoing', root, {}).then((result) => {
      if (!alive) return;
      // A failed read has no list: kept as an empty one, so nothing below has to ask twice.
      const value = { ...(result as unknown as Outgoing), commits: (result as unknown as Outgoing).commits ?? [] };
      setOut(value);
      if (value.ok && value.commits.length) setPicked(value.commits[0].sha);
    });
    return () => {
      alive = false;
    };
  }, [root]);

  useEffect(() => {
    if (!picked) return;
    let alive = true;
    setFiles(null);
    window.api.git.call('commitFiles', root, { sha: picked }).then((result) => {
      if (!alive) return;
      setFiles(result.ok ? ((result as unknown as { files?: CommitFile[] }).files ?? []) : []);
    });
    return () => {
      alive = false;
    };
  }, [root, picked]);

  const newBranch = Boolean(out?.ok && !out.upstream);
  const destination = out?.ok ? (out.upstream ?? `${out.remote}/${out.branch}`) : '';
  const canPush = Boolean(out?.ok && !pushing && (out.commits.length > 0 || newBranch));
  const totals = useMemo(() => {
    const list = out?.commits ?? [];
    return { files: list.reduce((n, c) => n + c.files, 0), added: list.reduce((n, c) => n + c.added, 0), removed: list.reduce((n, c) => n + c.removed, 0) };
  }, [out]);

  const push = async () => {
    if (!out?.ok || !canPush) return;
    setPushing(true);
    setError(null);
    // A branch with no upstream gets one: what "push" means for a branch never pushed.
    const result = await gitDo(root, 'push', out.upstream ? {} : { setUpstream: out.branch }, 'Pushing');
    setPushing(false);
    if (result.ok) close();
    else setError(result.error || 'The push failed.');
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pushing) {
        event.preventDefault();
        close();
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        push();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  const commit = out?.ok ? (out.commits.find((c) => c.sha === picked) ?? null) : null;

  return (
    <div className="modal-backdrop" onMouseDown={() => !pushing && close()}>
      <div className="modal push-dialog" role="dialog" aria-modal="true" aria-label="Push commits" onMouseDown={(event) => event.stopPropagation()}>
        <header className="push-head">
          <div className="push-title">
            <Ico name="push" />
            <h2>Push commits</h2>
          </div>
          {out?.ok && (
            <div className="push-route">
              <span className="push-ref is-local"><Ico name="branch" />{out.branch}</span>
              <span className="push-arrow">→</span>
              <span className="push-ref is-remote"><Ico name="remote" />{destination}</span>
              {newBranch && <span className="push-new">new branch · sets the upstream</span>}
            </div>
          )}
          <button className="push-x" onClick={close} disabled={pushing} aria-label="Close">×</button>
        </header>

        <div className="push-body">
          {!out && <div className="push-empty">Reading what would be pushed…</div>}
          {out && !out.ok && <div className="push-empty is-bad">{out.error || 'Could not read what would be pushed.'}</div>}
          {out?.ok && !out.commits.length && (
            <div className="push-empty">
              {newBranch
                ? <>No commits of its own yet. Pushing creates <strong>{destination}</strong> and makes it the upstream.</>
                : <>Nothing to push: <strong>{out.branch}</strong> is where <strong>{destination}</strong> is.</>}
            </div>
          )}
          {out?.ok && out.commits.length > 0 && (
            <>
              <div className="push-commits">
                <div className="push-pane-head">
                  <span>{out.commits.length}{out.more ? '+' : ''} commit{out.commits.length === 1 ? '' : 's'}</span>
                  <span className="push-stat">
                    {totals.files} file{totals.files === 1 ? '' : 's'} · <em className="is-add">+{totals.added}</em> <em className="is-del">−{totals.removed}</em>
                  </span>
                </div>
                <ul>
                  {out.commits.map((c) => (
                    <li key={c.sha}>
                      <button className={`push-commit${c.sha === picked ? ' is-on' : ''}`} onClick={() => setPicked(c.sha)}>
                        <span className="push-commit-subject">{c.subject || '(no message)'}</span>
                        <span className="push-commit-meta">
                          <span className="mono">{c.sha.slice(0, 8)}</span>
                          <span>{c.author}</span>
                          <span>{agoShort(Date.parse(c.date))}</span>
                          <span className="push-stat"><em className="is-add">+{c.added}</em> <em className="is-del">−{c.removed}</em></span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="push-detail">
                {commit && (
                  <>
                    <div className="push-message">
                      <div className="push-message-subject">{commit.subject}</div>
                      {commit.body && <pre className="push-message-body">{commit.body}</pre>}
                      <div className="push-commit-meta">
                        <span className="mono">{commit.sha.slice(0, 12)}</span>
                        <span>{commit.author}</span>
                        <span>{new Date(commit.date).toLocaleString()}</span>
                      </div>
                    </div>
                    <div className="push-pane-head">
                      <span>{files ? `${files.length} file${files.length === 1 ? '' : 's'} changed` : 'Files…'}</span>
                    </div>
                    <ul className="push-files">
                      {(files ?? []).map((f) => (
                        <li key={f.path} title={f.path}>
                          <span className="push-file-name">{f.name}</span>
                          <span className="push-file-dir">{f.path.slice(0, Math.max(0, f.path.length - f.name.length - 1))}</span>
                          <span className="push-stat">
                            {f.added === null ? <em>binary</em> : <><em className="is-add">+{f.added}</em> <em className="is-del">−{f.removed}</em></>}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        <footer className="push-foot">
          {error ? <span className="push-error">{error}</span> : <span className="push-hint">⌘↩ pushes · Esc cancels</span>}
          <span style={{ flex: 1 }} />
          <button className="ghost-btn push-cancel" onClick={close} disabled={pushing} autoFocus>
            Cancel
          </button>
          <button className="primary-btn push-go" onClick={push} disabled={!canPush}>
            {pushing ? <span className="push-spinner" /> : <Ico name="push" />}
            {pushing ? 'Pushing…' : out?.ok && out.commits.length ? `Push ${out.commits.length} commit${out.commits.length === 1 ? '' : 's'}` : 'Push'}
          </button>
        </footer>
      </div>
    </div>
  );
}
