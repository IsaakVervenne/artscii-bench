-- Follow-up prompts.

-- The user's words for a follow-up turn, shown in the run's history. Null for a first turn, whose message is the
-- composed prompt that composed_sha256 names. message_sha256 stays the hash of the whole text sent, footer
-- included (composeFollowUp in @artscii/shared/followups).
ALTER TABLE turn ADD COLUMN followup_text TEXT;

-- At most one open follow-up per run, as job_open_run does for the first turn: two follow-ups queued at once
-- would both take the next turn and send two messages to the same thread.
CREATE UNIQUE INDEX job_open_followup ON job (json_extract(payload_json, '$.runId'))
  WHERE kind = 'followup' AND status IN ('queued', 'claimed');

-- The history view and the next free turn number read a run's follow-up jobs, done and failed ones included.
CREATE INDEX job_followup_run ON job (json_extract(payload_json, '$.runId')) WHERE kind = 'followup';
