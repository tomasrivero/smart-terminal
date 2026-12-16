import { useEffect, useMemo, useState } from 'react';

/*
 * Two versions of a file side by side, the way IntelliJ's diff window shows
 * them: removed lines on the left in red, added on the right in green, changed
 * pairs facing each other, and long unchanged stretches folded away.
 *
 * Fed either two texts (Compare With…, Compare with Clipboard, Compare File
 * with Editor) or a patch git produced (Git › Show Diff).
 */

export type DiffRequest =
  | { title: string; left: { label: string; text: string }; right: { label: string; text: string } }
  | { title: string; patch: string; leftLabel?: string; rightLabel?: string };

const listeners = new Set<(request: DiffRequest) => void>();
export function openDiff(request: DiffRequest) {
  for (const fn of listeners) fn(request);
}

type Side = { n: number; text: string } | null;
interface Row {
  kind: 'same' | 'del' | 'add' | 'change' | 'fold' | 'hunk';
  left: Side;
  right: Side;
  folded?: Row[];
}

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

/** Removed lines followed by added ones face each other as one change. */
function pairUp(dels: Row[], adds: Row[]): Row[] {
  const rows: Row[] = [];
  const count = Math.max(dels.length, adds.length);
  for (let i = 0; i < count; i += 1) {
    const left = dels[i]?.left ?? null;
    const right = adds[i]?.right ?? null;
    rows.push({ kind: left && right ? 'change' : left ? 'del' : 'add', left, right });
  }
  return rows;
}

function rowsFromTexts(left: string, right: string): Row[] {
  const a = left.split('\n');
  const b = right.split('\n');
  const script = diffLines(a, b);
  const rows: Row[] = [];
  let dels: Row[] = [];
  let adds: Row[] = [];
  const flush = () => {
    rows.push(...pairUp(dels, adds));
    dels = [];
    adds = [];
  };
  for (const step of script) {
    if (step.op === 'same') {
      flush();
      rows.push({ kind: 'same', left: { n: step.a + 1, text: a[step.a] }, right: { n: step.b + 1, text: b[step.b] } });
    } else if (step.op === 'del') dels.push({ kind: 'del', left: { n: step.a + 1, text: a[step.a] }, right: null });
    else adds.push({ kind: 'add', left: null, right: { n: step.b + 1, text: b[step.b] } });
  }
  flush();
  return rows;
}

function rowsFromPatch(patch: string): { rows: Row[]; files: string[] } {
  const rows: Row[] = [];
  const files: string[] = [];
  let l = 0;
  let r = 0;
  let dels: Row[] = [];
  let adds: Row[] = [];
  const flush = () => {
    rows.push(...pairUp(dels, adds));
    dels = [];
    adds = [];
  };
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git')) {
      flush();
      const name = line.replace(/^diff --git a\/(.*) b\/.*$/, '$1');
      files.push(name);
      continue;
    }
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|\\ No newline)/.test(line)) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) {
      flush();
      l = Number(hunk[1]);
      r = Number(hunk[2]);
      rows.push({ kind: 'hunk', left: { n: 0, text: hunk[3].trim() }, right: null });
      continue;
    }
    if (line.startsWith('-')) dels.push({ kind: 'del', left: { n: l++, text: line.slice(1) }, right: null });
    else if (line.startsWith('+')) adds.push({ kind: 'add', left: null, right: { n: r++, text: line.slice(1) } });
    else if (line.startsWith(' ') || (line === '' && l > 0)) {
      flush();
      rows.push({ kind: 'same', left: { n: l++, text: line.slice(1) }, right: { n: r++, text: line.slice(1) } });
    }
  }
  flush();
  return { rows, files };
}

/** Long runs of unchanged lines become one row that unfolds on click. */
function fold(rows: Row[], keep = 3): Row[] {
  const out: Row[] = [];
  let run: Row[] = [];
  const end = (last: boolean) => {
    const first = out.length === 0;
    if (run.length > keep * 2 + 2) {
      const head = first ? [] : run.slice(0, keep);
      const tail = last ? [] : run.slice(-keep);
      out.push(...head, { kind: 'fold', left: null, right: null, folded: run.slice(head.length, run.length - tail.length) }, ...tail);
    } else out.push(...run);
    run = [];
  };
  for (const row of rows) {
    if (row.kind === 'same') run.push(row);
    else {
      end(false);
      out.push(row);
    }
  }
  end(true);
  return out;
}

export function DiffDialog() {
  const [request, setRequest] = useState<DiffRequest | null>(null);
  const [opened, setOpened] = useState<Set<number>>(new Set());
  useEffect(() => {
    const fn = (next: DiffRequest) => {
      setOpened(new Set());
      setRequest(next);
    };
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  useEffect(() => {
    if (!request) return;
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setRequest(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [request]);

  const model = useMemo(() => {
    if (!request) return null;
    if ('patch' in request) {
      const { rows, files } = rowsFromPatch(request.patch);
      return { rows, left: request.leftLabel ?? 'HEAD', right: request.rightLabel ?? 'Working copy', files };
    }
    return { rows: fold(rowsFromTexts(request.left.text, request.right.text)), left: request.left.label, right: request.right.label, files: [] };
  }, [request]);

  if (!request || !model) return null;
  const changed = model.rows.filter((row) => row.kind !== 'same' && row.kind !== 'fold' && row.kind !== 'hunk');
  const removed = changed.filter((row) => row.left).length;
  const added = changed.filter((row) => row.right).length;
  const rows: Array<Row & { key: string }> = [];
  model.rows.forEach((row, i) => {
    if (row.kind === 'fold' && opened.has(i)) row.folded!.forEach((inner, j) => rows.push({ ...inner, key: `${i}.${j}` }));
    else rows.push({ ...row, key: String(i) });
  });

  return (
    <div className="diff-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setRequest(null)}>
      <div className="diff-dialog" role="dialog" aria-label={request.title}>
        <div className="diff-head">
          <span className="diff-title">{request.title}</span>
          <span className="diff-stat">
            {changed.length === 0 ? (
              'Contents are identical'
            ) : (
              <>
                <b className="is-del">−{removed}</b> <b className="is-add">+{added}</b>
              </>
            )}
          </span>
          <button className="diff-close" onClick={() => setRequest(null)} aria-label="Close">
            ×
          </button>
        </div>
        <div className="diff-sides">
          <span>{model.left}</span>
          <span>{model.right}</span>
        </div>
        <div className="diff-body">
          {rows.map((row) =>
            row.kind === 'fold' ? (
              <button key={row.key} className="diff-fold" onClick={() => setOpened(new Set([...opened, Number(row.key)]))}>
                ⋯ {row.folded!.length} unchanged lines
              </button>
            ) : row.kind === 'hunk' ? (
              <div key={row.key} className="diff-hunk">
                {row.left?.text || '⋯'}
              </div>
            ) : (
              <div key={row.key} className={`diff-row is-${row.kind}`}>
                <span className="diff-n">{row.left?.n ?? ''}</span>
                <span className={`diff-code${row.left ? '' : ' is-empty'}`}>{row.left?.text ?? ''}</span>
                <span className="diff-n">{row.right?.n ?? ''}</span>
                <span className={`diff-code${row.right ? '' : ' is-empty'}`}>{row.right?.text ?? ''}</span>
              </div>
            ),
          )}
        </div>
      </div>
    </div>
  );
}
