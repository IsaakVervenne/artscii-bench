// Turn metrics: wall time and limits measured by the runner, and times, tokens
// and tool use read from T3's state database. Every field a source cannot provide stays null.
import { z } from 'zod';
import type { HostConfig } from './host-config.ts';
import { OUTPUTS_PATH } from './runs.ts';

/** `turnTokenUsage` from T3's state DB, as stored in `turn.tokens_json`. Counts T3 did not give are null. */
export const turnTokensSchema = z.object({
  /** Includes the cached tokens: the cached and the cache creation counts are part of it. */
  inputTokens: z.number().nullable(),
  cachedInputTokens: z.number().nullable(),
  cacheCreationTokens: z.number().nullable(),
  reasoningTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  /** `complete`, `partial` or `unavailable` (an interrupted turn has no counts). */
  usageStatus: z.string().nullable(),
  usageScope: z.string().nullable(),
  hasSubagents: z.boolean().nullable(),
  /** Claude lists the models it used; Antigravity does not. */
  models: z.array(z.string()),
  /** How many provider turns were summed; T3 has shown one per run so far. */
  providerTurns: z.int().min(0),
});
export type TurnTokens = z.infer<typeof turnTokensSchema>;

/** A model options map as stored in `run.options_json` and `turn.reported_options_json`. */
export const optionsSchema = z.record(z.string(), z.string());

/** Typed turn items that count as tool use. Messages, reasoning and checkpoints do not. */
export const TOOL_ITEM_KINDS = [
  'command_execution',
  'file_change',
  'dynamic_tool',
  'web_search',
  'file_search',
  'subagent',
] as const;
export type ToolItemKind = (typeof TOOL_ITEM_KINDS)[number];

/** `turn.tool_counts_json`. */
export const toolCountsSchema = z.object({
  total: z.int().min(0),
  /** Items T3 ended as `failed`, `cancelled` or `interrupted`. */
  failed: z.int().min(0),
  byKind: z.record(z.string(), z.int().min(0)),
  /** `dynamic_tool` items by `toolName` (`Read`, `mcp__t3-code__delegate_task`, ...). */
  byTool: z.record(z.string(), z.int().min(0)),
});
export type ToolCounts = z.infer<typeof toolCountsSchema>;

const windowSchema = z.object({ usedPercent: z.number(), resetsAt: z.string().nullable() });

/** One account's usage windows at one moment, as `turn.limit_before_json` and `limit_after_json` hold them. */
export const turnLimitSchema = z.object({
  /** When T3 last wrote the cache; it refreshes every few minutes, so "after" can predate the turn's end. */
  checkedAt: z.string().nullable(),
  fiveHour: windowSchema.nullable(),
  week: windowSchema.nullable(),
  /** Why there are no windows (`unsupported` for DeepSeek, no `usageLimits` for Antigravity). */
  unavailable: z.string().nullable(),
});
export type TurnLimit = z.infer<typeof turnLimitSchema>;

/** What `GET /api/outputs/:id/metrics` returns: the metrics of the turn that produced the output. */
export interface TurnMetricsView {
  outputId: string;
  turnId: string;
  hostKind: 't3' | 'manual';
  /** Requested, started and completed, from T3's state DB where it gave them. */
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  /** Measured by the runner from start or send until the turn settled. */
  wallMs: number | null;
  limitBefore: TurnLimit | null;
  limitAfter: TurnLimit | null;
  /**
   * Whether no other turn on the same account overlapped this one, so the limit change is this turn's alone. Null when the target has no account.
   */
  ranAloneOnAccount: boolean | null;
  tokens: TurnTokens | null;
  toolCounts: ToolCounts | null;
  webUsed: boolean | null;
  subagentsUsed: boolean | null;
  reportedModel: string | null;
  /** The host's global agent config when the turn was sent; null when not recorded. */
  hostConfig: HostConfig | null;
  /**
   * The options the run was sent to `t3` with (`run.options_json`): `{}` is the provider's default, null a
   * run without a T3 call. A follow-up turn sends none of its own, so this is the run's, not the turn's.
   */
  requestedOptions: Record<string, string> | null;
  /** The options T3 recorded for this turn; null when not known. Never derived from the model slug. */
  reportedOptions: Record<string, string> | null;
  webAllowed: boolean;
  subagentsAllowed: boolean;
  /** Plan section 7: a run that used subagents while they were off is flagged. */
  subagentsWhileOff: boolean;
  /** The same for web search; shown, never a failure. */
  webWhileOff: boolean;
  /**
   * When the runner collected this turn's answer after it had abandoned the turn past its timeout; null for a
   * turn that finished in time.
   */
  collectedLateAt: string | null;
}

/**
 * The options a run asked for whose value T3 recorded differently, or not at all. Options T3 recorded on
 * its own (`fastMode false`) are no difference, and neither is a provider default T3 filled in: the run asked for
 * nothing there. Empty when either side is unknown.
 */
export function optionsDiffer(
  requested: Record<string, string> | null,
  reported: Record<string, string> | null,
): string[] {
  if (!requested || !reported) return [];
  return Object.keys(requested).filter((id) => reported[id] !== requested[id]);
}

export function outputMetricsApiPath(outputId: string): string {
  return `${OUTPUTS_PATH}/${encodeURIComponent(outputId)}/metrics`;
}
