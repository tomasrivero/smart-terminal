import { useEffect, useMemo, useRef, useState } from 'react';
import { EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, highlightActiveLineGutter, lineNumbers } from '@codemirror/view';
import { bracketMatching, syntaxHighlighting } from '@codemirror/language';
import { useStore } from '../state/store';
import type { CodeTheme, TokenStyle, ConfigProperty } from '../global';
import type { CodeStyleSettings } from '../state/types';
import { Group, Row, Segmented, Slider, Toggle, useInstalledFonts, useSettings } from './AppearancePanel';
import { APP_THEME, EDITOR_COLOURS, TOKEN_GROUPS, allThemes, duplicateTheme, themeInForce } from '../lib/languages/codeStyle';
import { tokenHighlight } from '../lib/languages/lexical';
import { editorTheme, languageExtensions, previewHighlight } from './Editor';
import { indentGuides } from '../lib/languages/editorSupport';
import { languageFor, languageRules } from '../lib/languages/host';

/**
 * Code style: the editor's colour scheme, the way IntelliJ's Color Scheme page
 * and VS Code's token colours work — pick a theme, or make it yours: a colour
 * and bold, italic, underline and strike for every kind of token, the
 * editor's own colours, the font, the spacing, the guides — with the result
 * drawn live on a real file below.
 *
 * Editing a theme that is not the person's own makes a copy of it first, so a
 * theme that came with an extension is never changed under it.
 */

const SAMPLE = `package com.timelog.projects;

import java.util.List;

/**
 * The projects of one company, in the order they were opened.
 *
 * @param <T> what kind of entry it keeps
 * @see Books
 */
@FunctionalInterface
public sealed interface Ledger<T extends Entry> permits Books {
    int MAX_SIZE = 1_000;

    List<T> entries();
}

record Hours(double value, String who) implements Entry {}

enum Status { ACTIVE, ARCHIVED }

final class Books implements Ledger<Entry> {
    static final Books EMPTY = new Books();
    private final List<Entry> entries = new java.util.ArrayList<>();

    @Override
    public List<Entry> entries() {
        var total = 0.0;
        outer:
        for (Entry entry : entries) {
            if (entry instanceof Hours(var hours, String who) && hours > 8) {
                total += hours; // overtime
            }
        }
        String report = """
            Total: %.1f h
            """.formatted(total);
        return switch (Status.ACTIVE) {
            case ACTIVE -> entries;
            case ARCHIVED -> List.of();
        };
    }

    @Deprecated
    void oldApi(int count) {
        System.out.println("count=" + count + '\\n');
    }
}
`;

/** The file the preview pretends to be: what decides its language. */
const SAMPLE_PATH = '/preview/code-style/Ledger.java';

const SAMPLE_TS = `import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';

/** One project of the company, and its hours. */
@Component({
  selector: 'app-project-card',
  imports: [],
  templateUrl: './project-card.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProjectCardComponent {
  static readonly MAX_HOURS = 1_000;
  private readonly http = inject(HttpClient);

  project = input.required<Project>();
  picked = output<Project>();
  hours = signal(0);
  overtime = computed(() => this.hours() > ProjectCardComponent.MAX_HOURS);

  pick(): void {
    const total = this.hours() + 8; // a day
    this.picked.emit({ ...this.project(), total });
  }
}

type Status = 'active' | 'archived';
interface Project { id: string; name: string; status: Status; total?: number }
`;

const SAMPLE_TEMPLATE = `<!-- One card per project -->
<section class="projects" #list>
  @if (projects().length > 0; as count) {
    @for (p of projects(); track p.id; let i = $index) {
      <app-project-card [project]="p" (picked)="open($event)" [class.active]="p.id === selected()" />
    } @empty {
      <p>No projects yet.</p>
    }
  } @else {
    <ng-container *ngTemplateOutlet="loading" />
  }
  <input [(ngModel)]="query" placeholder="Search" />
  <span>{{ total() | number: '1.0-1' }} h · {{ updated | date: 'short' }}</span>
  @defer (on viewport) { <app-chart [data]="hours()" /> }
</section>
`;

