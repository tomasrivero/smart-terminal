import type { LanguageRule } from '../../global';

/**
 * The language host: where the app meets the languages its extensions speak.
 *
 * The app knows no language. An extension declares the files it speaks for and
 * brings a provider; the provider runs here, in a worker built from a blob (no
 * DOM, no modules, no disk, no way back into the app), and answers questions
 * about documents in the shape the Language Server Protocol asks them:
 * analyze, complete, definition, references, hover, format — and, for the
 * explorer, describe and project. See docs/language-extensions.md.
 *
 * Lifecycle, so a big repository never pays for a language nobody opened:
 *  - a provider's worker starts the first time a file of its language is opened
 *    or described ("activation on demand");
 *  - documents are kept in step incrementally: the worker receives each change
 *    as an edit, not the whole text, like LSP's incremental sync;
 *  - every request has a deadline, after which the worker is destroyed rather
 *    than waited on, and started again on the next question — an extension is
 *    allowed to be wrong, not to freeze the editor;
 *  - a worker with no open documents is stopped after a quiet minute, and one
 *    whose extension is switched off is stopped at once.
 */

type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: number };

/** The document mirror the shim keeps inside the worker, and the dispatcher. */
const SHIM = `
;(function () {
  var docs = new Map();
  self.documents = {
    get: function (uri) { return docs.get(uri) || null; },
    all: function () { return Array.from(docs.values()); },
  };
  function apply(doc, changes) {
    var text = doc.text;
    for (var i = 0; i < changes.length; i += 1) {
      var c = changes[i];
      text = text.slice(0, c.from) + c.insert + text.slice(c.to);
    }
    doc.text = text;
  }
  self.onmessage = function (event) {
    var m = event.data || {};
    if (m.type === 'open') { docs.set(m.uri, { uri: m.uri, path: m.path, text: m.text, version: m.version }); return; }
    if (m.type === 'change') {
      var doc = docs.get(m.uri);
      if (!doc) return;
      apply(doc, m.changes);
      doc.version = m.version;
      return;
    }
    if (m.type === 'close') {
      docs.delete(m.uri);
      if (typeof provider !== 'undefined' && provider.close) { try { provider.close({ uri: m.uri }); } catch (e) {} }
      return;
    }
    var id = m.id;
    try {
      if (typeof provider === 'undefined' || !provider) throw new Error('the extension defines no provider');
      var fn = provider[m.method];
      if (typeof fn !== 'function') { self.postMessage({ id: id, ok: true, result: null, missing: true }); return; }
      var result = fn(m.params || {});
      Promise.resolve(result).then(
        function (value) { self.postMessage({ id: id, ok: true, result: value === undefined ? null : value }); },
        function (error) { self.postMessage({ id: id, ok: false, error: String((error && error.message) || error) }); }
      );
    } catch (error) {
      self.postMessage({ id: id, ok: false, error: String((error && error.message) || error) });
    }
  };
})();`;

/** Long enough for a big file's parse; short enough that a hang is caught. */
const DEADLINES: Record<string, number> = { project: 20000, describe: 8000, format: 8000 };
const DEFAULT_DEADLINE = 5000;
/** A provider with nothing open is stopped after this long. */
const IDLE_MS = 60_000;

type OpenDoc = { uri: string; path: string; text: string; version: number };

export class LanguageClient {
  private worker: Worker | null = null;
  private url: string | null = null;
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private docs = new Map<string, OpenDoc>();
  private idleTimer: number | null = null;
  /** Why the last start or request failed, for the status bar. */
  lastError: string | null = null;
  private listeners = new Set<() => void>();

  constructor(readonly rule: LanguageRule) {}

