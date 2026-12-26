-- ADR 0012: sign-in tokens, runner and capture tokens, and UI sessions. Only SHA-256 hashes of the secrets
-- are stored; a token or session is found by its id and its hash is compared in constant time.

CREATE TABLE auth_token (
  id TEXT PRIMARY KEY,
  -- ui: signs a browser in; runner: acts for host_id only; capture: the capture worker's API only.
  kind TEXT NOT NULL CHECK (kind IN ('ui', 'runner', 'capture')),
  host_id TEXT REFERENCES host (id),
  label TEXT NOT NULL,
  secret_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  -- A runner token always names its host, and no other kind does.
  CHECK ((kind = 'runner') = (host_id IS NOT NULL))
) STRICT;

CREATE INDEX auth_token_host ON auth_token (host_id) WHERE host_id IS NOT NULL;

CREATE TABLE auth_session (
  id TEXT PRIMARY KEY,
  -- The UI token that signed in. Revoking it ends its sessions.
  token_id TEXT NOT NULL REFERENCES auth_token (id),
  secret_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;

CREATE INDEX auth_session_token ON auth_session (token_id);

-- Planned for one token per host and never written. Runner tokens live in auth_token, which allows a
-- second token during rotation and keeps when each one was revoked.
ALTER TABLE host DROP COLUMN runner_token_hash;
