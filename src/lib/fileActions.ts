import { asFilePanel, useStore } from '../state/store';
import { allLeaves } from '../state/layout';
import { openDiff } from '../components/DiffDialog';
import { openClassDiagram } from '../components/ClassDiagram';
import { clientFor, hasCapability, languageFor } from './languages/host';

/*
 * What a file's menu does, whichever menu it is: the explorer's row, the
 * editor's right click. One place, so the two say and do the same thing.
 * Each returns a sentence for the person, or null when it went well quietly.
 */

const nameOf = (path: string) => path.split('/').pop() ?? path;
const dirOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

/** The files panel in front, for actions that start outside one (the editor, a shortcut). */
export function frontFilesPanel(): string | null {
  const state = useStore.getState();
  const leaves = allLeaves(state.layout);
  const active = leaves.find((leaf) => leaf.id === state.activeLeafId);
  for (const id of [active, ...leaves].flatMap((leaf) => (leaf ? [leaf.active, ...leaf.tabs] : []))) if (id && asFilePanel(state.panels[id])?.root) return id;
  return null;
}

/** The panel whose folder holds this path: where the file was opened from. */
export function panelFor(path: string): { panelId: string; root: string } | null {
  const state = useStore.getState();
  let best: { panelId: string; root: string } | null = null;
  for (const [id, panel] of Object.entries(state.panels)) {
    const root = asFilePanel(panel)?.root;
    if (root && (path === root || path.startsWith(`${root}/`)) && (!best || root.length > best.root.length)) best = { panelId: id, root };
  }
  if (best) return best;
  const front = frontFilesPanel();
  const root = front ? asFilePanel(state.panels[front])?.root : null;
  return front && root ? { panelId: front, root } : null;
}

async function copy(text: string, what: string): Promise<string> {
  await navigator.clipboard.writeText(text);
  return `Copied ${what}: ${text.length > 80 ? `…${text.slice(-78)}` : text}`;
}

export const copyAbsolutePath = (path: string) => copy(path, 'the path');
export const copyFileName = (path: string) => copy(nameOf(path), 'the name');
export function copyPathFromRoot(path: string, root: string | null) {
  const relative = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  return copy(relative, 'the path from the root');
}

/** The qualified name of the class in a file, when its language knows it. */
export async function copyReference(path: string): Promise<string> {
  const rule = languageFor(path);
  if (!hasCapability(rule, 'qualifiedName')) return copy(path, 'the path');
  const read = await window.api.lang.heads([{ path }]);
  const text = read.ok ? read.files[0]?.text ?? '' : '';
  const answer = await clientFor(rule!)
    .request<{ clipboard?: string } | null>('qualifiedName', { path, text })
    .catch(() => null);
  return copy(answer?.clipboard ?? path, 'the reference');
}

/** The qualified name, without copying it. */
export async function copyReferenceText(path: string): Promise<string | null> {
  const rule = languageFor(path);
  if (!hasCapability(rule, 'qualifiedName')) return null;
  const read = await window.api.lang.heads([{ path }]);
  const text = read.ok ? read.files[0]?.text ?? '' : '';
  const answer = await clientFor(rule!).request<{ clipboard?: string } | null>('qualifiedName', { path, text }).catch(() => null);
  return answer?.clipboard && answer.clipboard !== path ? answer.clipboard : null;
}

export function canReference(path: string) {
  return hasCapability(languageFor(path), 'qualifiedName');
}

async function readDisk(path: string): Promise<string | null> {
  const read = await window.api.lang.heads([{ path }]);
  return read.ok ? read.files[0]?.text ?? null : null;
}

/** What the editor holds for this file, when it holds something the disk does not. */
export function unsavedText(path: string): string | null {
  const buffer = useStore.getState().buffers[path] as { text?: string; savedText?: string } | undefined;
  return buffer && typeof buffer.text === 'string' && buffer.text !== buffer.savedText ? buffer.text : null;
}

export async function compareWithClipboard(path: string): Promise<string | null> {
  const clip = await navigator.clipboard.readText().catch(() => '');
  if (!clip) return 'The clipboard holds no text.';
  const mine = unsavedText(path) ?? (await readDisk(path));
  if (mine == null) return 'The file could not be read.';
  openDiff({ title: `${nameOf(path)} vs Clipboard`, left: { label: nameOf(path), text: mine }, right: { label: 'Clipboard', text: clip } });
  return null;
}

