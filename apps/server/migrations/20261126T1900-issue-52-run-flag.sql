-- A manual run can be flagged as entered by mistake (a wrong paste, a wrong prompt version, a test).
-- A flag, not a delete: the rows and the files under DATA_DIR stay, so the flag can be undone. Flagged runs are
-- left out of the blind scoring queue and of every statistic through countedRun() in src/runs/counted.ts.
-- Null means not flagged. The reason is optional free text.
ALTER TABLE run ADD COLUMN flagged_at TEXT;
ALTER TABLE run ADD COLUMN flag_reason TEXT;
