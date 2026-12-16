import { useEffect, useState } from 'react';
import type { IconSpec, WorkbenchContributions } from '../../global';
import { clientFor, hasCapability, languageById, languageFor } from './host';

/**
 * How the explorer asks language extensions what each entry is.
 *
 * Three answers, from the cheapest to the dearest, and a row uses the best one
 * it has so far:
 *
 *  1. Rules, which are data: an extension, a name, a folder pattern
 *     (`src/main/java` is a source root). Free: no disk, no worker.
 *  2. Markers: a folder holding `pom.xml` is a Maven project. One `readdir` per
 *     folder on screen, asked in batches.
 *  3. Content: a `.java` file is a record, an interface or a test because of
 *     what is in it. The opening of the file is read in the main process and
 *     handed to the language's provider; the answer is kept against the file's
 *     modification time, so a redraw costs a `stat` and nothing else.
 *
 * Nothing here knows a language. The rules and the provider are the
 * extension's; this is the plumbing that asks them lazily, in batches, and off
 * the UI thread.
 */

export interface EntryLook {
  icon: IconSpec | null;
  /** Shown instead of the file name, when the extension says so (`Foo` for `Foo.java`). */
  label?: string;
  /** Said beside the name, faintly: "sources", "Maven". */
  hint?: string;
  tooltip?: string;
  badges?: string[];
  errors?: number;
  /** The file's members, for showing its structure under it. */
  symbols?: DescribedSymbol[];
  /** Marked in Project Structure: the colour of its mark, and whether it is Excluded. */
  markColor?: string;
  excluded?: boolean;
}

export interface DescribedSymbol {
  name: string;
  kind: string;
  from: number;
  to: number;
  detail: string;
  deprecated?: boolean;
  isStatic?: boolean;
  visibility?: string;
  children: DescribedSymbol[];
}

interface Described {
  kind: string;
  icon: string;
  label?: string;
  badges?: string[];
  tooltip?: string;
  errors?: number;
  symbols?: DescribedSymbol[];
}

/* --- rules --------------------------------------------------------------- */

const compiled = new Map<string, RegExp | null>();
function pattern(source: string): RegExp | null {
  if (!compiled.has(source)) {
    try {
      compiled.set(source, new RegExp(source));
    } catch {
      compiled.set(source, null);
    }
  }
  return compiled.get(source) ?? null;
}

export function iconById(workbench: WorkbenchContributions | undefined, id: string | null | undefined): IconSpec | null {
  if (!id || !workbench) return null;
  return workbench.icons[id] ?? null;
}

/** What the rules alone say about an entry. `relative` is its path under the panel's root. */
export function ruleLook(
  workbench: WorkbenchContributions | undefined,
  name: string,
  relative: string,
  isDirectory: boolean,
): EntryLook | null {
  if (!workbench) return null;
  const lower = name.toLowerCase();
  if (isDirectory) {
    const byName = workbench.fileIcons.folders[lower];
    // A whole path is matched, so `src/main/java` is told apart from a folder called `java`.
    for (const rule of workbench.folders) {
      const re = pattern(rule.match);
      if (re && re.test(relative)) {
        return { icon: iconById(workbench, rule.icon), hint: rule.label || undefined };
      }
    }
    if (byName) return { icon: iconById(workbench, byName) };
    return null;
  }
  const byName = workbench.fileIcons.names[lower];
  if (byName) return { icon: iconById(workbench, byName) };
  const dot = lower.lastIndexOf('.');
  const ext = dot > 0 ? lower.slice(dot + 1) : '';
  const byExt = ext ? workbench.fileIcons.extensions[ext] : undefined;
  if (byExt) return { icon: iconById(workbench, byExt) };
  return null;
}

/* --- markers: which folders are projects ---------------------------------- */

const markerCache = new Map<string, string[]>();
const markerWaiting = new Map<string, Set<() => void>>();
let markerQueue = new Set<string>();
let markerTimer: number | null = null;
let markerNames: string[] = [];
let markerChecks: Array<{ file: string; contains: string }> = [];

function flushMarkers() {
  markerTimer = null;
  const dirs = [...markerQueue];
  markerQueue = new Set();
  if (!dirs.length || !markerNames.length) return;
  void window.api.lang.probe(dirs, markerNames, markerChecks).then((answer) => {
    for (const dir of dirs) {
      markerCache.set(dir, answer.found?.[dir] ?? []);
      for (const fn of markerWaiting.get(dir) ?? []) fn();
      markerWaiting.delete(dir);
    }
  });
}

