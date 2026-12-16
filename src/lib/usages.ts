import { create } from 'zustand';
import { asFilePanel, useStore } from '../state/store';
import { allLeaves, leafOfTab } from '../state/layout';
import { clientFor, hasCapability, languageFor } from './languages/host';
import { placeTool } from './toolDock';

/*
 * Find Usages, as IntelliJ's Find window shows it: every place a name is used
 * in the project, found by a whole-word search and then asked of the
 * language (what each one is, which class and method it sits in), grouped by
 * kind of usage, module, package, class and method, with a preview beside.
 */

export interface UsageHit {
  path: string;
  relative: string;
  module: string;
  packageName: string;
  type: string | null;
  typeKind: string | null;
  member: string | null;
  memberKind: string | null;
  kind: string;
  line: number;
  column: number;
  from: number;
  to: number;
  text: string;
}

export interface UsageSearch {
  id: string;
  title: string;
  name: string;
  qualified: string | null;
  targetPath: string;
  root: string;
  filesPanelId: string;
  hits: UsageHit[];
  loading: boolean;
  progress: string;
  note: string | null;
}

interface UsagesState {
  searches: UsageSearch[];
  active: string | null;
  setActive(id: string): void;
  close(id: string): void;
  patch(id: string, patch: Partial<UsageSearch>): void;
}

export const useUsages = create<UsagesState>((set) => ({
  searches: [],
  active: null,
  setActive: (id) => set({ active: id }),
  close: (id) =>
    set((state) => {
      const searches = state.searches.filter((one) => one.id !== id);
      return { searches, active: state.active === id ? (searches[searches.length - 1]?.id ?? null) : state.active };
    }),
  patch: (id, patch) => set((state) => ({ searches: state.searches.map((one) => (one.id === id ? { ...one, ...patch } : one)) })),
}));

/** The Find or Debug window of one project ('' for one opened from no folder). */
export function toolPanelOf(panels: Record<string, import('../state/types').Panel>, kind: 'usages' | 'debug', root: string) {
  return Object.values(panels).find((panel) => panel.kind === kind && (panel.root ?? '') === root);
}

/** The module a file is in: the folders above its `src`, under the root. */
export function moduleOfPath(relative: string): string {
  const parts = relative.split('/');
  const src = parts.indexOf('src');
  return src > 0 ? parts.slice(0, src).join('/') : parts.length > 1 ? parts[0] : '';
}

/** Show the Find window under the folder, opening it the first time. */
function showPanel(filesPanelId: string) {
  const store = useStore.getState();
  const root = asFilePanel(store.panels[filesPanelId])?.root ?? '';
  const existing = toolPanelOf(store.panels, 'usages', root);
  // Docked in the folder: brought to the front of its strip.
  if (existing && placeTool(filesPanelId, existing.id)) return;
  if (existing && allLeaves(store.layout).some((leaf) => leaf.tabs.includes(existing.id))) {
    const leaf = leafOfTab(store.layout, existing.id);
    if (leaf) store.focusPanel(leaf.id, existing.id);
    return;
  }
  store.openToolPanel('usages', root || undefined);
  const after = useStore.getState();
  const opened = toolPanelOf(after.panels, 'usages', root);
  if (opened && placeTool(filesPanelId, opened.id, true)) return;
  const filesLeaf = leafOfTab(after.layout, filesPanelId);
  if (opened && filesLeaf) after.moveTab(opened.id, filesLeaf.id, 'bottom');
}

/**
 * Look for `name` across the folder of `filesPanelId`. `path` and
 * `declaration` say where it is declared, so the declaration itself is not
 * counted; `qualified` (a class's full name) keeps out namesakes in other
 * packages that do not import it.
 */
export async function findUsages({
  filesPanelId,
  name,
  path,
  declaration = null,
  qualified = null,
}: {
  filesPanelId: string;
  name: string;
  path: string;
  declaration?: number | null;
  qualified?: string | null;
}) {
  const root = asFilePanel(useStore.getState().panels[filesPanelId])?.root;
  if (!root || !name) return;
  const id = crypto.randomUUID();
  const search: UsageSearch = {
    id,
    title: qualified ?? name,
    name,
    qualified,
    targetPath: path,
    root,
    filesPanelId,
    hits: [],
    loading: true,
    progress: 'Searching…',
    note: null,
  };
  // The same name searched again replaces its tab, as IntelliJ reuses it.
  // Per project: a search in another folder neither replaces this one nor pushes it out.
  useUsages.setState((state) => {
    const kept = state.searches.filter((one) => !(one.title === search.title && one.root === root));
    const mine = [...kept.filter((one) => one.root === root), search].slice(-8);
    return { searches: [...kept.filter((one) => one.root !== root), ...mine], active: id };
  });
  showPanel(filesPanelId);

  const rule = languageFor(path);
  const include = rule?.extensions.length ? rule.extensions.map((ext) => `*.${ext}`).join(', ') : '';
  const { excludedGlobs } = await import('./projectStructure');
  const found = await window.api.files.search(root, { query: name, wholeWord: true, caseSensitive: true, regex: false, include, exclude: excludedGlobs(root).join(', ') });
  if (!found.ok) {
    useUsages.getState().patch(id, { loading: false, note: found.error ?? 'The search failed.' });
    return;
  }
  const files = found.files ?? [];
  const classify = rule && hasCapability(rule, 'classify') ? clientFor(rule) : null;
  const pkg = qualified && qualified.includes('.') ? qualified.slice(0, qualified.lastIndexOf('.')) : null;
  const hits: UsageHit[] = [];
  const BATCH = 30;
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    useUsages.getState().patch(id, { progress: `Reading ${Math.min(i + BATCH, files.length)} of ${files.length} files…` });
    const read = classify ? await window.api.lang.heads(batch.map((file) => ({ path: file.path }))) : null;
    for (const [index, file] of batch.entries()) {
      const relative = file.relative || file.path.slice(root.length + 1);
      const module = moduleOfPath(relative);
      const text = read?.ok ? read.files[index]?.text : undefined;
      if (classify && text != null) {
        // A class of the same name elsewhere: used here only if this file can see ours.
        if (pkg && file.path !== path) {
          const filePkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1] ?? '';
          const sees = filePkg === pkg || text.includes(`import ${qualified};`) || text.includes(`import ${pkg}.*;`) || text.includes(qualified!);
          if (!sees) continue;
        }
        const answer = await classify
          .request<{ packageName: string; usages: Array<Omit<UsageHit, 'path' | 'relative' | 'module' | 'packageName'>> }>('classify', {
            path: file.path,
            text,
            name,
            declaration: file.path === path ? declaration : null,
          })
          .catch(() => null);
        for (const usage of answer?.usages ?? []) hits.push({ ...usage, path: file.path, relative, module, packageName: answer!.packageName });
      } else {
        for (const match of file.matches) {
          hits.push({
            path: file.path,
            relative,
            module,
            packageName: relative.split('/').slice(0, -1).join('/'),
            type: relative.split('/').pop() ?? relative,
            typeKind: null,
            member: null,
            memberKind: null,
            kind: 'Usage',
            line: match.line,
            column: match.column,
            from: -1,
            to: -1,
            text: match.text,
          });
        }
      }
    }
    useUsages.getState().patch(id, { hits: [...hits] });
  }
  useUsages.getState().patch(id, { loading: false, progress: '', note: found.cut ? 'The search stopped early: too many matches. Some usages may be missing.' : null });
}
