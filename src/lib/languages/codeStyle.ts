import type { CodeTheme, TokenStyle, CodeEditorColour } from '../../global';
import type { CodeStyleSettings } from '../../state/types';
import { TOKEN_TYPES, TOKEN_MODIFIERS } from './lexical';

/**
 * How code looks, the way IntelliJ's and VS Code's colour schemes work: a style
 * per kind of token (colour, bold, italic, underline, strike), the editor's own
 * colours (background, selection, current line, guides, errors), and the
 * typography around it.
 *
 * Applied as one stylesheet on the document: every editor paints tokens by
 * class (`tok-method`, `tok-m-static`), so changing theme is a stylesheet swap
 * and no editor is rebuilt — the undo history and the scroll stay where they
 * were.
 *
 * Themes come from three places: the app's own (`app`, which follows the
 * window's palette), the ones language extensions contribute, and the person's
 * own, saved in settings as `custom:<id>`.
 */

/** The theme that follows the window: every colour is one of the app's own variables. */
export const APP_THEME: CodeTheme = {
  id: 'app',
  name: 'Follow the app',
  dark: true,
  editor: {
    background: 'var(--bg)',
    foreground: 'var(--text)',
    selection: 'color-mix(in srgb, var(--accent) 22%, transparent)',
    activeLine: 'color-mix(in srgb, var(--accent) 5%, transparent)',
    caret: 'var(--accent)',
    lineNumber: 'var(--text-faint)',
    activeLineNumber: 'var(--text-dim)',
    indentGuide: 'color-mix(in srgb, var(--text-faint) 22%, transparent)',
    activeIndentGuide: 'color-mix(in srgb, var(--text-faint) 55%, transparent)',
    matchingBracket: 'color-mix(in srgb, var(--accent) 20%, transparent)',
    searchMatch: 'color-mix(in srgb, var(--warn) 24%, transparent)',
    symbolHighlight: 'color-mix(in srgb, var(--accent) 14%, transparent)',
    symbolWriteHighlight: 'color-mix(in srgb, var(--warn) 18%, transparent)',
    error: 'var(--danger, #f7768e)',
    warning: 'var(--warn, #e0af68)',
    info: 'var(--accent)',
    gutter: 'var(--bg)',
  },
  tokens: {
    keyword: { color: 'var(--syn-keyword)' },
    modifier: { color: 'var(--syn-keyword)' },
    type: { color: 'var(--syn-type)' },
    class: { color: 'var(--syn-type)' },
    interface: { color: 'var(--syn-type)', italic: true },
    enum: { color: 'var(--syn-type)' },
    record: { color: 'var(--syn-type)' },
    annotation: { color: 'var(--syn-tag)' },
    typeParameter: { color: 'var(--syn-type)', bold: true },
    namespace: { color: 'var(--text-dim)' },
    method: { color: 'var(--syn-fn)' },
    function: { color: 'var(--syn-fn)' },
    property: { color: 'var(--syn-property)' },
    constant: { color: 'var(--syn-property)', italic: true },
    enumMember: { color: 'var(--syn-property)', italic: true },
    variable: { color: 'var(--text)' },
    parameter: { color: 'var(--text)' },
    label: { color: 'var(--syn-tag)' },
    string: { color: 'var(--syn-string)' },
    stringEscape: { color: 'var(--syn-keyword)' },
    number: { color: 'var(--syn-number)' },
    boolean: { color: 'var(--syn-keyword)' },
    comment: { color: 'var(--syn-comment)', italic: true },
    docComment: { color: 'var(--syn-comment)', italic: true },
    docTag: { color: 'var(--syn-comment)', bold: true },
    operator: { color: 'var(--syn-punct)' },
    punctuation: { color: 'var(--syn-punct)' },
    bracket: { color: 'var(--syn-punct)' },
    heading: { color: 'var(--syn-fn)', bold: true },
    link: { color: 'var(--syn-property)', underline: true },
    tag: { color: 'var(--syn-tag)' },
    attribute: { color: 'var(--syn-property)' },
    invalid: { color: 'var(--syn-invalid)' },
    'method.static': { italic: true },
    'property.static': { italic: true },
    '*.deprecated': { strikethrough: true },
  },
};

