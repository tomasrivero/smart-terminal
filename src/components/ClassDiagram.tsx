import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../state/store';
import { revealLine } from '../lib/editorReveal';
import { clientFor, hasCapability, languageFor, languageRules } from '../lib/languages/host';

/*
 * Class diagrams, the way IntelliJ's Diagrams › Show Diagram draws them: UML
 * boxes with fields and methods, `extends` as a solid line and `implements`
 * as a dashed one into a hollow triangle, supertypes above their subtypes.
 *
 * For a file: its classes, every supertype up the chain, and the classes in
 * the project that extend or implement them. For a folder: the classes in
 * that package and how they relate, with the supertypes they reach outside it.
 *
 * Language-neutral at the edges: it asks whichever installed language offers
 * `types` (the Java extension does) and `locate`, and reads files itself.
 */

export interface DiagramRequest {
  path: string;
  isDirectory: boolean;
  root: string;
  panelId: string;
  popup: boolean;
}

const listeners = new Set<(request: DiagramRequest) => void>();
export function openClassDiagram(request: DiagramRequest) {
  for (const fn of listeners) fn(request);
}

/** Whether a diagram can be drawn for this row: a language that knows `types` claims the file, or one exists for a folder. */
export function canDiagram(path: string, isDirectory: boolean): boolean {
  if (isDirectory) return languageRules().some((rule) => hasCapability(rule, 'types'));
  return hasCapability(languageFor(path), 'types');
}

interface Member {
  name: string;
  type?: string;
  signature?: string;
  modifiers: string[];
  constructor?: boolean;
}

interface TypeInfo {
  name: string;
  simple: string;
  qualified: string;
  kind: string;
  modifiers: string[];
  annotations: string[];
  extends: string[];
  implements: string[];
  fields: Member[];
  methods: Member[];
  constants: string[];
  from: number;
  outer: string | null;
}

interface FileTypes {
  packageName: string;
  imports: string[];
  types: TypeInfo[];
}

interface Node {
  id: string;
  type: TypeInfo | null;
  /** Outside the project, or not found: drawn small and grey. */
  external: boolean;
  label: string;
  path: string | null;
  focus: boolean;
  /** Reached as a dependency: drawn as its name alone. */
  collapsed?: boolean;
}

interface Edge {
  from: string;
  to: string;
  kind: 'extends' | 'implements' | 'uses';
}

/* --- reading the project ----------------------------------------------- */

const bare = (name: string) => name.replace(/<.*$/s, '').replace(/\[\]/g, '').replace(/\.\.\.$/, '').trim();

async function readText(path: string): Promise<string | null> {
  const read = await window.api.lang.heads([{ path }]);
  return read.ok ? read.files[0]?.text ?? null : null;
}

class Loader {
  private byFile = new Map<string, FileTypes | null>();
  private located = new Map<string, string | null>();
  constructor(
    private root: string,
    private client: ReturnType<typeof clientFor>,
  ) {}

  async file(path: string): Promise<FileTypes | null> {
    if (this.byFile.has(path)) return this.byFile.get(path)!;
    const text = await readText(path);
    let answer: FileTypes | null = null;
    if (text != null) {
      try {
        answer = await this.client.request<FileTypes>('types', { path, text });
      } catch {
        answer = null;
      }
    }
    this.byFile.set(path, answer);
    return answer;
  }

  /** The file a qualified name lives in, under the project. */
  async locate(qualified: string): Promise<string | null> {
    if (this.located.has(qualified)) return this.located.get(qualified)!;
    let found: string | null = null;
    try {
      const tails = await this.client.request<string[]>('locate', { names: [qualified] });
      if (tails.length) {
        const where = await window.api.lang.locate(this.root, tails);
        found = where.ok ? where.paths[0] ?? null : null;
      }
    } catch {
      found = null;
    }
    this.located.set(qualified, found);
    return found;
  }

  /** What a name written in a file means: imported, from its own package, or already qualified. */
  candidates(name: string, context: FileTypes): string[] {
    const plain = bare(name);
    if (/^[a-z_][\w]*\./.test(plain)) return [plain];
    const head = plain.split('.')[0];
    const imported = context.imports.find((imp) => imp.endsWith(`.${head}`));
    if (imported) return [imported + plain.slice(head.length)];
    const wild = context.imports.filter((imp) => imp.endsWith('.*')).map((imp) => imp.slice(0, -1) + plain);
    const local = context.types.find((t) => t.simple === head || t.name === plain);
    if (local) return [(context.packageName ? `${context.packageName}.` : '') + local.name];
    return [(context.packageName ? `${context.packageName}.` : '') + plain, ...wild];
  }

  /** The type a name resolves to, and the file it is in; null when it is not in the project. */
  async resolve(name: string, context: FileTypes): Promise<{ type: TypeInfo; path: string } | null> {
    for (const qualified of this.candidates(name, context)) {
      const path = await this.locate(qualified);
      if (!path) continue;
      const types = await this.file(path);
      const type = types?.types.find((t) => t.qualified === qualified) ?? types?.types.find((t) => t.simple === bare(name).split('.').pop());
      if (type) return { type, path };
    }
    return null;
  }
}

