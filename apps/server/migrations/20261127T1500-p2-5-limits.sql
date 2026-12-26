-- The limit gate per account.

-- Limit readings as each host's runner reports them, every minute. A report that matches the host's latest row
-- for the account only moves that row's checked_at and reported_at; a changed percentage, reset or reason adds a
-- row. So the table is the usage history per account for cost charts, without a row per minute.
--
-- account_key is the hashed key from the runner's report (account.key_hash for a real account). It is not a
-- foreign key: the fake hosts' canned accounts have no account row, and a report may come before seeding.
-- The rows of a host's latest report (reported_at = its maximum) say which instance is which account there.
CREATE TABLE account_limit (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  account_key TEXT NOT NULL CHECK (length(account_key) BETWEEN 1 AND 128),
  provider_instance_ids_json TEXT NOT NULL CHECK (json_valid(provider_instance_ids_json)),
  -- The cache's own usageLimits.checkedAt; null when the cache does not say.
  checked_at TEXT,
  -- usedPercent is an integer in T3's caches.
  five_hour_pct INTEGER CHECK (five_hour_pct BETWEEN 0 AND 100),
  five_hour_resets_at TEXT,
  week_pct INTEGER CHECK (week_pct BETWEEN 0 AND 100),
  week_resets_at TEXT,
  -- Why there are no windows (`unsupported`, `no usageLimits in the cache`).
  unavailable TEXT,
  first_reported_at TEXT NOT NULL,
  reported_at TEXT NOT NULL
) STRICT;

CREATE INDEX account_limit_latest ON account_limit (host_id, account_key, reported_at);
CREATE INDEX account_limit_report ON account_limit (host_id, reported_at);
CREATE INDEX account_limit_history ON account_limit (account_key, first_reported_at);

-- When a job was first claimed, for the UNKNOWN cap (turns started per target in 24 h). Set once by the queue; a
-- re-claim keeps it. Null for jobs claimed before this migration, which therefore do not count. The index
-- leaves the kind out: the gate counts every kind that starts a turn (TURN_JOB_KINDS), not only `run`.
ALTER TABLE job ADD COLUMN first_claimed_at TEXT;
CREATE INDEX job_first_claimed ON job (first_claimed_at) WHERE first_claimed_at IS NOT NULL;