export const EDITOR_COLOURS: Array<{ key: CodeEditorColour; label: string }> = [
  { key: 'background', label: 'Background' },
  { key: 'foreground', label: 'Text' },
  { key: 'selection', label: 'Selection' },
  { key: 'activeLine', label: 'Current line' },
  { key: 'caret', label: 'Caret' },
  { key: 'lineNumber', label: 'Line numbers' },
  { key: 'activeLineNumber', label: 'Current line number' },
  { key: 'gutter', label: 'Gutter' },
  { key: 'indentGuide', label: 'Indent guides' },
  { key: 'activeIndentGuide', label: 'Current indent guide' },
  { key: 'matchingBracket', label: 'Matching bracket' },
  { key: 'searchMatch', label: 'Search match' },
  { key: 'symbolHighlight', label: 'Symbol under caret' },
  { key: 'symbolWriteHighlight', label: 'Symbol written' },
  { key: 'error', label: 'Errors' },
  { key: 'warning', label: 'Warnings' },
  { key: 'info', label: 'Hints' },
];

/** The token kinds a person is offered in the editor, grouped the way a settings page reads. */
export const TOKEN_GROUPS: Array<{ title: string; tokens: Array<{ key: string; label: string; sample: string }> }> = [
  {
    title: 'Language',
    tokens: [
      { key: 'keyword', label: 'Keywords', sample: 'return' },
      { key: 'modifier', label: 'Modifiers', sample: 'public static' },
      { key: 'operator', label: 'Operators', sample: '+= ->' },
      { key: 'punctuation', label: 'Punctuation', sample: '; ,' },
      { key: 'bracket', label: 'Brackets', sample: '{ }' },
    ],
  },
  {
    title: 'Types',
    tokens: [
      { key: 'class', label: 'Classes', sample: 'Invoice' },
      { key: 'interface', label: 'Interfaces', sample: 'Repository' },
      { key: 'enum', label: 'Enums', sample: 'Status' },
      { key: 'record', label: 'Records', sample: 'Point' },
      { key: 'type', label: 'Other types', sample: 'Mono' },
      { key: 'typeParameter', label: 'Type parameters', sample: 'T' },
      { key: 'annotation', label: 'Annotations', sample: '@Override' },
      { key: 'namespace', label: 'Packages and imports', sample: 'com.acme' },
    ],
  },
  {
    title: 'Members and names',
    tokens: [
      { key: 'method', label: 'Methods', sample: 'findAll()' },
      { key: 'method.static', label: 'Static methods', sample: 'of()' },
      { key: 'method.declaration', label: 'Method declarations', sample: 'void run()' },
      { key: 'property', label: 'Fields', sample: 'repository' },
      { key: 'property.static', label: 'Static fields', sample: 'INSTANCE' },
      { key: 'constant', label: 'Constants', sample: 'MAX_SIZE' },
      { key: 'enumMember', label: 'Enum constants', sample: 'ACTIVE' },
      { key: 'parameter', label: 'Parameters', sample: 'args' },
      { key: 'variable', label: 'Local variables', sample: 'total' },
      { key: 'variable.readonly', label: 'Final locals', sample: 'final x' },
      { key: 'label', label: 'Labels', sample: 'outer:' },
      { key: '*.deprecated', label: 'Deprecated', sample: 'oldApi()' },
    ],
  },
  {
    title: 'Signals and bindings',
    tokens: [
      { key: 'property.signal', label: 'Signals', sample: 'count()' },
      { key: 'method.signal', label: 'Signals read', sample: 'users()' },
      { key: 'property.input', label: 'Inputs', sample: 'user = input()' },
      { key: 'property.output', label: 'Outputs', sample: 'picked = output()' },
    ],
  },
  {
    title: 'Markup and templates',
    tokens: [
      { key: 'tag', label: 'Elements', sample: '<div>' },
      { key: 'tag.component', label: 'Components', sample: '<app-card>' },
      { key: 'tag.defaultLibrary', label: 'Framework elements', sample: '<ng-container>' },
      { key: 'attribute', label: 'Attributes', sample: 'class="x"' },
      { key: 'attribute.binding', label: 'Property bindings', sample: '[value]' },
      { key: 'attribute.event', label: 'Event bindings', sample: '(click)' },
      { key: 'attribute.twoWay', label: 'Two-way bindings', sample: '[(ngModel)]' },
      { key: 'attribute.structural', label: 'Structural directives', sample: '*ngIf' },
      { key: 'attribute.input', label: 'Inputs of a component', sample: '[user]' },
      { key: 'attribute.output', label: 'Outputs of a component', sample: '(picked)' },
      { key: 'variable.reference', label: 'Template variables', sample: '#form, let i' },
      { key: 'keyword.block', label: 'Control flow', sample: '@if @for' },
      { key: 'bracket.interpolation', label: 'Interpolation', sample: '{{ }}' },
      { key: 'bracket.block', label: 'Block braces', sample: '@if (…) {' },
      { key: 'function.pipe', label: 'Pipes', sample: '| date' },
      { key: 'operator.pipe', label: 'Pipe operator', sample: '|' },
    ],
  },
  {
    title: 'Literals and comments',
    tokens: [
      { key: 'string', label: 'Strings', sample: '"text"' },
      { key: 'stringEscape', label: 'Escapes', sample: '\\n' },
      { key: 'number', label: 'Numbers', sample: '1_000L' },
      { key: 'boolean', label: 'true, false, null', sample: 'null' },
      { key: 'comment', label: 'Comments', sample: '// note' },
      { key: 'docComment', label: 'JavaDoc', sample: '/** doc */' },
      { key: 'docTag', label: 'JavaDoc tags', sample: '@param' },
    ],
  },
];

