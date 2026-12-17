-- Human and agent time, minute by minute (kept 90 days), and each day's totals by task (kept).
-- One row per person and minute: when two computers report the same minute, the one where
-- the person was most present wins (rank 0 active, 1 another app, 2 idle, 3 away).
CREATE TABLE minutes (
  user_id TEXT NOT NULL,
  minute BIGINT NOT NULL,
  day TEXT NOT NULL,
  device_id TEXT NOT NULL,
  rank SMALLINT NOT NULL,
  state TEXT NOT NULL,
  human BOOLEAN NOT NULL,
  task TEXT,
  task_from TEXT,
  repo TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, minute)
);
CREATE INDEX minutes_day ON minutes (user_id, day);
CREATE INDEX minutes_at ON minutes (minute);

CREATE TABLE agent_minutes (
  user_id TEXT NOT NULL,
  minute BIGINT NOT NULL,
  session_key TEXT NOT NULL,
  day TEXT NOT NULL,
  task TEXT,
  task_from TEXT,
  repo TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, minute, session_key)
);
CREATE INDEX agent_minutes_day ON agent_minutes (user_id, day);
CREATE INDEX agent_minutes_at ON agent_minutes (minute);

CREATE TABLE day_totals (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  task TEXT NOT NULL DEFAULT '',
  human_min INTEGER NOT NULL DEFAULT 0,
  agent_min INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, task)
);
