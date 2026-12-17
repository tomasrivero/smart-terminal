'use strict';

/**
 * Everything the server keeps, in PostgreSQL. The same methods as the SQLite
 * store in db.js, each returning a promise.
 *
 * Secrets are never stored as themselves: passwords as scrypt hashes, tokens
 * and codes as SHA-256 of the random value handed out.
 *
 * The schema is the numbered files in ../migrations, applied in order once
 * each, under an advisory lock so two servers starting together do not both
 * apply them. Settings are few and read on every request, so they are kept in
 * memory too, loaded once at start and written through.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool, types } = require('pg');
const { sha256 } = require('./db');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
/** Any number, the same for every server: the lock taken while migrating. */
const MIGRATION_LOCK = 7_210_431;

// BIGINT, NUMERIC: numbers here are milliseconds and minutes, all well inside a double.
const TYPES = {
  getTypeParser(oid, format) {
    if (oid === 20 || oid === 1700) return (value) => (value === null ? null : Number(value));
    return types.getTypeParser(oid, format);
  },
};

/** `?` placeholders, as the SQLite store takes them, to PostgreSQL's `$1`. Not inside quotes. */
function numbered(sql) {
  let n = 0;
  let quoted = false;
  let out = '';
  for (const ch of sql) {
    if (ch === "'") quoted = !quoted;
    out += ch === '?' && !quoted ? `$${++n}` : ch;
  }
  return out;
}

const validSchema = (name) => /^[a-z_][a-z0-9_]{0,62}$/.test(name);

class PgStore {
  /**
   * @param {object} options
   * @param {string} options.url     a postgres:// connection string
   * @param {string} [options.schema] the schema to keep the tables in (public); tests use one each
   * @param {Pool}   [options.pool]  an existing pool, instead of url
   */
  constructor({ url, schema = 'public', pool = null, now = Date.now, max = 10 } = {}) {
    if (!validSchema(schema)) throw new Error(`Not a schema name: ${schema}`);
    this.schema = schema;
    this.now = now;
    this.pool = pool ?? new Pool({
      connectionString: url,
      max,
      types: TYPES,
      options: `-c search_path=${schema}`,
    });
    this.settingsCache = new Map();
    this.ready = null;
  }

  /** Migrations, then the settings. Called once; every other method can be called after it resolves. */
  init() {
    this.ready ??= this.migrate().then(() => this.loadSettings());
    return this.ready;
  }

