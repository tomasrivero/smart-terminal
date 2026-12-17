import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/*
 * The parts every context menu is built from, drawn the way IntelliJ draws
 * them: an icon column, the label, the shortcut at the right, and submenus
 * that open beside their row on hover rather than unfolding inside the list.
 *
 * A submenu is rendered into <body> (so a scrolling menu cannot clip it) and
 * marked `data-menu-flyout`, which the Popover treats as part of itself: a
 * click in it does not count as a click outside.
 */

/** Outline icons, 16×16, stroked in the row's colour unless they carry their own. */
const PATHS: Record<string, ReactNode> = {
  database: (
    <>
      <ellipse cx="8" cy="3.8" rx="5" ry="1.9" />
      <path d="M3 3.8v8.4c0 1 2.2 1.9 5 1.9s5-.9 5-1.9V3.8M3 8c0 1 2.2 1.9 5 1.9S13 9 13 8" />
    </>
  ),
  new: <path d="M8 3v10M3 8h10" />,
  file: <path d="M4 1.8h5.2L12.5 5v9.2h-8.5zM9 2v3.3h3.3" />,
  folder: <path d="M1.8 4.2h4.4l1.4 1.5h6.6v7.6H1.8z" />,
  cut: (
    <>
      <circle cx="4.5" cy="11.5" r="2" />
      <circle cx="11.5" cy="11.5" r="2" />
      <path d="M5.8 10 11 2.5M10.2 10 5 2.5" />
    </>
  ),
  copy: (
    <>
      <rect x="5" y="5" width="8.5" height="9" rx="1.2" />
      <path d="M3 10.8V3.2c0-.7.5-1.2 1.2-1.2h6.6" />
    </>
  ),
  paste: (
    <>
      <path d="M5.5 2.5H4c-.7 0-1.2.5-1.2 1.2v9.6c0 .7.5 1.2 1.2 1.2h8c.7 0 1.2-.5 1.2-1.2V3.7c0-.7-.5-1.2-1.2-1.2h-1.5" />
      <rect x="5.5" y="1.5" width="5" height="2.4" rx=".8" />
    </>
  ),
  link: <path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.9-.9" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4.3" />
      <path d="m10.2 10.2 3.6 3.6" />
    </>
  ),
  usages: (
    <>
      <circle cx="6.5" cy="6.5" r="3.6" />
      <path d="m9.2 9.2 3.8 3.8M5 6.5h3" />
    </>
  ),
  rename: <path d="M2.5 13.5h11M4 10.5 10.7 3.8a1.3 1.3 0 0 1 1.8 1.8L5.8 12.3 3.5 13z" />,
  refactor: <path d="M3 5h8.5l-2.2-2.2M13 11H4.5l2.2 2.2" />,
  trash: <path d="M2.8 4.2h10.4M6.2 4V2.6h3.6V4M4 4.2l.7 9.3h6.6l.7-9.3M6.6 6.8v4.4M9.4 6.8v4.4" />,
  format: <path d="M2.5 3.5h11M5 6.5h8.5M5 9.5h8.5M2.5 12.5h11" />,
  imports: <path d="M2.5 4h7M2.5 8h7M2.5 12h4M11 9.5l2 2.5 2-5" />,
  run: <path d="M5 3.2v9.6l7.6-4.8z" />,
  debug: (
    <>
      <path d="M5.3 6.2c0-1.6 1.2-2.8 2.7-2.8s2.7 1.2 2.7 2.8v3.4c0 1.6-1.2 2.9-2.7 2.9s-2.7-1.3-2.7-2.9z" />
      <path d="M8 7v5.3M2.6 8h2.7M10.7 8h2.7M3.3 4.6l2 1.4M12.7 4.6l-2 1.4M3.3 12.2l2-1.3M12.7 12.2l-2-1.3M6.4 3.6 5.4 2.2M9.6 3.6l1-1.4" />
    </>
  ),
  split: (
    <>
      <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.3" />
      <path d="M8 2.5v11" />
    </>
  ),
  open: <path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5V13c0 .3-.2.5-.5.5H3c-.3 0-.5-.2-.5-.5V4.5c0-.3.2-.5.5-.5h3.5" />,
  terminal: (
    <>
      <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.3" />
      <path d="m4.5 6 2 2-2 2M8 10.5h3.5" />
    </>
  ),
  finder: (
    <>
      <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.6" />
      <path d="M8 2.5c-1 2-1.3 4.3-1 6.5h1.6c-.2 1.5 0 3 .4 4.5M5 6v1M11 6v1M5 10.5c1.8 1 4.2 1 6 0" />
    </>
  ),
  history: <path d="M2.6 8a5.4 5.4 0 1 0 1.6-3.8M2.3 2.6v2.6h2.6M8 5v3.3l2.2 1.4" />,
  git: (
    <>
      <circle cx="4.5" cy="3.5" r="1.6" />
      <circle cx="4.5" cy="12.5" r="1.6" />
      <circle cx="11.5" cy="6" r="1.6" />
      <path d="M4.5 5.1v5.8M11.5 7.6c0 2.4-2.2 2.8-5.6 3.9" />
    </>
  ),
  reload: <path d="M13.2 8A5.2 5.2 0 1 1 11.6 4.3M13.4 2.3v2.9h-2.9" />,
  compare: (
    <>
      <rect x="1.8" y="2.5" width="5" height="11" rx="1" />
      <rect x="9.2" y="2.5" width="5" height="11" rx="1" />
      <path d="M3.5 6h1.6M3.5 9h1.6M11 7.5h1.6" />
    </>
  ),
  diagram: (
    <>
      <rect x="5.5" y="1.8" width="5" height="3.6" rx=".6" />
      <rect x="1.6" y="10.6" width="5" height="3.6" rx=".6" />
      <rect x="9.4" y="10.6" width="5" height="3.6" rx=".6" />
      <path d="M8 5.4v2.8M4.1 10.6V8.2h7.8v2.4" />
    </>
  ),
  build: <path d="M10.6 2.2a3.3 3.3 0 0 0-3.9 4.2L2.3 10.8a1.4 1.4 0 0 0 2 2l4.4-4.4a3.3 3.3 0 0 0 4.2-3.9l-2 2-1.9-.4-.4-1.9z" />,
  window: (
    <>
      <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.3" />
      <path d="M1.8 5.5h12.4" />
    </>
  ),
  root: <path d="M2 13.5h12M4 13.5V7l4-3.5L12 7v6.5M6.5 13.5V10h3v3.5" />,
  duplicate: (
    <>
      <rect x="5" y="5" width="8.5" height="9" rx="1.2" />
      <path d="M3 10.8V3.2c0-.7.5-1.2 1.2-1.2h6.6M9.2 7.6v4M7.2 9.6h4" />
    </>
  ),
  move: <path d="M8 2v12M2 8h12M8 2 6.2 3.8M8 2l1.8 1.8M8 14l-1.8-1.8M8 14l1.8-1.8M2 8l1.8-1.8M2 8l1.8 1.8M14 8l-1.8-1.8M14 8l-1.8 1.8" />,
  rollback: <path d="M5.5 3.2 2.6 6l2.9 2.8M2.8 6h6.4a3.9 3.9 0 0 1 0 7.8H6" />,
  clipboard: (
    <>
      <path d="M5.5 2.5H4c-.7 0-1.2.5-1.2 1.2v9.6c0 .7.5 1.2 1.2 1.2h8c.7 0 1.2-.5 1.2-1.2V3.7c0-.7-.5-1.2-1.2-1.2h-1.5" />
      <path d="M5.5 7.5h5M5.5 10h3.5" />
    </>
  ),
  claude: <path d="M8 1.8v12.4M1.8 8h12.4M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8" />,
  goto: <path d="M2.5 8h9M8.5 4.5 12 8l-3.5 3.5M14 3v10" />,
  bookmark: <path d="M4 2h8v12l-4-3-4 3z" />,
  fold: <path d="M4 6l4-3.5L12 6M4 10l4 3.5 4-3.5" />,
  generate: <path d="M8 2v3M8 11v3M2 8h3M11 8h3M4 4l2 2M10 10l2 2M12 4l-2 2M6 10l-2 2" />,
  info: (
    <>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 7.2v4M8 4.9v.1" />
    </>
  ),
};