/** What the language last said a file is, without asking again: its badges, for a menu. */
export function knownDescription(path: string): Described | null {
  return described.get(path)?.look ?? null;
}

/** What is known right now about a folder's marker files, without asking. */
export function knownMarkers(dir: string): string[] | undefined {
  return markerCache.get(dir);
}

/** The marker files a folder holds, once known; undefined while it is being asked. */
export function useMarkers(
  dir: string,
  enabled: boolean,
  names: string[],
  checks: Array<{ file: string; contains: string }> = [],
): string[] | undefined {
  const [, redraw] = useState(0);
  const known = markerCache.get(dir);
  useEffect(() => {
    if (!enabled || known !== undefined || !names.length) return;
    markerNames = names;
    markerChecks = checks;
    const wake = () => redraw((n) => n + 1);
    if (!markerWaiting.has(dir)) markerWaiting.set(dir, new Set());
    markerWaiting.get(dir)!.add(wake);
    markerQueue.add(dir);
    if (markerTimer === null) markerTimer = window.setTimeout(flushMarkers, 30);
    return () => {
      markerWaiting.get(dir)?.delete(wake);
    };
  }, [dir, enabled, known, names, checks]);
  return known;
}

/** The marker a folder's files make it: the first, by priority, whose file is there and says what it must. */
export function markerFor(workbench: WorkbenchContributions | undefined, found: string[] | undefined) {
  if (!workbench || !found?.length) return null;
  return workbench.markers.find((m) => (m.contains ? found.includes(`${m.file}?${m.contains}`) : found.includes(m.file))) ?? null;
}

/* --- nesting: a component's template and styles under its class ----------- */

/**
 * Which entries of a folder are drawn under another one. A rule's `parent`
 * matches a file name; its `children` are names built from the parent's groups
 * (`$1.component.html`). A rule may name a setting of its extension that turns
 * it off. Folders are never nested, and an entry is nested under one parent only.
 */
export function nestEntries<T extends { name: string; path: string; isDirectory: boolean }>(
  workbench: WorkbenchContributions | undefined,
  entries: T[],
  enabled: (rule: NonNullable<WorkbenchContributions['nesting']>[number]) => boolean,
): { top: T[]; under: Map<string, T[]> } {
  const rules = (workbench?.nesting ?? []).filter(enabled);
  const under = new Map<string, T[]>();
  if (!rules.length) return { top: entries, under };
  const byName = new Map(entries.filter((e) => !e.isDirectory).map((e) => [e.name, e]));
  const taken = new Set<string>();
  for (const entry of entries) {
    if (entry.isDirectory || taken.has(entry.path)) continue;
    for (const rule of rules) {
      const re = pattern(rule.parent);
      const m = re ? re.exec(entry.name) : null;
      if (!m) continue;
      const kids: T[] = [];
      for (const template of rule.children) {
        const name = template.replace(/\$(\d)/g, (_all, n: string) => m[Number(n)] ?? '');
        const child = byName.get(name);
        if (child && child !== entry && !taken.has(child.path) && !under.has(child.path)) {
          kids.push(child);
          taken.add(child.path);
        }
      }
      if (kids.length) under.set(entry.path, kids);
      break;
    }
  }
  return { top: entries.filter((e) => !taken.has(e.path)), under };
}

/* --- content: what a file is, from what is in it --------------------------- */

const described = new Map<string, { mtimeMs: number; look: Described | null; checkedAt: number }>();
const describeWaiting = new Map<string, Set<() => void>>();
let describeQueue = new Set<string>();
let describeTimer: number | null = null;
let describeSettings: (language: string) => Record<string, unknown> = () => ({});
/** A known answer is re-checked against the disk this often while it is on screen. */
const RECHECK_MS = 4000;
let generation = 0;

export function setDescribeSettings(fn: (language: string) => Record<string, unknown>) {
  describeSettings = fn;
}

/** Throw away what is known about files under a folder: something changed there. */
export function forgetDescriptions(under?: string) {
  generation += 1;
  for (const key of [...described.keys()]) {
    if (!under || key.startsWith(`${under}/`)) {
      const entry = described.get(key)!;
      entry.checkedAt = 0;
    }
  }
  for (const key of [...markerCache.keys()]) if (!under || key === under || key.startsWith(`${under}/`)) markerCache.delete(key);
}

