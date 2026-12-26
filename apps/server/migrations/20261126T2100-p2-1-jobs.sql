-- The job queue. A runner claims a job under a lease and renews it by heartbeat;
-- a lease that runs out puts the job back in the queue. kind and status get no CHECK: later units add values,
-- and SQLite can only change a CHECK by rebuilding the table. Their values live in @artscii/shared/launcher.

CREATE TABLE job (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  -- For a run job: the run, host, target and composed prompt, plus the thread id once a runner reports one.
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT NOT NULL,
  -- The runner holding the lease; null unless the job is claimed.
  claimed_by TEXT,
  -- ISO 8601 UTC, compared as text: every timestamp here comes from Date.toISOString(), so text order is time order.
  lease_expires_at TEXT,
  -- Claims so far. Past the maximum the job fails instead of going back to the queue.
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- For a failed job, what to check; for a queued one, why it came back.
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX job_queue ON job (status, kind, created_at);

-- At most one open job per run, so a run is never queued twice and never starts two threads.
CREATE UNIQUE INDEX job_open_run ON job (json_extract(payload_json, '$.runId'))
  WHERE kind = 'run' AND status IN ('queued', 'claimed');