const SAMPLE_SCSS = `@use 'sass:math';

$gap: 8px;

/* The card */
:host {
  display: block;
}

.card {
  padding: math.div($gap, 2) 1rem;
  border: 1px solid var(--line, #d0d4dc);

  &:hover,
  &.active {
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.12) !important;
  }

  @media (max-width: 600px) {
    padding: 0;
  }
}
`;

/** The samples on offer: Java always, and each language an installed extension speaks. */
const SAMPLES: Array<{ id: string; label: string; path: string; text: string; caret: string }> = [
  { id: 'java', label: 'Java', path: SAMPLE_PATH, text: SAMPLE, caret: 'total +=' },
  { id: 'typescript', label: 'TypeScript', path: '/preview/code-style/project-card.component.ts', text: SAMPLE_TS, caret: 'hours()' },
  { id: 'template', label: 'Template', path: '/preview/code-style/project-card.component.html', text: SAMPLE_TEMPLATE, caret: 'p.id ===' },
  { id: 'scss', label: 'SCSS', path: '/preview/code-style/project-card.component.scss', text: SAMPLE_SCSS, caret: '$gap, 2' },
];

function useCodeStyle() {
  const [settings, updateSettings] = useSettings();
  const style = settings.codeStyle;
  const set = (patch: Partial<CodeStyleSettings>) => updateSettings({ codeStyle: { ...style, ...patch } });
  return [style, set] as const;
}

function useThemes() {
  const contributed = useStore((s) => s.extensions.workbench?.codeThemes);
  const custom = useStore((s) => s.settings.codeStyle.custom);
  return useMemo(() => allThemes(contributed ?? [], custom), [contributed, custom]);
}

