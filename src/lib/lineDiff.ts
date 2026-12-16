/*
 * Line diffs, and what the diff tab makes of them: chunks of changed lines,
 * the words that changed inside a changed line, which line faces which, and
 * the edit that takes one change back. No React and no editor: tested alone.
 */

/** Myers' diff over lines: the edit script, as runs of same / removed / added. */
export function diffLines(a: string[], b: string[]): Array<{ op: 'same' | 'del' | 'add'; a: number; b: number }> {
  type Op = { op: 'same' | 'del' | 'add'; a: number; b: number };
  /*
   * What both share at the start and the end is the same without comparing
   * it, and only the middle goes through Myers. The middle has a budget too:
   * its snapshots grow with the number of differences, and two long, very
   * different files took gigabytes. Past the budget the middle is shown as
   * replaced, which is what it is.
   */
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const middle = myers(midA, midB) ?? [...midA.map((_, i) => ({ op: 'del' as const, a: i, b: -1 })), ...midB.map((_, j) => ({ op: 'add' as const, a: -1, b: j }))];
  const out: Op[] = [];
  for (let i = 0; i < head; i += 1) out.push({ op: 'same', a: i, b: i });
  for (const one of middle) out.push({ op: one.op, a: one.a < 0 ? -1 : one.a + head, b: one.b < 0 ? -1 : one.b + head });
  for (let i = tail; i > 0; i -= 1) out.push({ op: 'same', a: a.length - i, b: b.length - i });
  return out;
}

