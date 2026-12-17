/** Git's verbs, drawn: the project branch widget and the git panel's own buttons use the same ones. */

/** The small drawings beside each action and row: one per verb, the same everywhere. */
export const ICON = {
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
export function Ico({ name }: { name: keyof typeof ICON }) {
  return (
    <svg className="pb-ico" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICON[name]}
    </svg>
  );
}
