-- Rubric versions, judges and scores (ADR 0006).

-- Imported from rubrics/ like prompt versions, never updated: a changed rubric is a new version, a new row.
-- sha256 is the hash of the whole file with LF line endings, the same value as in rubrics/lock.json.
CREATE TABLE rubric (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL UNIQUE CHECK (version >= 1),
  title TEXT NOT NULL,
  -- The parsed criteria (id, name, weight, tiers, anchors), so the API needs no YAML parser.
  criteria_json TEXT NOT NULL,
  source TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  released_at TEXT NOT NULL,
  imported_at TEXT NOT NULL
) STRICT;

CREATE TABLE judge (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'ai', 'panel')),
  label TEXT NOT NULL,
  -- The rubric an AI judge's brief embeds. Null for the human judge, who scores with whichever released rubric
  -- each score names.
  rubric_id TEXT REFERENCES rubric (id),
  -- The judge brief version of an AI judge or panel; null for the human judge.
  brief_version INTEGER,
  created_at TEXT NOT NULL
) STRICT;

-- The user, the one human judge. A readable fixed id instead of a ULID, so code can name it
-- (HUMAN_JUDGE_ID in @artscii/shared/scores).
INSERT INTO judge (id, kind, label, created_at)
VALUES ('human', 'human', 'You', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TABLE score (
  id TEXT PRIMARY KEY,
  output_id TEXT NOT NULL REFERENCES output (id),
  judge_id TEXT NOT NULL REFERENCES judge (id),
  -- Which rubric version the criteria follow. Stored on the score because the human judge has no rubric.
  rubric_id TEXT NOT NULL REFERENCES rubric (id),
  -- The judge run that produced an AI score; null for human scores.
  judge_run_id TEXT REFERENCES run (id),
  -- Groups the members of one panel call; null outside a panel.
  invocation_id TEXT,
  -- Criterion id -> 1..5 or 'n/a', for every criterion of the rubric.
  criteria_json TEXT NOT NULL,
  -- Weighted mean of the applicable criteria, mapped to 0..100.
  overall REAL NOT NULL CHECK (overall >= 0 AND overall <= 100),
  comment TEXT,
  -- 1 when scored where model, target, thread link and run order were hidden.
  blind INTEGER NOT NULL CHECK (blind IN (0, 1)),
  -- Whether an AI judge belongs to the output's model family; null for human scores.
  same_family INTEGER CHECK (same_family IN (0, 1)),
  created_at TEXT NOT NULL,
  -- Re-scoring edits the row in place, so a judge has one score per output and rubric version.
  updated_at TEXT NOT NULL,
  UNIQUE (output_id, judge_id, rubric_id)
) STRICT;

CREATE INDEX score_judge ON score (judge_id, rubric_id);