function myers(a: string[], b: string[]): Array<{ op: 'same' | 'del' | 'add'; a: number; b: number }> | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  // Too much to compare line by line in the window: say every line changed.
  if (max > 60000) return null;
  // About 128 MB of snapshots at most.
  const budget = Math.floor(32_000_000 / (2 * max + 2));
  const offset = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d += 1) {
    if (d > budget) return null;
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  trace.push(v.slice());
  // Walk back through the snapshots.
  const out: Array<{ op: 'same' | 'del' | 'add'; a: number; b: number }> = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d -= 1) {
    const vv = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[offset + k - 1] < vv[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = vv[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      out.push({ op: 'same', a: x, b: y });
    }
    if (d === 0) break;
    if (x === prevX) {
      y -= 1;
      out.push({ op: 'add', a: -1, b: y });
    } else {
      x -= 1;
      out.push({ op: 'del', a: x, b: -1 });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    out.push({ op: 'same', a: x, b: y });
  }
  return out.reverse();
}


export type Viewer = 'side' | 'unified';
export type Ignore = 'none' | 'trim' | 'whitespace' | 'blank';
export type Highlight = 'words' | 'lines' | 'none';

export interface Chunk {
  /** Lines, 0-based, end exclusive: [aFrom, aTo) of the left, [bFrom, bTo) of the right. */
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

export const kindOf = (chunk: Chunk) => (chunk.aFrom === chunk.aTo ? 'add' : chunk.bFrom === chunk.bTo ? 'del' : 'change');

function normalise(line: string, ignore: Ignore) {
  if (ignore === 'trim') return line.trim();
  if (ignore === 'whitespace' || ignore === 'blank') return line.replace(/\s+/g, '');
  return line;
}

/** The changes between two texts, as chunks of lines. */
export function chunksOf(left: string, right: string, ignore: Ignore = 'none'): Chunk[] {
  const a = left.split('\n');
  const b = right.split('\n');
  const ops = diffLines(a.map((line) => normalise(line, ignore)), b.map((line) => normalise(line, ignore)));
  const chunks: Chunk[] = [];
  let open: Chunk | null = null;
  let ai = 0;
  let bi = 0;
  for (const op of ops) {
    if (op.op === 'same') {
      if (open) chunks.push(open);
      open = null;
      ai += 1;
      bi += 1;
      continue;
    }
    if (!open) open = { aFrom: ai, aTo: ai, bFrom: bi, bTo: bi };
    if (op.op === 'del') {
      ai += 1;
      open.aTo = ai;
    } else {
      bi += 1;
      open.bTo = bi;
    }
  }
  if (open) chunks.push(open);
  // "Ignore whitespaces and empty lines": a change made only of blank lines is no change.
  if (ignore === 'blank') {
    return chunks.filter((chunk) => a.slice(chunk.aFrom, chunk.aTo).some((line) => line.trim()) || b.slice(chunk.bFrom, chunk.bTo).some((line) => line.trim()));
  }
  return chunks;
}

/** Words and the runs between them: what "Highlight words" compares inside a changed line. */
const tokens = (line: string) => line.match(/\w+|\s+|[^\w\s]/g) ?? [];

/** The stretches of a changed pair of lines that differ: [from, to) offsets in each. */
export function wordChanges(left: string, right: string) {
  const a = tokens(left);
  const b = tokens(right);
  const ops = diffLines(a, b);
  const del: Array<[number, number]> = [];
  const add: Array<[number, number]> = [];
  let ao = 0;
  let bo = 0;
  for (const op of ops) {
    if (op.op === 'same') {
      ao += a[op.a].length;
      bo += b[op.b].length;
    } else if (op.op === 'del') {
      const length = a[op.a].length;
      const last = del[del.length - 1];
      if (last && last[1] === ao) last[1] += length;
      else del.push([ao, ao + length]);
      ao += length;
    } else {
      const length = b[op.b].length;
      const last = add[add.length - 1];
      if (last && last[1] === bo) last[1] += length;
      else add.push([bo, bo + length]);
      bo += length;
    }
  }
  return { del, add };
}

/** The line on the other side that faces `line` on this one. */
export function mapLine(chunks: Chunk[], line: number, from: 'left' | 'right') {
  let delta = 0;
  for (const chunk of chunks) {
    const start = from === 'left' ? chunk.aFrom : chunk.bFrom;
    const end = from === 'left' ? chunk.aTo : chunk.bTo;
    const otherStart = from === 'left' ? chunk.bFrom : chunk.aFrom;
    const otherEnd = from === 'left' ? chunk.bTo : chunk.aTo;
    if (line < start) break;
    if (line < end) return otherStart + Math.min(line - start, Math.max(0, otherEnd - otherStart - 1));
    delta = otherEnd - end;
  }
  return Math.max(0, line + delta);
}

/**
 * » : the edit that takes a change back — the right side gets the left's lines
 * there. `right` is the right side's text; the answer is a change on it.
 */
export function revertChange(right: string, left: string, chunk: Chunk): { from: number; to: number; insert: string } {
  const doc = right.split('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const line of doc) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const length = right.length;
  const lineFrom = (i: number) => starts[i];
  const lineTo = (i: number) => starts[i] + doc[i].length;
  const lines = left.split('\n').slice(chunk.aFrom, chunk.aTo);
  const text = lines.join('\n');
  if (chunk.bFrom < chunk.bTo) {
    const from = lineFrom(chunk.bFrom);
    if (lines.length) return { from, to: lineTo(chunk.bTo - 1), insert: text };
    if (chunk.bTo < doc.length) return { from, to: lineFrom(chunk.bTo), insert: '' };
    return { from: chunk.bFrom > 0 ? lineTo(chunk.bFrom - 1) : 0, to: length, insert: '' };
  }
  if (chunk.bFrom < doc.length) {
    const at = lineFrom(chunk.bFrom);
    return { from: at, to: at, insert: `${text}\n` };
  }
  return { from: length, to: length, insert: `\n${text}` };
}

/** Where each line starts in a text, plus the text's length at the end. */
function lineStarts(text: string) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

export interface CharChange {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

/**
 * The differences as character ranges, for the editor's merge view: whole lines
 * for lines added or removed, and inside a changed line only the words that
 * changed — so "Highlight words" marks those and the line around them. Built
 * from the same line chunks as everything else here, so what the view shows,
 * what ignoring whitespace hides and what a checkbox leaves out of a commit are
 * one and the same set of changes.
 */
export function charChanges(left: string, right: string, ignore: Ignore = 'none'): CharChange[] {
  const a = left.split('\n');
  const b = right.split('\n');
  const sa = lineStarts(left);
  const sb = lineStarts(right);
  const startA = (i: number) => (i < sa.length ? sa[i] : left.length);
  const startB = (i: number) => (i < sb.length ? sb[i] : right.length);
  const out: CharChange[] = [];
  for (const chunk of chunksOf(left, right, ignore)) {
    const pairs = Math.min(chunk.aTo - chunk.aFrom, chunk.bTo - chunk.bFrom);
    for (let i = 0; i < pairs; i += 1) {
      const la = startA(chunk.aFrom + i);
      const lb = startB(chunk.bFrom + i);
      const { del, add } = wordChanges(a[chunk.aFrom + i], b[chunk.bFrom + i]);
      // Word by word, matched up in order: a removal and an addition at the same place are one change.
      const n = Math.max(del.length, add.length);
      for (let k = 0; k < n; k += 1) {
        const d = del[k];
        const p = add[k];
        const fromA = d ? la + d[0] : la + (del[k - 1]?.[1] ?? 0);
        const toA = d ? la + d[1] : fromA;
        const fromB = p ? lb + p[0] : lb + (add[k - 1]?.[1] ?? 0);
        const toB = p ? lb + p[1] : fromB;
        out.push({ fromA, toA, fromB, toB });
      }
      // Lines that differ only where the comparison ignores it still count as changed: the whole line.
      if (!n) out.push({ fromA: la, toA: la + a[chunk.aFrom + i].length, fromB: lb, toB: lb + b[chunk.bFrom + i].length });
    }
    // The lines one side has more of, whole.
    if (chunk.aTo - chunk.aFrom > pairs || chunk.bTo - chunk.bFrom > pairs) {
      const fromA = startA(chunk.aFrom + pairs);
      const fromB = startB(chunk.bFrom + pairs);
      out.push({ fromA, toA: startA(chunk.aTo), fromB, toB: startB(chunk.bTo) });
    }
  }
  // In order, and never overlapping, as the merge view wants them.
  return out.sort((x, y) => x.fromA - y.fromA || x.fromB - y.fromB);
}

/**
 * A change's name, kept while the file is edited elsewhere: where it is in
 * HEAD (which does not move) and what the current version has there.
 */
export function chunkKey(chunk: Chunk, right: string): string {
  return `${chunk.aFrom}-${chunk.aTo}|${right.split('\n').slice(chunk.bFrom, chunk.bTo).join('\n')}`;
}

/**
 * What goes into a commit when some changes are left out: the current version
 * with each change whose key is in `excluded` put back as HEAD has it.
 */
export function partialText(left: string, right: string, excluded: readonly string[]): string {
  if (!excluded.length) return right;
  const skip = new Set(excluded);
  let text = right;
  // Last first, so the earlier changes' places do not move.
  for (const chunk of [...chunksOf(left, right)].reverse()) {
    if (!skip.has(chunkKey(chunk, right))) continue;
    const change = revertChange(text, left, chunk);
    text = text.slice(0, change.from) + change.insert + text.slice(change.to);
  }
  return text;
}