export async function compareWithEditor(path: string): Promise<string | null> {
  const editing = unsavedText(path);
  if (editing == null) return 'The editor has no unsaved changes for this file.';
  const disk = await readDisk(path);
  openDiff({ title: `${nameOf(path)}: disk vs editor`, left: { label: 'On disk', text: disk ?? '' }, right: { label: 'In the editor', text: editing } });
  return null;
}

export async function compareFiles(a: string, b: string): Promise<string | null> {
  const [left, right] = await Promise.all([readDisk(a), readDisk(b)]);
  if (left == null || right == null) return `${nameOf(left == null ? a : b)} could not be read.`;
  openDiff({ title: `${nameOf(a)} vs ${nameOf(b)}`, left: { label: a, text: unsavedText(a) ?? left }, right: { label: b, text: unsavedText(b) ?? right } });
  return null;
}

async function repoOf(path: string, isDirectory = false): Promise<string | null> {
  const answer = await window.api.git.call('root', isDirectory ? path : dirOf(path));
  const value = (answer as { value?: unknown }).value;
  return answer.ok && typeof value === 'string' ? value : null;
}

/** Local changes to a file or a folder against the last commit. */
export async function showGitDiff(path: string, isDirectory = false): Promise<string | null> {
  const repo = await repoOf(path, isDirectory);
  if (!repo) return 'This is not in a git repository.';
  const relative = path === repo ? '.' : path.slice(repo.length + 1);
  let answer = (await window.api.git.call('diff', repo, { file: relative })) as { ok: boolean; patch?: string; error?: string };
  if (answer.ok && !answer.patch && !isDirectory) {
    // Never committed: shown whole, as one addition.
    const untracked = (await window.api.git.call('diff', repo, { file: relative, untracked: true })) as typeof answer;
    if (untracked.ok && untracked.patch) answer = untracked;
  }
  if (!answer.ok) return answer.error ?? 'git could not show the changes.';
  if (!answer.patch?.trim()) return `No local changes in ${nameOf(path)}.`;
  openDiff({ title: `Local changes · ${nameOf(path)}`, patch: answer.patch, leftLabel: 'HEAD', rightLabel: 'Working copy' });
  return null;
}

/** Put a file back as the last commit has it. What git never had goes to the Trash. */
export async function rollback(path: string, isDirectory = false): Promise<{ text: string; good: boolean }> {
  const repo = await repoOf(path, isDirectory);
  if (!repo) return { text: 'This is not in a git repository.', good: false };
  const relative = path === repo ? '.' : path.slice(repo.length + 1);
  const answer = (await window.api.git.call('discard', repo, { paths: [relative] })) as { ok: boolean; error?: string; unstagedOnly?: boolean };
  if (!answer.ok) return { text: answer.error ?? 'git could not roll it back.', good: false };
  // Every open file it covered takes what is on disk now, a folder's as well as a file's.
  const store = useStore.getState();
  for (const open of Object.keys(store.buffers)) {
    if (open === path || (isDirectory && (open.startsWith(`${path}/`) || open.startsWith(`${path}\\`)))) void store.revertBuffer(open);
  }
  if (answer.unstagedOnly) return { text: `Unstaged ${nameOf(path)}: the repository has no commit yet, so the files were left as they are.`, good: true };
  return { text: `Rolled back ${nameOf(path)}.`, good: true };
}

/** Read the file again. Unsaved edits are dropped only when asked twice: the first time says what would be lost. */
let reloadAsked: { path: string; at: number } | null = null;
export function reloadFromDisk(path: string, isDirectory = false): string {
  const store = useStore.getState();
  if (isDirectory) {
    void store.loadDir(path);
    return `Reloaded ${nameOf(path)}.`;
  }
  const buffer = store.buffers[path];
  if (buffer && buffer.text !== buffer.savedText && !(reloadAsked && reloadAsked.path === path && Date.now() - reloadAsked.at < 5000)) {
    reloadAsked = { path, at: Date.now() };
    return `${nameOf(path)} has unsaved changes — Reload from Disk again within 5 s to drop them.`;
  }
  reloadAsked = null;
  if (buffer) store.revertBuffer(path);
  return `Reloaded ${nameOf(path)} from disk.`;
}

export function showDiagram(path: string, isDirectory: boolean, popup: boolean, where?: { panelId: string; root: string } | null) {
  const at = where ?? panelFor(path);
  if (!at) return;
  openClassDiagram({ path, isDirectory, popup, panelId: at.panelId, root: at.root });
}
