-- The run board shows judge runs (ADR 0019) with their job and their score, and it reads them every
-- second while it is open, on the synchronous database the whole server waits on.

-- The latest job of each judge run, as job_run finds it for a run job. job_open_judge covers only open judge
-- jobs, so without this index each poll would parse every judge job's payload, which holds the whole composed brief.
CREATE INDEX job_judge ON job (json_extract(payload_json, '$.runId')) WHERE kind = 'judge';

-- The score a judge run gave. score has no index on judge_run_id, so every judge run on the board would scan every
-- score row, human ones included.
CREATE INDEX score_judge_run ON score (judge_run_id);
