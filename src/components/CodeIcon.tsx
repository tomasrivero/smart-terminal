import type { IconSpec } from '../global';
import { legible } from '../lib/looks';

/**
 * An icon a language extension asked for, drawn by the app.
 *
 * The extension names a shape from a fixed vocabulary, a colour, maybe a letter
 * and an overlay — "a blue circle with a C", "a green folder with a test
 * mark" — and the app draws it in its own hand, at the size the tree uses. The
 * explorer stays one piece of design however many extensions are installed,
 * and an icon cannot carry markup into the window.
 */
export function CodeIcon({ spec, size = 14, open = false, title }: { spec: IconSpec; size?: number; open?: boolean; title?: string }) {
  const colour = spec.color ? (spec.color.startsWith('#') ? legible(spec.color) : spec.color) : 'currentColor';
  const common = { width: size, height: size, viewBox: '0 0 16 16', style: { flex: '0 0 auto' as const }, 'aria-hidden': true as const };
  const letter = spec.letter ? (
    <text
      x="8"
      y="8.4"
      textAnchor="middle"
      dominantBaseline="central"
      fontSize={spec.letter.length > 1 ? 6.5 : 8.6}
      fontWeight="700"
      fontFamily="ui-sans-serif, -apple-system, system-ui, sans-serif"
      fill={spec.outline ? colour : 'var(--code-icon-ink, #fff)'}
    >
      {spec.letter}
    </text>
  ) : null;

  let body: React.ReactNode;
  switch (spec.shape) {
    case 'circle':
      body = (
        <>
          <circle cx="8" cy="8" r="6.4" fill={spec.outline ? 'none' : colour} stroke={colour} strokeWidth={spec.outline ? 1.4 : 0} strokeDasharray={spec.outline ? '2.2 1.4' : undefined} />
          {letter}
        </>
      );
      break;
    case 'square':
    case 'rounded':
      body = (
        <>
          <rect x="1.8" y="1.8" width="12.4" height="12.4" rx={spec.shape === 'rounded' ? 3 : 1.2} fill={spec.outline ? 'none' : colour} stroke={colour} strokeWidth={spec.outline ? 1.4 : 0} />
          {letter}
        </>
      );
      break;
    case 'diamond':
      body = (
        <>
          <path d="M8 1.2 14.8 8 8 14.8 1.2 8z" fill={spec.outline ? 'none' : colour} stroke={colour} strokeWidth={spec.outline ? 1.3 : 0} />
          {letter}
        </>
      );
      break;
    case 'hexagon':
      body = (
        <>
          <path d="M8 1.2 14 4.6v6.8L8 14.8 2 11.4V4.6z" fill={colour} />
          {letter}
        </>
      );
      break;
    case 'folder':
      body = (
        <>
          {open ? (
            <path d="M1.5 4h4l1.3 1.6H14v1.3H4.1L1.5 13z M4.1 6.9H15l-2.3 6.1H1.5z" fill={colour} />
          ) : (
            <path d="M1.5 3.6h4.2l1.3 1.6h7.5v8H1.5z" fill={colour} />
          )}
          {spec.letter && (
            <text x="9" y="10.2" textAnchor="middle" dominantBaseline="central" fontSize="6.4" fontWeight="800" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="var(--code-icon-ink, #fff)">
              {spec.letter}
            </text>
          )}
        </>
      );
      break;
    case 'package':
      body = (
        <>
          <path d="M1.5 3.6h4.2l1.3 1.6h7.5v8H1.5z" fill={colour} opacity="0.9" />
          <circle cx="8.8" cy="9.4" r="1.9" fill="var(--code-icon-ink, #fff)" opacity="0.85" />
        </>
      );
      break;
    case 'cube':
      body = (
        <>
          <path d="M8 1.5 14 4.6v6.8L8 14.5 2 11.4V4.6z" fill={colour} />
          <path d="M2 4.6 8 7.7l6-3.1M8 7.7v6.8" fill="none" stroke="var(--code-icon-ink, #fff)" strokeWidth="1" opacity="0.8" />
        </>
      );
      break;
    case 'stack':
      body = (
        <>
          <rect x="2" y="2.5" width="12" height="3" rx="1" fill={colour} />
          <rect x="2" y="6.5" width="12" height="3" rx="1" fill={colour} opacity="0.8" />
          <rect x="2" y="10.5" width="12" height="3" rx="1" fill={colour} opacity="0.6" />
        </>
      );
      break;
    case 'library':
      body = (
        <>
          <rect x="2" y="2.5" width="3" height="11" rx="0.8" fill={colour} />
          <rect x="6.2" y="2.5" width="3" height="11" rx="0.8" fill={colour} opacity="0.8" />
          <path d="M10.6 3.4l2.7-.8 2.2 10.1-2.7.8z" fill={colour} opacity="0.65" />
        </>
      );
      break;
    case 'gear':
      body = (
        <path
          fill={colour}
          d="M7 1h2l.4 1.8 1.4.6 1.6-1 1.4 1.4-1 1.6.6 1.4L15 7v2l-1.8.4-.6 1.4 1 1.6-1.4 1.4-1.6-1-1.4.6L9 15H7l-.4-1.8-1.4-.6-1.6 1-1.4-1.4 1-1.6-.6-1.4L1 9V7l1.8-.4.6-1.4-1-1.6 1.4-1.4 1.6 1 1.4-.6zM8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8z"
        />
      );
      break;
    case 'spring':
      // Spring Boot's leaf with a power sign: a configuration file it reads.
      body = (
        <>
          <path d="M14.6 1.4C9.2 1.2 2.4 3 1.6 9.4c-.3 2.4.8 4.4 2.6 5.2 1.9.9 4.6.6 6.6-.9 3.3-2.5 4.4-7.4 3.8-12.3z" fill={colour} />
          <path d="M8.1 5.4v3.3" stroke="var(--code-icon-ink, #fff)" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M5.9 6.6a3.1 3.1 0 1 0 4.4 0" fill="none" stroke="var(--code-icon-ink, #fff)" strokeWidth="1.4" strokeLinecap="round" />
        </>
      );
      break;
    case 'info':
      body = (
        <>
          <circle cx="8" cy="8" r="6.4" fill="none" stroke={colour} strokeWidth="1.3" />
          <path d="M8 7v4.2M8 4.6v.1" stroke={colour} strokeWidth="1.5" strokeLinecap="round" />
        </>
      );
      break;
    default:
      // a file, with a letter on it when one was asked for
      body = (
        <>
          <path d="M3.6 1.5h5.2l3.6 3.6v9.4H3.6z" fill={colour} opacity={spec.letter ? 1 : 0.9} />
          <path d="M8.8 1.5v3.6h3.6" fill="none" stroke="var(--code-icon-ink, #fff)" strokeWidth="0.9" opacity="0.6" />
          {spec.letter && (
            <text x="8" y="10.2" textAnchor="middle" dominantBaseline="central" fontSize="6.6" fontWeight="800" fontFamily="ui-sans-serif, system-ui, sans-serif" fill="var(--code-icon-ink, #fff)">
              {spec.letter}
            </text>
          )}
        </>
      );
  }

  return (
    <svg {...common}>
      {title && <title>{title}</title>}
      {spec.path ? (
        spec.outline ? (
          <path d={spec.path} fill="none" stroke={colour} strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" />
        ) : (
          <path d={spec.path} fill={colour} />
        )
      ) : (
        body
      )}
      {spec.overlay && <Overlay kind={spec.overlay} />}
    </svg>
  );
}

/** A small mark in the lower right corner: a test, a main, a lock. */
function Overlay({ kind }: { kind: string }) {
  const ring = { stroke: 'var(--bg)', strokeWidth: 1.2 };
  switch (kind) {
    case 'test':
      return <circle cx="12.6" cy="12.6" r="2.9" fill="#4fa356" {...ring} />;
    case 'main':
      return <path d="M10.4 9.6l4.4 3-4.4 3z" fill="#4fa356" {...ring} />;
    case 'lock':
      return <rect x="10.2" y="10.6" width="5" height="4.4" rx="1" fill="#8b94a5" {...ring} />;
    case 'error':
      return <circle cx="12.6" cy="12.6" r="2.9" fill="var(--code-error, #f7768e)" {...ring} />;
    case 'source':
      return <rect x="10.4" y="10.4" width="4.6" height="4.6" rx="1" fill="#e8eef7" {...ring} />;
    case 'resources':
      return <path d="M10.2 11h4.8M10.2 13.2h4.8" stroke="#fff" strokeWidth="1.3" />;
    case 'sealed':
    case 'final':
      return <path d="M11 10.5h3.6v4.5H11z" fill="#c27c2c" {...ring} />;
    case 'deprecated':
      return <path d="M2 14 14 2" stroke="var(--code-error, #f7768e)" strokeWidth="1.4" />;
    default:
      return <circle cx="12.6" cy="12.6" r="2.4" fill="var(--accent)" {...ring} />;
  }
}

/** Badges a provider can put on a file, drawn as overlays over its icon. */
export function badgeOverlay(badges: string[] | undefined): string | undefined {
  if (!badges?.length) return undefined;
  if (badges.includes('main')) return 'main';
  if (badges.includes('test')) return 'test';
  if (badges.includes('deprecated')) return 'deprecated';
  return undefined;
}
