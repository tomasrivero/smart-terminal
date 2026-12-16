import { DIFF_TAB } from '../state/types';
import { usePartialCommit } from '../lib/partialCommit';
import { partialText } from '../lib/lineDiff';
import { useEffect, useMemo, useRef, useState } from 'react';
import { asFilePanel, useStore } from '../state/store';
import type { GitFile } from '../global';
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

const HISTORY = 'st.commitMessages';
function rememberMessage(text: string) {
  if (!text) return;
  try {
    const list = JSON.parse(localStorage.getItem(HISTORY) ?? '[]') as string[];
    localStorage.setItem(HISTORY, JSON.stringify([text, ...list.filter((one) => one !== text)].slice(0, 30)));
  } catch {
    localStorage.setItem(HISTORY, JSON.stringify([text]));
  }
}
/** Messages written here, then the latest commits' subjects of these repositories. */
function messageHistory(repos: Record<string, { commits?: Array<{ subject?: string }> } | undefined>, found: string[]): string[] {
  let mine: string[] = [];
  try {
    mine = JSON.parse(localStorage.getItem(HISTORY) ?? '[]');
  } catch {
    mine = [];
  }
  const theirs = found.flatMap((repo) => (repos[repo]?.commits ?? []).slice(0, 5).map((commit) => commit.subject ?? '')).filter(Boolean);
  return [...new Set([...mine, ...theirs])].slice(0, 20);
}

function Tool({ title, onClick, disabled, on, children }: { title: string; onClick(): void; disabled?: boolean; on?: boolean; children: React.ReactNode }) {
  return (
    <button className={`cv-tool${on ? ' is-on' : ''}`} title={title} aria-label={title} disabled={disabled} onClick={onClick}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </svg>
    </button>
  );
}

/** Stash: each repository's stashes, popped back onto the working tree, and the changes stashed away. */
function StashView({ repos, onChanged }: { repos: string[]; onChanged(): void }) {
  const [lists, setLists] = useState<Record<string, Array<{ ref: string; subject: string; date: string }>>>({});
  const [note, setNote] = useState<{ text: string; good: boolean } | null>(null);
  const [message, setMessage] = useState('');
  // A string, not a fresh array: a selector that builds a new array on every read never settles.
  const changedKey = useStore((s) => repos.filter((repo) => (s.repos[repo]?.files?.length ?? 0) > 0).join('\u0000'));
  const changedRepos = changedKey ? changedKey.split('\u0000') : [];
  const load = async () => {
    const next: typeof lists = {};
    for (const repo of repos) {
      const answer = (await window.api.git.call('refs', repo)) as { ok: boolean; stashes?: Array<{ ref: string; subject: string; date: string }> };
      if (answer.ok && answer.stashes?.length) next[repo] = answer.stashes;
    }
    setLists(next);
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos.join('|')]);
  const act = async (fn: () => Promise<{ ok: boolean; error?: string }>, done: string) => {
    const answer = await fn();
    setNote(answer.ok ? { text: done, good: true } : { text: answer.error ?? 'git refused.', good: false });
    await load();
    onChanged();
  };
  const entries = Object.entries(lists);
  return (
    <div className="cv-stash">
      <div className="cv-stash-new">
        <input placeholder="Message for the stash (optional)" value={message} onChange={(event) => setMessage(event.target.value)} />
        {changedRepos.length ? (
          changedRepos.map((repo) => (
            <button key={repo} className="ghost-btn tiny" onClick={() => void act(() => window.api.git.call('stash', repo, { message: message.trim() || undefined }) as Promise<{ ok: boolean; error?: string }>, `Stashed the changes of ${repoName(repo)}.`)}>
              Stash {repoName(repo)}
            </button>
          ))
        ) : (
          <span className="cv-dir">No changes to stash.</span>
        )}
      </div>
      {note && <div className={`cv-note${note.good ? ' is-good' : ''}`}>{note.text}</div>}
      <div className="cv-tree">
        {entries.length ? (
          entries.map(([repo, list]) => (
            <div key={repo}>
              <div className="cv-row is-repo">
                <span className="cv-repo-mark" />
                <span className="cv-name">{repoName(repo)}</span>
                <span className="cv-count">
                  {list.length} {list.length === 1 ? 'stash' : 'stashes'}
                </span>
              </div>
              {list.map((one) => (
                <div key={one.ref} className="cv-row is-file cv-stash-row" title={`${one.ref} · ${new Date(one.date).toLocaleString()}`}>
                  <span className="cv-file is-modified">{one.subject}</span>
                  <span className="cv-dir">{one.ref}</span>
                  <button className="ghost-btn tiny" onClick={() => void act(() => window.api.git.call('stashPop', repo, { ref: one.ref }) as Promise<{ ok: boolean; error?: string }>, `Unstashed ${one.ref} in ${repoName(repo)}.`)}>
                    Pop
                  </button>
                </div>
              ))}
            </div>
          ))
        ) : (
          <div className="files-side-empty">No stashes in these repositories.</div>
        )}
      </div>
    </div>
  );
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

