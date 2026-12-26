// What the reader expects of T3's state database (`~/.t3/userdata/statev2.sqlite`). The database is internal to
// T3 and a nightly can change it, so the reader checks these tables, columns and JSON fields
// before it trusts a number. Recorded from `t3 v0.1.13-nightly.20261125.5258` and re-checked on 2026-11-27
// against a live database, read-only (`runner/test/fixtures/statedb-schema.sql` has the tables).
import path from 'node:path';
import { z } from 'zod';

export function stateDbPath(t3Home: string): string {
  return path.join(t3Home, 'userdata', 'statev2.sqlite');
}

export const TABLES = {
  runs: 'orchestration_v2_projection_runs',
  attempts: 'orchestration_v2_projection_run_attempts',
  providerTurns: 'orchestration_v2_projection_provider_turns',
  items: 'orchestration_v2_projection_turn_items',
} as const;

/** Only the columns the reader uses; T3 adding columns is fine, dropping or renaming one is not. */
export const EXPECTED_COLUMNS: Record<(typeof TABLES)[keyof typeof TABLES], readonly string[]> = {
  [TABLES.runs]: ['run_id', 'thread_id', 'status', 'requested_at', 'completed_at', 'payload_json'],
  [TABLES.attempts]: ['attempt_id', 'run_id', 'attempt_ordinal'],
  [TABLES.providerTurns]: [
    'provider_turn_id',
    'run_attempt_id',
    'ordinal',
    'started_at',
    'completed_at',
    'payload_json',
  ],
  [TABLES.items]: ['run_id', 'type', 'status', 'payload_json'],
};

/**
 * The run columns the late watch reads to list a thread's runs: `ordinal` orders them. Checked only by
 * `threadRuns`, so a T3 that drops `ordinal` stops the late watch's later-run rule, not every turn's metrics.
 */
export const THREAD_RUN_COLUMNS = [
  'run_id',
  'thread_id',
  'ordinal',
  'status',
  'completed_at',
  'payload_json',
];

/**
 * `payload_json.turnTokenUsage` of a provider turn. `hasSubagents` and `usageStatus` were in every one of the
 * 776 recorded usages; the counts are missing when `usageStatus` is `unavailable`. `otherUsage` is left out:
 * on a recorded second turn it repeated the first turn's totals, and what it means is unclear.
 */
export const turnTokenUsageSchema = z.object({
  inputTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  cacheCreationTokens: z.number().optional(),
  reasoningTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  hasSubagents: z.boolean(),
  usageStatus: z.string(),
  usageScope: z.string().optional(),
  models: z.array(z.string()).optional(),
});
export type TurnTokenUsage = z.infer<typeof turnTokenUsageSchema>;

/** Item states that mean the tool call did not succeed. */
export const FAILED_ITEM_STATES = new Set(['failed', 'cancelled', 'interrupted']);

/**
 * Tool names that mean web access. T3 types Claude's searches as `web_search` items (all 44 recorded ones came from
 * `claudeAgent`); a fetch can still come through as a tool call. Antigravity's web tool names are not verified.
 */
export const WEB_TOOL_NAMES = new Set(['WebSearch', 'WebFetch']);

/**
 * A `dynamic_tool` that starts another agent: T3's own `delegate_task` over MCP. Claude's native subagents
 * arrive as `subagent` items instead (origin `provider_native`).
 */
export const SUBAGENT_TOOL = /(^|__)delegate_task$/;