export type MkIconName = keyof typeof PATHS;

/** Colours IntelliJ gives a few of its icons, so the menu reads at a glance. */
const TINT: Partial<Record<string, string>> = {
  run: 'var(--ok)',
  debug: 'var(--ok)',
  trash: 'var(--danger)',
  diagram: 'var(--accent)',
  claude: 'var(--mk-claude, #d97757)',
  git: 'var(--warn)',
  build: 'var(--info)',
};

export function MkIcon({ name, size = 15 }: { name: MkIconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke={TINT[name] ?? 'currentColor'}
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {PATHS[name]}
    </svg>
  );
}

/* ------------------------------------------------------------------------ */

/** One level of a menu: which of its submenus is open. */
const Level = createContext<{ open: string | null; setOpen(id: string | null): void; depth: number }>({
  open: null,
  setOpen: () => {},
  depth: 0,
});

/** The root of a menu built from these parts; a Popover's children go inside it. */
export function MkMenu({ children, className }: { children: ReactNode; className?: string }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Level.Provider value={{ open, setOpen, depth: 0 }}>
      <div className={`mk-menu${className ? ` ${className}` : ''}`} role="menu">
        {children}
      </div>
    </Level.Provider>
  );
}

type IconProp = MkIconName | ReactNode | null | undefined;

function iconOf(icon: IconProp) {
  if (!icon) return null;
  if (typeof icon === 'string' && icon in PATHS) return <MkIcon name={icon as MkIconName} />;
  return icon;
}

