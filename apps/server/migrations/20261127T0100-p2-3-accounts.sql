-- Accounts, T3 targets seeded from the runner's capabilities, and the archive state of run threads
-- (ADR 0001).

-- One subscription or API key. key_hash is computed on the runner from the cache's auth fields; the email,
-- workspace id or endpoint itself never leaves the host. The same account on two hosts has one key, so limits count per account. The user can merge two rows in settings later.
--
-- label is the join key for settings (judge.panel[].accounts, judge.reservedAccounts; ADR 0009): unique without
-- regard to case, at most 40 characters, and set by the user. Seeding gives a placeholder with label_source
-- 'seeded'; a placeholder never resolves for a settings label (accounts/store.ts), so a seeded row cannot
-- silently stand in for the account the user meant.
CREATE TABLE account (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) = 64),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
  label_source TEXT NOT NULL DEFAULT 'seeded' CHECK (label_source IN ('seeded', 'user')),
  -- AUTH_KINDS in @artscii/shared/launcher.
  kind TEXT NOT NULL CHECK (kind IN ('subscription', 'custom-endpoint', 'none')),
  max_parallel INTEGER NOT NULL DEFAULT 1 CHECK (max_parallel >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX account_label ON account (label COLLATE NOCASE);

-- One T3 target per host, instance, model and options, so a repeated capability report updates rows instead of
-- adding them. target.account_id has no foreign key: SQLite can only add one by rebuilding the table.
CREATE UNIQUE INDEX target_t3 ON target (host_id, provider_instance_id, model, options_json)
  WHERE provider_instance_id IS NOT NULL;

-- Whether the run's T3 thread was cleaned up after the run ended: 'archived', 'settled', or 'pending' when
-- /mcp was unavailable or refused (the run board lists those with their links). Null for runs without
-- a thread (manual runs) and for runs still going. No CHECK, so later units can add values.
ALTER TABLE run ADD COLUMN t3_archive TEXT;
-- What failed, or why /mcp was not used; null once archived.
ALTER TABLE run ADD COLUMN t3_archive_detail TEXT;

CREATE INDEX run_t3_archive_pending ON run (t3_archive) WHERE t3_archive = 'pending';
