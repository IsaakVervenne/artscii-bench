-- Captures of an output (ADR 0011). The capture worker uploads the PNGs; the
-- server writes them under the output's folder as captures/<job-id>/<file> and records one row per file.

CREATE TABLE capture (
  id TEXT PRIMARY KEY,
  output_id TEXT NOT NULL REFERENCES output (id),
  -- The capture job that made it. Null is left for captures made another way later (an import, say).
  job_id TEXT REFERENCES job (id),
  -- thumb, still, contact-sheet; export jobs add clips. No CHECK, like job.kind: SQLite changes one only by
  -- rebuilding the table. The values live in @artscii/shared/captures.
  kind TEXT NOT NULL,
  -- The page's viewport as <width>x<height>, not the image size.
  viewport TEXT NOT NULL CHECK (viewport GLOB '[1-9]*x[1-9]*'),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  -- How far into the piece the capture reaches, in ms after the load event: the moment of a still, the last
  -- frame of a contact sheet, the length of a clip.
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  -- realtime: the piece ran on the wall clock. fake: a fake clock and seeded random.
  clock TEXT NOT NULL CHECK (clock IN ('realtime', 'fake')),
  -- Relative to DATA_DIR with forward slashes: outputs/<slug>/v<N>/<run-id>/<output-id>/captures/<job-id>/<file>.
  path TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX capture_output ON capture (output_id);

-- The server enqueues a capture job for every output that has none yet, before each claim. That lookup runs
-- every few seconds while a worker polls, so it needs this index instead of parsing every job's payload.
CREATE INDEX job_capture_output ON job (json_extract(payload_json, '$.outputId')) WHERE kind = 'capture';
