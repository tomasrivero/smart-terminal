# Language extensions

The app knows no programming language. An extension teaches it one: which files
are in it, how to colour them, what is wrong in them, where a name is declared,
what a file *is* in the explorer, and how a project of them is laid out. Java
(`extensions/java`) is the first one and the reference for the rest.

Everything an extension brings is **data** (in `extension.json`) except one
file: the **provider**, code that runs in a worker built from a blob — no DOM, no
modules, no disk, no way back into the app — and answers questions about
documents. A downloaded extension's provider also has no network.

```
extension.json ──► main process (electron/extensions.js) ──► renderer
  languages        languageRules + withLanguageSources        lib/languages/host.ts      (workers, lifecycle)
  icons, fileIcons workbenchContributions                     lib/languages/lexical.ts   (instant colour)
  explorer, menus                                             lib/languages/editorSupport.ts (CodeMirror)
  codeThemes                                                  lib/languages/explorer.ts  (tree decoration)
  configuration                                               lib/languages/codeStyle.ts (themes → one stylesheet)
                   lang-files.js: heads, probe, walk, locate  (what a provider cannot read for itself)
```

## The manifest

```jsonc
{
  "contributes": {
    "languages": [{
      "id": "java", "name": "Java",
      "extensions": ["java"], "files": [],      // by extension, or by whole name
      "priority": 10,                           // highest wins when two claim a file
      "provider": "provider.js",
      "capabilities": ["semanticTokens", "symbols", "diagnostics", "folding", "completion",
                       "definition", "references", "hover", "format", "describe", "project",
                       "newFile", "qualifiedName", "locate", "findSymbol"],
      "comments": { "line": "//", "block": ["/*", "*/"] },
      "indent": { "unit": 4, "increase": "regex", "decrease": "regex" },
      "lexical": { /* keywords by token type, strings, numbers, comments: colour before the provider answers */ }
    }],
    "icons":     { "java-record": { "shape": "circle", "letter": "R", "color": "#8a63c7" } },
    "fileIcons": { "extensions": { "jar": "jar" }, "names": { "pom.xml": "maven-file" } },
    "explorer": {
      "describe": ["java"],                     // files whose content decides their icon
      "folders":  [{ "match": "(^|/)src/main/java$", "icon": "source-root", "label": "sources" }],
      "markers":  [{ "file": "pom.xml", "icon": "maven-project", "label": "Maven" }],
      "views":    [{ "id": "packages", "title": "Packages", "language": "java" }],
      "projectFiles": { "language": "java", "extensions": ["java"], "names": ["pom.xml"], "read": ["pom.xml"] }
    },
    "menus": { "explorer": [{ "id": "java.new.record", "title": "Record", "group": "New",
                              "command": "newFile", "args": { "template": "record" }, "ask": "Record name",
                              "when": { "folder": "(^|/)src/[^/]+/java(/|$)" } }] },
    "codeThemes": [{ "id": "java-midnight", "name": "Midnight Ink", "dark": true, "editor": {}, "tokens": {} }],
    "configuration": { "title": "Java", "properties": { "format.indentSize": { "type": "enum", "default": "auto", "enum": ["auto", 2, 4] } } }
  }
}
```

Icons are drawn by the app from a fixed vocabulary of shapes (`circle`, `square`,
`rounded`, `diamond`, `hexagon`, `file`, `folder`, `package`, `cube`, `stack`,
`gear`, `info`, `library`), a colour, an optional letter and overlay — or SVG
path data and nothing else. Everything is validated in `extensions.js`: bad
regular expressions, unknown capabilities, colours that are not colours and
paths outside the extension are dropped.

## The provider

A file that defines `var provider = { … }`. The app's shim keeps the open
documents in step inside the worker (incremental changes, like LSP's
incremental sync) and exposes them as `documents.get(uri) → { uri, path, text, version }`.
Every method gets `settings` (the manifest's defaults with the person's
changes), may return a promise, and has a deadline: a provider that does not
answer is stopped and started again on the next question.

| Method | Asked when | Answer |
|---|---|---|
| `analyze({uri})` | open, and after every pause in typing | `{ tokens: [[from, to, type, "mod mod"]], symbols, diagnostics: [{from, to, severity, message, tags?}], folding: [{from, to}] }` |
| `complete({uri, offset})` | typing, `.`, `@`, Ctrl-Space | `{ from, items: [{ label, type, detail, info, apply?, snippet? }] }` |
| `definition({uri, offset})` | ⌘-click, F12, ⌘B | `{from, to}` here · `{external: {names, simpleName}}` elsewhere · `{references}` at a declaration |
| `references({uri, offset})` | the caret moves | `[{from, to, write}]` |
| `hover({uri, offset})` | the pointer rests | `{from, to, signature, doc}` (doc is light Markdown) |
| `format({uri})` | ⇧⌥F, ⌥⌘L, the Format button | `{text}` |
| `describe({files: [{path, text}]})` | a row is on screen in the explorer | `[{ kind, icon, label?, badges?, tooltip?, errors?, symbols? }]` |
| `project({root, files, buildFiles})` | a contributed view is opened | `{ views: { <viewId>: Node[] }, sourceRoots }` |
| `locate({names})` | a definition is in another file | relative path tails, found under the folder by the app |
| `newFile`, `qualifiedName`, … | a contributed menu entry | `{fileName, text}` · `{folder}` · `{clipboard}` · `{error}` — the app does the work |

Token types and modifiers are a fixed vocabulary (`lib/languages/lexical.ts`)
so one theme styles every language: `keyword modifier type class interface
enum record annotation typeParameter namespace method function property
constant enumMember variable parameter label string stringEscape number boolean
comment docComment docTag operator punctuation bracket …`, modifiers
`declaration static readonly abstract deprecated defaultLibrary documentation`.
A theme can style `method.static` or `*.deprecated`.

## Performance

- Providers start on first use and stop after a quiet minute with nothing open,
  or at once when their extension is switched off.
- Analysis runs off the UI thread, debounced, and an answer about a text that
  has since changed is thrown away. Colour from the lexical grammar is instant;
  semantic colour moves with edits until the next answer.
- The explorer asks rules first (free), markers next (one `readdir` per folder
  on screen, batched), content last (the first 96 KB of each file on screen,
  batched, cached against its modification time). Rows off screen are not laid
  out (`content-visibility`); contributed views are windowed.
- Project walks are bounded in files and time and say when they were cut.

The Java provider parses the 19,258 Java files of the TimeLogBook repositories
(113 MB) in about 8 seconds — under half a millisecond per typical file — with
no false errors, and survives every truncation and stray bracket a fuzz of
3,000 broken variants threw at it.

## A language server (LSP)

The provider contract is shaped after LSP on purpose: `analyze` is
`semanticTokens` + `documentSymbol` + `publishDiagnostics` + `foldingRange`;
the rest map one to one. What the Java provider cannot know is what lives on the
classpath — members of library types, overloads, type inference across files.
That is what Eclipse JDT LS adds, at a cost: a JDK 21+, ~60 MB, a workspace per
project, seconds to start and hundreds of MB of memory per project.

The next step, when that is wanted, is a provider kind that bridges to a
language server over stdio from the main process (`"lsp": { "command": … }`
in the manifest), answering the same methods so the editor does not change. It
is deliberately not done yet: it needs process management, a Java runtime on
the machine and a per-project lifecycle, which is a decision about what the app
ships, not only about code.
