-- Whether a run's prompt allowed solid colour under the glyphs (preamble v2's `solid_backing` pair, ADR 0025).
-- 1 allowed, 0 forbidden, NULL when the run's preamble has no such rule, so its text said nothing either way. Every
-- run before this used preamble v1, so they all keep NULL.
ALTER TABLE run ADD COLUMN solid_backing_allowed INTEGER
  CHECK (solid_backing_allowed IS NULL OR solid_backing_allowed IN (0, 1));
