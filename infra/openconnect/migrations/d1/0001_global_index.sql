-- OpenConnect Global Index (Cloudflare D1 with Free Auto Read Replicas).
-- Holds ONLY cross-user lookup pointers & short-lived OAuth transaction codes.
-- Per-user and per-environment mutable state lives in regional SQLite Durable Objects.

CREATE TABLE IF NOT EXISTS users_by_email (
  email_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users_by_oidc (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS idx_users_by_oidc_user ON users_by_oidc(user_id);

CREATE TABLE IF NOT EXISTS passkeys_by_cred_id (
  credential_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_passkeys_by_cred_user ON passkeys_by_cred_id(user_id);

CREATE TABLE IF NOT EXISTS endpoints_by_key (
  endpoint_key TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider_kind TEXT NOT NULL,
  hostname TEXT NOT NULL,
  environment_public_key TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_endpoints_by_env ON endpoints_by_key(environment_id);
CREATE INDEX IF NOT EXISTS idx_endpoints_by_user ON endpoints_by_key(user_id);

CREATE TABLE IF NOT EXISTS oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  dpop_jkt TEXT,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_exp ON oauth_auth_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_device_codes (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | consumed
  user_id TEXT,
  last_poll_ms INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_device_codes_exp ON oauth_device_codes(expires_at);

CREATE TABLE IF NOT EXISTS oauth_provider_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  return_to TEXT NOT NULL,
  client_id TEXT,
  client_redirect_uri TEXT,
  client_code_challenge TEXT,
  client_state TEXT,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_provider_states_exp ON oauth_provider_states(expires_at);

CREATE TABLE IF NOT EXISTS webauthn_login_challenges (
  challenge_hash TEXT PRIMARY KEY,
  expected_uv TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webauthn_login_challenges_exp ON webauthn_login_challenges(expires_at);

CREATE TABLE IF NOT EXISTS bootstrap_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL, -- owner_bootstrap | invite
  used_by_user_id TEXT,
  used_at TEXT,
  expires_at INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS legacy_clerk_migrations (
  legacy_clerk_user_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  migrated_at TEXT NOT NULL
);
