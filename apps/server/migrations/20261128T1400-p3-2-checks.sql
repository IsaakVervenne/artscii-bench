-- Results of the automated checks (ADR 0013). Rows are never updated or deleted: a
-- re-run adds rows, so an old result keeps the checker version that made it. The newest row per output and
-- check is the current result.

CREATE TABLE check_result (
  id TEXT PRIMARY KEY,
  output_id TEXT NOT NULL REFERENCES output (id),
  -- The check ids, as in @artscii/shared/prompts (CHECK_IDS).
  check_id TEXT NOT NULL CHECK (check_id IN ('single-file', 'size', 'no-network', 'no-navigation', 'no-errors',
    'renders', 'animates', 'fps', 'glyph-medium', 'colour', 'responsive', 'interaction', 'media-input', 'memory')),
  checker_version INTEGER NOT NULL CHECK (checker_version >= 1),
  status TEXT NOT NULL CHECK (status IN ('pass', 'warn', 'fail', 'n/a')),
  -- The measured number in the check's unit (CHECKS in @artscii/shared/checks); null for n/a or no measurement.
  value REAL,
  -- The capture host a runtime check ran on (frame rate and memory depend on it); null for a static check.
  measured_on TEXT,
  details_json TEXT NOT NULL CHECK (json_valid(details_json)),
  -- The check job that measured it; null for a static check, which the server runs itself.
  job_id TEXT REFERENCES job (id),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX check_result_output ON check_result (output_id, check_id, created_at);

-- The server queues a check job for every output that has none yet, before each claim, like the capture sweep.
CREATE INDEX job_check_output ON job (json_extract(payload_json, '$.outputId')) WHERE kind = 'check';