async function gather(request: DiagramRequest, onProgress: (text: string) => void): Promise<{ nodes: Node[]; edges: Edge[]; scope: string }> {
  const rule = request.isDirectory ? languageRules().find((r) => hasCapability(r, 'types')) : languageFor(request.path);
  if (!rule || !hasCapability(rule, 'types')) throw new Error('No installed language can describe the classes here.');
  const loader = new Loader(request.root, clientFor(rule));
  const nodes = new Map<string, Node>();
  const edges: Edge[] = [];
  const contexts = new Map<string, FileTypes>();

  const addType = (type: TypeInfo, path: string, ctx: FileTypes, focus: boolean) => {
    const existing = nodes.get(type.qualified);
    if (existing) {
      existing.focus ||= focus;
      return existing;
    }
    const node: Node = { id: type.qualified, type, external: false, label: type.name, path, focus };
    nodes.set(type.qualified, node);
    contexts.set(type.qualified, ctx);
    return node;
  };
  const addExternal = (name: string) => {
    const id = `external:${bare(name)}`;
    if (!nodes.has(id)) nodes.set(id, { id, type: null, external: true, label: bare(name).split('.').pop() ?? name, path: null, focus: false });
    return id;
  };
  const link = (from: string, to: string, kind: Edge['kind']) => {
    if (from !== to && !edges.some((e) => e.from === from && e.to === to && e.kind === kind)) edges.push({ from, to, kind });
  };

  /** Up the chain from a type, as far as the project goes. */
  const climb = async (type: TypeInfo, ctx: FileTypes, depth: number, keepOutside: boolean) => {
    const supers: Array<[string, Edge['kind']]> = [
      ...type.extends.map((name) => [name, type.kind === 'interface' ? 'extends' : 'extends'] as [string, Edge['kind']]),
      ...type.implements.map((name) => [name, 'implements'] as [string, Edge['kind']]),
    ];
    for (const [name, kind] of supers) {
      const found = await loader.resolve(name, ctx);
      if (found) {
        const parentCtx = (await loader.file(found.path))!;
        const parent = addType(found.type, found.path, parentCtx, false);
        link(type.qualified, parent.id, kind);
        if (depth < 6) await climb(found.type, parentCtx, depth + 1, keepOutside);
      } else if (keepOutside) {
        link(type.qualified, addExternal(name), kind);
      }
    }
  };

  let scope: string;
  if (request.isDirectory) {
    onProgress('Reading the package…');
    const walked = await window.api.lang.walk(request.path, { extensions: rule.extensions });
    // Listed from the folder: made whole here.
    const all = (walked.ok ? walked.files : []).map((file) => (file.startsWith('/') ? file : `${request.path}/${file}`));
    const direct = all.filter((file) => file.slice(0, file.lastIndexOf('/')) === request.path);
    const files = (direct.length ? direct : all).slice(0, 80);
    scope = `${request.path.split('/').pop()}${direct.length ? '' : ' and below'}${(direct.length ? direct : all).length > 80 ? ' · first 80 files' : ''}`;
    for (const file of files) {
      const ctx = await loader.file(file);
      for (const type of ctx?.types ?? []) if (!type.outer) addType(type, file, ctx!, true);
    }
    onProgress('Following supertypes…');
    for (const node of [...nodes.values()]) if (node.type) await climb(node.type, contexts.get(node.id)!, 5, true);
  } else {
    onProgress('Reading the class…');
    const ctx = await loader.file(request.path);
    if (!ctx || !ctx.types.length) throw new Error('This file declares no classes.');
    const tops = ctx.types.filter((t) => !t.outer);
    for (const type of tops) addType(type, request.path, ctx, true);
    onProgress('Following supertypes…');
    for (const type of tops) await climb(type, ctx, 0, true);
    onProgress('Finding subclasses…');
    for (const type of tops) {
      const pattern = `\\b(extends|implements)\\b[^{;]*\\b${type.simple}\\b`;
      const found = await window.api.files.search(request.root, { query: pattern, regex: true, caseSensitive: true, include: `*.${rule.extensions[0] ?? 'java'}` });
      for (const hit of (found.files ?? []).slice(0, 40)) {
        if (hit.path === request.path) continue;
        const childCtx = await loader.file(hit.path);
        for (const child of childCtx?.types ?? []) {
          const mentions = [...child.extends, ...child.implements].filter((name) => bare(name).split('.').pop() === type.simple);
          for (const name of mentions) {
            const resolved = await loader.resolve(name, childCtx!);
            if (resolved?.type.qualified !== type.qualified) continue;
            addType(child, hit.path, childCtx!, false);
            link(child.qualified, type.qualified, child.extends.includes(name) ? 'extends' : 'implements');
          }
        }
      }
    }
    // What it is made of: the project's classes its fields hold, a row below it.
    onProgress('Following dependencies…');
    const COMMON = /^(String|Integer|Long|Double|Float|Boolean|Short|Byte|Character|Object|List|Map|Set|Collection|Optional|Iterable|Stream|Instant|LocalDate|LocalDateTime|Duration|BigDecimal|BigInteger|UUID|Void|Class|Override|Deprecated)$/;
    let added = 0;
    for (const type of tops) {
      for (const field of type.fields) {
        for (const word of (field.type ?? '').match(/[A-Z][\w.]*/g) ?? []) {
          if (COMMON.test(word) || added >= 14) continue;
          const found = await loader.resolve(word, ctx);
          if (!found || found.type.qualified === type.qualified) continue;
          const known = nodes.get(found.type.qualified);
          if (!known) {
            const depCtx = (await loader.file(found.path))!;
            addType(found.type, found.path, depCtx, false).collapsed = true;
            added += 1;
          }
          link(type.qualified, found.type.qualified, 'uses');
        }
      }
    }
    scope = tops.map((t) => t.name).join(', ');
  }

  // Uses: a field whose type names another class on the diagram.
  const bySimple = new Map<string, string>();
  for (const node of nodes.values()) if (node.type) bySimple.set(node.type.simple, node.id);
  for (const node of nodes.values()) {
    for (const field of node.type?.fields ?? []) {
      for (const word of (field.type ?? '').match(/[A-Z][\w]*/g) ?? []) {
        const target = bySimple.get(word);
        if (target && target !== node.id && !edges.some((e) => e.from === node.id && e.to === target)) link(node.id, target, 'uses');
      }
    }
  }
  return { nodes: [...nodes.values()], edges, scope };
}

