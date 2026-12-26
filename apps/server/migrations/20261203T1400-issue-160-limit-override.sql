-- "Start anyway" for a run the limit gate holds in NO-NEW or STALE. One row per press of the button, kept as
-- the record that the run started over the limit; the global thresholds never change for it.
--
-- One-shot: the job's next claim consumes the row (used_at). passed_state is the state the gate let the job past
-- because of it; null when the account was no longer held at that claim, so the run did not start over the limit.
-- A job given back to the queue after that claim waits on the gate again and needs a new press. The override never
-- passes SAVE, the UNKNOWN daily cap or max_parallel (limits/gate.ts).
--
-- run_id is the run the board showed the button on; no foreign key, so the gate's tests can place overrides on jobs
-- whose runs they leave out, as they already do for jobs. set_by is 'local' or the UI token's id, never a secret.
CREATE TABLE job_limit_override (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES job (id),
  run_id TEXT NOT NULL,
  set_at TEXT NOT NULL,
  set_by TEXT NOT NULL,
  -- The state the run waited on when the button was pressed.
  state TEXT NOT NULL CHECK (state IN ('NO-NEW', 'STALE')),
  -- What the confirm named: the account's label and the gate's reason at that moment.
  account_label TEXT NOT NULL,
  reason TEXT NOT NULL,
  used_at TEXT,
  passed_state TEXT CHECK (passed_state IS NULL OR passed_state IN ('NO-NEW', 'STALE')),
  CHECK (passed_state IS NULL OR used_at IS NOT NULL)
) STRICT;

-- At most one open override per job, so a double click cannot stack two.
CREATE UNIQUE INDEX job_limit_override_open ON job_limit_override (job_id) WHERE used_at IS NULL;
CREATE INDEX job_limit_override_run ON job_limit_override (run_id, set_at);