export function CodeStyleSection() {
  const [style, set] = useCodeStyle();
  const themes = useThemes();
  const [settings, updateSettings] = useSettings();
  const dark = document.documentElement.dataset.theme !== 'light';
  const current = themeInForce(style, themes, dark);
  const fonts = useInstalledFonts();
  const [note, setNote] = useState<string | null>(null);
  // a sample for each language there is a provider for, so a theme is seen on what it will colour
  const languageCount = useStore((s) => s.extensions.languages?.length ?? 0);
  const samples = useMemo(() => SAMPLES.filter((x) => x.id === 'java' || Boolean(languageFor(x.path))), [languageCount]);
  const [sampleId, setSampleId] = useState('java');
  const sample = samples.find((x) => x.id === sampleId) ?? samples[0];

  /** The theme being edited: the person's own, made from the current one on the first change. */
  const editable = (): CodeTheme => {
    if (current.id.startsWith('custom:')) return current;
    const copy = duplicateTheme(current, `${current.name} (mine)`);
    const custom = [...style.custom, copy];
    set({ custom, theme: copy.id, followAppearance: false });
    return copy;
  };
  const saveTheme = (theme: CodeTheme) => {
    set({ custom: style.custom.map((t) => (t.id === theme.id ? theme : t)), theme: theme.id, followAppearance: false });
  };
  const patchToken = (key: string, patch: Partial<TokenStyle>) => {
    const theme = editable();
    const tokens = { ...theme.tokens, [key]: { ...(theme.tokens[key] ?? {}), ...patch } };
    // the copy might have been made this same tick: write it through the latest list
    const latest = useStore.getState().settings.codeStyle;
    useStore.getState().updateSettings({
      codeStyle: { ...latest, custom: latest.custom.map((t) => (t.id === theme.id ? { ...theme, tokens } : t)), theme: theme.id, followAppearance: false },
    });
  };
  const resetToken = (key: string) => {
    if (!current.id.startsWith('custom:')) return;
    const tokens = { ...current.tokens };
    delete tokens[key];
    saveTheme({ ...current, tokens });
  };
  const patchEditor = (key: string, value: string) => {
    const theme = editable();
    const latest = useStore.getState().settings.codeStyle;
    useStore.getState().updateSettings({
      codeStyle: {
        ...latest,
        custom: latest.custom.map((t) => (t.id === theme.id ? { ...theme, editor: { ...theme.editor, [key]: value } } : t)),
        theme: theme.id,
        followAppearance: false,
      },
    });
  };

  const exportTheme = async () => {
    await navigator.clipboard.writeText(JSON.stringify({ ...current, id: current.id.replace(/^custom:/, '') }, null, 2));
    setNote(`"${current.name}" is on the clipboard as JSON.`);
  };
  const importTheme = async () => {
    try {
      const raw = JSON.parse(await navigator.clipboard.readText()) as CodeTheme;
      if (!raw || typeof raw !== 'object' || !raw.tokens || !raw.editor) throw new Error('that is not a code theme');
      const theme: CodeTheme = { ...raw, id: `custom:${Date.now().toString(36)}`, name: String(raw.name ?? 'Imported'), dark: raw.dark !== false };
      set({ custom: [...style.custom, theme], theme: theme.id, followAppearance: false });
      setNote(`Imported "${theme.name}".`);
    } catch (error) {
      setNote(`Nothing to import: ${(error as Error).message}. Copy a theme's JSON first.`);
    }
  };

  const lightThemes = themes.filter((t) => !t.dark || t.id === 'app');
  void Row;
  const darkThemes = themes.filter((t) => t.dark);

  return (
    <div className="code-style">
      <Group title="Theme" hint="Colours for every editor. A theme you change becomes your own copy; the ones that came with the app and its extensions are never edited.">
        <Toggle
          label="Follow the window's light or dark"
          hint="A theme for each, switched with the app's appearance."
          checked={style.followAppearance}
          onChange={(followAppearance) => set({ followAppearance })}
        />
        {style.followAppearance ? (
          <>
            <p className="code-style-label">When the window is light</p>
            <ThemeCards themes={lightThemes} value={style.lightTheme} onChange={(lightTheme) => set({ lightTheme })} />
            <p className="code-style-label">When the window is dark</p>
            <ThemeCards themes={darkThemes} value={style.darkTheme} onChange={(darkTheme) => set({ darkTheme })} />
          </>
        ) : (
          <ThemeCards themes={themes} value={current.id} onChange={(theme) => set({ theme })} />
        )}
        <div className="code-style-row">
          <button
            className="ghost-btn"
            onClick={() => {
              const copy = duplicateTheme(current, `${current.name} (copy)`);
              set({ custom: [...style.custom, copy], theme: copy.id, followAppearance: false });
            }}
          >
            Duplicate
          </button>
          {current.id.startsWith('custom:') && (
            <>
              <input
                className="text-input"
                value={current.name}
                aria-label="Theme name"
                onChange={(event) => saveTheme({ ...current, name: event.target.value })}
              />
              <Segmented
                value={current.dark ? 'dark' : 'light'}
                options={[['dark', 'Dark'], ['light', 'Light']] as const}
                onChange={(mode) => saveTheme({ ...current, dark: mode === 'dark' })}
              />
              <button
                className="ghost-btn is-danger"
                onClick={() => set({ custom: style.custom.filter((t) => t.id !== current.id), theme: 'app' })}
              >
                Delete
              </button>
            </>
          )}
          <span style={{ flex: 1 }} />
          <button className="ghost-btn" onClick={() => void exportTheme()}>Copy as JSON</button>
          <button className="ghost-btn" onClick={() => void importTheme()}>Paste a theme</button>
        </div>
        {note && <p className="form-hint">{note}</p>}
        {samples.length > 1 && (
          <div className="code-style-row">
            <span className="code-style-label">Preview</span>
            <Segmented value={sample.id} options={samples.map((x) => [x.id, x.label] as const)} onChange={(id) => setSampleId(id)} />
          </div>
        )}
        <div className="code-style-preview">
          <CodePreview key={`${style.indentGuides}|${style.folding}|${sample.id}`} sample={sample} />
        </div>
      </Group>

      <Group title="Font and spacing">
        <Row label="Font" hint="Only fonts this machine has are listed.">
          <select
            className="select"
            value={style.fontFamily}
            onChange={(event) => set({ fontFamily: event.target.value })}
          >
            <option value="">Same as the app</option>
            {fonts.map((font) => (
              <option key={font} value={`"${font}", ui-monospace, monospace`}>{font}</option>
            ))}
          </select>
        </Row>
        <Row label="Size">
          <Slider value={settings.editorFontSize} min={9} max={24} step={0.5} format={(v) => `${v}px`} onChange={(editorFontSize) => updateSettings({ editorFontSize })} />
        </Row>
        <Row label="Line height">
          <Slider value={style.lineHeight} min={1} max={2.4} step={0.05} format={(v) => v.toFixed(2)} onChange={(lineHeight) => set({ lineHeight })} />
        </Row>
        <Row label="Letter spacing">
          <Slider value={style.letterSpacing} min={-1} max={2} step={0.1} format={(v) => `${v.toFixed(1)}px`} onChange={(letterSpacing) => set({ letterSpacing })} />
        </Row>
        <Toggle label="Ligatures" hint="For fonts that have them: -> and != drawn as one glyph." checked={style.ligatures} onChange={(ligatures) => set({ ligatures })} />
      </Group>

      <Group title="Saving">
        <Row label="Auto save">
          <Segmented
            value={style.autoSave ?? 'afterDelay'}
            options={[
              ['off', 'Off'],
              ['afterDelay', 'After a pause'],
              ['onFocusChange', 'On focus change'],
            ]}
            onChange={(autoSave) => set({ autoSave })}
          />
        </Row>
        {(style.autoSave ?? 'afterDelay') === 'afterDelay' && (
          <Row label="Save after">
            <Slider value={style.autoSaveDelay || 1000} min={200} max={10000} step={100} format={(v) => (v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(1)} s`)} onChange={(autoSaveDelay) => set({ autoSaveDelay })} />
          </Row>
        )}
        <p className="settings-hint">
          {(style.autoSave ?? 'afterDelay') === 'off'
            ? 'Files are written only with ⌘S; closing or quitting asks about the edited ones.'
            : 'Also when the editor loses the focus, when you leave the window, and on quit. A file that changed on disk under your edit is never written over: you are asked.'}
        </p>
      </Group>

      <Group title="Editor">
        <Toggle label="Line numbers" checked={style.lineNumbers !== false} onChange={(lineNumbers) => set({ lineNumbers })} />
        <Toggle label="Right margin" hint="A line down the editor at the column below, as IntelliJ draws at 120." checked={style.showRightMargin !== false} onChange={(showRightMargin) => set({ showRightMargin })} />
        {style.showRightMargin !== false && (
          <Row label="Right margin at column">
            <Slider value={style.rightMargin || 120} min={60} max={200} step={4} format={(v) => String(v)} onChange={(rightMargin) => set({ rightMargin })} />
          </Row>
        )}
        <Toggle label="Soft-wrap" hint="Long lines wrap instead of scrolling sideways." checked={Boolean(style.softWrap)} onChange={(softWrap) => set({ softWrap })} />
        <Toggle label="Indent guides" checked={style.indentGuides} onChange={(indentGuides) => set({ indentGuides })} />
        <Toggle label="Folding" hint="Arrows in the gutter to fold a block, a method, the imports." checked={style.folding} onChange={(folding) => set({ folding })} />
        <Toggle label="Errors and warnings" hint="Underlined in the text and marked in the gutter, as you type." checked={style.diagnostics} onChange={(diagnostics) => set({ diagnostics })} />
        <Toggle label="Highlight the symbol under the caret" hint="Every use of it in the file; where it is written to, in another colour." checked={style.symbolHighlight} onChange={(symbolHighlight) => set({ symbolHighlight })} />
      </Group>

      <Group title="Explorer">
        <Toggle label="Draw files by what they contain" hint="A class, an interface, a record, a test — asked of the language extension." checked={style.explorerContent} onChange={(explorerContent) => set({ explorerContent })} />
        <Toggle label="Changes from git" hint="New, modified and deleted beside each name." checked={style.explorerGit} onChange={(explorerGit) => set({ explorerGit })} />
        <Toggle label="Always select the open file" hint="The tree opens down to the file being edited and selects it, whenever it changes or is clicked in." checked={style.explorerFollow} onChange={(explorerFollow) => set({ explorerFollow })} />
        <Toggle label="Members under each file" hint="A file's classes and methods, one click away in the tree." checked={style.explorerMembers} onChange={(explorerMembers) => set({ explorerMembers })} />
      </Group>

      <Group title="Colours of the editor">
        <div className="code-style-editor-colours">
          {EDITOR_COLOURS.map(({ key, label }) => (
            <label key={key}>
              <span>{label}</span>
              <ColourInput value={current.editor[key] ?? APP_THEME.editor[key] ?? ''} onChange={(value) => patchEditor(key, value)} />
            </label>
          ))}
        </div>
      </Group>

      <Group title="Colours of the code" hint="Bold, italic, underline, strike. A row you have not set takes the theme's own colour.">
        <div className="code-style-tokens">
          {TOKEN_GROUPS.map((group) => (
            <TokenGroup
              key={group.title}
              title={group.title}
              tokens={group.tokens}
              theme={current}
              onPatch={patchToken}
              onReset={resetToken}
            />
          ))}
        </div>
      </Group>
    </div>
  );
}

function TokenGroup({
  title,
  tokens,
  theme,
  onPatch,
  onReset,
}: {
  title: string;
  tokens: Array<{ key: string; label: string; sample: string }>;
  theme: CodeTheme;
  onPatch(key: string, patch: Partial<TokenStyle>): void;
  onReset(key: string): void;
}) {
  return (
    <>
      <h5>{title}</h5>
      {tokens.map(({ key, label, sample }) => {
        const own = theme.tokens[key];
        const base = key.includes('.') ? theme.tokens[key.split('.')[0]] : undefined;
        const style: TokenStyle = { ...(APP_THEME.tokens[key] ?? {}), ...(base ?? {}), ...(own ?? {}) };
        const css: React.CSSProperties = {
          color: style.color,
          fontWeight: style.bold ? 600 : undefined,
          fontStyle: style.italic ? 'italic' : undefined,
          textDecoration: [style.underline && 'underline', style.strikethrough && 'line-through'].filter(Boolean).join(' ') || undefined,
        };
        const flag = (name: 'bold' | 'italic' | 'underline' | 'strikethrough', text: string, title: string) => (
          <button className={`code-style-toggle${style[name] ? ' is-on' : ''}`} title={title} onClick={() => onPatch(key, { [name]: !style[name] })}>
            {text}
          </button>
        );
        return (
          <div key={key} style={{ display: 'contents' }}>
            <span>
              {label} <span className="code-style-sample" style={css}>{sample}</span>
            </span>
            <ColourInput value={style.color ?? ''} onChange={(color) => onPatch(key, { color })} />
            {flag('bold', 'B', 'Bold')}
            {flag('italic', 'I', 'Italic')}
            {flag('underline', 'U', 'Underline')}
            <span style={{ display: 'inline-flex', gap: 4 }}>
              {flag('strikethrough', 'S', 'Strike through')}
              {own && theme.id.startsWith('custom:') && (
                <button className="code-style-toggle" title="Back to the theme's own" onClick={() => onReset(key)}>↺</button>
              )}
            </span>
          </div>
        );
      })}
    </>
  );
}

/**
 * Every theme as a small piece of its own code: its background, a line of
 * keywords, types, methods and strings in its colours, its name underneath.
 * Picking a scheme by its name alone is picking it blind.
 */
function ThemeCards({ themes, value, onChange }: { themes: CodeTheme[]; value: string; onChange(id: string): void }) {
  return (
    <div className="code-theme-cards" role="radiogroup" aria-label="Code theme">
      {themes.map((theme) => {
        const ink = (key: string) => theme.tokens[key]?.color ?? APP_THEME.tokens[key]?.color;
        const weight = (key: string) => (theme.tokens[key]?.bold ? 600 : 400);
        const slant = (key: string) => (theme.tokens[key]?.italic ? 'italic' : 'normal');
        const tok = (key: string, text: string) => (
          <span style={{ color: ink(key), fontWeight: weight(key), fontStyle: slant(key) }}>{text}</span>
        );
        return (
          <button
            key={theme.id}
            role="radio"
            aria-checked={theme.id === value}
            className={`code-theme-card${theme.id === value ? ' is-on' : ''}`}
            onClick={() => onChange(theme.id)}
            title={theme.name}
          >
            <span
              className="code-theme-sample"
              style={{ background: theme.editor.background ?? APP_THEME.editor.background, color: theme.editor.foreground ?? APP_THEME.editor.foreground }}
            >
              <span>{tok('annotation', '@Service')}</span>
              <span>
                {tok('keyword', 'record ')}
                {tok('record', 'Hours')}
                {tok('punctuation', '(')}
                {tok('type', 'int ')}
                {tok('parameter', 'h')}
                {tok('punctuation', ')')}
              </span>
              <span>
                {'  '}
                {tok('property', 'log')}
                {tok('punctuation', '.')}
                {tok('method', 'info')}
                {tok('punctuation', '(')}
                {tok('string', '"ok"')}
                {tok('punctuation', ');')}
              </span>
              <span>{tok('comment', '// ' + (theme.dark ? 'dark' : 'light'))}</span>
            </span>
            <span className="code-theme-name">
              {theme.name}
              {theme.id.startsWith('custom:') && <small>yours</small>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function ThemeSelect({ themes, value, onChange }: { themes: CodeTheme[]; value: string; onChange(id: string): void }) {
  return (
    <select className="select" value={value} onChange={(event) => onChange(event.target.value)}>
      {themes.map((theme) => (
        <option key={theme.id} value={theme.id}>
          {theme.name}
          {theme.id.startsWith('custom:') ? ' — yours' : theme.from ? ` — ${theme.from}` : ''}
        </option>
      ))}
    </select>
  );
}

/** A colour well that also shows colours that are not plain hex (a variable, a mix) as what they are. */
function ColourInput({ value, onChange }: { value: string; onChange(value: string): void }) {
  const hex = /^#[0-9a-fA-F]{6}$/.test(value) ? value : /^#[0-9a-fA-F]{8}$/.test(value) ? value.slice(0, 7) : resolved(value);
  return (
    <input
      type="color"
      className="code-style-colour"
      value={hex}
      title={value || 'not set'}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/** What a CSS colour comes to on this page, as hex, for the colour well to start from. */
function resolved(value: string): string {
  if (!value) return '#888888';
  const probe = document.createElement('span');
  probe.style.color = value;
  document.body.appendChild(probe);
  const rgb = getComputedStyle(probe).color;
  probe.remove();
  const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(rgb);
  if (!m) return '#888888';
  return `#${[m[1], m[2], m[3]].map((n) => Math.round(Number(n)).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * A real editor on a sample file, read-only, with everything a file of its
 * language gets — so what the theme does is seen on code, not on a list of swatches.
 */
function CodePreview({ sample }: { sample: (typeof SAMPLES)[number] }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: sample.text,
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          bracketMatching(),
          syntaxHighlighting(tokenHighlight),
          syntaxHighlighting(previewHighlight),
          editorTheme,
          ...languageExtensions(sample.path, null),
          ...(useStore.getState().settings.codeStyle.indentGuides ? [indentGuides()] : []),
          EditorState.readOnly.of(true),
        ],
      }),
    });
    view.dispatch({ selection: { anchor: Math.max(0, sample.text.indexOf(sample.caret)) + 2 } });
    return () => view.destroy();
  }, [sample]);
  return <div className="editor-host" ref={host} />;
}