/* --- layout -------------------------------------------------------------- */

interface Shown {
  fields: boolean;
  methods: boolean;
  uses: boolean;
  external: boolean;
  privateMembers: boolean;
}

interface Box {
  node: Node;
  x: number;
  y: number;
  w: number;
  h: number;
  fields: Member[];
  methods: Member[];
  constants: string[];
  more: { fields: number; methods: number; constants: number };
  stereotype: string | null;
  /** In a layer that wrapped: which of its rows (0 = the first), that row's top, and the layer's left edge. */
  wrap?: { row: number; top: number; left: number };
}

const ROW = 18;
const HEAD = 30;
const MAX_ROWS = 12;

/** The family the members are drawn in, as the browser resolved it (a canvas cannot read a CSS variable). */
let monoCache: string | null = null;
function monoFamily(): string {
  if (monoCache) return monoCache;
  const probe = document.createElement('span');
  probe.className = 'cd-member';
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  document.body.appendChild(probe);
  const family = getComputedStyle(probe).fontFamily.replace(/ui-monospace,?\s*/g, '');
  probe.remove();
  monoCache = family || 'Menlo, monospace';
  return monoCache;
}

/** Text width as the diagram draws it: members in the editor's font, names in the interface's. */
let measurer: CanvasRenderingContext2D | null = null;
function textWidth(text: string, mono: boolean, size: number, weight = 400): number {
  measurer ??= document.createElement('canvas').getContext('2d');
  if (!measurer) return text.length * size * 0.62;
  const family = mono ? monoFamily() : getComputedStyle(document.body).fontFamily;
  measurer.font = `${weight} ${size}px ${family}`;
  return measurer.measureText(text).width;
}

function memberText(member: Member, isField: boolean): string {
  if (isField) return `${member.name}: ${member.type ?? ''}`;
  return `${member.name}${member.signature ?? '()'}`;
}

function measure(node: Node, shown: Shown): Box {
  const visible = (members: Member[]) => (shown.privateMembers ? members : members.filter((m) => !m.modifiers.includes('private')));
  const type = node.collapsed ? null : node.type;
  const allFields = type && shown.fields ? visible(type.fields) : [];
  const allMethods = type && shown.methods ? visible(type.methods) : [];
  const allConstants = type && shown.fields ? type.constants : [];
  const fields = allFields.slice(0, MAX_ROWS);
  const methods = allMethods.slice(0, MAX_ROWS);
  const constants = allConstants.slice(0, MAX_ROWS);
  const more = { fields: allFields.length - fields.length, methods: allMethods.length - methods.length, constants: allConstants.length - constants.length };
  const kindOf = node.type;
  const stereotype = !kindOf
    ? null
    : kindOf.kind === 'interface'
      ? '«interface»'
      : kindOf.kind === 'enum'
        ? '«enumeration»'
        : kindOf.kind === 'record'
          ? '«record»'
          : kindOf.kind === 'annotation'
            ? '«annotation»'
            : kindOf.annotations.find((a) => /^(Service|Component|Repository|Controller|RestController|Configuration|Entity|Document|SpringBootApplication)$/.test(a))
              ? `@${kindOf.annotations.find((a) => /^(Service|Component|Repository|Controller|RestController|Configuration|Entity|Document|SpringBootApplication)$/.test(a))}`
              : null;
  const widest = Math.max(
    textWidth(node.label, false, 12.5, 600) + 56,
    textWidth(stereotype ?? '', false, 9.5) + 56,
    ...[...fields.map((f) => memberText(f, true)), ...methods.map((m) => memberText(m, false)), ...constants].map((t) => textWidth(t, true, 11) * 1.04 + 52),
  );
  const w = node.external || node.collapsed ? Math.max(120, textWidth(node.label, false, 12.5, 600) + 56) : Math.min(560, Math.max(170, widest));
  const section = (count: number, extra: number) => (count || extra ? (count + (extra ? 1 : 0)) * ROW + 8 : 0);
  const h = node.external || node.collapsed
    ? HEAD + (stereotype ? 13 : 0) + 4
    : HEAD + (stereotype ? 13 : 0) + section(constants.length, more.constants) + section(fields.length, more.fields) + section(methods.length, more.methods) + (fields.length + methods.length + constants.length ? 0 : 6);
  return { node, x: 0, y: 0, w, h, fields, methods, constants, more, stereotype };
}

