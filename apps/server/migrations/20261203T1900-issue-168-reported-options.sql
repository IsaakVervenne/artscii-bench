-- The model options T3 recorded for each turn's run (`modelSelection.options` in its state DB), next to
-- `reported_model`. `run.options_json` keeps what ArtSCII asked for; this keeps what T3 says it started the
-- turn with, so a run whose effort did not arrive, or a provider default T3 resolved to a level, shows up.
-- '{}' means T3 recorded no option. NULL means unknown: a manual turn, no state DB read, or a turn from before this.
ALTER TABLE turn ADD COLUMN reported_options_json TEXT
  CHECK (reported_options_json IS NULL OR json_valid(reported_options_json));
