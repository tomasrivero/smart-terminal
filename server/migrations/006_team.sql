-- The team's chat (a direct message, or the general channel when to_user is null), kept a year,
-- and the messages one person's agent sends to a session of another, with what became of each.
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  from_user TEXT NOT NULL REFERENCES users(id),
  to_user TEXT REFERENCES users(id),
  body TEXT NOT NULL,
  at BIGINT NOT NULL
);
CREATE INDEX messages_to ON messages (to_user, at);
CREATE INDEX messages_from ON messages (from_user, at);

CREATE TABLE agent_messages (
  id TEXT PRIMARY KEY,
  from_user TEXT NOT NULL REFERENCES users(id),
  from_session TEXT NOT NULL DEFAULT '',
  from_title TEXT NOT NULL DEFAULT '',
  to_user TEXT NOT NULL REFERENCES users(id),
  to_device TEXT NOT NULL,
  to_session TEXT NOT NULL,
  to_title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  created_at BIGINT NOT NULL,
  decided_at BIGINT,
  how TEXT NOT NULL DEFAULT ''
);
CREATE INDEX agent_messages_to ON agent_messages (to_user, status);
CREATE INDEX agent_messages_pair ON agent_messages (from_user, to_user, created_at);