/** Layered: supertypes in the rows above their subtypes, ordered to keep lines short. */
function layout(nodes: Node[], edges: Edge[], shown: Shown): { boxes: Map<string, Box>; width: number; height: number } {
  const kept = nodes.filter((n) => shown.external || !n.external);
  const ids = new Set(kept.map((n) => n.id));
  const up = edges.filter((e) => e.kind !== 'uses' && ids.has(e.from) && ids.has(e.to));
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const e of up) {
    parents.set(e.from, [...(parents.get(e.from) ?? []), e.to]);
    children.set(e.to, [...(children.get(e.to) ?? []), e.from]);
  }
  // A class reached only as a dependency sits a row below what uses it.
  const inTree = new Set([...parents.keys(), ...children.keys()]);
  for (const e of edges) {
    if (e.kind !== 'uses' || !ids.has(e.from) || !ids.has(e.to) || inTree.has(e.to)) continue;
    const node = kept.find((n) => n.id === e.to);
    if (!node?.collapsed) continue;
    parents.set(e.to, [...(parents.get(e.to) ?? []), e.from]);
    children.set(e.from, [...(children.get(e.from) ?? []), e.to]);
  }
  // Depth from the top: a type sits one row below its lowest supertype.
  const rank = new Map<string, number>();
  const visiting = new Set<string>();
  const rankOf = (id: string): number => {
    if (rank.has(id)) return rank.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const r = Math.max(-1, ...(parents.get(id) ?? []).map(rankOf)) + 1;
    visiting.delete(id);
    rank.set(id, r);
    return r;
  };
  const related = kept.filter((n) => parents.has(n.id) || children.has(n.id));
  const loners = kept.filter((n) => !parents.has(n.id) && !children.has(n.id));
  related.forEach((n) => rankOf(n.id));
  const layers: string[][] = [];
  for (const n of related) (layers[rank.get(n.id)!] ??= []).push(n.id);
  for (const layer of layers) layer?.sort();
  // Barycentre sweeps, down then up.
  const position = new Map<string, number>();
  const index = () => layers.forEach((layer) => layer?.forEach((id, i) => position.set(id, i)));
  index();
  for (let sweep = 0; sweep < 6; sweep += 1) {
    const order = sweep % 2 === 0 ? layers.map((_, i) => i) : layers.map((_, i) => layers.length - 1 - i);
    for (const li of order) {
      const layer = layers[li];
      if (!layer) continue;
      const near = (id: string) => (sweep % 2 === 0 ? parents.get(id) : children.get(id)) ?? [];
      const score = (id: string) => {
        const around = near(id).map((other) => position.get(other) ?? 0);
        return around.length ? around.reduce((a, b) => a + b, 0) / around.length : position.get(id) ?? 0;
      };
      layer.sort((a, b) => score(a) - score(b));
      layer.forEach((id, i) => position.set(id, i));
    }
  }
  // Loners go in rows of their own under the tree, packed to a sensible width.
  const boxes = new Map<string, Box>();
  for (const n of kept) boxes.set(n.id, measure(n, shown));
  const GAP_X = 36;
  const GAP_Y = 64;
  // A layer too wide to read (twenty subclasses of one base) wraps onto rows of its own.
  const totalWidth = kept.reduce((sum, n) => sum + boxes.get(n.id)!.w + GAP_X, 0);
  const maxRow = Math.max(1100, Math.min(2200, Math.sqrt(totalWidth * 260)));
  const rowsOf: string[][] = [];
  const wrapped: Array<{ rows: string[][] }> = [];
  for (const layer of layers.filter(Boolean)) {
    const startAt = rowsOf.length;
    let row: string[] = [];
    let width = 0;
    for (const id of layer) {
      const w = boxes.get(id)!.w;
      if (row.length && width + w > maxRow) {
        rowsOf.push(row);
        row = [];
        width = 0;
      }
      row.push(id);
      width += w + GAP_X;
    }
    if (row.length) rowsOf.push(row);
    if (rowsOf.length - startAt > 1) wrapped.push({ rows: rowsOf.slice(startAt) });
  }
  const treeWidth = Math.max(0, ...rowsOf.map((row) => row.reduce((sum, id) => sum + boxes.get(id)!.w + GAP_X, -GAP_X)));
  // Classes with no relation here: a grid about as wide as it is tall, a little wider (screens are).
  const area = loners.reduce((sum, n) => sum + (boxes.get(n.id)!.w + GAP_X) * (boxes.get(n.id)!.h + GAP_Y), 0);
  const packWidth = Math.max(treeWidth, Math.sqrt(area * 1.7), ...loners.map((n) => boxes.get(n.id)!.w));
  let line: string[] = [];
  let lineWidth = 0;
  const packed: string[][] = [];
  for (const n of loners.sort((a, b) => a.label.localeCompare(b.label))) {
    const w = boxes.get(n.id)!.w;
    if (line.length && lineWidth + w > packWidth) {
      packed.push(line);
      line = [];
      lineWidth = 0;
    }
    line.push(n.id);
    lineWidth += w + GAP_X;
  }
  if (line.length) packed.push(line);
  const allRows = [...rowsOf, ...packed];
  const width = Math.max(0, ...allRows.map((row) => row.reduce((sum, id) => sum + boxes.get(id)!.w + GAP_X, -GAP_X)));
  let y = 0;
  allRows.forEach((row, ri) => {
    const rowWidth = row.reduce((sum, id) => sum + boxes.get(id)!.w + GAP_X, -GAP_X);
    let x = (width - rowWidth) / 2;
    const tall = Math.max(...row.map((id) => boxes.get(id)!.h));
    for (const id of row) {
      const box = boxes.get(id)!;
      box.x = x;
      // Bottoms line up in a row, so the lines to the row above start level.
      box.y = y + (ri < rowsOf.length ? tall - box.h : 0);
      x += box.w + GAP_X;
    }
    y += tall + (ri === rowsOf.length - 1 && packed.length ? GAP_Y * 1.2 : GAP_Y);
  });
  for (const layer of wrapped) {
    const left = Math.min(...layer.rows.flat().map((id) => boxes.get(id)!.x));
    layer.rows.forEach((row, ri) => {
      const top = Math.min(...row.map((id) => boxes.get(id)!.y));
      for (const id of row) boxes.get(id)!.wrap = { row: ri, top, left };
    });
  }
  return { boxes, width, height: Math.max(0, y - GAP_Y) };
}

