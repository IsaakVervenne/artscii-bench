-- Hosts, targets, batches, runs, turns and outputs.
-- Enum columns whose values the plan fixes get a CHECK. Status, family and error columns do not: later units
-- add values, and SQLite can only change a CHECK by rebuilding the table. Their values live in
-- @artscii/shared/runs.

CREATE TABLE host (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('t3', 'manual')),
  runner_token_hash TEXT,
  t3_version TEXT,
  last_seen_at TEXT,
  healthy INTEGER CHECK (healthy IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

-- The virtual host of manual runs. A readable fixed id instead of a ULID, so code can name it
-- (MANUAL_HOST_ID in @artscii/shared/runs).
INSERT INTO host (id, name, kind, created_at)
VALUES ('manual', 'manual', 'manual', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TABLE target (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES host (id),
  -- Null for manual targets. The account table comes later, so there is no foreign key yet.
  account_id TEXT,
  -- Null for manual targets, which have no T3 provider instance.
  provider_instance_id TEXT,
  -- From the instance's driver for T3 targets; null for manual ones, whose harness ArtSCII cannot know.
  harness TEXT,
  -- For a manual target: the model as the user named it, free text.
  model TEXT NOT NULL,
  -- Picked by hand for manual targets, never derived from the model name.
  family TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '{}',
  label TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

-- One target per model name and family on a host without provider instances, so repeated manual runs of
-- the same model group together.
CREATE UNIQUE INDEX target_manual_model ON target (host_id, model, family)
  WHERE provider_instance_id IS NULL;

-- preset_id is added by the settings migration.
CREATE TABLE batch (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  note TEXT,
  -- The resolved settings at launch, so a later settings change never rewrites history.
  settings_json TEXT NOT NULL
) STRICT;

CREATE TABLE run (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES batch (id),
  prompt_version_id TEXT NOT NULL REFERENCES prompt_version (id),
  target_id TEXT NOT NULL REFERENCES target (id),
  purpose TEXT NOT NULL CHECK (purpose IN ('generate', 'judge', 'loop-review')),
  mode TEXT NOT NULL CHECK (mode IN ('agentic', 'one-shot')),
  web_allowed INTEGER NOT NULL CHECK (web_allowed IN (0, 1)),
  subagents_allowed INTEGER NOT NULL CHECK (subagents_allowed IN (0, 1)),
  -- SHA-256 of the composed text sent to the model, the value in prompts/lock.json.
  composed_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  t3_thread_id TEXT,
  t3_thread_link TEXT,
  error TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX run_created ON run (created_at);

CREATE TABLE turn (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run (id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('initial', 'followup', 'loop')),
  message_sha256 TEXT NOT NULL,
  t3_run_id TEXT,
  -- When ArtSCII recorded the request; for a manual run, when the user submitted the answer.
  requested_at TEXT NOT NULL,
  -- Metrics a source cannot provide stay null: a manual turn has no start time or wall time.
  started_at TEXT,
  completed_at TEXT,
  wall_ms INTEGER,
  limit_before_json TEXT,
  limit_after_json TEXT,
  tokens_json TEXT,
  tool_counts_json TEXT,
  web_used INTEGER CHECK (web_used IN (0, 1)),
  subagents_used INTEGER CHECK (subagents_used IN (0, 1)),
  reported_model TEXT,
  status TEXT NOT NULL,
  error TEXT,
  UNIQUE (run_id, ordinal)
) STRICT;

CREATE TABLE output (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run (id),
  turn_id TEXT NOT NULL REFERENCES turn (id),
  parent_output_id TEXT REFERENCES output (id),
  round INTEGER NOT NULL CHECK (round >= 0),
  source TEXT NOT NULL CHECK (source IN ('initial', 'followup', 'loop', 'manual')),
  extraction TEXT NOT NULL
    CHECK (extraction IN ('file', 'file-renamed', 'fenced-fallback', 'fenced', 'manual')),
  -- Collection warnings, such as "several html blocks, took the last".
  warnings_json TEXT NOT NULL DEFAULT '[]',
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  -- Relative to DATA_DIR with forward slashes: outputs/<slug>/v<N>/<run-id>/<output-id>/index.html.
  path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX output_run ON output (run_id);
