-- A run's first turn that the runner abandoned past its timeout, whose T3 thread completed anyway, and whose
-- answer the late watch collected afterwards. Set when that answer was stored on the turn (the abandoned turn row is
-- filled in place, so the run counts like any other); null for every other turn. The board and the output page
-- show such a turn as "finished after the timeout".
ALTER TABLE turn ADD COLUMN collected_late_at TEXT;
