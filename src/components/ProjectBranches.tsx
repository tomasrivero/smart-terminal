import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore, asFilePanel } from '../state/store';
import { Popover } from './Popover';
import { BranchMenuBody } from './GitPanel';
import { commonBranches, loadProjectRepos, repoColour, runInAll, useProjectGit } from '../lib/projectGit';

/*
 * IntelliJ's branch widget, for a project: beside its name, the branch it is
 * on — or how many it is on — and, opened, every repository the project is
 * made of with its branch, the branches they all have, and Update Project,
 * Fetch, Push and New Branch for all of them at once. A repository picked
 * opens its own branches, as the chevron beside it does in IntelliJ.
 */

const NO_REPOS: never[] = [];

/** The small drawings beside each action and row: one per verb, the same everywhere. */
const ICON = {
  update: <path d="M8 2.5v8M4.8 7.6 8 10.8l3.2-3.2M3 13.5h10" />,
  push: <path d="M8 13.5v-8M4.8 8.4 8 5.2l3.2 3.2M3 2.5h10" />,
  fetch: <path d="M12.8 6.2A5 5 0 1 0 13 9.6M13 3v3.2H9.8" />,
  branch: <><circle cx="4.6" cy="3.6" r="1.6" /><circle cx="4.6" cy="12.4" r="1.6" /><circle cx="11.4" cy="6.4" r="1.6" /><path d="M4.6 5.2v5.6M6.1 4c2.8.4 4.1 1.2 4.6 2.4" /></>,
  newBranch: <><circle cx="4.6" cy="3.6" r="1.6" /><circle cx="4.6" cy="12.4" r="1.6" /><path d="M4.6 5.2v5.6M11.5 4v6M8.5 7h6" /></>,
  checkout: <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />,
  merge: <><circle cx="4.6" cy="3.6" r="1.6" /><circle cx="4.6" cy="12.4" r="1.6" /><circle cx="11.4" cy="12.4" r="1.6" /><path d="M4.6 5.2v5.6M4.6 5.6c0 3.4 4.4 3.2 6.8 5.2" /></>,
  rebase: <><circle cx="4.6" cy="3.6" r="1.6" /><circle cx="11.4" cy="12.4" r="1.6" /><path d="M4.6 5.2v3.2c0 2 1.6 4 5.2 4M9.6 10.6l1.8 1.8-1.8 1.8" /></>,
  remote: <><path d="M4.5 12a3 3 0 0 1-.4-6 4.2 4.2 0 0 1 8.1 1.1A2.5 2.5 0 0 1 11.8 12z" /></>,
};
function Ico({ name }: { name: keyof typeof ICON }) {
  return (
    <svg className="pb-ico" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON[name]}
    </svg>
  );
}

export function ProjectBranchWidget({ panelId }: { panelId: string }) {
  const root = useStore((s) => asFilePanel(s.panels[panelId])?.root ?? null);
  const repos = useProjectGit((s) => (root ? s.repos[root] : undefined) ?? NO_REPOS);
  const busy = useProjectGit((s) => (root ? s.busy[root] : null));
  // One string of the branches, so the chip draws again only when one of them moves.
  const branches = useStore((s) => repos.map((repo) => (s.repos[repo.root]?.detached ? 'HEAD' : s.repos[repo.root]?.branch ?? '')).join('|'));
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (root) void loadProjectRepos(root);
  }, [root]);

  if (!root || !repos.length) return null;
  const names = [...new Set(branches.split('|').filter(Boolean))];
  const label = names.length === 1 ? names[0] : names.length ? `${names.length} branches` : '…';
  return (
    <>
      <button
        ref={chip}
        className={`project-branch${open ? ' is-open' : ''}`}
        title={repos.length > 1 ? `${repos.length} repositories — their branches, and Update, Fetch and Push for all of them` : 'Branches'}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((was) => !was);
        }}
      >
        {busy ? <span className="git-spinner" /> : (
          <svg width="12" height="12" viewBox="0 0 14 14" fill="none" strokeWidth="1.3" stroke="currentColor">
            <circle cx="3.6" cy="3.2" r="1.7" />
            <circle cx="3.6" cy="10.8" r="1.7" />
            <circle cx="10.4" cy="6.4" r="1.7" />
            <path d="M3.6 4.9v4.2M5.2 3.9c2.6.4 3.8 1.3 4 2.3" />
          </svg>
        )}
        <span className="project-branch-name">{label}</span>
        <span className="git-branch-caret">⌄</span>
      </button>
      {open && <ProjectBranchPopup panelId={panelId} root={root} anchorEl={chip.current} onClose={() => setOpen(false)} />}
    </>
  );
}