async function flushDescribe() {
  describeTimer = null;
  const paths = [...describeQueue];
  describeQueue = new Set();
  if (!paths.length) return;
  // Grouped by the language that describes them; each group is one read and one question.
  const byLanguage = new Map<string, string[]>();
  for (const path of paths) {
    const rule = languageFor(path);
    if (!rule) continue;
    const list = byLanguage.get(rule.id) ?? [];
    list.push(path);
    byLanguage.set(rule.id, list);
  }
  for (const [languageId, list] of byLanguage) {
    const rule = languageById(languageId);
    if (!rule || !hasCapability(rule, 'describe')) continue;
    for (let i = 0; i < list.length; i += 60) {
      const chunk = list.slice(i, i + 60);
      const heads = await window.api.lang.heads(chunk.map((path) => ({ path, mtimeMs: described.get(path)?.mtimeMs })));
      const fresh = heads.files.filter((file) => file.text !== undefined);
      const now = Date.now();
      for (const file of heads.files) {
        if (file.same && described.has(file.path)) described.get(file.path)!.checkedAt = now;
        if (file.error) described.set(file.path, { mtimeMs: 0, look: null, checkedAt: now });
      }
      if (fresh.length) {
        const answers = await clientFor(rule)
          .request<Described[]>('describe', {
            files: fresh.map((file) => ({ path: file.path, text: file.text })),
            settings: describeSettings(rule.from),
          })
          .catch(() => null);
        fresh.forEach((file, index) => {
          described.set(file.path, { mtimeMs: file.mtimeMs ?? 0, look: answers?.[index] ?? null, checkedAt: now });
        });
      }
      for (const path of chunk) {
        for (const fn of describeWaiting.get(path) ?? []) fn();
        describeWaiting.delete(path);
      }
    }
  }
}

/** What the language says a file is, asked for while the row is on screen. */
export function useDescribed(path: string, enabled: boolean): Described | null {
  const [, redraw] = useState(0);
  const entry = described.get(path);
  const stale = !entry || Date.now() - entry.checkedAt > RECHECK_MS;
  useEffect(() => {
    if (!enabled || !stale) return;
    const wake = () => redraw((n) => n + 1);
    if (!describeWaiting.has(path)) describeWaiting.set(path, new Set());
    describeWaiting.get(path)!.add(wake);
    describeQueue.add(path);
    if (describeTimer === null) describeTimer = window.setTimeout(() => void flushDescribe(), 40);
    return () => {
      describeWaiting.get(path)?.delete(wake);
    };
    // generation: a forget() makes every row on screen ask again
  }, [path, enabled, stale, generation]);
  return entry?.look ?? null;
}

/** Whether any installed language describes files with this name. */
export function describable(workbench: WorkbenchContributions | undefined, name: string): boolean {
  if (!workbench?.describe.length) return false;
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot > 0 ? lower.slice(dot + 1) : '';
  return workbench.describe.some((rule) => rule.extensions.includes(ext)) && Boolean(languageFor(name));
}

/** The look a provider's description gives a file. */
export function describedLook(workbench: WorkbenchContributions | undefined, answer: Described | null): EntryLook | null {
  if (!answer) return null;
  return {
    icon: iconById(workbench, answer.icon),
    label: answer.label,
    tooltip: answer.tooltip,
    badges: answer.badges,
    errors: answer.errors,
    symbols: answer.symbols,
  };
}

/* --- git ---------------------------------------------------------------- */

export type GitMark = { letter: string; tone: 'added' | 'modified' | 'deleted' | 'untracked' | 'conflict' | 'renamed' };

export function gitMarkFor(letter: string | undefined, untracked: boolean, conflicted: boolean): GitMark | null {
  if (conflicted) return { letter: '!', tone: 'conflict' };
  if (untracked) return { letter: 'U', tone: 'untracked' };
  switch (letter) {
    case 'A':
      return { letter: 'A', tone: 'added' };
    case 'D':
      return { letter: 'D', tone: 'deleted' };
    case 'R':
      return { letter: 'R', tone: 'renamed' };
    case 'M':
    case 'T':
      return { letter: 'M', tone: 'modified' };
    default:
      return letter && letter !== '.' ? { letter, tone: 'modified' } : null;
  }
}
