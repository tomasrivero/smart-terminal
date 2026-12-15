import { useEffect, useMemo, useState } from 'react';
import { asFilePanel, useStore } from '../state/store';
import type { GitFile } from '../global';
import { showGitDiff } from '../lib/fileActions';
import { FileIcon } from '../lib/fileIcons';

/*
 * IntelliJ's Commit window, for a folder that holds several repositories (a
 * workspace of modules, each its own git checkout) as much as for one that is
 * a repository itself: every changed file of every repository under it, ticked
 * to be committed, one message, and Commit — or Commit and Push — in each
 * repository that has something ticked.
 */

const repoName = (repo: string) => repo.split('/').pop() ?? repo;
const key = (repo: string, file: GitFile) => `${repo}\u0000${file.path}`;

function letterClass(file: GitFile) {
  if (file.conflicted) return 'is-conflict';
  if (file.untracked) return 'is-new';
  if (file.letter === 'D') return 'is-deleted';
  if (file.letter === 'A') return 'is-added';
  return 'is-modified';
}

/** The repositories of a folder: itself, or the checkouts one level down. */
async function discover(root: string): Promise<string[]> {
  const own = await window.api.git.call('root', root);
  const top = typeof own.value === 'string' ? own.value : null;
  if (top) return [top];
  const store = useStore.getState();
  if (!store.dirs[root]) await store.loadDir(root);
  const entries = useStore.getState().dirs[root]?.entries ?? [];
  return entries.filter((entry) => entry.isDirectory && entry.repo).map((entry) => entry.path);
}