  async migrate() {
    const client = await this.pool.connect();
    try {
      if (this.schema !== 'public') await client.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
      try {
        await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
        const done = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
        const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
        for (const file of files) {
          if (done.has(file)) continue;
          await client.query('BEGIN');
          try {
            await client.query(fs.readFileSync(path.join(MIGRATIONS, file), 'utf8'));
            await client.query('INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)', [file, this.now()]);
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK');
            throw new Error(`Migration ${file} failed: ${error.message}`);
          }
        }
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]);
      }
    } finally {
      client.release();
    }
  }

  async loadSettings() {
    for (const row of await this.all('SELECT key, value FROM settings')) this.settingsCache.set(row.key, JSON.parse(row.value));
  }

  /** Drops a schema made for this store alone (tests), then closes the pool. */
  async close({ dropSchema = false } = {}) {
    if (dropSchema && this.schema !== 'public') await this.pool.query(`DROP SCHEMA IF EXISTS ${this.schema} CASCADE`);
    await this.pool.end();
  }

  async get(sql, ...args) { return (await this.pool.query(numbered(sql), args)).rows[0]; }
  async all(sql, ...args) { return (await this.pool.query(numbered(sql), args)).rows; }
  async run(sql, ...args) { return { changes: (await this.pool.query(numbered(sql), args)).rowCount }; }

  // --- settings: read from memory, written through ---------------------------
  setting(key, fallback = null) {
    return this.settingsCache.has(key) ? structuredClone(this.settingsCache.get(key)) : fallback;
  }
  async setSetting(key, value) {
    await this.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
    this.settingsCache.set(key, structuredClone(value));
  }

  // --- users -------------------------------------------------------------------
  userByEmail(email) { return this.get('SELECT * FROM users WHERE email = ?', String(email).trim().toLowerCase()); }
  user(id) { return this.get('SELECT * FROM users WHERE id = ?', id); }
  users() { return this.all('SELECT * FROM users ORDER BY role, name, email'); }
  async createUser({ email, name = '', role, passHash = null }) {
    const id = crypto.randomUUID();
    await this.run('INSERT INTO users (id, email, name, role, pass_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id, String(email).trim().toLowerCase(), String(name).trim(), role, passHash, this.now());
    return this.user(id);
  }
  async setPassword(userId, passHash) { await this.run('UPDATE users SET pass_hash = ? WHERE id = ?', passHash, userId); }
  async setNotice(userId, version) { await this.run('UPDATE users SET notice_version = ? WHERE id = ?', version, userId); }
  async updateUser(userId, { name, role, team, leads }) {
    if (leads !== undefined) await this.run('UPDATE users SET leads = ? WHERE id = ?', JSON.stringify(leads), userId);
    if (team !== undefined) await this.run('UPDATE users SET team = ? WHERE id = ?', String(team).trim().slice(0, 60), userId);
    if (name !== undefined) await this.run('UPDATE users SET name = ? WHERE id = ?', String(name).trim(), userId);
    if (role !== undefined) await this.run('UPDATE users SET role = ? WHERE id = ?', role, userId);
  }
  tokensOf(userId) {
    return this.all('SELECT id, kind, label, created_at, last_seen_at FROM tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC', userId, this.now());
  }
  async setDisabled(userId, disabled) {
    await this.run('UPDATE users SET disabled_at = ? WHERE id = ?', disabled ? this.now() : null, userId);
    if (disabled) await this.run('UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', this.now(), userId);
  }

  // --- short-lived things: an SSO sign-in in flight, a code waiting for the app --
  async putPending(state, kind, data, ttlMs) {
    await this.run('DELETE FROM pending WHERE expires_at < ?', this.now());
    await this.run('INSERT INTO pending (state, kind, data, expires_at) VALUES (?, ?, ?, ?)', sha256(state), kind, JSON.stringify(data), this.now() + ttlMs);
  }
  /** Taken once: the row is deleted as it is read, so a second read of the same state finds nothing. */
  async takePending(state, kind) {
    const row = await this.get('DELETE FROM pending WHERE state = ? AND kind = ? RETURNING *', sha256(state), kind);
    if (!row) return null;
    return row.expires_at < this.now() ? null : JSON.parse(row.data);
  }

  // --- tokens ----------------------------------------------------------------
  async issueToken(userId, { kind, label = '', days }) {
    const secret = crypto.randomBytes(32).toString('base64url');
    const id = crypto.randomUUID();
    await this.run('INSERT INTO tokens (id, user_id, hash, kind, label, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, userId, sha256(secret), kind, String(label).slice(0, 120), this.now(), this.now(), this.now() + days * 86_400_000);
    return { id, secret: `${id}.${secret}` };
  }
  /** The token's row and its user, if the token is live. */
  async resolveToken(value, kind) {
    const [id, secret] = String(value ?? '').split('.');
    if (!id || !secret) return null;
    const row = await this.get('SELECT * FROM tokens WHERE id = ?', id);
    if (!row || row.kind !== kind || row.revoked_at || row.expires_at < this.now()) return null;
    const given = Buffer.from(sha256(secret));
    const kept = Buffer.from(row.hash);
    if (given.length !== kept.length || !crypto.timingSafeEqual(given, kept)) return null;
    const user = await this.user(row.user_id);
    if (!user || user.disabled_at) return null;
    await this.run('UPDATE tokens SET last_seen_at = ? WHERE id = ?', this.now(), id);
    return { token: row, user };
  }
  async revokeToken(id) { await this.run('UPDATE tokens SET revoked_at = ? WHERE id = ?', this.now(), id); }
  /** Every live sign-in of a person revoked, but one; the ids revoked. */
  async revokeTokensOf(userId, { except = null, kind = null } = {}) {
    const rows = await this.all('UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id <> ? AND (? = \'\' OR kind = ?) RETURNING id',
      this.now(), userId, except ?? '', kind ?? '', kind ?? '');
    return rows.map((r) => r.id);
  }
  /** Whether a sign-in still holds: not revoked, not run out, its person not disabled. */
  async tokenLive(id) {
    return Boolean(await this.get('SELECT 1 AS ok FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.id = ? AND t.revoked_at IS NULL AND t.expires_at > ? AND u.disabled_at IS NULL', id, this.now()));
  }

  // --- identities: who a provider says a person is, by its own id for them, never by e-mail --
  identityUser(issuer, subject) {
    return this.get('SELECT u.* FROM identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = ? AND i.subject = ?', issuer, subject);
  }
  async identityOf(userId, issuer) {
    return (await this.get('SELECT subject FROM identities WHERE user_id = ? AND issuer = ?', userId, issuer))?.subject ?? null;
  }
  async linkIdentity(userId, issuer, subject) {
    await this.run('INSERT INTO identities (issuer, subject, user_id, created_at) VALUES (?, ?, ?, ?)', issuer, subject, userId, this.now());
  }

  // --- minutes: human and agent time ---------------------------------------------
  /** A person's minutes from one device. A minute already there is replaced only by a more present one. */
  async putMinutes(userId, deviceId, rows, agentRows) {
    for (const r of rows) {
      await this.run(`INSERT INTO minutes (user_id, minute, day, device_id, rank, state, human, task, task_from, repo, branch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, minute) DO UPDATE SET day = excluded.day, device_id = excluded.device_id, rank = excluded.rank,
          state = excluded.state, human = excluded.human, task = excluded.task, task_from = excluded.task_from,
          repo = excluded.repo, branch = excluded.branch
        WHERE excluded.rank < minutes.rank OR (excluded.device_id = minutes.device_id AND excluded.rank <= minutes.rank)`,
        userId, r.minute, r.day, deviceId, r.rank, r.state, Boolean(r.human), r.task, r.from, r.repo, r.branch);
    }
    for (const a of agentRows) {
      await this.run(`INSERT INTO agent_minutes (user_id, minute, session_key, day, task, task_from, repo, branch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, minute, session_key) DO UPDATE SET task = excluded.task, task_from = excluded.task_from, repo = excluded.repo, branch = excluded.branch`,
        userId, a.minute, a.session, a.day, a.task, a.from, a.repo, a.branch);
    }
  }
  /** One day of a person, added up by task from the minutes, and kept. */
  async recountDay(userId, day) {
    const human = await this.all('SELECT COALESCE(task, \'\') AS task, COUNT(*) AS n FROM minutes WHERE user_id = ? AND day = ? AND human = TRUE GROUP BY COALESCE(task, \'\')', userId, day);
    const agent = await this.all('SELECT COALESCE(task, \'\') AS task, COUNT(*) AS n FROM agent_minutes WHERE user_id = ? AND day = ? GROUP BY COALESCE(task, \'\')', userId, day);
    const byTask = new Map();
    for (const r of human) byTask.set(r.task, { human: Number(r.n), agent: 0 });
    for (const r of agent) byTask.set(r.task, { human: byTask.get(r.task)?.human ?? 0, agent: Number(r.n) });
    await this.run('DELETE FROM day_totals WHERE user_id = ? AND day = ?', userId, day);
    for (const [task, t] of byTask) {
      await this.run('INSERT INTO day_totals (user_id, day, task, human_min, agent_min) VALUES (?, ?, ?, ?, ?)', userId, day, task, t.human, t.agent);
    }
  }
  dayTotalsOf(userId, fromDay, toDay) {
    return this.all('SELECT day, task, human_min, agent_min FROM day_totals WHERE user_id = ? AND day >= ? AND day <= ? ORDER BY day, task', userId, fromDay, toDay);
  }
  dayMinutesOf(userId, day) {
    return this.all('SELECT minute, state, human, task, task_from, repo, branch FROM minutes WHERE user_id = ? AND day = ? ORDER BY minute', userId, day);
  }
  /** Minutes older than this go; the day totals stay. */
  async forgetMinutesBefore(at) {
    await this.run('DELETE FROM minutes WHERE minute < ?', at);
    await this.run('DELETE FROM agent_minutes WHERE minute < ?', at);
  }

  // --- the team: chat, and messages between agents -------------------------------
  async addMessage({ from, to = null, body }) {
    const row = { id: crypto.randomUUID(), from_user: from, to_user: to, body, at: this.now() };
    await this.run('INSERT INTO messages (id, from_user, to_user, body, at) VALUES (?, ?, ?, ?, ?)', row.id, row.from_user, row.to_user, row.body, row.at);
    return row;
  }
  /** A direct conversation between two people, or the general channel (with = null), newest last. */
  async messagesWith(me, other, { limit = 50, before = null } = {}) {
    const cut = before ?? this.now() + 1;
    const rows = other
      ? await this.all('SELECT * FROM messages WHERE at < ? AND ((from_user = ? AND to_user = ?) OR (from_user = ? AND to_user = ?)) ORDER BY at DESC LIMIT ?', cut, me, other, other, me, limit)
      : await this.all('SELECT * FROM messages WHERE at < ? AND to_user IS NULL ORDER BY at DESC LIMIT ?', cut, limit);
    return rows.reverse();
  }
  async addAgentMessage(m) {
    const row = { id: crypto.randomUUID(), status: 'pending', created_at: this.now(), decided_at: null, how: '', ...m };
    await this.run(`INSERT INTO agent_messages (id, from_user, from_session, from_title, to_user, to_device, to_session, to_title, body, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row.id, row.from_user, row.from_session, row.from_title, row.to_user, row.to_device, row.to_session, row.to_title, row.body, row.status, row.created_at);
    return row;
  }
  agentMessage(id) { return this.get('SELECT * FROM agent_messages WHERE id = ?', id); }
  /** Decided once: a message no longer pending is not decided again. */
  async decideAgentMessage(id, status, how) {
    await this.run('UPDATE agent_messages SET status = ?, decided_at = ?, how = ? WHERE id = ? AND status = \'pending\'', status, this.now(), how, id);
    return this.agentMessage(id);
  }
  agentMessagesTo(userId, status) {
    return this.all('SELECT * FROM agent_messages WHERE to_user = ? AND status = ? ORDER BY created_at', userId, status);
  }
  agentMessagesOf(userId, limit = 50) {
    return this.all('SELECT * FROM agent_messages WHERE from_user = ? OR to_user = ? ORDER BY created_at DESC LIMIT ?', userId, userId, limit);
  }
  async agentMessagesSentSince(from, to, since) {
    const row = await this.get('SELECT COUNT(*) AS n FROM agent_messages WHERE from_user = ? AND to_user = ? AND created_at >= ?', from, to, since);
    return Number(row?.n) || 0;
  }
  /** Pending for too long: expired, and the ones that just were, returned. */
  async expireAgentMessages(before) {
    const rows = await this.all('SELECT * FROM agent_messages WHERE status = \'pending\' AND created_at < ?', before);
    await this.run('UPDATE agent_messages SET status = \'expired\', decided_at = ?, how = \'nobody answered in 24 hours\' WHERE status = \'pending\' AND created_at < ?', this.now(), before);
    return rows;
  }
  async forgetMessagesBefore(at) {
    await this.run('DELETE FROM messages WHERE at < ?', at);
    await this.run('DELETE FROM agent_messages WHERE created_at < ?', at);
  }

  // --- what was loaded into Timelogbook -------------------------------------------
  async addSync({ userId, week, minutes, status, result }) {
    const id = crypto.randomUUID();
    await this.run('INSERT INTO syncs (id, user_id, week, at, minutes, status, result) VALUES (?, ?, ?, ?, ?, ?, ?)', id, userId, week, this.now(), minutes, status, JSON.stringify(result));
    return id;
  }
  syncsOf(userId, limit = 20) {
    return this.all('SELECT * FROM syncs WHERE user_id = ? ORDER BY at DESC LIMIT ?', userId, limit);
  }

  // --- a provider's refresh token, sealed: Timelogbook, to reach its MCP --------------
  async putUpstream(userId, providerId, sealed) {
    await this.run('INSERT INTO upstream_tokens (user_id, provider_id, refresh_sealed, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET provider_id = excluded.provider_id, refresh_sealed = excluded.refresh_sealed, updated_at = excluded.updated_at',
      userId, providerId, sealed, this.now());
  }
  upstream(userId) { return this.get('SELECT * FROM upstream_tokens WHERE user_id = ?', userId); }
  async dropUpstream(userId) { await this.run('DELETE FROM upstream_tokens WHERE user_id = ?', userId); }
  devices() {
    return this.all("SELECT * FROM tokens WHERE kind = 'device' AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC", this.now());
  }

  // --- reports ---------------------------------------------------------------
  async saveSnapshot(tokenId, userId, payload) {
    await this.run(`INSERT INTO snapshots (token_id, user_id, at, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT (token_id) DO UPDATE SET at = excluded.at, payload = excluded.payload, user_id = excluded.user_id`,
    tokenId, userId, this.now(), JSON.stringify(payload));
  }
  /** The app on that device said it is closing: it stops counting as online now, not minutes later. */
  async markGone(tokenId) {
    await this.run("UPDATE snapshots SET payload = jsonb_set(payload, '{gone}', 'true'::jsonb) WHERE token_id = ?", tokenId);
  }
  // JSONB comes back already parsed.
  snapshots() {
    return this.all('SELECT s.*, t.label FROM snapshots s JOIN tokens t ON t.id = s.token_id WHERE t.revoked_at IS NULL');
  }
  async addMinutes(userId, day, kind, key, minutes) {
    await this.run(`INSERT INTO activity (user_id, day, kind, key, minutes) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_id, day, kind, key) DO UPDATE SET minutes = activity.minutes + excluded.minutes`, userId, day, kind, key, minutes);
  }
  /** Time worked in a day, counted once however many repositories it touched. */
  async addDayMinutes(userId, day, minutes) {
    await this.run(`INSERT INTO days (user_id, day, minutes) VALUES (?, ?, ?)
      ON CONFLICT (user_id, day) DO UPDATE SET minutes = days.minutes + excluded.minutes`, userId, day, minutes);
  }
  daysOf(userId, since) {
    return this.all('SELECT day, minutes FROM days WHERE user_id = ? AND day >= ? ORDER BY day', userId, since);
  }
  /** Minutes worked per person since a day: the dashboard's per-team totals. */
  dayTotalsSince(since) {
    return this.all('SELECT user_id, SUM(minutes) AS minutes FROM days WHERE day >= ? GROUP BY user_id', since);
  }

  // --- what administrators did, and who signed in ----------------------------------
  async log(actorId, action, target = '', detail = '') {
    await this.run('INSERT INTO audit (at, actor_id, action, target, detail) VALUES (?, ?, ?, ?, ?)',
      this.now(), actorId, action, String(target).slice(0, 200), String(detail).slice(0, 500));
  }
  auditLog(limit = 200) {
    return this.all(`SELECT a.at, a.action, a.target, a.detail, u.email AS actor_email, u.name AS actor_name
      FROM audit a LEFT JOIN users u ON u.id = a.actor_id ORDER BY a.at DESC LIMIT ?`, Math.min(1000, limit));
  }
  activityRows(since) {
    return this.all(`SELECT a.day, a.kind, a.key, a.minutes, u.email, u.name FROM activity a JOIN users u ON u.id = a.user_id
      WHERE a.day >= ? ORDER BY a.day, u.email, a.kind, a.minutes DESC`, since);
  }
  dayRows(since) {
    return this.all('SELECT d.day, d.minutes, u.email, u.name FROM days d JOIN users u ON u.id = d.user_id WHERE d.day >= ? ORDER BY d.day, u.email', since);
  }
  /** The lowest each account got to in a day, and whether its session ran out. LEAST ignores a null. */
  async noteUsage(userId, day, account, sessionLeft, weekLeft) {
    await this.run(`INSERT INTO usage_days (user_id, day, account, session_left_min, week_left_min, ran_out) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, day, account) DO UPDATE SET
        session_left_min = LEAST(usage_days.session_left_min, excluded.session_left_min),
        week_left_min = LEAST(usage_days.week_left_min, excluded.week_left_min),
        ran_out = GREATEST(usage_days.ran_out, excluded.ran_out)`,
    userId, day, String(account).slice(0, 80), sessionLeft, weekLeft, sessionLeft != null && sessionLeft <= 0 ? 1 : 0);
  }
  usageSince(day) {
    return this.all(`SELECT user_id, SUM(ran_out) AS days_ran_out, MIN(week_left_min) AS lowest_week, MIN(session_left_min) AS lowest_session
      FROM usage_days WHERE day >= ? GROUP BY user_id`, day);
  }
  /** Delete what is older than the company keeps. Accounts, devices and the log are not touched. */
  async forgetBefore(day) {
    let n = 0;
    for (const table of ['activity', 'days', 'usage_days']) n += (await this.run(`DELETE FROM ${table} WHERE day < ?`, day)).changes;
    return n;
  }
  backupTo() {
    throw new Error('A PostgreSQL database is backed up with pg_dump, not by this server.');
  }
  activitySince(day) {
    return this.all('SELECT user_id, kind, key, SUM(minutes) AS minutes FROM activity WHERE day >= ? GROUP BY user_id, kind, key', day);
  }
}

module.exports = { PgStore, numbered };