/* ---------- Languages ---------- */

/** A fixed empty list: a selector returning a fresh one on every read never settles. */
const NO_RULES: never[] = [];

/**
 * Every language the installed extensions speak: switch one off for the
 * editor without uninstalling it, and change what it lets you change — the
 * settings come from the extension's manifest and are drawn here generically.
 */
export function LanguagesSection() {
  const [settings, updateSettings] = useSettings();
  const workbench = useStore((s) => s.extensions.workbench);
  const rules = useStore((s) => s.extensions.languages ?? NO_RULES);
  void languageRules;
  if (!rules.length) {
    return (
      <Group title="Languages" hint="No installed extension speaks a language yet. Install one — Java comes with the app — from Extensions.">
        <span />
      </Group>
    );
  }
  const off = settings.languagesOff;
  return (
    <>
      {rules.map((rule) => {
        const config = workbench?.configuration.find((c) => c.extension === rule.from);
        const values = { ...(settings.languageConfig[rule.from] ?? {}) };
        const setValue = (key: string, value: unknown) =>
          updateSettings({ languageConfig: { ...settings.languageConfig, [rule.from]: { ...values, [key]: value } } });
        return (
          <Group
            key={`${rule.from}:${rule.id}`}
            title={rule.name}
            hint={`From the ${rule.from} extension · .${rule.extensions.join(', .')} · ${rule.capabilities.length} capabilities${rule.error ? ` · ${rule.error}` : ''}`}
          >
            <Toggle
              label={`Use ${rule.name} support in the editor and the explorer`}
              hint="Off, its files open as plain text and draw as plain files; the extension stays installed."
              checked={!off.includes(rule.id)}
              onChange={(on) => updateSettings({ languagesOff: on ? off.filter((id) => id !== rule.id) : [...off, rule.id] })}
            />
            {Object.entries(config?.properties ?? {}).map(([key, property]) => (
              <Setting key={key} name={key} property={property} value={key in values ? values[key] : property.default} onChange={(value) => setValue(key, value)} />
            ))}
            {config && Object.keys(values).length > 0 && (
              <div className="code-style-row">
                <button className="ghost-btn" onClick={() => updateSettings({ languageConfig: { ...settings.languageConfig, [rule.from]: {} } })}>
                  Back to the defaults
                </button>
              </div>
            )}
          </Group>
        );
      })}
    </>
  );
}

