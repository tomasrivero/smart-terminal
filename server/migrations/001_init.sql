-- The organization server's first schema in PostgreSQL: the same tables the SQLite file had.
-- Times are milliseconds since the epoch (BIGINT), days are 'YYYY-MM-DD' text, as before.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  pass_hash TEXT,
  created_at BIGINT NOT NULL,
  disabled_at BIGINT,
  team TEXT NOT NULL DEFAULT '',
  -- The teams a person leads, as a JSON list of team names.
  leads TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE pending (
  state TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('device', 'web')),
  label TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  last_seen_at BIGINT,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT
);
CREATE INDEX tokens_user ON tokens (user_id);

CREATE TABLE snapshots (
  token_id TEXT PRIMARY KEY REFERENCES tokens(id),
  user_id TEXT NOT NULL,
  at BIGINT NOT NULL,
  payload JSONB NOT NULL
);

CREATE TABLE activity (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('repo', 'ticket')),
  key TEXT NOT NULL,
  minutes DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, kind, key)
);

CREATE TABLE days (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  minutes DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE audit (
  at BIGINT NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX audit_at ON audit (at);

CREATE TABLE usage_days (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  account TEXT NOT NULL,
  session_left_min INTEGER,
  week_left_min INTEGER,
  ran_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, account)
);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
