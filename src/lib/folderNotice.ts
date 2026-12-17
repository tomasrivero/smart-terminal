/*
 * The one-line notice at the foot of a folder — "Saved", "Build successful",
 * "184 files updated in 21 commits" — that anything can raise, not only the
 * folder's own code.
 */
const listeners = new Map<string, (notice: { text: string; good: boolean }) => void>();

export function listenFolderNotice(panelId: string, fn: (notice: { text: string; good: boolean }) => void) {
  listeners.set(panelId, fn);
  return () => {
    if (listeners.get(panelId) === fn) listeners.delete(panelId);
  };
}

export function tellFolder(panelId: string, text: string, good = false) {
  listeners.get(panelId)?.({ text, good });
}
