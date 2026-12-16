import { create } from 'zustand';

/*
 * The changes left out of the next commit, per file — IntelliJ's checkboxes in
 * the diff. A file with none left out is committed whole, as before; one with
 * some is committed as its current version with those changes put back (see
 * `partialText`). Cleared for a file once it is committed.
 */

interface PartialCommit {
  /** Absolute path → keys of the changes left out (see `chunkKey`). */
  excluded: Record<string, string[]>;
  toggle(path: string, key: string): void;
  clear(paths: string[]): void;
}

export const usePartialCommit = create<PartialCommit>((set) => ({
  excluded: {},
  toggle: (path, key) =>
    set((prev) => {
      const now = prev.excluded[path] ?? [];
      const next = now.includes(key) ? now.filter((one) => one !== key) : [...now, key];
      const excluded = { ...prev.excluded };
      if (next.length) excluded[path] = next;
      else delete excluded[path];
      return { excluded };
    }),
  clear: (paths) =>
    set((prev) => {
      const excluded = { ...prev.excluded };
      for (const path of paths) delete excluded[path];
      return { excluded };
    }),
}));
