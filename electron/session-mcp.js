'use strict';

/**
 * Every tool the app gives a Claude session, from one MCP server.
 *
 * There were six — the sessions' own (smart-terminal), the Code Reviewer's bus,
 * Jenkins, pull requests, Timelogbook and Kubrik OS — and the Claude CLI starts
 * each one as a process of its own, for every session: with eleven sessions
 * open that was sixty-six Electron processes at some forty megabytes each, for
 * relays that each do nothing but cross the app's socket. They are one process
 * per session now. The tools keep what they do and get a prefix that says
 * where they come from — the sessions' own keep their names:
 *
 *   send_message, list_sessions …      the sessions (unchanged)
 *   review_peers, review_claim …       the Code Reviewer's bus
 *   jenkins_builds …                   Jenkins
 *   forge_create_pull_request …        pull requests (Bitbucket, GitHub, Forgejo)
 *   tlb_tasks_list …                   Timelogbook
 *   kos_acc_… …                        Kubrik OS
 *
 * What the products offer can change while a session runs (a Jenkins
 * connected, Timelogbook turned off): it is asked again every twenty seconds,
 * all of it in one round, and the session is told when the list changed.
 *
 * **stdout is the protocol**: a stray `console.log` takes every tool away.
 */

const crypto = require('node:crypto');
const readline = require('node:readline');

const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const POLL_MS = Math.max(200, Number(process.env.SMART_TERMINAL_TOOLS_POLL_MS) || 20_000);
/** `mcp__smart-terminal__` is 21 of the 64 characters a tool name may have. */
const MAX_NAME = 64 - 'mcp__smart-terminal__'.length;

const text = (body, isError = false) => ({ content: [{ type: 'text', text: String(body) }], ...(isError ? { isError: true } : {}) });

/** A tool's name as the session sees it: prefixed, and shortened with a hash when the prefix would take it past the limit. */
function exposed(prefix, name) {
  const full = prefix ? `${prefix}_${name}` : name;
  if (full.length <= MAX_NAME) return full;
  const hash = crypto.createHash('sha1').update(full).digest('hex').slice(0, 6);
  return `${full.slice(0, MAX_NAME - 7)}_${hash}`;
}

/**
 * The parts, each a source of tools: static ones (the sessions' own, the bus)
 * and ones that ask the app what is on (Jenkins, the forges, the products).
 * Loaded lazily, so a part that cannot load costs its tools and nothing else.
 */
function parts() {
  const list = [];
  const add = (make) => {
    try {
      list.push(make());
    } catch (error) {
      process.stderr.write(`[session-mcp] a part did not load: ${error.message}\n`);
    }
  };
  add(() => {
    const group = require('./group-mcp');
    return { key: 'sessions', prefix: '', static: group.TOOLS, call: group.callTool, about: null };
  });
  add(() => {
    const bus = require('./review-bus-mcp');
    return { key: 'review', prefix: 'review', static: bus.TOOLS, call: bus.callTool, about: 'Code Reviewer bus (review_*): who else is writing in this repository, claims on files, migration numbers, and notes to others — use before editing files another branch may change.' };
  });
  add(() => {
    const jenkins = require('./jenkins-mcp-stdio');
    return { key: 'jenkins', prefix: 'jenkins', available: jenkins.available, list: jenkins.listing, call: jenkins.callTool, about: 'Jenkins (jenkins_*): jobs, builds, logs, the queue and agents of the Jenkins servers this app knows; running a job asks the person first.' };
  });
  add(() => {
    const forge = require('./forge-mcp-stdio');
    return { key: 'forge', prefix: 'forge', available: forge.available, list: forge.listing, call: forge.callTool, about: 'Pull requests (forge_*): the repositories the Code Reviewer knows, on Bitbucket, GitHub or Forgejo; opening one asks the person first.' };
  });
  add(() => {
    const keys = require('./key-mcp-stdio');
    const relay = keys.relayFor('timelogbook');
    return { key: 'timelogbook', prefix: 'tlb', available: relay.available, call: relay.callTool, about: `Timelogbook (tlb_*): ${relay.instructions}` };
  });
  add(() => {
    const keys = require('./key-mcp-stdio');
    const relay = keys.relayFor('kubrik');
    return { key: 'kubrik', prefix: 'kos', available: relay.available, call: relay.callTool, about: `Kubrik OS (kos_*): ${relay.instructions}` };
  });
  return list;
}

