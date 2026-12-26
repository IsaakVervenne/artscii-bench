// The metrics of the turn behind one output, for the output view.
import { hostConfigSchema } from '@artscii/shared/host-config';
import {
  optionsSchema,
  toolCountsSchema,
  turnLimitSchema,
  turnTokensSchema,
  type TurnMetricsView,
} from '@artscii/shared/metrics';
import type { Db } from '../db/database.ts';
import { countedRun } from '../runs/counted.ts';

interface Row {
  output_id: string;
  turn_id: string;
  requested_at: string;
  started_at: string | null;
  completed_at: string | null;
  wall_ms: number | null;
  limit_before_json: string | null;
  limit_after_json: string | null;
  tokens_json: string | null;
  tool_counts_json: string | null;
  web_used: number | null;
  subagents_used: number | null;
  reported_model: string | null;
  host_config_json: string | null;
  reported_options_json: string | null;
  collected_late_at: string | null;
  run_options_json: string | null;
  web_allowed: number;
  subagents_allowed: number;
  account_id: string | null;
  host_kind: 't3' | 'manual';
}

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/** A stored JSON column, or null when it is empty or no longer matches its schema. */
function parsed<T>(schema: Schema<T>, text: string | null): T | null {
  if (text === null) return null;
  try {
    const result = schema.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

const bool = (v: number | null) => (v === null ? null : v === 1);

/**
 * Whether no other counted turn on the same account overlapped this one in time, so the limit change before and
 * after is this turn's alone. A run flagged as entered by mistake did not happen, so it does
 * not count as overlapping.
 */
function ranAlone(db: Db, row: Row): boolean | null {
  if (row.account_id === null || row.completed_at === null) return null;
  const overlapping = db
    .prepare<[{ account: string; turn: string; start: string; end: string }], { n: number }>(
      `SELECT count(*) AS n
       FROM turn t
       JOIN run r ON r.id = t.run_id
       JOIN target tg ON tg.id = r.target_id
       WHERE tg.account_id = @account AND t.id <> @turn AND ${countedRun('r')}
         AND t.requested_at < @end AND coalesce(t.completed_at, t.requested_at) > @start`,
    )
    .get({
      account: row.account_id,
      turn: row.turn_id,
      start: row.requested_at,
      end: row.completed_at,
    });
  return (overlapping?.n ?? 0) === 0;
}

export function turnMetricsForOutput(db: Db, outputId: string): TurnMetricsView | undefined {
  // One output by id; a flagged run's output still opens, so this reads its run without countedRun.
  const row = db
    .prepare<[string], Row>(
      `SELECT o.id AS output_id, t.id AS turn_id, t.requested_at, t.started_at, t.completed_at, t.wall_ms,
              t.limit_before_json, t.limit_after_json, t.tokens_json, t.tool_counts_json, t.web_used,
              t.subagents_used, t.reported_model, t.host_config_json, t.reported_options_json,
              t.collected_late_at, r.options_json AS run_options_json, r.web_allowed, r.subagents_allowed,
              tg.account_id, h.kind AS host_kind
       FROM output o
       JOIN turn t ON t.id = o.turn_id
       JOIN run r ON r.id = o.run_id
       JOIN target tg ON tg.id = r.target_id
       JOIN host h ON h.id = tg.host_id
       WHERE o.id = ?`,
    )
    .get(outputId);
  if (!row) return undefined;
  const webUsed = bool(row.web_used);
  const subagentsUsed = bool(row.subagents_used);
  return {
    outputId: row.output_id,
    turnId: row.turn_id,
    hostKind: row.host_kind,
    requestedAt: row.requested_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    wallMs: row.wall_ms,
    limitBefore: parsed(turnLimitSchema, row.limit_before_json),
    limitAfter: parsed(turnLimitSchema, row.limit_after_json),
    ranAloneOnAccount: ranAlone(db, row),
    tokens: parsed(turnTokensSchema, row.tokens_json),
    toolCounts: parsed(toolCountsSchema, row.tool_counts_json),
    webUsed,
    subagentsUsed,
    reportedModel: row.reported_model,
    hostConfig: parsed(hostConfigSchema, row.host_config_json),
    requestedOptions: parsed(optionsSchema, row.run_options_json),
    reportedOptions: parsed(optionsSchema, row.reported_options_json),
    webAllowed: row.web_allowed === 1,
    subagentsAllowed: row.subagents_allowed === 1,
    subagentsWhileOff: subagentsUsed === true && row.subagents_allowed === 0,
    webWhileOff: webUsed === true && row.web_allowed === 0,
    collectedLateAt: row.collected_late_at,
  };
}