/** One setting a manifest declared, drawn by its type. */
function Setting({ name, property, value, onChange }: { name: string; property: ConfigProperty; value: unknown; onChange(value: unknown): void }) {
  const label = property.description ?? name;
  if (property.type === 'boolean') {
    return <Toggle label={label} hint={name} checked={Boolean(value)} onChange={onChange} />;
  }
  if (property.type === 'enum' && property.enum) {
    return (
      <Row label={label} hint={name}>
        <select
          className="select"
          value={String(value)}
          onChange={(event) => {
            const picked = property.enum!.find((option) => String(option) === event.target.value);
            onChange(picked ?? event.target.value);
          }}
        >
          {property.enum.map((option, index) => (
            <option key={String(option)} value={String(option)}>{property.enumLabels?.[index] ?? String(option)}</option>
          ))}
        </select>
      </Row>
    );
  }
  if (property.type === 'number') {
    return (
      <Row label={label} hint={name}>
        <input
          className="text-input"
          type="number"
          min={property.minimum}
          max={property.maximum}
          value={Number(value)}
          style={{ width: 80 }}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </Row>
    );
  }
  return (
    <Row label={label} hint={name}>
      <input className="text-input" value={String(value ?? '')} onChange={(event) => onChange(event.target.value)} />
    </Row>
  );
}
