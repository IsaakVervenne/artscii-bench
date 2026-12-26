-- The run board finds the latest job of each run it shows, done and failed ones included, every second
-- while it is open. job_open_run covers only open jobs, so without this index every poll parsed every job's
-- payload, which holds the whole composed prompt (270 ms per poll at 30 000 jobs, on the
-- synchronous database the whole server waits on).
CREATE INDEX job_run ON job (json_extract(payload_json, '$.runId')) WHERE kind = 'run';
