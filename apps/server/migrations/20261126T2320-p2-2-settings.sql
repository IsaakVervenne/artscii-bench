-- Global settings, presets and the preset a batch was launched with.
-- Defaults live in @artscii/shared/settings, not here: a row exists only for a setting the user changed, so a
-- fresh database works with no rows and a changed default reaches every setting nobody touched.

CREATE TABLE setting (
  -- A key of SETTING_DEFINITIONS, such as run.repeats.
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE preset (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- Only the keys the preset overrides; the rest come from the global settings at launch.
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX preset_name ON preset (name COLLATE NOCASE);

-- Two presets to start from. Fixed readable ids instead of ULIDs, like the manual host. Repeats is set
-- explicitly in both, so a change of the global repeats does not change what "Benchmark" means.
INSERT INTO preset (id, name, settings_json, created_at, updated_at)
VALUES
  ('benchmark', 'Benchmark', '{"run.repeats":3}',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('quick-look', 'Quick look', '{"run.repeats":1}',
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- Null for batches launched without a preset, and for manual batches. What the batch actually ran
-- with is in settings_json; this column only says which preset it started from.
ALTER TABLE batch ADD COLUMN preset_id TEXT REFERENCES preset (id);

CREATE INDEX batch_preset ON batch (preset_id);
