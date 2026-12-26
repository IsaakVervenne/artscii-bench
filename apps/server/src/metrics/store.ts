// Stores a turn's metrics on its `turn` row, after the turn itself is stored.
// Separate from the delivery transaction on purpose: a metric that cannot be read or stored never costs a run
// its output. Calling it again with the same report changes nothing.
import type { TurnMetricsReport } from '@artscii/runner/t3cli/adapter';
import type { Db } from '../db/database.ts';

export interface StoredMetrics {
  /** False when the turn row does not exist (yet). */
  stored: boolean;
  /** Set when the turn used subagents although the run had them off. */
  subagentsWhileOff: boolean;
}

const json = (value: unknown) =>
  value === null || value === undefined ? null : JSON.stringify(value);
const flag = (value: boolean | undefined) => (value === undefined ? null : value ? 1 : 0);

export function recordTurnMetrics(
  db: Db,
  runId: string,
  ordinal: number,
  report: TurnMetricsReport,
): StoredMetrics {
  const s = report.stateDb;
  // T3's own times replace the ones ArtSCII noted around the CLI calls (times per T3 run come
  // from the state DB); the runner's wall time is kept separately in wall_ms. Without a state DB, keep both.
  const changed = db
    .prepare(
      `UPDATE turn SET
         requested_at = coalesce(@requestedAt, requested_at),
         started_at = coalesce(@startedAt, started_at),
         completed_at = coalesce(@completedAt, completed_at),
         wall_ms = coalesce(@wallMs, wall_ms),
         limit_before_json = coalesce(@limitBefore, limit_before_json),
         limit_after_json = coalesce(@limitAfter, limit_after_json),
         tokens_json = coalesce(@tokens, tokens_json),
         tool_counts_json = coalesce(@toolCounts, tool_counts_json),
         web_used = coalesce(@webUsed, web_used),
         subagents_used = coalesce(@subagentsUsed, subagents_used),
         reported_model = coalesce(@reportedModel, reported_model),
         host_config_json = coalesce(@hostConfig, host_config_json),
         reported_options_json = coalesce(@reportedOptions, reported_options_json)
       WHERE run_id = @runId AND ordinal = @ordinal`,
    )
    .run({
      runId,
      ordinal,
      requestedAt: s?.requestedAt ?? null,
      startedAt: s?.startedAt ?? null,
      completedAt: s?.completedAt ?? null,
      wallMs: report.wallMs,
      limitBefore: json(report.limitBefore),
      limitAfter: json(report.limitAfter),
      tokens: json(s?.tokens),
      toolCounts: json(s?.toolCounts),
      webUsed: flag(s?.webUsed),
      subagentsUsed: flag(s?.subagentsUsed),
      reportedModel: s?.reportedModel ?? null,
      hostConfig: json(report.hostConfig),
      reportedOptions: json(s?.reportedOptions),
    }).changes;
  if (changed === 0) return { stored: false, subagentsWhileOff: false };
  const run = db
    .prepare<[string], { subagents_allowed: number }>(
      'SELECT subagents_allowed FROM run WHERE id = ?',
    )
    .get(runId);
  return {
    stored: true,
    subagentsWhileOff: s?.subagentsUsed === true && run?.subagents_allowed === 0,
  };
}
