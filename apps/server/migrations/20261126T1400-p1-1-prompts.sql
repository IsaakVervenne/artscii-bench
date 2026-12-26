-- Released preambles and prompt versions.
-- Rows are imported from prompts/ and never updated: a changed text is a new version, a new row.
-- sha256 is the hash of the whole version file with LF line endings, the same value as in prompts/lock.json.

CREATE TABLE preamble (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL UNIQUE CHECK (version >= 1),
  -- The whole file, front matter included: the composer reads its lines and blocks from here.
  source TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  released_at TEXT NOT NULL,
  imported_at TEXT NOT NULL
) STRICT;

CREATE TABLE prompt (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  -- A prompt belongs to one tier; the import refuses a version that changes it.
  tier TEXT NOT NULL CHECK (tier IN ('static', 'animated', 'interactive', 'media')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE prompt_version (
  id TEXT PRIMARY KEY,
  prompt_id TEXT NOT NULL REFERENCES prompt (id),
  version INTEGER NOT NULL CHECK (version >= 1),
  title TEXT NOT NULL,
  preamble_id TEXT NOT NULL REFERENCES preamble (id),
  body TEXT NOT NULL,
  -- duration_s, size_limit_kb, viewports
  params_json TEXT NOT NULL,
  -- check id -> 'required' | 'n/a'
  checks_json TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  released_at TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  UNIQUE (prompt_id, version)
) STRICT;
