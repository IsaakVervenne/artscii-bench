-- The model options a run was sent to T3 with (`t3 thread start --option <id>=<value>`), so the reasoning
-- effort that produced an output is part of the stored run. '{}' means no option was sent: the provider's default
-- effort. NULL means the run made no T3 call (a manual run), so ArtSCII cannot know its effort.
ALTER TABLE run ADD COLUMN options_json TEXT CHECK (options_json IS NULL OR json_valid(options_json));

-- Every T3 run before this was sent exactly its target's options: the launch always sent '{}' and its targets
-- had '{}', a judge run sent its target's level (ADR 0019). Manual runs keep NULL.
UPDATE run
SET options_json = (SELECT t.options_json FROM target t WHERE t.id = run.target_id)
WHERE (SELECT t.provider_instance_id FROM target t WHERE t.id = run.target_id) IS NOT NULL;
