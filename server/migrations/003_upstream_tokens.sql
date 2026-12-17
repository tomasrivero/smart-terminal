-- What a provider gave a person's sign-in that the server uses again: Timelogbook's
-- refresh token, sealed with ORG_SECRET_KEY, to hand the app access tokens for its MCP.
CREATE TABLE upstream_tokens (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  provider_id TEXT NOT NULL,
  refresh_sealed TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