export function CommitView({ panelId }: { panelId: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const repos = useStore((s) => s.repos);
  const [found, setFound] = useState<string[] | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState('');
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; good: boolean } | null>(null);

  const refresh = async (list = found) => {
    if (!list) return;
    await Promise.all(list.map((repo) => useStore.getState().refreshRepo(repo, 'status')));
  };
  useEffect(() => {
    if (!root) return;
    let alive = true;
    void discover(root).then(async (list) => {
      if (!alive) return;
      setFound(list);
      await refresh(list);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root]);

  const changed = useMemo(() => (found ?? []).map((repo) => ({ repo, state: repos[repo], files: repos[repo]?.files ?? [] })).filter((one) => one.files.length), [found, repos]);
  const total = changed.reduce((sum, one) => sum + one.files.length, 0);
  const tickedCount = changed.reduce((sum, one) => sum + one.files.filter((file) => ticked.has(key(one.repo, file))).length, 0);
  const allKeys = changed.flatMap((one) => one.files.map((file) => key(one.repo, file)));
  const all = allKeys.length > 0 && allKeys.every((k) => ticked.has(k));
  const some = allKeys.some((k) => ticked.has(k));

  const setMany = (keys: string[], on: boolean) => {
    const next = new Set(ticked);
    for (const k of keys) {
      if (on) next.add(k);
      else next.delete(k);
    }
    setTicked(next);
  };

  const commit = async (push: boolean) => {
    if (!message.trim() && !amend) {
      setNote({ text: 'Write a commit message first.', good: false });
      return;
    }
    const plan = changed.map((one) => ({ repo: one.repo, files: one.files.filter((file) => ticked.has(key(one.repo, file))) })).filter((one) => one.files.length);
    if (!plan.length) {
      setNote({ text: 'Tick the files to commit.', good: false });
      return;
    }
    setBusy(push ? 'Committing and pushing…' : 'Committing…');
    setNote(null);
    const done: string[] = [];
    try {
      for (const { repo, files } of plan) {
        const state = useStore.getState().repos[repo];
        // Only what is ticked goes in, as IntelliJ commits: anything else staged waits.
        const others = (state?.files ?? []).filter((file) => file.staged && !files.some((one) => one.path === file.path)).map((file) => file.path);
        if (others.length) await window.api.git.call('unstage', repo, { paths: others });
        const staged = (await window.api.git.call('stage', repo, { paths: files.map((file) => file.path) })) as { ok: boolean; error?: string };
        if (!staged.ok) throw new Error(`${repoName(repo)}: ${staged.error ?? 'could not stage'}`);
        const made = (await window.api.git.call('commit', repo, { message: message.trim(), amend })) as { ok: boolean; error?: string };
        if (!made.ok) throw new Error(`${repoName(repo)}: ${made.error ?? 'the commit failed'}`);
        if (push) {
          const pushed = (await window.api.git.call('push', repo, {})) as { ok: boolean; error?: string };
          if (!pushed.ok) throw new Error(`${repoName(repo)}: committed, but the push failed: ${pushed.error ?? ''}`);
        }
        done.push(repoName(repo));
      }
      setNote({ text: `${push ? 'Committed and pushed' : 'Committed'} in ${done.join(', ')}.`, good: true });
      setMessage('');
      setAmend(false);
      setTicked(new Set());
    } catch (error) {
      setNote({ text: `${done.length ? `Committed in ${done.join(', ')}. ` : ''}${(error as Error).message}`, good: false });
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  if (!root) return null;
  if (found && !found.length) return <div className="files-side-empty">No git repository in this folder or the folders right under it.</div>;

  return (
    <div className="cv">
      <div className="cv-tools">
        <button className="cv-tool" title="Refresh" onClick={() => void refresh()}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <path d="M13.2 8A5.2 5.2 0 1 1 11.6 4.3M13.4 2.3v2.9h-2.9" />
          </svg>
        </button>
        <button className="cv-tool" title="Expand all" onClick={() => setFolded(new Set())}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <path d="M4 6l4-3.5L12 6M4 10l4 3.5 4-3.5" />
          </svg>
        </button>
        <button className="cv-tool" title="Collapse all" onClick={() => setFolded(new Set(changed.map((one) => one.repo)))}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <path d="M4 3l4 3.5L12 3M4 13l4-3.5 4 3.5" />
          </svg>
        </button>
      </div>
      <div className="cv-tree">
        {found === null ? (
          <div className="files-side-empty">Looking for repositories…</div>
        ) : !total ? (
          <div className="files-side-empty">No changes in {found.length === 1 ? repoName(found[0]) : `${found.length} repositories`}.</div>
        ) : (
          <>
            <label className="cv-row is-root">
              <input
                type="checkbox"
                checked={all}
                ref={(el) => { if (el) el.indeterminate = some && !all; }}
                onChange={(event) => setMany(allKeys, event.target.checked)}
              />
              <b>Changes</b>
              <span className="cv-count">
                {total} {total === 1 ? 'file' : 'files'}
              </span>
            </label>
            {changed.map(({ repo, state, files }) => {
              const keys = files.map((file) => key(repo, file));
              const on = keys.every((k) => ticked.has(k));
              const partly = keys.some((k) => ticked.has(k));
              const closed = folded.has(repo);
              return (
                <div key={repo}>
                  <div className="cv-row is-repo">
                    <button className={`cv-chevron${closed ? '' : ' is-open'}`} onClick={() => setFolded((f) => new Set(f.has(repo) ? [...f].filter((r) => r !== repo) : [...f, repo]))}>
                      ›
                    </button>
                    <input type="checkbox" checked={on} ref={(el) => { if (el) el.indeterminate = partly && !on; }} onChange={(event) => setMany(keys, event.target.checked)} />
                    <span className="cv-repo-mark" />
                    <span className="cv-name">{repoName(repo)}</span>
                    <span className="cv-count">
                      {files.length} {files.length === 1 ? 'file' : 'files'}
                    </span>
                    {state?.branch && <span className="cv-branch">{state.branch}</span>}
                  </div>
                  {!closed &&
                    // Grouped by folder, as IntelliJ shows a module's files under its directory.
                    [...new Set(files.map((file) => file.dir))].sort().map((dir) => {
                      const inDir = files.filter((file) => file.dir === dir);
                      const dirKeys = inDir.map((file) => key(repo, file));
                      const dirOn = dirKeys.every((k) => ticked.has(k));
                      const dirPart = dirKeys.some((k) => ticked.has(k));
                      const dirKey = `${repo}\u0000dir:${dir}`;
                      const dirClosed = folded.has(dirKey);
                      return (
                        <div key={dir || '.'}>
                          {dir && (
                            <div className="cv-row is-dir">
                              <button className={`cv-chevron${dirClosed ? '' : ' is-open'}`} onClick={() => setFolded((f) => new Set(f.has(dirKey) ? [...f].filter((r) => r !== dirKey) : [...f, dirKey]))}>
                                ›
                              </button>
                              <input type="checkbox" checked={dirOn} ref={(el) => { if (el) el.indeterminate = dirPart && !dirOn; }} onChange={(event) => setMany(dirKeys, event.target.checked)} />
                              <FileIcon name={dir.split('/').pop() ?? dir} isDirectory style="colour" />
                              <span className="cv-name">{dir}</span>
                              <span className="cv-count">
                                {inDir.length} {inDir.length === 1 ? 'file' : 'files'}
                              </span>
                            </div>
                          )}
                          {!dirClosed &&
                            inDir.map((file) => (
                              <div key={file.path} className={`cv-row is-file${dir ? ' is-nested' : ''}`} title={`${file.path} — double-click for the changes`} onDoubleClick={() => void showGitDiff(file.absolute)}>
                                <input type="checkbox" checked={ticked.has(key(repo, file))} onChange={(event) => setMany([key(repo, file)], event.target.checked)} />
                                <FileIcon name={file.name} isDirectory={false} style="colour" />
                                <span className={`cv-file ${letterClass(file)}`}>{file.name}</span>
                              </div>
                            ))}
                        </div>
                      );
                    })}
                </div>
              );
            })}
          </>
        )}
      </div>
      <div className="cv-commit">
        <label className="cv-amend">
          <input type="checkbox" checked={amend} onChange={(event) => setAmend(event.target.checked)} /> Amend
        </label>
        <textarea
          className="cv-message"
          placeholder="Commit message"
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void commit(false);
          }}
        />
        {note && <div className={`cv-note${note.good ? ' is-good' : ''}`}>{note.text}</div>}
        <div className="cv-actions">
          <button className="primary-btn" disabled={Boolean(busy) || !tickedCount} onClick={() => void commit(false)} title="⌘⏎">
            {busy ?? (tickedCount ? `Commit ${tickedCount}` : 'Commit')}
          </button>
          <button className="ghost-btn" disabled={Boolean(busy) || !tickedCount} onClick={() => void commit(true)}>
            Commit and Push
          </button>
        </div>
      </div>
    </div>
  );
}