/** Every theme on offer: the app's, the extensions', the person's. */
export function allThemes(contributed: CodeTheme[], custom: CodeTheme[]): CodeTheme[] {
  return [APP_THEME, ...contributed, ...custom.map((theme) => ({ ...theme, id: theme.id.startsWith('custom:') ? theme.id : `custom:${theme.id}` }))];
}

/** The theme in force for these settings, falling back to the app's. */
export function themeInForce(style: CodeStyleSettings, themes: CodeTheme[], appIsDark: boolean): CodeTheme {
  const wanted = style.followAppearance ? (appIsDark ? style.darkTheme : style.lightTheme) : style.theme;
  return themes.find((theme) => theme.id === wanted) ?? APP_THEME;
}

/** The style for a token key, layered: a theme that leaves a kind out inherits the app's. */
function styleFor(theme: CodeTheme, key: string): TokenStyle | undefined {
  return theme.tokens[key] ?? (theme.id === 'app' ? undefined : undefined);
}

function declarations(style: TokenStyle): string {
  const out: string[] = [];
  if (style.color) out.push(`color: ${style.color}`);
  if (style.background) out.push(`background-color: ${style.background}`);
  if (style.bold !== undefined) out.push(`font-weight: ${style.bold ? 600 : 'normal'}`);
  if (style.italic !== undefined) out.push(`font-style: ${style.italic ? 'italic' : 'normal'}`);
  const lines: string[] = [];
  if (style.underline) lines.push('underline');
  if (style.strikethrough) lines.push('line-through');
  if (style.underline !== undefined || style.strikethrough !== undefined) out.push(`text-decoration: ${lines.length ? lines.join(' ') : 'none'}`);
  return out.join('; ');
}

