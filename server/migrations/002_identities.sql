-- Who a sign-in provider says a person is, by the provider's own id for them.
-- A person is found by this, never by e-mail, once they have signed in with it:
-- an address can be reused or claimed in another tenant, an id cannot.
CREATE TABLE identities (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at BIGINT NOT NULL,
  PRIMARY KEY (issuer, subject)
);
CREATE INDEX identities_user ON identities (user_id);
