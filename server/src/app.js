'use strict';

/**
 * The company's Smart Terminal server.
 *
 * Three audiences, three doors:
 * - the app on a developer's machine, with a device token (Bearer) it got by
 *   signing in with a password or with a company identity provider;
 * - the backoffice in a browser, with a session cookie, where an administrator
 *   creates accounts, sets up Microsoft or Google sign-in and reads the
 *   dashboard;
 * - the identity provider, coming back from a sign-in.
 *
 * Plain `node:http`, no framework: a small server whose every route is here.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Store } = require('./db');
const { PgStore } = require('./pg-store');
const { hashPassword, checkPassword, makePassword, passwordProblem, limiter } = require('./auth');
const oidc = require('./oidc');
const { createLiveSockets } = require('./live');
const sealing = require('./seal');
const { readReport, minutesFrom } = require('./report');
const { createRelay } = require('./relay');
const { createShells } = require('./shells');
const { accept, refuse } = require('./ws');

const PUBLIC = path.join(__dirname, '..', 'public');
const STATIC = {
  '/assets/app.css': 'text/css; charset=utf-8',
  '/assets/dashboard.js': 'text/javascript; charset=utf-8',
  '/assets/login.js': 'text/javascript; charset=utf-8',
  '/assets/terminal.js': 'text/javascript; charset=utf-8',
  '/assets/xterm.js': 'text/javascript; charset=utf-8',
  '/assets/xterm.css': 'text/css; charset=utf-8',
  '/assets/addon-fit.js': 'text/javascript; charset=utf-8',
};
const DEVICE_DAYS = 90;
const WEB_DAYS = 1;
const ONLINE_MS = 5 * 60_000;
const MINUTES_KEPT_DAYS = 90;
/** The team's chat and agents' messages are kept a year. */
const MESSAGES_KEPT_DAYS = 365;
const CHAT_MAX = 4 * 1024;
const AGENT_MESSAGE_MAX = 8 * 1024;
const AGENT_MESSAGES_PER_HOUR = 20;
const AGENT_MESSAGE_TTL_MS = 24 * 3600_000;
const MINUTE_STATES = { active: 0, elsewhere: 1, idle: 2, away: 3 };
const TASK_FROM = new Set(['link', 'branch', 'title', 'commit']);
const TASK_KEY = /^[A-Z0-9][A-Z0-9_-]{0,39}$/;

/** The calendar day of a moment where the person is: their time zone, or UTC when it is not one. */
function dayIn(at, zone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: zone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
  } catch {
    return new Date(at).toISOString().slice(0, 10);
  }
}