export function MkItem({
  icon,
  label,
  shortcut,
  detail,
  onClick,
  disabled,
  danger,
  checked,
  title,
}: {
  icon?: IconProp;
  label: ReactNode;
  shortcut?: string;
  /** A faint word after the label: what it acts on. */
  detail?: string;
  onClick(): void;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  title?: string;
}) {
  const level = useContext(Level);
  return (
    <button
      type="button"
      role="menuitem"
      className={`mk-item${danger ? ' is-danger' : ''}${checked ? ' is-checked' : ''}`}
      disabled={disabled}
      title={title}
      onMouseEnter={() => level.setOpen(null)}
      onClick={onClick}
    >
      <span className="mk-icon">{checked ? <span className="mk-check">✓</span> : iconOf(icon)}</span>
      <span className="mk-label">
        {label}
        {detail && <span className="mk-detail">{detail}</span>}
      </span>
      {shortcut && <kbd className="mk-key">{shortcut}</kbd>}
    </button>
  );
}

export function MkSep() {
  return <div className="mk-sep" role="separator" />;
}

/** A small title over a group of rows, or over the whole menu. */
export function MkHeading({ icon, title, detail }: { icon?: IconProp; title: ReactNode; detail?: ReactNode }) {
  return (
    <div className="mk-heading">
      {icon && <span className="mk-icon">{iconOf(icon)}</span>}
      <span className="mk-heading-title">{title}</span>
      {detail && <span className="mk-heading-detail">{detail}</span>}
    </div>
  );
}

/** A row that opens a menu beside it, on hover or on click. */
export function MkSub({ icon, label, children, disabled }: { icon?: IconProp; label: ReactNode; children: ReactNode; disabled?: boolean }) {
  const level = useContext(Level);
  const id = useId();
  const row = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | null>(null);
  const open = level.open === id;
  const [inner, setInner] = useState<string | null>(null);
  useEffect(() => () => void (timer.current && window.clearTimeout(timer.current)), []);
  return (
    <>
      <button
        ref={row}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        className={`mk-item mk-has-sub${open ? ' is-open' : ''}`}
        disabled={disabled}
        onMouseEnter={() => {
          if (timer.current) window.clearTimeout(timer.current);
          // A short wait, so passing over a row on the way down does not flash its submenu.
          timer.current = window.setTimeout(() => level.setOpen(id), 110);
        }}
        onMouseLeave={() => {
          if (timer.current) window.clearTimeout(timer.current);
        }}
        onClick={() => level.setOpen(open ? null : id)}
      >
        <span className="mk-icon">{iconOf(icon)}</span>
        <span className="mk-label">{label}</span>
        <span className="mk-chevron" aria-hidden>
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
            <path d="m3.5 2 3 3-3 3" />
          </svg>
        </span>
      </button>
      {open && row.current && (
        <Flyout anchor={row.current}>
          <Level.Provider value={{ open: inner, setOpen: setInner, depth: level.depth + 1 }}>{children}</Level.Provider>
        </Flyout>
      )}
    </>
  );
}

function Flyout({ anchor, children }: { anchor: HTMLElement; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const box = anchor.getBoundingClientRect();
      const size = el.getBoundingClientRect();
      const margin = 8;
      let left = box.right + 2;
      if (left + size.width > window.innerWidth - margin) left = box.left - size.width - 2;
      let top = box.top - 5;
      if (top + size.height > window.innerHeight - margin) top = window.innerHeight - margin - size.height;
      setAt({ top: Math.max(margin, top), left: Math.max(margin, left) });
    };
    place();
    const watcher = new ResizeObserver(place);
    watcher.observe(el);
    return () => watcher.disconnect();
  }, [anchor]);
  return createPortal(
    <div
      ref={ref}
      data-menu-flyout=""
      className="mk-menu mk-flyout"
      role="menu"
      style={{ top: at?.top ?? 0, left: at?.left ?? 0, visibility: at ? 'visible' : 'hidden' }}
    >
      {children}
    </div>,
    document.body,
  );
}

/** ⌥⇧⌘U, the way a Mac menu writes it, from `Alt-Shift-Mod-u`. */
export function keyLabel(spec: string): string {
  const mac = navigator.platform.toLowerCase().includes('mac');
  const parts = spec.split('-');
  const key = parts.pop() ?? '';
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const glyph = (name: string, macGlyph: string, other: string) => (mods.has(name) ? (mac ? macGlyph : other) : '');
  const named: Record<string, string> = { enter: '⏎', backspace: '⌫', delete: '⌦', escape: '⎋', space: '␣', up: '↑', down: '↓', left: '←', right: '→' };
  const shown = named[key.toLowerCase()] ?? (key.length === 1 ? key.toUpperCase() : key);
  if (!mac) return [...parts.map((p) => (p === 'Mod' ? 'Ctrl' : p)), shown].join('+');
  return `${glyph('ctrl', '⌃', '')}${glyph('alt', '⌥', '')}${glyph('shift', '⇧', '')}${glyph('mod', '⌘', '')}${glyph('meta', '⌘', '')}${shown}`;
}
