import { StreamLanguage, HighlightStyle, type StringStream } from '@codemirror/language';
import { Tag, tags } from '@lezer/highlight';
import type { LexicalGrammar } from '../../global';

/**
 * The first coat of colour: a language's lexical grammar, as data.
 *
 * A provider's analysis arrives a few milliseconds after the file opens and
 * after every pause in typing. Until it does, the editor still needs to show
 * which words are keywords, where a string ends and what is a comment — the
 * part of colouring that needs no understanding, only the language's
 * vocabulary. An extension declares that vocabulary in its manifest and the
 * app turns it into a tokenizer here, so no language's rules live in the app.
 *
 * Structure — which name is a class, a field, a parameter — is the provider's
 * job, painted over this by `semantic.ts`.
 */

/** The token kinds the app styles. Themes, the lexical grammar and providers all use these names. */
export const TOKEN_TYPES = [
  'keyword',
  'modifier',
  'type',
  'class',
  'interface',
  'enum',
  'record',
  'annotation',
  'typeParameter',
  'namespace',
  'method',
  'function',
  'property',
  'constant',
  'enumMember',
  'variable',
  'parameter',
  'label',
  'string',
  'stringEscape',
  'number',
  'boolean',
  'comment',
  'docComment',
  'docTag',
  'operator',
  'punctuation',
  'bracket',
  'heading',
  'link',
  'tag',
  'attribute',
  'invalid',
] as const;
export type TokenType = (typeof TOKEN_TYPES)[number];

/** Modifiers a provider may put on a token; a theme can style `method.static` or `*.deprecated`. */
export const TOKEN_MODIFIERS = [
  'declaration', 'static', 'readonly', 'abstract', 'deprecated', 'defaultLibrary', 'documentation',
  // what a name is to a template engine: Angular's, and any other that binds markup to code
  'component', 'binding', 'event', 'twoWay', 'structural', 'reference', 'interpolation', 'block', 'pipe', 'signal', 'input', 'output',
] as const;

const tokenTags: Record<string, Tag> = Object.fromEntries(TOKEN_TYPES.map((type) => [type, Tag.define()]));

/**
 * Every token the app colours, by class rather than by colour: the colours come
 * from the code theme's stylesheet, so switching themes is one stylesheet swap
 * and never rebuilds an editor. The grammars CodeMirror ships for other
 * languages map onto the same names, so a theme styles them too.
 */
export const tokenHighlight = HighlightStyle.define([
  ...TOKEN_TYPES.map((type) => ({ tag: tokenTags[type], class: `tok-${type}` })),
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.moduleKeyword], class: 'tok-keyword' },
  { tag: [tags.modifier], class: 'tok-modifier' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character], class: 'tok-string' },
  { tag: [tags.escape], class: 'tok-stringEscape' },
  { tag: [tags.lineComment, tags.blockComment, tags.comment], class: 'tok-comment' },
  { tag: [tags.docComment], class: 'tok-docComment' },
  { tag: [tags.number, tags.integer, tags.float], class: 'tok-number' },
  { tag: [tags.bool, tags.null, tags.atom], class: 'tok-boolean' },
  { tag: [tags.typeName, tags.standard(tags.typeName)], class: 'tok-type' },
  { tag: [tags.className], class: 'tok-class' },
  { tag: [tags.namespace], class: 'tok-namespace' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.function(tags.definition(tags.variableName))], class: 'tok-method' },
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], class: 'tok-property' },
  { tag: [tags.constant(tags.variableName), tags.standard(tags.variableName)], class: 'tok-constant' },
  { tag: [tags.definition(tags.variableName)], class: 'tok-variable' },
  { tag: [tags.labelName], class: 'tok-label' },
  { tag: [tags.operator, tags.compareOperator, tags.arithmeticOperator, tags.logicOperator], class: 'tok-operator' },
  { tag: [tags.punctuation, tags.separator], class: 'tok-punctuation' },
  { tag: [tags.bracket, tags.paren, tags.squareBracket, tags.brace, tags.angleBracket], class: 'tok-bracket' },
  { tag: [tags.meta, tags.annotation], class: 'tok-annotation' },
  { tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3], class: 'tok-heading' },
  { tag: [tags.link, tags.url], class: 'tok-link' },
  { tag: [tags.tagName], class: 'tok-tag' },
  { tag: [tags.attributeName], class: 'tok-attribute' },
  { tag: [tags.invalid], class: 'tok-invalid' },
  { tag: [tags.strong], fontWeight: '600' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
]);