/** A CSS value from a theme, or nothing at all: a theme's text is not allowed to close the rule. */
function safe(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return /^[#a-zA-Z0-9(),.%\s\-]+$/.test(value) ? value : undefined;
}

function sanitise(style: TokenStyle): TokenStyle {
  return { ...style, color: safe(style.color), background: safe(style.background) };
}

/** The stylesheet for a theme and the typography around it. */
export function codeStyleSheet(theme: CodeTheme, style: CodeStyleSettings): string {
  const rules: string[] = [];
  const scope = '.cm-editor';
  const e = (key: CodeEditorColour) => safe(theme.editor[key]) ?? safe(APP_THEME.editor[key]);
  rules.push(`:root {
  --code-bg: ${e('background')};
  --code-fg: ${e('foreground')};
  --code-selection: ${e('selection')};
  --code-active-line: ${e('activeLine')};
  --code-caret: ${e('caret')};
  --code-line-number: ${e('lineNumber')};
  --code-active-line-number: ${e('activeLineNumber')};
  --code-gutter: ${e('gutter') ?? e('background')};
  --code-guide: ${e('indentGuide')};
  --code-guide-active: ${e('activeIndentGuide')};
  --code-bracket: ${e('matchingBracket')};
  --code-search: ${e('searchMatch')};
  --code-symbol: ${e('symbolHighlight')};
  --code-symbol-write: ${e('symbolWriteHighlight')};
  --code-error: ${e('error')};
  --code-warning: ${e('warning')};
  --code-info: ${e('info')};
  --code-line-height: ${Math.min(2.4, Math.max(1, Number(style.lineHeight) || 1.6))};
  --code-letter-spacing: ${Math.min(2, Math.max(-1, Number(style.letterSpacing) || 0))}px;
  --code-ligatures: ${style.ligatures ? 'normal' : 'none'};
  ${style.fontFamily && safeFont(style.fontFamily) ? `--editor-font: ${safeFont(style.fontFamily)};` : ''}
}`);
  // Base kinds first, then modifiers, so `method.static` refines `method`.
  const base = APP_THEME.tokens;
  for (const type of TOKEN_TYPES) {
    const own = styleFor(theme, type);
    const fallback = theme.id === 'app' ? undefined : base[type];
    const style2 = own ?? fallback;
    if (!style2) continue;
    rules.push(`${scope} .tok-${type} { ${declarations(sanitise(style2))} }`);
  }
  for (const [key, value] of Object.entries(theme.tokens)) {
    const dot = key.indexOf('.');
    if (dot < 0) continue;
    const type = key.slice(0, dot);
    const modifier = key.slice(dot + 1);
    if (!(TOKEN_MODIFIERS as readonly string[]).includes(modifier)) continue;
    const selector = type === '*' ? `${scope} .tok-m-${modifier}` : `${scope} .tok-${type}.tok-m-${modifier}`;
    rules.push(`${selector} { ${declarations(sanitise(value))} }`);
  }
  if (theme.id !== 'app' && !theme.tokens['*.deprecated']) rules.push(`${scope} .tok-m-deprecated { text-decoration: line-through }`);
  return rules.join('\n');
}

function safeFont(value: string): string | null {
  return /^[\w\s"',\-.]+$/.test(value) ? value : null;
}

let styleElement: HTMLStyleElement | null = null;

/** Put the stylesheet on the document, replacing the last one. */
export function applyCodeStyle(css: string) {
  if (!styleElement) {
    styleElement = document.createElement('style');
    styleElement.id = 'code-style';
    document.head.appendChild(styleElement);
  }
  if (styleElement.textContent !== css) styleElement.textContent = css;
}

/** A theme as somebody's own, to edit: a deep copy with a fresh id. */
export function duplicateTheme(theme: CodeTheme, name: string): CodeTheme {
  const id = `custom:${Date.now().toString(36)}`;
  // The app's theme is all variables; a copy of it is made concrete so it can be edited.
  const concrete = theme.id === 'app' ? resolveAppTheme() : theme;
  return {
    id,
    name,
    dark: concrete.dark,
    editor: { ...concrete.editor },
    tokens: Object.fromEntries(Object.entries(concrete.tokens).map(([key, value]) => [key, { ...value }])),
  };
}

/** The app theme with every variable read off the document, so it can be a starting point. */
function resolveAppTheme(): CodeTheme {
  const root = getComputedStyle(document.documentElement);
  const probe = document.createElement('span');
  document.body.appendChild(probe);
  const read = (value: string | undefined) => {
    if (!value) return value;
    if (!value.includes('var(')) return value;
    probe.style.color = value;
    const rgb = getComputedStyle(probe).color;
    return toHex(rgb) ?? value;
  };
  const editor = Object.fromEntries(Object.entries(APP_THEME.editor).map(([key, value]) => [key, read(value)]));
  const tokens = Object.fromEntries(
    Object.entries(APP_THEME.tokens).map(([key, value]) => [key, { ...value, color: read(value.color) }]),
  );
  probe.remove();
  void root;
  return { ...APP_THEME, dark: document.documentElement.dataset.theme !== 'light', editor, tokens };
}

/** `rgb(1, 2, 3)` or `rgba(...)` as `#rrggbb` or `#rrggbbaa`. */
export function toHex(rgb: string): string | null {
  const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(rgb) ?? /color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)/.exec(rgb);
  if (!m) return null;
  const scale = rgb.startsWith('color(') ? 255 : 1;
  const hex = (n: number) => Math.round(Math.max(0, Math.min(255, n * scale))).toString(16).padStart(2, '0');
  const alpha = m[4] !== undefined ? Math.round(Number(m[4]) * 255).toString(16).padStart(2, '0') : '';
  return `#${hex(Number(m[1]))}${hex(Number(m[2]))}${hex(Number(m[3]))}${alpha === 'ff' ? '' : alpha}`;
}