function ProjectBranchPopup({ panelId, root, anchorEl, onClose }: { panelId: string; root: string; anchorEl: HTMLElement | null; onClose(): void }) {
  const repos = useProjectGit((s) => s.repos[root] ?? NO_REPOS);
  const busy = useProjectGit((s) => s.busy[root] ?? null);
  const states = useStore(useShallow((s) => repos.map((repo) => s.repos[repo.root])));
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [section, setSection] = useState<{ local: boolean; remote: boolean }>({ local: true, remote: false });
  const [naming, setNaming] = useState(false);
  const roots = repos.map((repo) => repo.root);
  const common = useMemo(() => commonBranches(roots), [roots.join('|'), states]); // eslint-disable-line react-hooks/exhaustive-deps
  const allOn = (name: string) => states.every((state) => state?.current === name);
  const q = query.trim().toLowerCase();
  const match = (text: string) => !q || text.toLowerCase().includes(q);
  const ahead = states.reduce((n, state) => n + (state?.ahead ?? 0), 0);
  const behind = states.reduce((n, state) => n + (state?.behind ?? 0), 0);

  const all = (verb: Parameters<typeof runInAll>[2], label: string, arg?: string) => {
    onClose();
    void runInAll(panelId, root, verb, label, arg);
  };

  const pickedRepo = repos.find((repo) => repo.root === picked);
  if (pickedRepo) {
    return (
      <Popover anchorEl={anchorEl} onClose={onClose}>
        <div className="pb-popup">
          <button className="menu-item pb-back" onClick={() => setPicked(null)}>
            <span>‹ All repositories</span>
            <kbd>{pickedRepo.name}</kbd>
          </button>
          <BranchMenuBody panelId={panelId} root={pickedRepo.root} onClose={onClose} elsewhere />
        </div>
      </Popover>
    );
  }

  const branchActions = (name: string, remote: boolean) => {
    const local = remote ? name.replace(/^[^/]+\//, '') : name;
    if (allOn(local)) return <div className="branch-actions"><div className="pb-none">Every repository is on {local}.</div></div>;
    return (
      <div className="branch-actions">
        {(
          <button className="menu-item" onClick={() => all('checkout', `Checking out ${local}`, name)}>
            <span><Ico name="checkout" />Check out in every repository</span>
          </button>
        )}
        <button className="menu-item" onClick={() => all('merge', `Merging ${name}`, name)}>
          <span><Ico name="merge" />Merge <em>{name}</em> into the current branch of each</span>
        </button>
        <button className="menu-item" onClick={() => all('rebase', `Rebasing onto ${name}`, name)}>
          <span><Ico name="rebase" />Rebase the current branch of each onto <em>{name}</em></span>
        </button>
      </div>
    );
  };

  return (
    <Popover anchorEl={anchorEl} onClose={onClose}>
      <div className="pb-popup">
        <input className="pb-search" autoFocus placeholder="Search for branches, actions, repositories" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => event.key === 'Escape' && onClose()} />
        {busy && (
          <div className="pb-busy">
            <span className="git-spinner" /> {busy}…
          </div>
        )}
        {!q && (
          <>
            <button className="menu-item" disabled={Boolean(busy)} onClick={() => all('pull', 'Updating')}>
              <span><Ico name="update" />Update Project</span>
              <kbd>{behind ? `pull ↓${behind}` : 'pull every repository'}</kbd>
            </button>
            <button className="menu-item" disabled={Boolean(busy)} onClick={() => all('push', 'Pushing')}>
              <span><Ico name="push" />Push…</span>
              <kbd>{ahead ? `↑${ahead} commits` : 'what is ahead'}</kbd>
            </button>
            <button className="menu-item" disabled={Boolean(busy)} onClick={() => all('fetch', 'Fetching')}>
              <span><Ico name="fetch" />Fetch</span>
              <kbd>every repository</kbd>
            </button>
            {naming ? (
              <label className="field">
                <span>New branch in every repository</span>
                <input
                  autoFocus
                  placeholder="feature/something"
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setNaming(false);
                    if (event.key !== 'Enter') return;
                    const name = (event.target as HTMLInputElement).value.trim();
                    if (name) all('createBranch', `Creating ${name}`, name);
                    else setNaming(false);
                  }}
                />
              </label>
            ) : (
              <button className="menu-item" onClick={() => setNaming(true)}>
                <span><Ico name="newBranch" />New Branch…</span>
                <kbd>in every repository</kbd>
              </button>
            )}
            <div className="menu-separator" />
          </>
        )}

        <div className="menu-label pb-heading">Repositories <em>{repos.length}</em></div>
        <div className="pb-repos">
          {repos.filter((repo) => match(repo.name)).map((repo) => {
            const state = states[repos.indexOf(repo)];
            return (
              <button key={repo.root} className="menu-item pb-repo" onClick={() => setPicked(repo.root)} title={repo.root}>
                <span className="pb-repo-name">
                  <i className="pb-swatch" style={{ background: repoColour(repo.name) }} />
                  {repo.name}
                  {state?.busy && <span className="git-spinner" />}
                </span>
                <kbd>
                  {state?.files.length ? <em className="pb-dirty" title="Uncommitted changes">●</em> : null}
                  {state?.ahead ? <em className="git-ahead">↑{state.ahead}</em> : null}
                  {state?.behind ? <em className="git-behind">↓{state.behind}</em> : null}
                  {state ? (state.detached ? 'detached' : state.branch ?? '') : '…'} ›
                </kbd>
              </button>
            );
          })}
        </div>

        <div className="menu-separator" />
        <button className="menu-label pb-section" onClick={() => setSection((s) => ({ ...s, local: !s.local }))}>
          <span className={`pb-caret${section.local || q ? ' is-open' : ''}`}>›</span> Common Local Branches
        </button>
        {(section.local || q) && common.local.filter(match).map((name) => (
          <div key={`l:${name}`}>
            <button className={`menu-item${allOn(name) ? ' is-on' : ''}`} onClick={() => setExpanded(expanded === `l:${name}` ? null : `l:${name}`)}>
              <span>{allOn(name) ? <span className="pb-star" title="Every repository is on it">★</span> : <Ico name="branch" />}{name}</span>
              <kbd>{states[0]?.local.find((branch) => branch.name === name)?.upstream ?? ''} ›</kbd>
            </button>
            {expanded === `l:${name}` && branchActions(name, false)}
          </div>
        ))}
        {(section.local || q) && !common.local.length && <div className="pb-none">No branch is in every repository.</div>}
        <button className="menu-label pb-section" onClick={() => setSection((s) => ({ ...s, remote: !s.remote }))}>
          <span className={`pb-caret${section.remote || q ? ' is-open' : ''}`}>›</span> Common Remote Branches
        </button>
        {(section.remote || q) && common.remote.filter(match).slice(0, 60).map((name) => (
          <div key={`r:${name}`}>
            <button className="menu-item" onClick={() => setExpanded(expanded === `r:${name}` ? null : `r:${name}`)}>
              <span><Ico name="remote" />{name}</span>
              <kbd>›</kbd>
            </button>
            {expanded === `r:${name}` && branchActions(name, true)}
          </div>
        ))}
      </div>
    </Popover>
  );
}