/** Expose the tag for a token type, for the app's own grammars that want the same classes. */
export function tokenTag(type: TokenType): Tag {
  return tokenTags[type];
}

type State = { block: null | { close: string; type: string; escape?: string } };

function compile(source: string | undefined, fallback: RegExp): RegExp {
  if (!source) return fallback;
  try {
    return new RegExp(`^(?:${source})`);
  } catch {
    return fallback;
  }
}

/** A tokenizer built from a manifest's `lexical` section. */
export function lexicalLanguage(name: string, grammar: LexicalGrammar | null, comments?: { line?: string; block?: [string, string] } | null) {
  const g = grammar ?? {};
  const lineComment = g.lineComment ?? comments?.line;
  const blockComment = g.blockComment ?? comments?.block;
  const docOpen = g.docComment;
  const docTag = compile(g.docTag, /^@\w+/);
  const strings = [...(g.strings ?? [])].sort((a, b) => b.open.length - a.open.length);
  const words = new Map<string, string>();
  for (const [type, list] of Object.entries(g.keywords ?? {})) for (const word of list) words.set(word, type);
  const number = compile(g.number, /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z]?/);
  const identifier = compile(g.identifier, /^[A-Za-z_$][\w$]*/);
  const annotation = g.annotation ? compile(g.annotation, /^@[\w.]+/) : null;
  const operator = compile(g.operator, /^[+\-*/%=<>!&|^~?:]+/);
  const punctuation = compile(g.punctuation, /^[;,.]/);
  const constant = g.constant ? compile(g.constant, /^$/) : null;
  const typeName = g.typeName ? compile(g.typeName, /^$/) : null;

  function inBlock(stream: StringStream, state: State): string {
    const block = state.block!;
    const isDoc = block.type === 'docComment';
    while (!stream.eol()) {
      if (block.escape && stream.peek() === block.escape) {
        stream.next();
        stream.next();
        continue;
      }
      if (stream.match(block.close)) {
        state.block = null;
        return block.type;
      }
      // Tags inside a doc comment get their own colour: stop before one.
      if (isDoc && stream.string.charAt(stream.pos) === '@' && stream.pos > stream.start) return block.type;
      if (isDoc && stream.string.charAt(stream.pos) === '@' && stream.pos === stream.start && stream.match(docTag)) return 'docTag';
      stream.next();
    }
    return block.type;
  }

  return StreamLanguage.define<State>({
    name,
    startState: () => ({ block: null }),
    copyState: (state) => ({ block: state.block ? { ...state.block } : null }),
    token(stream, state) {
      if (state.block) return inBlock(stream, state);
      if (stream.eatSpace()) return null;
      if (docOpen && blockComment && stream.match(docOpen) && !stream.match(blockComment[1], false)) {
        state.block = { close: blockComment[1], type: 'docComment' };
        return inBlock(stream, state);
      }
      if (blockComment && stream.match(blockComment[0])) {
        state.block = { close: blockComment[1], type: 'comment' };
        return inBlock(stream, state);
      }
      if (lineComment && stream.match(lineComment)) {
        stream.skipToEnd();
        return 'comment';
      }
      for (const kind of strings) {
        if (!stream.match(kind.open)) continue;
        const type = kind.type ?? 'string';
        if (kind.multiline) {
          state.block = { close: kind.close, type, escape: kind.escape };
          return inBlock(stream, state);
        }
        while (!stream.eol()) {
          if (kind.escape && stream.peek() === kind.escape) {
            stream.next();
            stream.next();
            continue;
          }
          if (stream.match(kind.close)) return type;
          stream.next();
        }
        return type;
      }
      if (annotation && stream.match(annotation)) return 'annotation';
      if (stream.match(number)) return 'number';
      const word = stream.match(identifier) as RegExpMatchArray | null;
      if (word) {
        const type = words.get(word[0]);
        if (type) return type;
        if (constant && constant.test(word[0])) return 'constant';
        if (typeName && typeName.test(word[0])) return 'type';
        return null;
      }
      if (stream.match(/^[{}()[\]]/)) return 'bracket';
      if (stream.match(operator)) return 'operator';
      if (stream.match(punctuation)) return 'punctuation';
      stream.next();
      return null;
    },
    tokenTable: tokenTags,
    languageData: {
      commentTokens: {
        ...(lineComment ? { line: lineComment } : {}),
        ...(blockComment ? { block: { open: blockComment[0], close: blockComment[1] } } : {}),
      },
    },
  });
}