/* --- drawing ------------------------------------------------------------- */

const KIND_COLOR: Record<string, string> = {
  class: '#548af7',
  interface: '#5fb865',
  enum: '#c77dbb',
  record: '#e5a13a',
  annotation: '#6fb8b4',
};

function kindLetter(type: TypeInfo | null) {
  if (!type) return 'C';
  return type.kind === 'interface' ? 'I' : type.kind === 'enum' ? 'E' : type.kind === 'record' ? 'R' : type.kind === 'annotation' ? '@' : 'C';
}

function Visibility({ modifiers, x, y }: { modifiers: string[]; x: number; y: number }) {
  if (modifiers.includes('public')) return <circle cx={x} cy={y} r={2.6} fill="#5fb865" />;
  if (modifiers.includes('private')) return <rect x={x - 2.6} y={y - 2.6} width={5.2} height={5.2} rx={1} fill="#e06c75" />;
  if (modifiers.includes('protected')) return <path d={`M${x} ${y - 3.2}l3.2 3.2-3.2 3.2-3.2-3.2z`} fill="#e5c07b" />;
  return <circle cx={x} cy={y} r={2.4} fill="none" stroke="#8b919a" strokeWidth={1.1} />;
}

function MemberBadge({ letter, color, x, y }: { letter: string; color: string; x: number; y: number }) {
  return (
    <g>
      <circle cx={x} cy={y} r={6} fill={color} opacity={0.9} />
      <text x={x} y={y + 3.3} textAnchor="middle" fontSize={8.5} fontWeight={700} fill="#fff">
        {letter}
      </text>
    </g>
  );
}

function BoxView({ box, selected, dimmed, onPick, onOpen }: { box: Box; selected: boolean; dimmed: boolean; onPick(): void; onOpen(): void }) {
  const { node, x, y, w, h } = box;
  const type = node.type;
  const color = node.external ? '#8b919a' : KIND_COLOR[type?.kind ?? 'class'] ?? KIND_COLOR.class;
  const abstract = type?.modifiers.includes('abstract') && type.kind === 'class';
  let cursor = HEAD + (box.stereotype ? 13 : 0);
  const sections: React.ReactNode[] = [];
  const section = (key: string, rows: Array<{ text: string; modifiers: string[]; letter: string; tint: string; italic?: boolean; underline?: boolean }>, more: number) => {
    if (!rows.length && !more) return;
    sections.push(<line key={`${key}-line`} x1={x} x2={x + w} y1={y + cursor} y2={y + cursor} className="cd-rule" />);
    cursor += 4;
    rows.forEach((row, i) => {
      const ry = y + cursor + i * ROW + ROW / 2;
      sections.push(
        <g key={`${key}-${i}`}>
          <MemberBadge letter={row.letter} color={row.tint} x={x + 14} y={ry} />
          <Visibility modifiers={row.modifiers} x={x + 27} y={ry} />
          <text x={x + 36} y={ry + 4} className={`cd-member${row.italic ? ' is-italic' : ''}${row.underline ? ' is-static' : ''}`}>
            {row.text}
          </text>
        </g>,
      );
    });
    if (more) sections.push(<text key={`${key}-more`} x={x + 36} y={y + cursor + rows.length * ROW + 13} className="cd-more">{`+${more} more`}</text>);
    cursor += (rows.length + (more ? 1 : 0)) * ROW + 4;
  };
  section('c', box.constants.map((c) => ({ text: c, modifiers: ['public'], letter: 'e', tint: '#c77dbb' })), box.more.constants);
  section('f', box.fields.map((f) => ({ text: memberText(f, true), modifiers: f.modifiers, letter: 'f', tint: '#d9a343', underline: f.modifiers.includes('static') })), box.more.fields);
  section(
    'm',
    box.methods.map((m) => ({ text: memberText(m, false), modifiers: m.modifiers, letter: m.constructor ? 'c' : 'm', tint: m.constructor ? '#548af7' : '#e0766c', italic: m.modifiers.includes('abstract'), underline: m.modifiers.includes('static') })),
    box.more.methods,
  );
  return (
    <g
      className={`cd-box${selected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}${node.external ? ' is-external' : ''}${node.focus ? ' is-focus' : ''}`}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onPick();
      }}
      onDoubleClick={onOpen}
    >
      <title>{node.type ? `${node.type.qualified}${node.path ? `\n${node.path}` : ''}` : `${node.label} (outside the project)`}</title>
      <rect x={x} y={y} width={w} height={h} rx={6} className="cd-frame" style={{ stroke: selected ? color : undefined }} />
      <path d={`M${x} ${y + 6}a6 6 0 0 1 6-6h${w - 12}a6 6 0 0 1 6 6v${HEAD + (box.stereotype ? 13 : 0) - 6}h-${w}z`} className="cd-head" style={{ fill: `color-mix(in srgb, ${color} 16%, var(--cd-box))` }} />
      <circle cx={x + 16} cy={y + 15 + (box.stereotype ? 6 : 0)} r={7.5} fill={color} />
      <text x={x + 16} y={y + 18.5 + (box.stereotype ? 6 : 0)} textAnchor="middle" fontSize={9.5} fontWeight={700} fill="#fff">
        {kindLetter(type)}
      </text>
      {box.stereotype && (
        <text x={x + w / 2 + 8} y={y + 12} textAnchor="middle" className="cd-stereo">
          {box.stereotype}
        </text>
      )}
      <text x={x + w / 2 + 8} y={y + 19 + (box.stereotype ? 10 : 0)} textAnchor="middle" className={`cd-name${abstract ? ' is-italic' : ''}`}>
        {node.label}
      </text>
      {sections}
    </g>
  );
}

