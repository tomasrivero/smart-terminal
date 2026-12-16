import { create } from 'zustand';

/**
 * What the language provider last said about each open file, for the parts of
 * the window outside the editor: the outline, the breadcrumbs, the status bar.
 *
 * Kept apart from the app's store on purpose: it changes after every pause in
 * typing, and nothing in the main store should redraw because of that.
 */

export interface OutlineSymbol {
  name: string;
  kind: string;
  from: number;
  to: number;
  selFrom: number;
  selTo: number;
  detail: string;
  deprecated?: boolean;
  children: OutlineSymbol[];
}

export interface FileAnalysis {
  language: string;
  languageName: string;
  symbols: OutlineSymbol[];
  errors: number;
  warnings: number;
  infos: number;
  /** The caret, as an offset, so the breadcrumbs can say which member it is in. */
  cursor: number;
  /** Set when the provider failed to answer. */
  problem: string | null;
  busy: boolean;
}

interface AnalysisState {
  files: Record<string, FileAnalysis>;
  patch(path: string, patch: Partial<FileAnalysis>): void;
  drop(path: string): void;
}

const EMPTY: FileAnalysis = {
  language: '',
  languageName: '',
  symbols: [],
  errors: 0,
  warnings: 0,
  infos: 0,
  cursor: 0,
  problem: null,
  busy: false,
};

export const useAnalysis = create<AnalysisState>((set) => ({
  files: {},
  patch(path, patch) {
    set((state) => ({ files: { ...state.files, [path]: { ...(state.files[path] ?? EMPTY), ...patch } } }));
  },
  drop(path) {
    set((state) => {
      if (!state.files[path]) return state;
      const files = { ...state.files };
      delete files[path];
      return { files };
    });
  },
}));

/** The chain of symbols that contain an offset, outermost first: the breadcrumbs. */
export function symbolPath(symbols: OutlineSymbol[], offset: number): OutlineSymbol[] {
  const out: OutlineSymbol[] = [];
  let level = symbols;
  for (;;) {
    const hit = level.find((symbol) => symbol.from <= offset && offset <= symbol.to);
    if (!hit) return out;
    out.push(hit);
    level = hit.children ?? [];
  }
}

/**
 * Asked of whoever shows a file: open this place in it. The editor support
 * calls it for a definition in another file; the files panel answers by
 * opening the file and revealing the place. One listener per panel.
 */
export type NavigationTarget = { path: string; from?: number; to?: number; symbol?: string };
const navigators = new Set<(target: NavigationTarget, from: string) => boolean>();
export function onNavigate(fn: (target: NavigationTarget, from: string) => boolean) {
  navigators.add(fn);
  return () => navigators.delete(fn);
}
export function navigate(target: NavigationTarget, from: string) {
  for (const fn of navigators) if (fn(target, from)) return true;
  return false;
}

/** A place to go to once a file opens and its language has had a look at it. */
export const pendingReveals = new Map<string, { from?: number; to?: number; symbol?: string }>();

/**
 * Bumped when a build's shape may have changed — a Maven sync, a module added —
 * so every project view reads its project again.
 */
export const useProjectEpoch = create<{ epoch: number; bump(): void }>((set) => ({
  epoch: 0,
  bump: () => set((state) => ({ epoch: state.epoch + 1 })),
}));
