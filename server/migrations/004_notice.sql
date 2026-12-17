-- The version of the first-time notice each person accepted. The server says which version
-- is current; until a person accepts it, nothing about their work is taken in.
ALTER TABLE users ADD COLUMN notice_version INTEGER NOT NULL DEFAULT 0;
