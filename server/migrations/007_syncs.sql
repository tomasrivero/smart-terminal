-- What each person loaded into Timelogbook's draft, when, and what Timelogbook said. Kept.
CREATE TABLE syncs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  week TEXT NOT NULL,
  at BIGINT NOT NULL,
  minutes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX syncs_user ON syncs (user_id, week);