  get running() {
    return this.worker !== null;
  }

  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    if (!this.rule.source) throw new Error(this.rule.error ?? 'the extension brings no provider');
    this.url = URL.createObjectURL(new Blob([`${this.rule.source}\n${SHIM}`], { type: 'text/javascript' }));
    const worker = new Worker(this.url);
    worker.onmessage = (event: MessageEvent) => {
      const message = event.data ?? {};
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      window.clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.result);
      else entry.reject(new Error(String(message.error)));
    };
    worker.onerror = (event) => {
      this.lastError = event.message || 'the provider could not be loaded';
      this.stop(new Error(this.lastError));
    };
    this.worker = worker;
    // A restarted worker gets every document that is still open, as it is now.
    for (const doc of this.docs.values()) {
      worker.postMessage({ type: 'open', uri: doc.uri, path: doc.path, text: doc.text, version: doc.version });
    }
    this.emit();
    return worker;
  }

  /** Destroy the worker; every pending question fails with `reason`. */
  stop(reason = new Error('the provider was stopped')) {
    if (this.worker) this.worker.terminate();
    if (this.url) URL.revokeObjectURL(this.url);
    this.worker = null;
    this.url = null;
    for (const [, entry] of this.pending) {
      window.clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this.pending.clear();
    this.emit();
  }

  private touch() {
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.docs.size === 0) {
      this.idleTimer = window.setTimeout(() => {
        if (this.docs.size === 0 && this.pending.size === 0) this.stop();
      }, IDLE_MS);
    }
  }

  open(uri: string, path: string, text: string, version: number) {
    this.docs.set(uri, { uri, path, text, version });
    try {
      this.start().postMessage({ type: 'open', uri, path, text, version });
    } catch (error) {
      this.lastError = String((error as Error).message);
    }
    this.touch();
  }

  change(uri: string, version: number, changes: Array<{ from: number; to: number; insert: string }>, text: string) {
    const doc = this.docs.get(uri);
    if (!doc) return;
    doc.text = text;
    doc.version = version;
    this.worker?.postMessage({ type: 'change', uri, version, changes });
  }

  close(uri: string) {
    if (!this.docs.delete(uri)) return;
    this.worker?.postMessage({ type: 'close', uri });
    this.touch();
  }

  request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    let worker: Worker;
    try {
      worker = this.start();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = (this.nextId += 1);
    const deadline = DEADLINES[method] ?? DEFAULT_DEADLINE;
    this.touch();
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        this.lastError = `${this.rule.name} took longer than ${deadline / 1000}s to answer "${method}" and was restarted`;
        reject(new Error(this.lastError));
        // Stop it: a provider that is stuck on one question is stuck on all of them.
        this.stop(new Error(this.lastError));
      }, deadline);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      worker.postMessage({ id, method, params });
    });
  }
}

/* ------------------------------------------------------------------------ */

let rules: LanguageRule[] = [];
const clients = new Map<string, LanguageClient>();
const ruleListeners = new Set<() => void>();
let disabled = new Set<string>();

/** Take the languages the installed extensions speak; stop the providers of the ones that went away. */
export function setLanguageRules(next: LanguageRule[], off: string[] = []) {
  const before = JSON.stringify(rules.map((rule) => [rule.id, rule.from, rule.source?.length ?? 0])) + [...disabled].join(',');
  rules = next;
  disabled = new Set(off);
  const after = JSON.stringify(rules.map((rule) => [rule.id, rule.from, rule.source?.length ?? 0])) + [...disabled].join(',');
  for (const [key, client] of [...clients]) {
    const still = rules.find((rule) => clientKey(rule) === key);
    if (!still || still.source !== client.rule.source || disabled.has(still.id)) {
      client.stop();
      clients.delete(key);
    }
  }
  if (before !== after) for (const fn of ruleListeners) fn();
}

export function onLanguageRules(fn: () => void) {
  ruleListeners.add(fn);
  return () => ruleListeners.delete(fn);
}

export function languageRules() {
  return rules;
}

function clientKey(rule: LanguageRule) {
  return `${rule.from}:${rule.id}`;
}

/**
 * The language a file is in, when an installed extension speaks it.
 *
 * Several may claim the same extension: the highest `priority` wins, then one
 * matched by its whole name over one matched by its extension, then the one
 * that shipped with the app.
 */
export function languageFor(path: string): LanguageRule | null {
  const name = (path.split('/').pop() ?? '').toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  let best: { rule: LanguageRule; score: number } | null = null;
  for (const rule of rules) {
    if (disabled.has(rule.id)) continue;
    const byName = rule.files.includes(name);
    const byExt = ext && rule.extensions.includes(ext);
    if (!byName && !byExt) continue;
    const score = rule.priority * 100 + (byName ? 10 : 0) + (rule.trusted ? 1 : 0);
    if (!best || score > best.score) best = { rule, score };
  }
  return best?.rule ?? null;
}

export function languageById(id: string): LanguageRule | null {
  return rules.find((rule) => rule.id === id && !disabled.has(rule.id)) ?? null;
}

export function clientFor(rule: LanguageRule): LanguageClient {
  const key = clientKey(rule);
  let client = clients.get(key);
  if (!client) {
    client = new LanguageClient(rule);
    clients.set(key, client);
  }
  return client;
}

export function hasCapability(rule: LanguageRule | null, name: string) {
  return Boolean(rule && rule.source && rule.capabilities.includes(name));
}

/** Every running provider, for the status of the app. */
export function runningLanguages() {
  return [...clients.values()].filter((client) => client.running).map((client) => client.rule.id);
}