const MESSAGE_HEIGHT_KEY = 'commit-message-height';

export function CommitView({ panelId }: { panelId: string }) {
  // How tall the message box is: dragged from the top edge of the commit area, and remembered.
  const partial = usePartialCommit((s) => s.excluded);
  const [messageHeight, setMessageHeight] = useState(() => Number(localStorage.getItem(MESSAGE_HEIGHT_KEY)) || 90);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const startMessageResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startY = event.clientY;
    const start = messageRef.current?.getBoundingClientRect().height ?? messageHeight;
    const view = (event.currentTarget.closest('.cv') as HTMLElement | null)?.getBoundingClientRect().height ?? 600;
    const room = Math.max(80, view - 220);
    let last = start;
    const move = (e: PointerEvent) => {
      last = Math.round(Math.min(room, Math.max(56, start + (startY - e.clientY))));
      setMessageHeight(last);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('is-row-resizing');
      localStorage.setItem(MESSAGE_HEIGHT_KEY, String(last));
    };
    document.body.classList.add('is-row-resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const repos = useStore((s) => s.repos);
  const [found, setFound] = useState<string[] | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState('');
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; good: boolean } | null>(null);
  const [tab, setTab] = useState<'commit' | 'stash'>('commit');
  const [byFolder, setByFolder] = useState(true);
  const [showUntracked, setShowUntracked] = useState(true);
  const [askRollback, setAskRollback] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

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

  const changed = useMemo(
    () =>
      (found ?? [])
        .map((repo) => ({ repo, state: repos[repo], files: (repos[repo]?.files ?? []).filter((file) => showUntracked || !file.untracked) }))
        .filter((one) => one.files.length),
    [found, repos, showUntracked],
  );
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
    // What is typed and not saved is what you mean to commit: written first, or the commit would take the old file.
    const unsaved = Object.values(useStore.getState().buffers).filter((buffer) => buffer.text !== buffer.savedText && plan.some(({ repo, files }) => files.some((file) => buffer.path === `${repo}/${file.path}`)));
    for (const buffer of unsaved) await useStore.getState().saveBuffer(buffer.path);
    const left = unsaved.filter((buffer) => { const now = useStore.getState().buffers[buffer.path]; return now && now.text !== now.savedText; });
    if (left.length) {
      setBusy(null);
      setNote({ text: `${left[0].path.split('/').pop()} could not be saved, so nothing was committed.`, good: false });
      return;
    }
    const done: string[] = [];
    try {
      for (const { repo, files } of plan) {
        const state = useStore.getState().repos[repo];
        // Only what is ticked goes in, as IntelliJ commits: anything else staged waits.
        const others = (state?.files ?? []).filter((file) => file.staged && !files.some((one) => one.path === file.path)).map((file) => file.path);
        if (others.length) await window.api.git.call('unstage', repo, { paths: others });
        const staged = (await window.api.git.call('stage', repo, { paths: files.map((file) => file.path) })) as { ok: boolean; error?: string };
        if (!staged.ok) throw new Error(`${repoName(repo)}: ${staged.error ?? 'could not stage'}`);
        // Changes unticked in the diff stay out: those files go in as their current version with them put back.
        const left = usePartialCommit.getState().excluded;
        let whole = files.length;
        for (const file of files) {
          const absolute = `${repo}/${file.path}`;
          if (!left[absolute]?.length) continue;
          const head = (await window.api.git.call('show-file', repo, { file: absolute })) as { ok: boolean; text?: string };
          const now = useStore.getState().buffers[absolute]?.text ?? (await window.api.files.read(absolute)).text ?? '';
          if (!head.ok) throw new Error(`${repoName(repo)}: could not read ${file.path} as HEAD has it`);
          const part = partialText(head.text ?? '', now, left[absolute]);
          if (part === (head.text ?? '')) {
            // Every change of it left out: it is not in this commit at all.
            await window.api.git.call('unstage', repo, { paths: [file.path] });
            whole -= 1;
            continue;
          }
          const put = (await window.api.git.call('stage-content', repo, { file: absolute, text: part })) as { ok: boolean; error?: string };
          if (!put.ok) throw new Error(`${repoName(repo)}: ${put.error ?? `could not stage part of ${file.path}`}`);
        }
        if (!whole) throw new Error(`${repoName(repo)}: every change is unticked in the diff, so there is nothing to commit.`);
        const made = (await window.api.git.call('commit', repo, { message: message.trim(), amend })) as { ok: boolean; error?: string };
        if (!made.ok) throw new Error(`${repoName(repo)}: ${made.error ?? 'the commit failed'}`);
        if (push) {
          const pushed = (await window.api.git.call('push', repo, {})) as { ok: boolean; error?: string };
          if (!pushed.ok) throw new Error(`${repoName(repo)}: committed, but the push failed: ${pushed.error ?? ''}`);
        }
        done.push(repoName(repo));
      }
      usePartialCommit.getState().clear(plan.flatMap(({ repo, files }) => files.map((file) => `${repo}/${file.path}`)));
      rememberMessage(message.trim());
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

  const tickedPlan = () =>
    changed.map((one) => ({ repo: one.repo, files: one.files.filter((file) => ticked.has(key(one.repo, file))) })).filter((one) => one.files.length);

  const rollback = async () => {
    setAskRollback(false);
    const plan = tickedPlan();
    setBusy('Rolling back…');
    const problems: string[] = [];
    for (const { repo, files } of plan) {
      const answer = (await window.api.git.call('discard', repo, { paths: files.map((file) => file.path) })) as { ok: boolean; error?: string };
      if (!answer.ok) problems.push(`${repoName(repo)}: ${answer.error ?? 'failed'}`);
      for (const file of files) if (useStore.getState().buffers[file.absolute]) useStore.getState().revertBuffer(file.absolute);
    }
    setBusy(null);
    setTicked(new Set());
    setNote(problems.length ? { text: problems.join(' · '), good: false } : { text: `Rolled back ${plan.reduce((n, one) => n + one.files.length, 0)} files.`, good: true });
    await refresh();
  };

  /** Update Project: every repository pulled, fast-forward only, as IntelliJ's merge default does. */
  const update = async () => {
    if (!found?.length) return;
    setBusy('Updating…');
    const report: string[] = [];
    let bad = false;
    for (const repo of found) {
      const answer = (await window.api.git.call('pull', repo, {})) as { ok: boolean; error?: string; changed?: { commits?: number } | string };
      if (!answer.ok) {
        bad = true;
        report.push(`${repoName(repo)}: ${(answer.error ?? 'failed').split('\n')[0]}`);
      }
    }
    setBusy(null);
    setNote(bad ? { text: report.join(' · '), good: false } : { text: `Updated ${found.length} ${found.length === 1 ? 'repository' : 'repositories'}.`, good: true });
    await refresh();
  };

  if (!root) return null;
  if (found && !found.length) return <div className="files-side-empty">No git repository in this folder or the folders right under it.</div>;

  return (
    <div className="cv">
      <div className="cv-tabs">
        <button className={`cv-tab${tab === 'commit' ? ' is-on' : ''}`} onClick={() => setTab('commit')}>
          Commit
        </button>
        <button className={`cv-tab${tab === 'stash' ? ' is-on' : ''}`} onClick={() => setTab('stash')}>
          Stash
        </button>
      </div>
      {tab === 'stash' ? (
        <StashView repos={found ?? []} onChanged={() => void refresh()} />
      ) : (
      <>
      <div className="cv-tools">
        <Tool title="Refresh" onClick={() => void refresh()}>
          <path d="M13.2 8A5.2 5.2 0 1 1 11.6 4.3M13.4 2.3v2.9h-2.9" />
        </Tool>
        <Tool title={tickedCount ? `Rollback ${tickedCount} ticked ${tickedCount === 1 ? 'file' : 'files'}` : 'Rollback: tick the files to put back first'} disabled={!tickedCount || Boolean(busy)} onClick={() => setAskRollback(true)}>
          <path d="M5.5 3.2 2.6 6l2.9 2.8M2.8 6h6.4a3.9 3.9 0 0 1 0 7.8H6" />
        </Tool>
        <Tool title="Update Project: pull every repository" disabled={Boolean(busy)} onClick={() => void update()}>
          <path d="M8 2.5v7M5 6.8 8 9.8l3-3M2.5 10.5v2.3c0 .4.3.7.7.7h9.6c.4 0 .7-.3.7-.7v-2.3" />
        </Tool>
        <span className="cv-tools-anchor">
          <Tool title="View Options" on={optionsOpen} onClick={() => setOptionsOpen((o) => !o)}>
            <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
            <circle cx="8" cy="8" r="2" />
          </Tool>
          {optionsOpen && (
            <div className="cv-options" onMouseLeave={() => setOptionsOpen(false)}>
              <label>
                <input type="checkbox" checked={byFolder} onChange={(event) => setByFolder(event.target.checked)} /> Group by directory
              </label>
              <label>
                <input type="checkbox" checked={showUntracked} onChange={(event) => setShowUntracked(event.target.checked)} /> Show unversioned files
              </label>
            </div>
          )}
        </span>
        <Tool title="Expand all" onClick={() => setFolded(new Set())}>
          <path d="M4 6l4-3.5L12 6M4 10l4 3.5 4-3.5" />
        </Tool>
        <Tool title="Collapse all" onClick={() => setFolded(new Set(changed.map((one) => one.repo)))}>
          <path d="M4 3l4 3.5L12 3M4 13l4-3.5 4 3.5" />
        </Tool>
      </div>
      {askRollback && (
        <div className="cv-confirm">
          <span>
            Roll back {tickedCount} {tickedCount === 1 ? 'file' : 'files'} to the last commit? Their changes are lost; files git never had go to the Trash.
          </span>
          <button className="ghost-btn tiny" onClick={() => setAskRollback(false)}>
            Cancel
          </button>
          <button className="danger-btn tiny" onClick={() => void rollback()}>
            Rollback
          </button>
        </div>
      )}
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
                    (byFolder ? [...new Set(files.map((file) => file.dir))].sort() : [null]).map((dir) => {
                      const inDir = dir === null ? files : files.filter((file) => file.dir === dir);
                      const dirKeys = inDir.map((file) => key(repo, file));
                      const dirOn = dirKeys.every((k) => ticked.has(k));
                      const dirPart = dirKeys.some((k) => ticked.has(k));
                      const dirKey = `${repo}\u0000dir:${dir ?? '*'}`;
                      const dirClosed = folded.has(dirKey);
                      return (
                        <div key={dir ?? '*'}>
                          {dir != null && dir !== '' && (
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
                              <div key={file.path} className={`cv-row is-file${dir ? ' is-nested' : ''}`} title={`${file.path} — double-click for the changes`} onDoubleClick={() => void useStore.getState().openFile(panelId, `${DIFF_TAB}${file.absolute}`)}>
                                <input type="checkbox" checked={ticked.has(key(repo, file))} onChange={(event) => setMany([key(repo, file)], event.target.checked)} />
                                <FileIcon name={file.name} isDirectory={false} style="colour" />
                                <span className={`cv-file ${letterClass(file)}`}>{file.name}</span>
                                {dir === null && file.dir && <span className="cv-dir">{file.dir}</span>}
                                {partial[file.absolute]?.length ? <span className="cv-partial" title="Some of its changes are unticked in the diff: only the ticked ones are committed">partial</span> : null}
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
        {/* Its top edge is dragged up or down: a longer message gets the room, the list gives it. */}
        <div className="cv-commit-resize" role="separator" aria-orientation="horizontal" aria-label="Resize the commit message" onPointerDown={startMessageResize} />
        <div className="cv-amend-row">
          <label className="cv-amend">
            <input type="checkbox" checked={amend} onChange={(event) => setAmend(event.target.checked)} /> Amend
          </label>
          <span className="cv-tools-anchor">
            <Tool title="Commit Message History" on={historyOpen} onClick={() => setHistoryOpen((o) => !o)}>
              <circle cx="8" cy="8" r="5.6" />
              <path d="M8 5v3.2l2 1.3" />
            </Tool>
            {historyOpen && (
              <div className="cv-options is-up" onMouseLeave={() => setHistoryOpen(false)}>
                {messageHistory(repos, found ?? []).length ? (
                  messageHistory(repos, found ?? []).map((one) => (
                    <button
                      key={one}
                      className="cv-history"
                      onClick={() => {
                        setMessage(one);
                        setHistoryOpen(false);
                      }}
                    >
                      {one}
                    </button>
                  ))
                ) : (
                  <span className="cv-history is-empty">No messages yet.</span>
                )}
              </div>
            )}
          </span>
        </div>
        <textarea
          ref={messageRef}
          className="cv-message"
          style={{ height: messageHeight }}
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
      </>
      )}
    </div>
  );
}