class SessionServer {
  constructor({ write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`), sources = parts(), pollMs = POLL_MS } = {}) {
    this.write = write;
    this.sources = sources;
    this.pollMs = pollMs;
    /** exposed name → { source, name } */
    this.routes = new Map();
    this.tools = [];
    this.notes = new Map();
    this.signature = '';
    this.timer = null;
  }

  /** Every part asked at once; one that does not answer offers nothing this round. */
  async collect() {
    const routes = new Map();
    const tools = [];
    const notes = new Map();
    await Promise.all(
      this.sources.map(async (source) => {
        let defs = [];
        let note = null;
        if (source.static) defs = source.static;
        else {
          const offer = await Promise.resolve(source.available()).catch(() => ({ tools: [], message: null }));
          note = offer.message ?? null;
          const offered = offer.tools ?? [];
          defs = source.list ? source.list(offered) : offered;
        }
        source.defs = defs;
        if (defs.length && source.about) notes.set(source.key, source.about);
        else if (note) notes.set(source.key, note);
      }),
    );
    for (const source of this.sources) {
      for (const def of source.defs ?? []) {
        if (!def || typeof def.name !== 'string') continue;
        const name = exposed(source.prefix, def.name);
        if (routes.has(name)) continue;
        routes.set(name, { source, name: def.name });
        tools.push({ ...def, name });
      }
    }
    this.routes = routes;
    this.tools = tools;
    this.notes = notes;
    return tools;
  }

  instructions() {
    const lines = [...this.notes.values()];
    return lines.length ? `Smart Terminal's tools for this session.\n\n${lines.map((line) => `- ${line}`).join('\n')}` : undefined;
  }

  watch() {
    if (this.timer || !this.sources.some((source) => !source.static)) return;
    this.signature = this.tools.map((tool) => tool.name).join(',');
    this.timer = setInterval(async () => {
      await this.collect();
      const now = this.tools.map((tool) => tool.name).join(',');
      if (now === this.signature) return;
      this.signature = now;
      this.write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }, this.pollMs);
    this.timer.unref?.();
  }

  async callTool(name, args = {}) {
    let route = this.routes.get(name);
    // Asked for a tool not seen yet (offered since the last round): look again before saying no.
    if (!route) {
      await this.collect();
      route = this.routes.get(name);
    }
    if (!route) return text(`No such tool: ${String(name).slice(0, 80)}`, true);
    try {
      return await route.source.call(route.name, args);
    } catch (error) {
      return text(String(error?.message ?? error), true);
    }
  }

  async handle(message) {
    const { id, method, params } = message;
    const isRequest = id !== undefined && id !== null;
    const reply = (result) => this.write({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      const asked = params?.protocolVersion;
      await this.collect();
      this.watch();
      const instructions = this.instructions();
      return reply({
        protocolVersion: SUPPORTED_PROTOCOLS.has(asked) ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'smart-terminal', version: '2.0.0' },
        ...(instructions ? { instructions } : {}),
      });
    }
    if (method === 'tools/list') {
      await this.collect();
      this.signature = this.tools.map((tool) => tool.name).join(',');
      return reply({ tools: this.tools });
    }
    if (method === 'tools/call') return reply(await this.callTool(params?.name, params?.arguments || {}));
    if (method === 'resources/list') return reply({ resources: [] });
    if (method === 'prompts/list') return reply({ prompts: [] });
    if (method === 'ping') return reply({});
    if (!isRequest) return undefined;
    return this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

if (require.main === module) {
  const server = new SessionServer();
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      server.write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    Promise.resolve(server.handle(message)).catch((error) => {
      if (message.id !== undefined && message.id !== null) server.write({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message ?? error) } });
    });
  });
  lines.on('close', () => process.exit(0));
}

module.exports = { SessionServer, exposed, MAX_NAME };