/** A minute as the app sent it, kept to what it may say; null when it says nothing usable. */
function cleanMinute(raw, shift, zone) {
  const m = Number(raw?.m);
  if (!Number.isFinite(m) || !(raw.state in MINUTE_STATES)) return null;
  const minute = Math.floor((m + shift) / 60_000) * 60_000;
  const task = (t) => (typeof t === 'string' && TASK_KEY.test(t.toUpperCase()) ? t.toUpperCase() : null);
  const text = (t, n) => String(t ?? '').slice(0, n);
  const from = (f) => (TASK_FROM.has(f) ? f : null);
  return {
    minute,
    day: dayIn(minute, zone),
    rank: MINUTE_STATES[raw.state],
    state: raw.state,
    human: raw.human === true,
    task: raw.human === true ? task(raw.task) : null,
    from: raw.human === true && task(raw.task) ? from(raw.from) : null,
    repo: text(raw.session?.repo, 200),
    branch: text(raw.session?.branch, 200),
    agents: (Array.isArray(raw.agents) ? raw.agents : []).slice(0, 20).map((a) => ({
      session: text(a?.id, 80),
      task: task(a?.task),
      from: task(a?.task) ? from(a?.from) : null,
      repo: text(a?.repo, 200),
      branch: text(a?.branch, 200),
    })).filter((a) => a.session),
  };
}
/** Timelogbook roles that make a person an administrator here, unless the company names others. */
const DEFAULT_ADMIN_ROLES = ['ROLE_ADMIN'];
const DEFAULTS = {
  orgName: 'Your company',
  ticketUrl: '',
  /** Repositories grouped into projects: [{ name, patterns: ['acme/api', 'acme/web-*'] }] */
  projects: [],
  /** Days of activity kept; 0 keeps everything. */
  retentionDays: 0,
  reportEveryMinutes: 2,
  ticketPattern: '\\b[A-Z][A-Z0-9]{1,9}-\\d{1,6}\\b',
  sharePaths: false,
  /** Session titles and Claude plan names: on unless the company turns them off. Tickets in titles are found either way. */
  shareTitles: true,
  sharePlans: true,
  /**
   * The first-time notice: what is collected, accepted once per version. It goes up on its own
   * whenever the company starts collecting more, so people are asked again.
   */
  noticeVersion: 1,
  /** Where the app reaches Timelogbook's agent MCP for the hours sync: its API address (https). */
  timelogbookApi: '',
  /** People may open their own sessions from the browser, when their app allows it too. */
  webTerminal: true,
  /** Who may start a shell on this server: 'off', 'admins' or 'everyone'. Needs ORG_SHELL_COMMAND too. */
  serverShells: 'off',
  providers: [],
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** How far back a view looks: 7 or 30 days, or anything from 1 to 90 asked for. */
const periodOf = (url) => Math.max(1, Math.min(90, Math.round(Number(url.searchParams.get('days')) || 7)));
const csvCell = (value) => {
  const text = String(value ?? '');
  // A cell a spreadsheet would read as a formula is written as text.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
/** Which project a repository belongs to, by the first project with a matching pattern; `*` matches anything. */
function projectOf(repo, projects) {
  for (const project of projects ?? []) {
    for (const pattern of project.patterns ?? []) {
      const re = new RegExp(`^${String(pattern).split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
      if (re.test(repo)) return project.name;
    }
  }
  return null;
}

/** The teams a person leads, from the JSON kept in their row. */
function leadsOf(user) {
  try {
    const list = JSON.parse(user?.leads ?? '[]');
    return Array.isArray(list) ? list.filter((t) => typeof t === 'string' && t) : [];
  } catch {
    return [];
  }
}
/** Team names as given: trimmed, each once, a handful at most. */
const teamNames = (list) => [...new Set((Array.isArray(list) ? list : String(list ?? '').split(','))
  .map((t) => String(t).trim().slice(0, 60)).filter(Boolean))].slice(0, 20);

/** The same rule the app holds a ticket pattern to (electron/org-report.js): no group repeated, no back-references, no lookarounds. */
function safeTicketPattern(pattern) {
  const text = String(pattern ?? '');
  if (!text || text.length > 200) return false;
  if (/\\[1-9]|\\k<|\(\?<?[=!]/.test(text)) return false;
  return !/\)(?:[+*]|\{\d*,?\d*\})/.test(text.replace(/\\./g, '_'));
}

const emailOk = (email) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{1,63}$/.test(String(email ?? '').trim());
const day = (at) => new Date(at).toISOString().slice(0, 10);
const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

function createServer({ dbFile, databaseUrl = '', store: givenStore = null, publicUrl, fetch = globalThis.fetch, now = Date.now, trustProxy = false, shellCommand = '', spawnPty = null, secretKey = '' } = {}) {
  // PostgreSQL when there is a connection string; the SQLite file otherwise, for trying it out on one machine.
  const store = givenStore ?? (databaseUrl ? new PgStore({ url: databaseUrl, now }) : new Store(dbFile, { now }));
  const sso = oidc.client({ fetch, now });
  /** What seals the refresh tokens this server keeps (ORG_SECRET_KEY). Without it, none are kept. */
  const sealKey = sealing.keyFrom(secretKey);
  const logins = limiter({ limit: 10, windowMs: 15 * 60_000, now });
  const base = String(publicUrl || '').replace(/\/+$/, '');

  const settings = () => ({ ...DEFAULTS, ...store.setting('org', {}) });
  /** What a device is told to do: never a secret. */
  const policy = () => {
    const s = settings();
    return { orgName: s.orgName, reportEveryMinutes: s.reportEveryMinutes, ticketPattern: s.ticketPattern, sharePaths: s.sharePaths, shareTitles: s.shareTitles !== false, sharePlans: s.sharePlans !== false, noticeVersion: Number(s.noticeVersion) || 1, timelogbookApi: s.timelogbookApi || '', ticketUrl: s.ticketUrl, webTerminal: s.webTerminal !== false };
  };
  const publicProviders = () => settings().providers.filter((p) => p.enabled !== false && p.clientId)
    .map((p) => ({ id: p.id, label: p.label || (p.type === 'microsoft' ? 'Microsoft' : p.type === 'google' ? 'Google' : p.type === 'timelogbook' ? 'Timelogbook' : 'Single sign-on'), type: p.type }));
  const provider = (id) => settings().providers.find((p) => p.id === id && p.enabled !== false && p.clientId) ?? null;
  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, team: u.team ?? '', leads: leadsOf(u), disabled: Boolean(u.disabled_at), hasPassword: Boolean(u.pass_hash), noticeAccepted: Number(u.notice_version) || 0 });
  /** Whether this person accepted the notice as it stands now. */
  const accepted = (u) => (Number(u.notice_version) || 0) >= (Number(settings().noticeVersion) || 1);

  /** Retention, applied when the server starts and once a day after. */
  async function applyRetention() {
    // Minute by minute is kept 90 days at most; the day totals stay.
    await store.forgetMinutesBefore(now() - MINUTES_KEPT_DAYS * 86_400_000);
    await store.forgetMessagesBefore(now() - MESSAGES_KEPT_DAYS * 86_400_000);
    const keep = Number(settings().retentionDays) || 0;
    if (!keep) return 0;
    return store.forgetBefore(day(now() - keep * 86_400_000));
  }
  // The store opens (and, in PostgreSQL, migrates) before the first request is answered.
  const ready = Promise.resolve(store.init?.()).then(() => applyRetention());
  ready.catch((error) => console.error('[org] the database could not be opened:', error));
  const retentionTimer = setInterval(() => applyRetention().catch((error) => console.error('[org] retention:', error)), 86_400_000);
  retentionTimer.unref?.();

  // --- plumbing --------------------------------------------------------------
  function send(res, status, body, headers = {}) {
    const json = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      ...headers,
    });
    res.end(json);
  }
  const redirect = (res, to, headers = {}) => { res.writeHead(302, { location: to, 'cache-control': 'no-store', ...headers }); res.end(); };

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 512 * 1024) throw new HttpError(413, 'Too large.');
      chunks.push(chunk);
    }
    if (!size) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'That is not JSON.');
    }
  }

  // Reached at an https address, cookies are always Secure, whatever the hop in front says.
  const isHttps = (req) => base.startsWith('https://') || Boolean(req.socket.encrypted) || (trustProxy && req.headers['x-forwarded-proto'] === 'https');
  // Behind the proxy, the last address in X-Forwarded-For is the one the proxy saw; whatever comes before it the client wrote.
  const clientIp = (req) => (trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').map((a) => a.trim()).filter(Boolean).pop()) || req.socket.remoteAddress || '?';

  function cookie(req, name) {
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return decodeURIComponent(v.join('='));
    }
    return null;
  }
  function ssoCookie(req, value, maxAge) {
    return `org_sso=${value}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
  }
  function sessionCookie(req, value, maxAge) {
    return `org_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
  }

  /** The browser's signed-in user, or null. */
  const webUser = (req) => store.resolveToken(cookie(req, 'org_session'), 'web');

  const live = createLiveSockets({ store, log: (line) => console.log(line) });
  const relay = createRelay({
    store,
    live,
    accepted: (u) => accepted(u),
    enabled: () => settings().webTerminal !== false,
    webUser,
    // A browser always says where a WebSocket comes from; one from another site is refused.
    sameOrigin: (req) => Boolean(req.headers.origin) && (!base || req.headers.origin === new URL(base).origin),
    now,
    log: (line) => console.log(line),
  });
  const relaySweep = setInterval(() => {
    relay.sweep();
    expireAgentMessages().catch((error) => console.error('[org] agent messages:', error));
  }, 30_000);
  relaySweep.unref?.();

  const shells = createShells({ command: shellCommand, spawnPty, store, now, log: (line) => console.log(line) });
  /** Shells need the operator's command on the server and an administrator's yes, for this person's role. */
  const mayUseShells = (user) => {
    const mode = settings().serverShells;
    return shells.available() && !user.disabled_at && (mode === 'everyone' || (mode === 'admins' && user.role === 'admin'));
  };
  const sameOriginSocket = (req) => Boolean(req.headers.origin) && (!base || req.headers.origin === new URL(base).origin);

  /** A browser showing one of its own shells. */
  async function shellSocket(req, socket, url) {
    if (!sameOriginSocket(req)) return refuse(socket, 403, 'Not from this site.');
    const who = await webUser(req);
    if (!who) return refuse(socket, 401, 'Sign in first.');
    if (!mayUseShells(who.user)) return refuse(socket, 403, 'Shells on the server are turned off for you.');
    const id = String(url.searchParams.get('id') ?? '');
    if (!shells.list(who.user.id).some((s) => s.id === id)) return refuse(socket, 404, 'That shell is not running.');
    const conn = accept(req, socket);
    if (!conn) return;
    live.watch(who.token.id, who.user.id, conn);
    shells.attach(id, who.user.id, conn);
  }

  /**
   * A change made from the browser must come from this site's own pages: the
   * session cookie is Lax, and on top of that the Origin has to be ours and the
   * body JSON, which a plain cross-site form cannot send.
   */
  function sameSite(req) {
    const origin = req.headers.origin;
    if (origin && base && origin !== new URL(base).origin) throw new HttpError(403, 'Not from this site.');
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'Send JSON.');
  }
  async function needWeb(req, role = null) {
    const who = await webUser(req);
    if (!who) throw new HttpError(401, 'Sign in first.');
    if (role && who.user.role !== role) throw new HttpError(403, 'Only an administrator can do that.');
    return who;
  }
  /**
   * Who may look at other people's work, and whose: an administrator sees
   * everyone (scope null), a team lead the people in the teams they lead.
   */
  async function needViewer(req) {
    const who = await needWeb(req);
    if (who.user.role === 'admin') return { ...who, scope: null };
    const leads = leadsOf(who.user);
    if (!leads.length) throw new HttpError(403, 'Only an administrator or a team lead can see that.');
    return { ...who, scope: new Set(leads) };
  }
  // Teams are typed by hand, so "plataforma" and "Plataforma " are the same team.
  const teamKey = (name) => String(name ?? '').trim().toLowerCase();
  const inScope = (scope, user) => !scope || [...scope].some((t) => teamKey(t) === teamKey(user?.team));
  /** The teams someone is to lead, spelled the way the people in them have it. */
  const ledTeams = async (list) => {
    const known = new Map((await store.users()).filter((u) => u.team).map((u) => [teamKey(u.team), u.team.trim()]));
    return [...new Set(teamNames(list).map((t) => known.get(teamKey(t)) ?? t))];
  };
  async function needDevice(req) {
    const header = String(req.headers.authorization ?? '');
    const who = header.startsWith('Bearer ') ? await store.resolveToken(header.slice(7), 'device') : null;
    if (!who) throw new HttpError(401, 'This device is not signed in, or was signed out.');
    return who;
  }

  // --- signing in ------------------------------------------------------------
  async function passwordLogin(req, body) {
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!logins.allow(`${clientIp(req)}|${email}`)) throw new HttpError(429, 'Too many tries. Wait a few minutes.');
    const user = await store.userByEmail(email);
    const ok = await checkPassword(String(body.password ?? ''), user?.pass_hash);
    if (!user || !ok || user.disabled_at) throw new HttpError(401, 'That e-mail and password do not match an account.');
    logins.reset(`${clientIp(req)}|${email}`);
    return user;
  }

  /** The user an SSO sign-in is for: one that exists, or one an allowed domain may create. */
  async function userForSso(p, who) {
    let user = await store.identityUser(who.issuer, who.subject);
    if (!user) {
      user = await store.userByEmail(who.email);
      // An account already tied to another person at this provider is not taken over by an address that matches.
      if (user && (await store.identityOf(user.id, who.issuer))) throw new HttpError(403, `${who.email} is already tied to another sign-in at this provider. Ask an administrator.`);
    }
    if (user?.disabled_at) throw new HttpError(403, 'That account is disabled.');
    // Timelogbook says who administers: one of the roles the company named, in the company this server is for.
    const fromTimelogbook = p.type === 'timelogbook';
    const role = fromTimelogbook && who.roles.some((r) => (p.adminRoles?.length ? p.adminRoles : DEFAULT_ADMIN_ROLES).includes(r)) ? 'admin' : 'member';
    if (!user) {
      const domain = who.email.split('@')[1];
      const allowed = (p.allowDomains ?? []).map((d) => String(d).toLowerCase());
      // Timelogbook only signs in people of the company its client is for: that is the allow-list.
      if (!fromTimelogbook && !allowed.includes(domain)) throw new HttpError(403, `${who.email} has no account here. Ask an administrator to add it.`);
      user = await store.createUser({ email: who.email, name: who.name, role: fromTimelogbook ? role : 'member' });
    } else if (!user.name && who.name) {
      await store.updateUser(user.id, { name: who.name });
    }
    if (!(await store.identityOf(user.id, who.issuer))) {
      await store.linkIdentity(user.id, who.issuer, who.subject);
      await store.log(user.id, 'identity.linked', user.email, who.issuer);
    }
    if (fromTimelogbook && user.role !== role && p.syncRoles !== false) {
      // The role follows Timelogbook, sign-in after sign-in; the last administrator is never demoted this way.
      const admins = (await store.users()).filter((u) => u.role === 'admin' && !u.disabled_at);
      if (role === 'admin' || admins.length > 1) {
        await store.updateUser(user.id, { role });
        await store.log(null, 'account.role', user.email, `${role === 'admin' ? 'administrator' : 'developer'}, from Timelogbook`);
        user = await store.user(user.id);
      }
    }
    return user;
  }

  // --- the team: who is there, their sessions, the chat, and agents' messages -----------
  const chatLimit = limiter({ limit: 60, windowMs: 60_000, now });
  const publicMessage = (m, names) => ({ id: m.id, from: m.from_user, fromName: names.get(m.from_user) ?? '', to: m.to_user ?? null, body: m.body, at: Number(m.at) });
  const publicAgentMessage = (m, names) => ({
    id: m.id, status: m.status, how: m.how, at: Number(m.created_at), decidedAt: m.decided_at == null ? null : Number(m.decided_at),
    from: { user: m.from_user, name: names.get(m.from_user) ?? '', session: m.from_session, title: m.from_title },
    to: { user: m.to_user, name: names.get(m.to_user) ?? '', device: m.to_device, session: m.to_session, title: m.to_title },
    body: m.body,
  });
  async function namesOf() {
    return new Map((await store.users()).map((u) => [u.id, u.name || u.email]));
  }

  /** Everybody in the company who may be on the team: an account in use, its notice accepted. */
  async function team() {
    const t = now();
    const present = relay.presence();
    const users = (await store.users()).filter((u) => !u.disabled_at && accepted(u));
    const snaps = await store.snapshots();
    return users.map((u) => {
      // What their computers last said: sessions in never-shared folders were never in it.
      const live = snaps.filter((s) => s.user_id === u.id && t - s.at < ONLINE_MS && !s.payload.gone && !s.payload.paused);
      const sessions = live.flatMap((s) => s.payload.sessions.filter((x) => x.id).map((x) => ({
        device: s.token_id, deviceLabel: s.label ?? '', id: x.id, kind: x.kind, title: x.title, repo: x.repo, branch: x.branch, folder: x.folder, busy: x.busy, tickets: x.tickets ?? [],
      })));
      return { id: u.id, name: u.name || u.email, email: u.email, team: u.team ?? '', online: present.has(u.id), presence: present.get(u.id) ?? null, sessions };
    });
  }

  async function expireAgentMessages() {
    const gone = await store.expireAgentMessages(now() - AGENT_MESSAGE_TTL_MS);
    if (!gone.length) return;
    const names = await namesOf();
    for (const m of gone) {
      const view = publicAgentMessage({ ...m, status: 'expired', how: 'nobody answered in 24 hours' }, names);
      relay.sendToUser(m.from_user, { t: 'agent-message-status', message: view });
      relay.sendToUser(m.to_user, { t: 'agent-message-status', message: view });
    }
  }

  // --- Timelogbook: the refresh token kept here, access tokens handed to the app for its MCP --
  /** userId → { accessToken, expiresAt } */
  const upstreamAccess = new Map();
  /** userId → the refresh in flight: two at once would each spend the same refresh token. */
  const upstreamBusy = new Map();

  async function keepUpstream(user, prov, who) {
    if (prov.type !== 'timelogbook' || !who.tokens?.refreshToken) return;
    if (!sealKey) {
      console.warn('[org] ORG_SECRET_KEY is not set: the Timelogbook sign-in is not kept, so the app cannot reach its MCP.');
      return;
    }
    await store.putUpstream(user.id, prov.id, sealing.seal(sealKey, who.tokens.refreshToken));
    if (who.tokens.accessToken) upstreamAccess.set(user.id, { accessToken: who.tokens.accessToken, expiresAt: now() + who.tokens.expiresIn * 1000 });
  }

  async function timelogbookAccess(user) {
    if (!sealKey) throw new HttpError(503, 'This server keeps no Timelogbook sign-ins: ORG_SECRET_KEY is not set.');
    const held = upstreamAccess.get(user.id);
    if (held && held.expiresAt - now() > 60_000) return held;
    if (upstreamBusy.has(user.id)) return upstreamBusy.get(user.id);
    const work = (async () => {
      const row = await store.upstream(user.id);
      const prov = row ? provider(row.provider_id) : null;
      if (!row || !prov || prov.type !== 'timelogbook') throw new HttpError(409, 'Sign in with Timelogbook again to sync with it.');
      let refreshed;
      try {
        refreshed = await sso.refresh(prov, sealing.open(sealKey, row.refresh_sealed));
      } catch (error) {
        if (error.ended || /Not something this server sealed|unable to authenticate/i.test(String(error.message))) {
          await store.dropUpstream(user.id);
          await store.log(user.id, 'timelogbook.ended', user.email, String(error.message).slice(0, 200));
          throw new HttpError(409, 'Your Timelogbook sign-in ended. Sign in with Timelogbook again to sync with it.');
        }
        throw new HttpError(502, 'Timelogbook did not answer. Try again in a moment.');
      }
      await store.putUpstream(user.id, row.provider_id, sealing.seal(sealKey, refreshed.refreshToken));
      const fresh = { accessToken: refreshed.accessToken, expiresAt: now() + (refreshed.expiresIn || 300) * 1000 };
      upstreamAccess.set(user.id, fresh);
      return fresh;
    })();
    upstreamBusy.set(user.id, work);
    try { return await work; } finally { upstreamBusy.delete(user.id); }
  }

  async function deviceAnswer(user, label) {
    const token = await store.issueToken(user.id, { kind: 'device', label, days: DEVICE_DAYS });
    return { ok: true, token: token.secret, user: publicUser(user), policy: policy() };
  }

  // --- the dashboard's numbers -------------------------------------------------
  async function overview(period = 7, scope = null) {
    const t = now();
    const users = (await store.users()).filter((u) => inScope(scope, u));
    const ids = new Set(users.map((u) => u.id));
    const snaps = (await store.snapshots()).filter((s) => ids.has(s.user_id));
    const since = day(t - (period - 1) * 86_400_000);
    const activity = (await store.activitySince(since)).filter((a) => ids.has(a.user_id));
    const usage = new Map((await store.usageSince(since)).map((u) => [u.user_id, u]));
    const projects = settings().projects;
    // A device is online while it reports, until it goes quiet or says it is closing.
    const live = (s) => t - s.at < ONLINE_MS && !s.payload.gone;
    // Connected now, from the devices' sockets: the reports only say what they were doing.
    const present = relay.presence();
    const people = await Promise.all(users.map(async (u) => {
      const mine = snaps.filter((s) => s.user_id === u.id);
      const latest = mine.sort((a, b) => b.at - a.at)[0] ?? null;
      const devices = (await store.tokensOf(u.id)).filter((tk) => tk.kind === 'device');
      const sessions = mine.filter(live).flatMap((s) => s.payload.sessions.map((x) => ({ ...x, device: s.label })));
      const working = sessions.filter((s) => s.busy || s.active);
      const accounts = mine.flatMap((s) => s.payload.accounts.map((a) => ({ ...a, device: s.label, reportedAt: s.at })));
      const mineActivity = activity.filter((a) => a.user_id === u.id);
      const top = (kind) => mineActivity.filter((a) => a.kind === kind).sort((a, b) => b.minutes - a.minutes).slice(0, 8)
        .map((a) => ({ key: a.key, minutes: Math.round(a.minutes) }));
      return {
        ...publicUser(u),
        online: present.has(u.id) || mine.some(live),
        // Sharing paused: connected, and nothing more about how present they are.
        presence: latest?.payload.paused ? (present.has(u.id) ? { state: 'paused', devices: present.get(u.id).devices } : null) : present.get(u.id) ?? null,
        paused: Boolean(latest?.payload.paused),
        lastSeen: latest?.at ?? null,
        devices: devices.map((d) => ({ id: d.id, label: d.label, lastSeen: d.last_seen_at })),
        sessions,
        // How many sessions are open, how many of them are doing something, and the tickets they name right now.
        sessionCount: sessions.length,
        workingSessions: working.length,
        claudeSessions: sessions.filter((s) => s.kind === 'claude').length,
        openTickets: [...new Set(sessions.flatMap((s) => s.tickets ?? []))],
        accounts,
        repos: top('repo'),
        tickets: top('ticket'),
        hiddenSessions: mine.filter(live).reduce((n, s) => n + (Number(s.payload.hiddenSessions) || 0), 0),
        usageHistory: usage.has(u.id) ? {
          daysRanOut: Number(usage.get(u.id).days_ran_out) || 0,
          lowestWeekLeft: usage.get(u.id).lowest_week,
          lowestSessionLeft: usage.get(u.id).lowest_session,
        } : null,
      };
    }));
    const totals = (kind) => {
      const by = new Map();
      for (const a of activity) if (a.kind === kind) by.set(a.key, (by.get(a.key) ?? 0) + a.minutes);
      return [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([key, minutes]) => ({ key, minutes: Math.round(minutes) }));
    };
    const byProject = new Map();
    const byTeam = new Map();
    const teamOf = new Map(users.map((u) => [u.id, u.team || '']));
    for (const a of activity) {
      if (a.kind !== 'repo') continue;
      const project = projectOf(a.key, projects) ?? 'No project';
      byProject.set(project, (byProject.get(project) ?? 0) + a.minutes);
    }
    for (const d of await store.dayTotalsSince(since)) {
      if (!ids.has(d.user_id)) continue;
      const team = teamOf.get(d.user_id) || 'No team';
      byTeam.set(team, (byTeam.get(team) ?? 0) + d.minutes);
    }
    const ranked = (map) => [...map.entries()].sort((a, b) => b[1] - a[1]).map(([key, minutes]) => ({ key, minutes: Math.round(minutes) }));
    return {
      orgName: settings().orgName, ticketUrl: settings().ticketUrl, period, since, now: t, people,
      repos: totals('repo'), tickets: totals('ticket'),
      projects: projects.length ? ranked(byProject) : [],
      teams: users.some((u) => u.team) ? ranked(byTeam) : [],
      teamNames: [...new Set(users.map((u) => u.team).filter(Boolean))].sort(),
      // Null for an administrator; the teams a lead is shown, including one nobody is in yet.
      scope: scope ? [...scope].sort() : null,
    };
  }

  /**
   * One person's own numbers: what they see about themselves, in the backoffice
   * and in the app. Never anybody else's.
   */
  async function personalStats(userId, period = 7) {
    const t = now();
    const days = [];
    for (let i = period - 1; i >= 0; i -= 1) days.push(day(t - i * 86_400_000));
    const worked = new Map((await store.daysOf(userId, days[0])).map((d) => [d.day, d.minutes]));
    const me = (await overview(period)).people.find((p) => p.id === userId);
    return {
      orgName: settings().orgName,
      ticketUrl: settings().ticketUrl,
      period,
      since: days[0],
      days: days.map((d) => ({ day: d, minutes: Math.round(worked.get(d) ?? 0) })),
      totalMinutes: Math.round(days.reduce((sum, d) => sum + (worked.get(d) ?? 0), 0)),
      repos: me?.repos ?? [],
      tickets: me?.tickets ?? [],
      sessions: me?.sessions ?? [],
      accounts: me?.accounts ?? [],
      devices: me?.devices ?? [],
      online: me?.online ?? false,
      paused: me?.paused ?? false,
      hiddenSessions: me?.hiddenSessions ?? 0,
      usageHistory: me?.usageHistory ?? null,
    };
  }

  // --- routes ------------------------------------------------------------------
  async function route(req, res) {
    const url = new URL(req.url, 'http://local');
    const p = url.pathname;
    const method = req.method;

    if (method === 'GET' && STATIC[p]) {
      const file = path.join(PUBLIC, path.basename(p));
      return send(res, 200, fs.readFileSync(file, 'utf8'), { 'content-type': STATIC[p], 'cache-control': 'no-cache' });
    }
    if (method === 'GET' && (p === '/' || p === '/login')) {
      const who = await webUser(req);
      const page = who ? 'dashboard.html' : 'login.html';
      if (p === '/login' && who) return redirect(res, '/');
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, page), 'utf8'), {
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
    }
    if (method === 'GET' && p === '/terminal') {
      if (!await webUser(req)) return redirect(res, '/login');
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'terminal.html'), 'utf8'), {
        // The terminal draws with style elements of its own; scripts stay as strict as everywhere else.
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
    }
    if (method === 'GET' && p === '/api/web/terminals') {
      const { user } = await needWeb(req);
      return send(res, 200, { ok: true, enabled: settings().webTerminal !== false, devices: relay.devicesOf(user.id) });
    }
    if (method === 'GET' && p === '/api/web/shells') {
      const { user } = await needWeb(req);
      const allowed = mayUseShells(user);
      return send(res, 200, { ok: true, allowed, shells: allowed ? shells.list(user.id) : [] });
    }
    if (method === 'POST' && p === '/api/web/shells') {
      sameSite(req);
      const { user } = await needWeb(req);
      if (!mayUseShells(user)) throw new HttpError(403, 'Shells on the server are turned off for you.');
      const body = await readJson(req);
      try {
        return send(res, 200, { ok: true, shell: shells.create(user, { cols: Number(body.cols) || 100, rows: Number(body.rows) || 30, name: body.name }) });
      } catch (error) {
        if (error.status) throw new HttpError(error.status, error.message);
        console.error(error);
        throw new HttpError(500, 'The server could not start a shell.');
      }
    }
    const shellMatch = /^\/api\/web\/shells\/([0-9a-f-]{36})$/.exec(p);
    if (method === 'DELETE' && shellMatch) {
      if (req.headers.origin && base && req.headers.origin !== new URL(base).origin) throw new HttpError(403, 'Not from this site.');
      const { user } = await needWeb(req);
      if (!shells.kill(shellMatch[1], user.id)) throw new HttpError(404, 'That shell is not running.');
      return send(res, 200, { ok: true });
    }
    if (method === 'GET' && p === '/api/health') return send(res, 200, { ok: true });
    if (method === 'GET' && p === '/api/providers') return send(res, 200, { orgName: settings().orgName, providers: publicProviders() });

    // ----- the app -----
    if (method === 'POST' && p === '/api/app/login') {
      const body = await readJson(req);
      const user = await passwordLogin(req, body);
      await store.log(user.id, 'signin.app', String(body.device ?? 'a device'), 'password');
      return send(res, 200, await deviceAnswer(user, String(body.device ?? 'a device')));
    }
    if (method === 'POST' && p === '/api/app/exchange') {
      const body = await readJson(req);
      const held = await store.takePending(String(body.code ?? ''), 'app-code');
      if (!held) throw new HttpError(400, 'That sign-in expired. Try again.');
      const challenge = crypto.createHash('sha256').update(String(body.verifier ?? '')).digest('base64url');
      if (challenge !== held.challenge) throw new HttpError(400, 'That sign-in was started somewhere else.');
      const user = await store.user(held.userId);
      if (!user || user.disabled_at) throw new HttpError(403, 'That account is disabled.');
      await store.log(user.id, 'signin.app', String(body.device ?? 'a device'), 'single sign-on');
      return send(res, 200, await deviceAnswer(user, String(body.device ?? 'a device')));
    }
    if (method === 'POST' && p === '/api/app/timelogbook/token') {
      // A short-lived token for Timelogbook's MCP, for this person: the refresh token never leaves the server.
      const { user } = await needDevice(req);
      const { accessToken, expiresAt } = await timelogbookAccess(user);
      return send(res, 200, { ok: true, accessToken, expiresAt });
    }
    if (method === 'GET' && p === '/api/app/me') {
      const { user } = await needDevice(req);
      return send(res, 200, { ok: true, user: publicUser(user), policy: policy() });
    }
    if (method === 'POST' && p === '/api/app/activity') {
      // Settled minutes from the app's meter. Stamped with this server's clock: the device's is moved by how far off it is.
      const { user, token } = await needDevice(req);
      if (!accepted(user)) return send(res, 428, { ok: false, error: 'Accept the notice first.', policy: policy() });
      const body = await readJson(req);
      const list = Array.isArray(body.minutes) ? body.minutes.slice(0, 1000) : [];
      const sentAt = Number(body.sentAt);
      const shift = Number.isFinite(sentAt) ? Math.round((now() - sentAt) / 60_000) * 60_000 : 0;
      const zone = typeof body.tz === 'string' ? body.tz.slice(0, 64) : 'UTC';
      // Nothing from the future, and nothing older than what is kept.
      const rows = list.map((raw) => cleanMinute(raw, shift, zone))
        .filter((r) => r && r.minute <= now() + 60_000 && r.minute >= now() - MINUTES_KEPT_DAYS * 86_400_000);
      const agentRows = rows.flatMap((r) => r.agents.map((a) => ({ ...a, minute: r.minute, day: r.day, session: `${token.id}:${a.session}` })));
      await store.putMinutes(user.id, token.id, rows.filter((r) => r.human || r.agents.length), agentRows);
      for (const d of new Set(rows.map((r) => r.day))) await store.recountDay(user.id, d);
      const upTo = list.reduce((max, raw) => Math.max(max, Number(raw?.m) || 0), 0);
      return send(res, 200, { ok: true, upTo, kept: rows.length });
    }
    if (method === 'GET' && p === '/api/app/activity') {
      // A person's own days, from every computer they use, each minute counted once.
      const { user } = await needDevice(req);
      const to = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('to') ?? '') ? url.searchParams.get('to') : dayIn(now(), url.searchParams.get('tz'));
      const from = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('from') ?? '') ? url.searchParams.get('from') : to;
      const totals = await store.dayTotalsOf(user.id, from, to);
      return send(res, 200, { ok: true, from, to, days: totals.map((t) => ({ day: t.day, task: t.task || null, human: Number(t.human_min), agent: Number(t.agent_min) })) });
    }
    if (method === 'GET' && p === '/api/app/team') {
      const { user } = await needDevice(req);
      if (!accepted(user)) return send(res, 428, { ok: false, error: 'Accept the notice first.', policy: policy() });
      return send(res, 200, { ok: true, you: user.id, people: await team() });
    }
    if (method === 'GET' && p === '/api/app/messages') {
      const { user } = await needDevice(req);
      const other = url.searchParams.get('with') || null;
      if (other && !(await store.user(other))) throw new HttpError(404, 'No such person.');
      const before = Number(url.searchParams.get('before')) || null;
      const names = await namesOf();
      const rows = await store.messagesWith(user.id, other, { limit: 50, before });
      return send(res, 200, { ok: true, messages: rows.map((m) => publicMessage(m, names)) });
    }
    if (method === 'POST' && p === '/api/app/messages') {
      const { user } = await needDevice(req);
      if (!accepted(user)) return send(res, 428, { ok: false, error: 'Accept the notice first.', policy: policy() });
      if (!chatLimit.allow(user.id)) throw new HttpError(429, 'That is a lot of messages. Wait a minute.');
      const body = await readJson(req);
      const text = String(body.body ?? '').trim();
      if (!text) throw new HttpError(400, 'A message needs something in it.');
      if (Buffer.byteLength(text) > CHAT_MAX) throw new HttpError(413, 'A message is 4 KB at most.');
      const to = body.to ? String(body.to) : null;
      if (to) {
        const other = await store.user(to);
        if (!other || other.disabled_at) throw new HttpError(404, 'No such person.');
      }
      const row = await store.addMessage({ from: user.id, to, body: text });
      const view = publicMessage(row, await namesOf());
      if (to) {
        relay.sendToUser(to, { t: 'chat', message: view });
        relay.sendToUser(user.id, { t: 'chat', message: view });
      } else relay.sendToAll({ t: 'chat', message: view });
      return send(res, 201, { ok: true, message: view });
    }
    if (method === 'POST' && p === '/api/app/agent-messages') {
      // One person's agent, to a session of another, through here. It waits in that session until its person says yes.
      const { user, token } = await needDevice(req);
      if (!accepted(user)) return send(res, 428, { ok: false, error: 'Accept the notice first.', policy: policy() });
      const body = await readJson(req);
      const text = String(body.body ?? '').trim();
      if (!text) throw new HttpError(400, 'A message needs something in it.');
      if (Buffer.byteLength(text) > AGENT_MESSAGE_MAX) throw new HttpError(413, 'A message to another agent is 8 KB at most: a notice or a request, not a dump.');
      const toDevice = String(body.to?.device ?? '');
      const toSession = String(body.to?.session ?? '');
      // Only a session its person's computer is showing right now: never one in a never-shared folder.
      const target = (await team()).flatMap((p) => p.sessions.map((s) => ({ ...s, user: p.id }))).find((s) => s.device === toDevice && s.id === toSession);
      if (!target) throw new HttpError(404, 'That session is not open, or is not shared.');
      if (target.user === user.id && toDevice === token.id) throw new HttpError(400, 'That session is on this computer: use the sessions\' own messages.');
      if (await store.agentMessagesSentSince(user.id, target.user, now() - 3600_000) >= AGENT_MESSAGES_PER_HOUR) {
        throw new HttpError(429, `${AGENT_MESSAGES_PER_HOUR} messages an hour to the same person at most, so two agents cannot get into a loop.`);
      }
      const row = await store.addAgentMessage({
        from_user: user.id, from_session: String(body.from?.session ?? '').slice(0, 80), from_title: String(body.from?.title ?? '').slice(0, 120),
        to_user: target.user, to_device: toDevice, to_session: toSession, to_title: String(target.title ?? '').slice(0, 120), body: text,
      });
      await store.log(user.id, 'agent_message.sent', target.title || toSession, `to ${(await store.user(target.user))?.email ?? target.user}`);
      const view = publicAgentMessage(row, await namesOf());
      relay.sendToDevice(toDevice, { t: 'agent-message', message: view });
      return send(res, 201, { ok: true, message: view });
    }
    if (method === 'GET' && p === '/api/app/agent-messages') {
      const { user } = await needDevice(req);
      const names = await namesOf();
      const rows = url.searchParams.get('status') === 'pending' ? await store.agentMessagesTo(user.id, 'pending') : await store.agentMessagesOf(user.id);
      return send(res, 200, { ok: true, messages: rows.map((m) => publicAgentMessage(m, names)) });
    }
    const agentMessageMatch = /^\/api\/app\/agent-messages\/([0-9a-f-]{36})$/.exec(p);
    if (method === 'POST' && agentMessageMatch) {
      // Only the person it was sent to decides; once.
      const { user } = await needDevice(req);
      const m = await store.agentMessage(agentMessageMatch[1]);
      if (!m || m.to_user !== user.id) throw new HttpError(404, 'No such message for you.');
      const body = await readJson(req);
      const status = body.decision === 'approve' ? 'approved' : body.decision === 'reject' ? 'rejected' : null;
      if (!status) throw new HttpError(400, 'Approve or reject.');
      if (m.status !== 'pending') throw new HttpError(409, `That message was already ${m.status}.`);
      const how = body.trusted === true ? 'trusted sender' : 'by hand';
      const decided = await store.decideAgentMessage(m.id, status, how);
      await store.log(user.id, `agent_message.${status}`, m.to_title || m.to_session, how);
      const view = publicAgentMessage(decided, await namesOf());
      relay.sendToUser(m.from_user, { t: 'agent-message-status', message: view });
      return send(res, 200, { ok: true, message: view });
    }
    if (method === 'POST' && p === '/api/app/syncs') {
      // What the person's app loaded into Timelogbook's draft, as Timelogbook answered it.
      const { user } = await needDevice(req);
      const body = await readJson(req);
      const week = /^\d{4}-\d{2}-\d{2}$/.test(String(body.week ?? '')) ? body.week : null;
      if (!week) throw new HttpError(400, 'Which week (its Monday)?');
      const result = (Array.isArray(body.result) ? body.result : []).slice(0, 50).map((r) => ({
        projectId: String(r.projectId ?? '').slice(0, 64), timesheetId: String(r.timesheetId ?? '').slice(0, 64), name: String(r.name ?? '').slice(0, 120),
        status: ['loaded', 'warnings', 'refused'].includes(r.status) ? r.status : 'refused', minutes: Number(r.minutes) || 0,
        error: String(r.error ?? '').slice(0, 300), warnings: (Array.isArray(r.warnings) ? r.warnings : []).map((w) => String(w).slice(0, 200)).slice(0, 20),
      }));
      const status = result.every((r) => r.status === 'loaded') ? 'loaded' : result.some((r) => r.status !== 'refused') ? 'partly' : 'refused';
      await store.addSync({ userId: user.id, week, minutes: result.reduce((n, r) => n + r.minutes, 0), status, result });
      await store.log(user.id, 'hours.loaded', week, `${status}, ${result.length} timesheet${result.length === 1 ? '' : 's'}`);
      return send(res, 201, { ok: true, status });
    }
    if (method === 'GET' && p === '/api/app/syncs') {
      const { user } = await needDevice(req);
      const rows = await store.syncsOf(user.id);
      return send(res, 200, { ok: true, syncs: rows.map((r) => ({ week: r.week, at: Number(r.at), minutes: Number(r.minutes), status: r.status, result: JSON.parse(r.result) })) });
    }
    if (method === 'POST' && p === '/api/app/notice') {
      // The person read what is collected and said yes, from this device: kept in the log, with the version.
      const { user, token } = await needDevice(req);
      const body = await readJson(req);
      const current = Number(settings().noticeVersion) || 1;
      if (Number(body.version) !== current) return send(res, 409, { ok: false, error: 'The notice changed. Read it again.', policy: policy() });
      await store.setNotice(user.id, current);
      await store.log(user.id, 'notice.accepted', token.label || 'a device', `version ${current}`);
      return send(res, 200, { ok: true, policy: policy() });
    }
    if (method === 'POST' && p === '/api/app/report') {
      const { user, token } = await needDevice(req);
      // Nothing about their work is taken in before they accepted what is collected.
      if (!accepted(user)) return send(res, 428, { ok: false, error: 'Accept the notice first.', policy: policy() });
      const { report, error } = readReport(await readJson(req));
      if (error) throw new HttpError(400, error);
      const previous = (await store.snapshots()).find((s) => s.token_id === token.id);
      const counted = minutesFrom(report, { previousAt: previous?.at ?? null, now: now(), everyMinutes: settings().reportEveryMinutes });
      if (!report.paused && counted.minutes > 0) {
        if (counted.repos.length || counted.tickets.length || report.sessions.some((s) => s.active)) {
          await store.addDayMinutes(user.id, day(now()), counted.minutes);
        }
        for (const repo of counted.repos) await store.addMinutes(user.id, day(now()), 'repo', repo, counted.minutes);
        for (const ticket of counted.tickets) await store.addMinutes(user.id, day(now()), 'ticket', ticket, counted.minutes);
      }
      // What the company does not collect is not kept, whatever an older app sends.
      if (!settings().sharePaths) for (const s of report.sessions) s.path = '';
      if (settings().shareTitles === false) for (const s of report.sessions) s.title = '';
      if (settings().sharePlans === false) for (const a of report.accounts) a.plan = '';
      if (!report.paused) {
        for (const a of report.accounts) {
          await store.noteUsage(user.id, day(now()), a.name || 'Claude', a.sessionUsed == null ? null : 100 - a.sessionUsed, a.weekUsed == null ? null : 100 - a.weekUsed);
        }
      }
      await store.saveSnapshot(token.id, user.id, report);
      return send(res, 200, { ok: true, policy: policy() });
    }
    if (method === 'GET' && p === '/api/app/stats') {
      const { user } = await needDevice(req);
      return send(res, 200, { ok: true, ...await personalStats(user.id, periodOf(url)) });
    }
    if (method === 'POST' && p === '/api/app/bye') {
      // The app is quitting or the machine is going to sleep: show the person as away straight away.
      const { token } = await needDevice(req);
      await store.markGone(token.id);
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/api/app/logout') {
      const { token } = await needDevice(req);
      await store.revokeToken(token.id);
      live.drop(token.id);
      return send(res, 200, { ok: true });
    }

    // ----- single sign-on, for the browser and for the app -----
    const startMatch = /^\/auth\/([a-z0-9-]{1,40})\/start$/.exec(p);
    if (method === 'GET' && startMatch) {
      const prov = provider(startMatch[1]);
      if (!prov) throw new HttpError(404, 'No such sign-in provider.');
      const forApp = url.searchParams.get('for') === 'app';
      const keep = { providerId: prov.id, forApp };
      if (forApp) {
        const appRedirect = String(url.searchParams.get('redirect') ?? '');
        // Only back to the app on this machine: a loopback address, as RFC 8252 says.
        if (!/^http:\/\/127\.0\.0\.1:\d{2,5}\/callback$/.test(appRedirect)) throw new HttpError(400, 'Not a sign-in the app started.');
        keep.appRedirect = appRedirect;
        keep.appState = String(url.searchParams.get('state') ?? '').slice(0, 200);
        keep.challenge = String(url.searchParams.get('challenge') ?? '').slice(0, 100);
        if (!keep.appState || keep.challenge.length < 43) throw new HttpError(400, 'Not a sign-in the app started.');
      }
      const started = await sso.start(prov, `${base}/auth/callback`).catch((error) => { throw new HttpError(400, String(error?.message ?? error).slice(0, 300)); });
      // The sign-in belongs to the browser that started it: a callback link sent to somebody else signs nobody in.
      const browserKey = crypto.randomBytes(24).toString('base64url');
      await store.putPending(started.state, 'sso', { ...keep, ...started.keep, browser: sha256(browserKey) }, 10 * 60_000);
      return redirect(res, started.url, { 'set-cookie': ssoCookie(req, browserKey, 600) });
    }
    if (method === 'GET' && p === '/auth/callback') {
      const held = await store.takePending(String(url.searchParams.get('state') ?? ''), 'sso');
      if (!held) throw new HttpError(400, 'That sign-in expired or was already used. Start again.');
      const given = Buffer.from(sha256(cookie(req, 'org_sso') ?? ''));
      if (!held.browser || given.length !== Buffer.from(held.browser).length || !crypto.timingSafeEqual(given, Buffer.from(held.browser))) {
        throw new HttpError(400, 'That sign-in was started in another browser. Start again here.');
      }
      const prov = provider(held.providerId);
      if (!prov) throw new HttpError(404, 'That sign-in provider is no longer set up.');
      if (url.searchParams.get('error')) throw new HttpError(401, String(url.searchParams.get('error_description') || url.searchParams.get('error')).slice(0, 300));
      // Whatever the provider or its token got wrong is said to the person, not hidden as a server error.
      const who = await sso.finish(prov, String(url.searchParams.get('code') ?? ''), held).catch((error) => {
        throw new HttpError(401, String(error?.message ?? error).slice(0, 300));
      });
      const user = await userForSso(prov, who);
      await keepUpstream(user, prov, who);
      if (held.forApp) {
        const code = crypto.randomBytes(24).toString('base64url');
        await store.putPending(code, 'app-code', { userId: user.id, challenge: held.challenge }, 2 * 60_000);
        const back = new URL(held.appRedirect);
        back.searchParams.set('code', code);
        back.searchParams.set('state', held.appState);
        return redirect(res, back.toString(), { 'set-cookie': ssoCookie(req, '', 0) });
      }
      const token = await store.issueToken(user.id, { kind: 'web', label: 'browser', days: WEB_DAYS });
      await store.log(user.id, 'signin.web', '', `single sign-on (${prov.label || prov.type})`);
      return redirect(res, '/', { 'set-cookie': [sessionCookie(req, token.secret, WEB_DAYS * 86_400), ssoCookie(req, '', 0)] });
    }

    // ----- the backoffice -----
    if (method === 'POST' && p === '/api/web/login') {
      sameSite(req);
      const user = await passwordLogin(req, await readJson(req));
      const token = await store.issueToken(user.id, { kind: 'web', label: 'browser', days: WEB_DAYS });
      await store.log(user.id, 'signin.web', '', 'password');
      return send(res, 200, { ok: true, user: publicUser(user) }, { 'set-cookie': sessionCookie(req, token.secret, WEB_DAYS * 86_400) });
    }
    if (method === 'POST' && p === '/api/web/logout') {
      sameSite(req);
      const who = await webUser(req);
      if (who) {
        await store.revokeToken(who.token.id);
        live.drop(who.token.id);
      }
      return send(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, '', 0) });
    }
    if (method === 'GET' && p === '/api/web/me') {
      const { user } = await needWeb(req);
      return send(res, 200, { ok: true, user: publicUser(user) });
    }
    if (method === 'GET' && p === '/api/web/stats') {
      const { user } = await needWeb(req);
      return send(res, 200, { ok: true, ...await personalStats(user.id, periodOf(url)) });
    }
    if (method === 'GET' && p === '/api/web/overview') {
      // Everybody's work is the administrators' view, and a lead's team is the lead's. A developer has their own: /api/web/stats.
      const { scope } = await needViewer(req);
      return send(res, 200, await overview(periodOf(url), scope));
    }

    // ----- your own account, whoever you are -----
    if (method === 'GET' && p === '/api/web/account') {
      const { user, token } = await needWeb(req);
      const devices = (await store.tokensOf(user.id)).filter((t) => t.kind === 'device')
        .map((t) => ({ id: t.id, label: t.label, lastSeen: t.last_seen_at, createdAt: t.created_at }));
      return send(res, 200, { ok: true, user: publicUser(user), devices, ssoOnly: !user.pass_hash, thisSession: token.id });
    }
    if (method === 'POST' && p === '/api/web/password') {
      sameSite(req);
      const { user, token } = await needWeb(req);
      const body = await readJson(req);
      if (!logins.allow(`${clientIp(req)}|password|${user.id}`)) throw new HttpError(429, 'Too many tries. Wait a few minutes.');
      if (user.pass_hash && !(await checkPassword(String(body.current ?? ''), user.pass_hash))) throw new HttpError(400, 'Your current password is not right.');
      const problem = passwordProblem(body.next);
      if (problem) throw new HttpError(400, problem);
      await store.setPassword(user.id, await hashPassword(String(body.next)));
      // Every other browser that was signed in as you is signed out; devices stay.
      for (const id of await store.revokeTokensOf(user.id, { except: token.id, kind: 'web' })) live.drop(id, 'Your password changed. Sign in again.');
      await store.log(user.id, 'password.changed', user.email);
      return send(res, 200, { ok: true });
    }
    const ownDevice = /^\/api\/web\/devices\/([0-9a-f-]{36})$/.exec(p);
    if (method === 'DELETE' && ownDevice) {
      if (req.headers.origin && base && req.headers.origin !== new URL(base).origin) throw new HttpError(403, 'Not from this site.');
      const { user } = await needWeb(req);
      const mine = (await store.tokensOf(user.id)).find((t) => t.id === ownDevice[1] && t.kind === 'device');
      if (!mine) throw new HttpError(404, 'No such device of yours.');
      await store.revokeToken(mine.id);
      live.drop(mine.id);
      await store.log(user.id, 'device.signed_out', mine.label, 'by its owner');
      return send(res, 200, { ok: true });
    }

    // ----- administrators: one person, the log, an export -----
    const personMatch = /^\/api\/admin\/people\/([0-9a-f-]{36})\/stats$/.exec(p);
    if (method === 'GET' && personMatch) {
      const { scope } = await needViewer(req);
      // Somebody outside a lead's teams is, to that lead, nobody.
      if (!await store.user(personMatch[1]) || !inScope(scope, await store.user(personMatch[1]))) throw new HttpError(404, 'No such account.');
      return send(res, 200, { ok: true, ...await personalStats(personMatch[1], periodOf(url)) });
    }
    if (method === 'GET' && p === '/api/admin/audit') {
      await needWeb(req, 'admin');
      return send(res, 200, { ok: true, entries: await store.auditLog(Number(url.searchParams.get('limit')) || 200) });
    }
    if (method === 'GET' && p === '/api/admin/export.csv') {
      const { user, scope } = await needViewer(req);
      const period = periodOf(url);
      const since = day(now() - (period - 1) * 86_400_000);
      const teams = new Map((await store.users()).filter((u) => inScope(scope, u)).map((u) => [u.email, u.team ?? '']));
      const projects = settings().projects;
      const lines = [['date', 'name', 'email', 'team', 'what', 'key', 'project', 'minutes'].join(',')];
      for (const r of (await store.dayRows(since)).filter((row) => teams.has(row.email))) lines.push([r.day, r.name, r.email, teams.get(r.email), 'worked', '', '', Math.round(r.minutes)].map(csvCell).join(','));
      for (const r of (await store.activityRows(since)).filter((row) => teams.has(row.email))) {
        lines.push([r.day, r.name, r.email, teams.get(r.email), r.kind, r.key, r.kind === 'repo' ? projectOf(r.key, projects) ?? '' : '', Math.round(r.minutes)].map(csvCell).join(','));
      }
      await store.log(user.id, 'export', `${period} days`, scope ? `teams ${[...scope].sort().join(', ')}` : '');
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="smart-terminal-${since}-${day(now())}.csv"`,
        'cache-control': 'no-store',
      });
      return res.end(lines.join('\n') + '\n');
    }
    if (method === 'GET' && p === '/api/admin/users') {
      await needWeb(req, 'admin');
      return send(res, 200, { users: await Promise.all((await store.users()).map(async (u) => {
        const tokens = await store.tokensOf(u.id);
        const devices = tokens.filter((t) => t.kind === 'device');
        const lastSeen = Math.max(0, ...tokens.map((t) => t.last_seen_at ?? 0)) || null;
        return { ...publicUser(u), devices: devices.length, lastSeen, createdAt: u.created_at };
      })) });
    }
    if (method === 'POST' && p === '/api/admin/users') {
      sameSite(req);
      await needWeb(req, 'admin');
      const body = await readJson(req);
      const email = String(body.email ?? '').trim().toLowerCase();
      if (!emailOk(email)) throw new HttpError(400, 'That is not an e-mail address.');
      if (await store.userByEmail(email)) throw new HttpError(409, 'There is already an account with that e-mail.');
      const role = body.role === 'admin' ? 'admin' : 'member';
      let password = null;
      if (body.password !== 'sso-only') {
        password = body.password ? String(body.password) : makePassword();
        const problem = passwordProblem(password);
        if (problem) throw new HttpError(400, problem);
      }
      const user = await store.createUser({ email, name: body.name ?? '', role, passHash: password ? await hashPassword(password) : null });
      if (body.team) await store.updateUser(user.id, { team: String(body.team) });
      const leads = body.leads === undefined ? [] : await ledTeams(body.leads);
      if (leads.length) await store.updateUser(user.id, { leads });
      await store.log((await webUser(req)).user.id, 'account.created', email, `${role}${leads.length ? `, team lead of ${leads.join(', ')}` : ''}${password ? '' : ', single sign-on only'}`);
      // The generated password is shown once, to the administrator who made it.
      return send(res, 201, { ok: true, user: publicUser(await store.user(user.id)), password: body.password ? null : password });
    }
    const userMatch = /^\/api\/admin\/users\/([0-9a-f-]{36})$/.exec(p);
    if (method === 'PATCH' && userMatch) {
      sameSite(req);
      const { user: me } = await needWeb(req, 'admin');
      const target = await store.user(userMatch[1]);
      if (!target) throw new HttpError(404, 'No such account.');
      const body = await readJson(req);
      if (target.id === me.id && (body.disabled === true || body.role === 'member')) {
        throw new HttpError(400, 'You cannot disable yourself or take away your own administrator role.');
      }
      const leads = body.leads === undefined ? undefined : await ledTeams(body.leads);
      await store.updateUser(target.id, {
        name: body.name === undefined ? undefined : String(body.name),
        role: body.role === undefined ? undefined : body.role === 'admin' ? 'admin' : 'member',
        team: body.team === undefined ? undefined : String(body.team),
        leads,
      });
      if (leads !== undefined && JSON.stringify(leads) !== JSON.stringify(leadsOf(target))) {
        await store.log(me.id, 'account.leads', target.email, leads.join(', ') || 'no team');
      }
      if (body.team !== undefined && String(body.team).trim() !== (target.team ?? '')) await store.log(me.id, 'account.team', target.email, String(body.team).trim() || 'no team');
      if (body.disabled !== undefined) {
        await store.setDisabled(target.id, body.disabled === true);
        if (body.disabled === true) {
          live.dropUser(target.id, 'The account was disabled.');
          await store.dropUpstream(target.id);
          upstreamAccess.delete(target.id);
          shells.endWhere((id) => id === target.id, 'The account was disabled.');
        }
        await store.log(me.id, body.disabled === true ? 'account.disabled' : 'account.enabled', target.email);
      }
      if (body.role !== undefined && body.role !== target.role) await store.log(me.id, 'account.role', target.email, body.role === 'admin' ? 'administrator' : 'developer');
      let password = null;
      if (body.resetPassword === true) {
        password = makePassword();
        await store.setPassword(target.id, await hashPassword(password));
        // A reset is for a password that may be known to someone else: every sign-in made with it ends.
        for (const id of await store.revokeTokensOf(target.id)) live.drop(id, 'Your password was reset. Sign in again.');
        await store.log(me.id, 'account.password_reset', target.email);
      }
      return send(res, 200, { ok: true, user: publicUser(await store.user(target.id)), password });
    }
    const deviceMatch = /^\/api\/admin\/devices\/([0-9a-f-]{36})$/.exec(p);
    if (method === 'DELETE' && deviceMatch) {
      if (req.headers.origin && base && req.headers.origin !== new URL(base).origin) throw new HttpError(403, 'Not from this site.');
      const { user: admin } = await needWeb(req, 'admin');
      const device = await store.get('SELECT t.label, u.email FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.id = ?', deviceMatch[1]);
      await store.revokeToken(deviceMatch[1]);
      live.drop(deviceMatch[1]);
      await store.log(admin.id, 'device.signed_out', device ? `${device.label} (${device.email})` : deviceMatch[1]);
      return send(res, 200, { ok: true });
    }
    if (method === 'GET' && p === '/api/admin/settings') {
      await needWeb(req, 'admin');
      const s = settings();
      // Secrets are never sent back; the page only learns that one is set.
      return send(res, 200, { ...s, providers: s.providers.map(({ clientSecret, ...rest }) => ({ ...rest, hasSecret: Boolean(clientSecret) })), callbackUrl: `${base}/auth/callback`, shellsAvailable: shells.available(), shellsWhy: shells.why() });
    }
    if (method === 'PUT' && p === '/api/admin/settings') {
      sameSite(req);
      await needWeb(req, 'admin');
      const body = await readJson(req);
      const current = settings();
      const next = { ...current };
      if (typeof body.orgName === 'string') next.orgName = body.orgName.trim().slice(0, 80) || DEFAULTS.orgName;
      if (body.reportEveryMinutes !== undefined) next.reportEveryMinutes = Math.max(1, Math.min(60, Math.round(Number(body.reportEveryMinutes) || 2)));
      if (typeof body.ticketPattern === 'string') {
        try { new RegExp(body.ticketPattern, 'g'); } catch { throw new HttpError(400, 'The ticket pattern is not a valid regular expression.'); }
        // Every app matches it in its main process: a shape that can run away would hang them all.
        if (!safeTicketPattern(body.ticketPattern)) throw new HttpError(400, 'The ticket pattern may not repeat a group, refer back or look around. Something like [A-Z]{2,10}-\\d+ works.');
        next.ticketPattern = body.ticketPattern.slice(0, 200);
      }
      if (body.sharePaths !== undefined) next.sharePaths = body.sharePaths === true;
      if (body.shareTitles !== undefined) next.shareTitles = body.shareTitles === true;
      if (body.sharePlans !== undefined) next.sharePlans = body.sharePlans === true;
      // Collecting more than before is a new notice: everyone is asked again before anything more is taken in.
      const on = (k, s) => (k === 'sharePaths' ? s[k] === true : s[k] !== false);
      const collectsMore = ['sharePaths', 'shareTitles', 'sharePlans', 'webTerminal'].some((k) => !on(k, current) && on(k, next));
      if (collectsMore) next.noticeVersion = (Number(current.noticeVersion) || 1) + 1;
      if (body.webTerminal !== undefined) next.webTerminal = body.webTerminal === true;
      if (body.serverShells !== undefined) {
        if (!['off', 'admins', 'everyone'].includes(body.serverShells)) throw new HttpError(400, 'Shells on the server are off, for administrators, or for everyone.');
        next.serverShells = body.serverShells;
      }
      if (Array.isArray(body.projects)) {
        next.projects = body.projects.slice(0, 50).map((p) => ({
          name: String(p.name ?? '').trim().slice(0, 60),
          patterns: (Array.isArray(p.patterns) ? p.patterns : String(p.patterns ?? '').split(','))
            .map((x) => String(x).trim()).filter(Boolean).slice(0, 20).map((x) => x.slice(0, 120)),
        })).filter((p) => p.name && p.patterns.length);
      }
      if (body.retentionDays !== undefined) {
        const keep = Math.round(Number(body.retentionDays) || 0);
        if (keep !== 0 && (keep < 30 || keep > 3650)) throw new HttpError(400, 'Keep at least 30 days, or 0 to keep everything.');
        next.retentionDays = keep;
      }
      if (typeof body.timelogbookApi === 'string') {
        const t = body.timelogbookApi.trim().replace(/\/+$/, '');
        if (t && !/^https:\/\/[^/\s]+/.test(t)) throw new HttpError(400, 'Timelogbook\'s API address is an https address.');
        next.timelogbookApi = t.slice(0, 300);
      }
      if (typeof body.ticketUrl === 'string') {
        const t = body.ticketUrl.trim();
        if (t && (!/^https:\/\//.test(t) || !t.includes('{ticket}'))) throw new HttpError(400, 'A ticket link is an https address with {ticket} where the ticket goes.');
        next.ticketUrl = t.slice(0, 300);
      }
      if (Array.isArray(body.providers)) {
        next.providers = body.providers.slice(0, 6).map((raw, i) => {
          const type = ['microsoft', 'google', 'oidc', 'timelogbook'].includes(raw.type) ? raw.type : 'oidc';
          const id = String(raw.id || type).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40) || `sso${i}`;
          const kept = current.providers.find((p) => p.id === id);
          const issuer = String(raw.issuer ?? '').trim();
          if ((type === 'oidc' || type === 'timelogbook') && !/^https:\/\//.test(issuer)) throw new HttpError(400, 'This provider needs an https issuer URL.');
          if (type === 'timelogbook' && !/^smart-terminal-[0-9a-f]{24}$/.test(String(raw.clientId ?? '').trim())) {
            throw new HttpError(400, 'A Timelogbook client id looks like smart-terminal-<your company id>. Timelogbook gives it when the server is registered.');
          }
          const tenant = String(raw.tenant ?? '').trim();
          if (type === 'microsoft' && !oidc.TENANT_ID.test(tenant)) throw new HttpError(400, 'Microsoft sign-in needs your tenant id (a GUID), so only your company\'s accounts get in.');
          return {
            id,
            type,
            label: String(raw.label ?? '').slice(0, 40),
            clientId: String(raw.clientId ?? '').trim().slice(0, 200),
            // Blank keeps the one already stored.
            clientSecret: raw.clientSecret ? String(raw.clientSecret).slice(0, 500) : kept?.clientSecret ?? '',
            tenant: tenant.slice(0, 100),
            issuer,
            adminRoles: (Array.isArray(raw.adminRoles) ? raw.adminRoles : String(raw.adminRoles ?? '').split(','))
              .map((r) => String(r).trim()).filter((r) => /^[A-Za-z0-9_.-]{1,60}$/.test(r)).slice(0, 10),
            allowDomains: (Array.isArray(raw.allowDomains) ? raw.allowDomains : String(raw.allowDomains ?? '').split(','))
              .map((d) => String(d).trim().toLowerCase()).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)).slice(0, 20),
            enabled: raw.enabled !== false,
          };
        });
      }
      await store.setSetting('org', next);
      if (next.retentionDays !== current.retentionDays) await applyRetention();
      if ((current.webTerminal !== false) !== (next.webTerminal !== false)) relay.policyChanged();
      if (next.serverShells !== current.serverShells) {
        // Narrowed: whoever may no longer use them loses the ones running.
        const everyone = new Map((await store.users()).map((u) => [u.id, u]));
        shells.endWhere((id) => { const u = everyone.get(id); return !u || !mayUseShells(u); }, 'An administrator turned off shells on the server.');
      }
      const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(current[k]) && k !== 'providers');
      if (JSON.stringify(next.providers.map(({ clientSecret, ...r }) => r)) !== JSON.stringify(current.providers.map(({ clientSecret, ...r }) => r))) changed.push('sign-in providers');
      await store.log((await webUser(req)).user.id, 'settings.changed', '', changed.join(', ') || 'nothing');
      return send(res, 200, { ok: true });
    }

    throw new HttpError(404, 'Not found.');
  }

  const server = http.createServer((req, res) => {
    ready.then(() => route(req, res)).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      const wantsJson = String(req.url).startsWith('/api/');
      const message = status === 500 ? 'Something went wrong on the server.' : error.message;
      if (wantsJson) return send(res, status, { ok: false, error: message });
      return send(res, status, `<!doctype html><meta charset="utf-8"><title>Smart Terminal</title><link rel="stylesheet" href="/assets/app.css"><main class="narrow"><h1>Could not sign in</h1><p>${message.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p><p><a href="/">Back</a></p></main>`);
    });
  });

  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://local').pathname === '/api/web/shell') {
      socket.on('error', () => {});
      return shellSocket(req, socket, new URL(req.url, 'http://local')).catch((error) => { console.error(error); socket.destroy(); });
    }
    return relay.upgrade(req, socket);
  });
  server.on('close', () => { shells.closeAll(); live.stop(); clearInterval(relaySweep); });

  return { server, store, ready, overview, relay, shells, live };
}

module.exports = { createServer, DEFAULTS };