/** Where a line from the centre of `a` towards `b` leaves `a`'s box. */
function borderPoint(a: Box, b: Box) {
  const ax = a.x + a.w / 2;
  const ay = a.y + a.h / 2;
  const dx = b.x + b.w / 2 - ax;
  const dy = b.y + b.h / 2 - ay;
  const sx = dx === 0 ? Infinity : a.w / 2 / Math.abs(dx);
  const sy = dy === 0 ? Infinity : a.h / 2 / Math.abs(dy);
  const s = Math.min(sx, sy);
  return { x: ax + dx * s, y: ay + dy * s };
}

function edgePath(edge: Edge, boxes: Map<string, Box>, spread: Map<string, number>): string | null {
  const a = boxes.get(edge.from);
  const b = boxes.get(edge.to);
  if (!a || !b) return null;
  if (edge.kind === 'uses') {
    const p = borderPoint(a, b);
    const q = borderPoint(b, a);
    return `M${p.x} ${p.y}L${q.x} ${q.y}`;
  }
  // Up from the subtype's top into the supertype's bottom, square corners, the
  // way IntelliJ draws a hierarchy; several supertypes leave from spread points.
  const offset = spread.get(`${edge.from}->${edge.to}`) ?? 0;
  const x1 = a.x + a.w / 2 + offset;
  const y1 = a.y;
  const x2 = b.x + b.w / 2;
  const y2 = b.y + b.h;
  if (y1 <= y2 + 4) {
    const p = borderPoint(a, b);
    const q = borderPoint(b, a);
    return `M${p.x} ${p.y}L${q.x} ${q.y}`;
  }
  const mid = Math.min(y1 - 12, y2 + 22);
  // A row after the first of a wrapped layer hangs from a bus of its own, joined
  // to the supertype's by a trunk down the left: a comb, rather than lines
  // threading between the boxes of the rows above.
  if (a.wrap && a.wrap.row > 0) {
    const bus = a.wrap.top - 16;
    const trunk = a.wrap.left - 18;
    return `M${x1} ${y1}V${bus}H${trunk}V${mid}H${x2}V${y2 + 1}`;
  }
  return `M${x1} ${y1}V${mid}H${x2}V${y2 + 1}`;
}

/* --- the window ---------------------------------------------------------- */

