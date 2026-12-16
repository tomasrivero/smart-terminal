import { StateField, type EditorState, type Extension } from '@codemirror/state';
import { foldService } from '@codemirror/language';

/*
 * XML folds at its tags, as other editors do: an element that spans lines folds
 * from the end of its open tag to the start of its close tag, and a comment that
 * spans lines folds between `<!--` and `-->`.
 */

interface Range {
  from: number;
  /** Where the fold starts: the end of the open tag, or of `<!--`. */
  openEnd: number;
  /** Where it ends: the start of the close tag, or of `-->`. */
  closeFrom: number;
}

/** Past this, reading the whole document on each change costs more than the folds are worth. */
const LIMIT = 600_000;

const TOKEN =
  /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\?[\s\S]*?(?:\?>|$)|<!(?!--)[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;

export function xmlRanges(text: string): Range[] {
  const ranges: Range[] = [];
  if (text.length > LIMIT) return ranges;
  const stack: Array<{ name: string; from: number; openEnd: number }> = [];
  const token = new RegExp(TOKEN.source, 'g');
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const at = match.index;
    const whole = match[0];
    if (!whole) {
      token.lastIndex += 1;
      continue;
    }
    if (whole.startsWith('<!--')) {
      if (whole.endsWith('-->') && whole.length > 7) ranges.push({ from: at, openEnd: at + 4, closeFrom: at + whole.length - 3 });
      continue;
    }
    const name = match[2];
    if (!name) continue;
    if (match[1]) {
      // A close tag: back to its open one, past any left unclosed inside it.
      let index = stack.length - 1;
      while (index >= 0 && stack[index].name !== name) index -= 1;
      if (index < 0) continue;
      const open = stack[index];
      stack.length = index;
      ranges.push({ from: open.from, openEnd: open.openEnd, closeFrom: at });
      continue;
    }
    if (!match[4]) stack.push({ name, from: at, openEnd: at + whole.length });
  }
  return ranges.sort((a, b) => a.from - b.from);
}

const rangesField = StateField.define<Range[]>({
  create: (state) => xmlRanges(state.doc.toString()),
  update: (ranges, tr) => (tr.docChanged ? xmlRanges(tr.state.doc.toString()) : ranges),
});

/** What a line opens: the first element or comment starting on it that ends on a later line. */
function opening(state: EditorState, lineStart: number, lineEnd: number): Range | null {
  const ranges = state.field(rangesField, false);
  if (!ranges) return null;
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid].from < lineStart) low = mid + 1;
    else high = mid;
  }
  for (let index = low; index < ranges.length && ranges[index].from <= lineEnd; index += 1) {
    if (ranges[index].closeFrom > lineEnd) return ranges[index];
  }
  return null;
}

export function xmlFolding(): Extension {
  return [
    rangesField,
    foldService.of((state, lineStart, lineEnd) => {
      const range = opening(state, lineStart, lineEnd);
      return range ? { from: range.openEnd, to: range.closeFrom } : null;
    }),
  ];
}
