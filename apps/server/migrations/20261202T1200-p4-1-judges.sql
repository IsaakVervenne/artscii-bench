-- AI judge runs (ADR 0019). A judge run is a `run` with purpose 'judge' that scores one
-- output; this table says which output and which judge, so a failed judge run keeps that link too (a score row
-- exists only for a valid answer).

-- The judge's target on the judge host: an AI judge is one target (model and options on an account) scoring with
-- one rubric and one brief version. Null for the human judge. No CHECK tying it to kind: the panel kind
-- may name its members elsewhere.
ALTER TABLE judge ADD COLUMN target_id TEXT REFERENCES target (id);

-- One AI judge row per target, rubric and brief, so re-judging an output edits its score in place
-- (score is UNIQUE per output, judge and rubric) and calibration can group by judge.
CREATE UNIQUE INDEX judge_ai_target ON judge (target_id, rubric_id, brief_version)
  WHERE kind = 'ai';

CREATE TABLE judge_run (
  run_id TEXT PRIMARY KEY REFERENCES run (id),
  judge_id TEXT NOT NULL REFERENCES judge (id),
  -- The judged output. Its run is a counted generate run when the judge run is queued.
  output_id TEXT NOT NULL REFERENCES output (id),
  rubric_id TEXT NOT NULL REFERENCES rubric (id),
  brief_version INTEGER NOT NULL CHECK (brief_version >= 1),
  -- Whether the judge's target is of the judged output's model family, fixed when queued from
  -- the two targets' families, which come from driver, auth type and endpoint, never the slug alone.
  same_family INTEGER NOT NULL CHECK (same_family IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX judge_run_output ON judge_run (output_id, created_at);

-- At most one open job per judge run, as job_open_run does for a run's first turn: a judge run queued twice would
-- start two threads and spend the limit twice.
CREATE UNIQUE INDEX job_open_judge ON job (json_extract(payload_json, '$.runId'))
  WHERE kind = 'judge' AND status IN ('queued', 'claimed');