export function ClassDiagram() {
  const [request, setRequest] = useState<DiagramRequest | null>(null);
  const [data, setData] = useState<{ nodes: Node[]; edges: Edge[]; scope: string } | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown>({ fields: true, methods: true, uses: true, external: true, privateMembers: true });
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const stage = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);

  useEffect(() => {
    const fn = (next: DiagramRequest) => {
      setRequest(next);
      setData(null);
      setError(null);
      setSelected(null);
      setShown((s) => ({ ...s, fields: !next.isDirectory || s.fields, methods: !next.isDirectory ? true : s.methods }));
      setProgress('Reading…');
      void gather(next, setProgress)
        .then((result) => {
          // Many classes: names first, members a click away, or the boxes swamp the picture.
          if (result.nodes.length > 12) setShown((s) => ({ ...s, fields: false, methods: false }));
          setData(result);
        })
        .catch((problem: Error) => setError(problem.message))
        .finally(() => setProgress(null));
    };
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);

  const drawn = useMemo(() => (data ? layout(data.nodes, data.edges, shown) : null), [data, shown]);

  const fit = useCallback(() => {
    const box = stage.current?.getBoundingClientRect();
    if (!box || !drawn) return;
    const pad = 40;
    const k = Math.min(1.2, Math.max(0.15, Math.min((box.width - pad * 2) / Math.max(1, drawn.width), (box.height - pad * 2) / Math.max(1, drawn.height))));
    setView({ k, x: (box.width - drawn.width * k) / 2, y: Math.max(pad, (box.height - drawn.height * k) / 2) });
  }, [drawn]);
  // Fit when the diagram first arrives, not on every toggle.
  const fitted = useRef<object | null>(null);
  useEffect(() => {
    if (drawn && data && fitted.current !== data) {
      fitted.current = data;
      requestAnimationFrame(fit);
    }
  }, [drawn, data, fit]);

  const close = useCallback(() => setRequest(null), []);
  useEffect(() => {
    if (!request) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
      else if ((event.metaKey || event.ctrlKey) && (event.key === '=' || event.key === '+')) setView((v) => ({ ...v, k: Math.min(3, v.k * 1.2) }));
      else if ((event.metaKey || event.ctrlKey) && event.key === '-') setView((v) => ({ ...v, k: Math.max(0.1, v.k / 1.2) }));
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [request, close]);

  if (!request) return null;

  const open = (node: Node) => {
    if (!node.path || !node.type) return;
    const type = node.type;
    close();
    void useStore.getState().openFile(request.panelId, node.path).then(() => {
      const text = useStore.getState().buffers[node.path!]?.text ?? '';
      const before = text.slice(0, type.from);
      const line = before.split('\n').length;
      const col = type.from - before.lastIndexOf('\n');
      revealLine(node.path!, line, col, col + type.simple.length);
    });
  };

  const zoomAt = (factor: number, cx?: number, cy?: number) => {
    const box = stage.current?.getBoundingClientRect();
    const px = cx ?? (box ? box.width / 2 : 0);
    const py = cy ?? (box ? box.height / 2 : 0);
    setView((v) => {
      const k = Math.min(3, Math.max(0.1, v.k * factor));
      return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
    });
  };

  const exportSvg = async (save: boolean) => {
    if (!svg.current || !drawn) return;
    const clone = svg.current.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('viewBox', `-20 -20 ${drawn.width + 40} ${drawn.height + 40}`);
    clone.setAttribute('width', String(drawn.width + 40));
    clone.setAttribute('height', String(drawn.height + 40));
    clone.querySelector('g.cd-world')?.removeAttribute('transform');
    const style = document.createElement('style');
    style.textContent = EXPORT_CSS;
    clone.prepend(style);
    const text = new XMLSerializer().serializeToString(clone);
    if (!save) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(data?.scope ?? 'diagram').replace(/[^\w.-]+/g, '_')}.svg`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  };

  const related = new Set<string>();
  if (selected && data) {
    related.add(selected);
    for (const e of data.edges) {
      if (e.from === selected) related.add(e.to);
      if (e.to === selected) related.add(e.from);
    }
  }
  const visibleEdges = (data?.edges ?? []).filter((e) => (shown.uses || e.kind !== 'uses') && drawn?.boxes.has(e.from) && drawn?.boxes.has(e.to));
  // Several supertypes: their lines leave the subtype's top a little apart.
  const spread = new Map<string, number>();
  const outgoing = new Map<string, Edge[]>();
  for (const e of visibleEdges) if (e.kind !== 'uses') outgoing.set(e.from, [...(outgoing.get(e.from) ?? []), e]);
  for (const [from, list] of outgoing) {
    const box = drawn!.boxes.get(from)!;
    list.sort((p, q) => drawn!.boxes.get(p.to)!.x - drawn!.boxes.get(q.to)!.x);
    list.forEach((e, i) => spread.set(`${from}->${e.to}`, list.length > 1 ? ((i - (list.length - 1) / 2) * Math.min(box.w - 30, 40 * (list.length - 1))) / Math.max(1, list.length - 1) : 0));
  }
  const counts = data ? { classes: data.nodes.filter((n) => !n.external).length, relations: visibleEdges.length } : null;
  const toggle = (key: keyof Shown, label: string, glyph: React.ReactNode) => (
    <button className={`cd-tool${shown[key] ? ' is-on' : ''}`} title={label} aria-pressed={shown[key]} onClick={() => setShown((s) => ({ ...s, [key]: !s[key] }))}>
      {glyph}
    </button>
  );

  return (
    <div className="cd-backdrop" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <div className={`cd-window${request.popup ? ' is-popup' : ''}`} role="dialog" aria-label="Class diagram">
        <div className="cd-bar">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="#548af7" strokeWidth="1.3" strokeLinejoin="round">
            <rect x="5.5" y="1.8" width="5" height="3.6" rx=".6" />
            <rect x="1.6" y="10.6" width="5" height="3.6" rx=".6" />
            <rect x="9.4" y="10.6" width="5" height="3.6" rx=".6" />
            <path d="M8 5.4v2.8M4.1 10.6V8.2h7.8v2.4" />
          </svg>
          <span className="cd-title">{request.isDirectory ? 'Package diagram' : 'Class diagram'}</span>
          <span className="cd-scope">{data?.scope ?? request.path.split('/').pop()}</span>
          <span className="cd-sep" />
          {toggle('fields', 'Fields', <span className="cd-glyph" style={{ background: '#d9a343' }}>f</span>)}
          {toggle('methods', 'Methods', <span className="cd-glyph" style={{ background: '#e0766c' }}>m</span>)}
          {toggle('privateMembers', 'Private members', <span className="cd-glyph is-square" style={{ background: '#e06c75' }} />)}
          {toggle(
            'uses',
            'Dependencies (fields of another class here)',
            <svg width="16" height="14" viewBox="0 0 16 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeDasharray="2 2">
              <path d="M1 7h12M10 4l3 3-3 3" strokeDasharray="none" />
            </svg>,
          )}
          {toggle(
            'external',
            'Supertypes outside the project',
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
              <rect x="2" y="2" width="12" height="7" rx="1.2" strokeDasharray="2 1.6" />
              <path d="M8 9v5" />
            </svg>,
          )}
          <span className="cd-sep" />
          <button className="cd-tool" title="Zoom in (⌘=)" onClick={() => zoomAt(1.2)}>
            +
          </button>
          <button className="cd-tool" title="Zoom out (⌘−)" onClick={() => zoomAt(1 / 1.2)}>
            −
          </button>
          <button className="cd-tool is-text" title="Actual size" onClick={() => setView((v) => ({ ...v, k: 1 }))}>
            1:1
          </button>
          <button className="cd-tool is-text" title="Fit content" onClick={fit}>
            Fit
          </button>
          <span className="cd-zoom">{Math.round(view.k * 100)}%</span>
          <span className="cd-sep" />
          <button className="cd-tool is-text" title="Copy the diagram as SVG" onClick={() => void exportSvg(false)}>
            Copy SVG
          </button>
          <button className="cd-tool is-text" title="Save the diagram as an SVG file" onClick={() => void exportSvg(true)}>
            Save…
          </button>
          <button className="cd-close" title="Close (Esc)" onClick={close}>
            ×
          </button>
        </div>
        <div
          ref={stage}
          className="cd-stage"
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            drag.current = { x: event.clientX, y: event.clientY, vx: view.x, vy: view.y };
            setSelected(null);
          }}
          onMouseMove={(event) => {
            const d = drag.current;
            if (d) setView((v) => ({ ...v, x: d.vx + event.clientX - d.x, y: d.vy + event.clientY - d.y }));
          }}
          onMouseUp={() => (drag.current = null)}
          onMouseLeave={() => (drag.current = null)}
          onWheel={(event) => {
            const box = stage.current!.getBoundingClientRect();
            if (event.ctrlKey || event.metaKey) zoomAt(Math.exp(-event.deltaY * 0.0025), event.clientX - box.left, event.clientY - box.top);
            else setView((v) => ({ ...v, x: v.x - event.deltaX, y: v.y - event.deltaY }));
          }}
        >
          {progress && (
            <div className="cd-state">
              <span className="cd-spinner" /> {progress}
            </div>
          )}
          {error && <div className="cd-state is-error">{error}</div>}
          {drawn && data && data.nodes.length === 0 && <div className="cd-state">No classes here.</div>}
          {drawn && (
            <svg ref={svg} className="cd-svg" width="100%" height="100%">
              <defs>
                <marker id="cd-tri" viewBox="0 0 12 12" refX="11" refY="6" markerWidth="13" markerHeight="13" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
                  <path d="M1 1 11 6 1 11z" className="cd-tri" />
                </marker>
                <marker id="cd-tri-i" viewBox="0 0 12 12" refX="11" refY="6" markerWidth="13" markerHeight="13" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
                  <path d="M1 1 11 6 1 11z" className="cd-tri is-implements" />
                </marker>
                <marker id="cd-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
                  <path d="M1 1 9 5 1 9" className="cd-open-arrow" />
                </marker>
              </defs>
              <g className="cd-world" transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
                {visibleEdges.map((e, i) => {
                  const d = edgePath(e, drawn.boxes, spread);
                  if (!d) return null;
                  const dim = selected && !(related.has(e.from) && related.has(e.to) && (e.from === selected || e.to === selected));
                  return (
                    <path
                      key={i}
                      d={d}
                      className={`cd-edge is-${e.kind}${dim ? ' is-dimmed' : ''}${selected && !dim ? ' is-hot' : ''}`}
                      markerEnd={`url(#${e.kind === 'uses' ? 'cd-arrow' : e.kind === 'implements' ? 'cd-tri-i' : 'cd-tri'})`}
                    />
                  );
                })}
                {[...drawn.boxes.values()].map((box) => (
                  <BoxView
                    key={box.node.id}
                    box={box}
                    selected={selected === box.node.id}
                    dimmed={!!selected && !related.has(box.node.id)}
                    onPick={() => setSelected(box.node.id)}
                    onOpen={() => open(box.node)}
                  />
                ))}
              </g>
            </svg>
          )}
        </div>
        <div className="cd-foot">
          <span className="cd-legend">
            <svg width="30" height="10">
              <path d="M1 5h20" className="cd-edge is-extends" />
              <path d="M20 1 28 5 20 9z" className="cd-tri" />
            </svg>
            extends
          </span>
          <span className="cd-legend">
            <svg width="30" height="10">
              <path d="M1 5h20" className="cd-edge is-implements" />
              <path d="M20 1 28 5 20 9z" className="cd-tri is-implements" />
            </svg>
            implements
          </span>
          <span className="cd-legend">
            <svg width="30" height="10">
              <path d="M1 5h24" className="cd-edge is-uses" />
              <path d="M21 1 27 5 21 9" className="cd-open-arrow" />
            </svg>
            uses
          </span>
          <span className="cd-hint">Double-click a class to open it · drag to move · ⌘ + scroll to zoom</span>
          {counts && (
            <span className="cd-count">
              {counts.classes} {counts.classes === 1 ? 'class' : 'classes'} · {counts.relations} {counts.relations === 1 ? 'relation' : 'relations'}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/** What an exported SVG needs to look the same outside the app. */
const EXPORT_CSS = `
svg { background: #ffffff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; --cd-box: #ffffff; }
.cd-frame { fill: #ffffff; stroke: #b9bec7; stroke-width: 1; }
.cd-head { stroke: none; }
.cd-rule { stroke: #d5d9df; }
.cd-name { font-size: 12.5px; font-weight: 600; fill: #1f2328; }
.cd-name.is-italic, .cd-member.is-italic { font-style: italic; }
.cd-stereo { font-size: 9.5px; fill: #6a7280; }
.cd-member { font-size: 11px; fill: #2f343b; font-family: 'JetBrains Mono', Menlo, monospace; }
.cd-member.is-static { text-decoration: underline; }
.cd-more { font-size: 10px; fill: #8b919a; }
.cd-edge { fill: none; stroke-width: 1.3; }
.cd-edge.is-extends { stroke: #548af7; }
.cd-edge.is-implements { stroke: #4fa35a; stroke-dasharray: 5 4; }
.cd-edge.is-uses { stroke: #9aa1ab; stroke-dasharray: 2 3; }
.cd-tri { fill: #ffffff; stroke: #548af7; stroke-width: 1.3; }
.cd-tri.is-implements { stroke: #4fa35a; }
.cd-open-arrow { fill: none; stroke: #9aa1ab; stroke-width: 1.3; }
.cd-box.is-external .cd-frame { stroke-dasharray: 4 3; }
`;
