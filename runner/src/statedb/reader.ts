// Read-only reader of T3's state database for one turn's metrics. It never writes:
// the file is opened read-only with `query_only` on, and closed after each read so the runner holds no lock on
// T3's database between turns. Anything unexpected (file missing, locked, a changed schema) leaves the metrics
// null and the run goes on; the caller logs one warning per kind of problem until a read succeeds again.
import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import type { ToolCounts, TurnTokens } from '@artscii/shared/metrics';
import { TOOL_ITEM_KINDS } from '@artscii/shared/metrics';
import {
  EXPECTED_COLUMNS,
  FAILED_ITEM_STATES,
  SUBAGENT_TOOL,
  TABLES,
  THREAD_RUN_COLUMNS,
  WEB_TOOL_NAMES,
  turnTokenUsageSchema,
  type TurnTokenUsage,
} from './schema.ts';

/** How long a read waits for T3's writer before giving up on this turn's metrics. */
export const STATE_DB_BUSY_MS = 2_000;

export interface StateDbTurnMetrics {
  /** T3's run status (`completed`, `interrupted`, ...). */
  status: string;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  tokens: TurnTokens | null;
  toolCounts: ToolCounts;
  webUsed: boolean;
  subagentsUsed: boolean;
  /** The provider turn's `model`, else the one model `turnTokenUsage` lists. Not proof. */
  reportedModel: string | null;
  /**
   * The model options T3 recorded for this run (`modelSelection.options`), such as `{ effort: 'high' }` or
   * `{ thought_level: 'low' }`; `{}` when T3 recorded none. Null when the run has no `modelSelection` or its options
   * have a shape this reader does not know. What T3 asked the provider for, not proof of what the provider ran.
   */
  reportedOptions: Record<string, string> | null;
}

export type StateDbProblem = 'missing' | 'unreadable' | 'schema' | 'no-run';

export type StateDbRead =
  | { ok: true; metrics: StateDbTurnMetrics }
  | {
      ok: false;
      problem: StateDbProblem;
      detail: string;
      /** True the first time this kind of problem shows since the last good read: log it then, not every turn. */
      fresh: boolean;
    };

/** One T3 run of a thread, as the late watch needs it: when it started and how it ended. */
export interface StateDbThreadRun {
  runId: string;
  ordinal: number;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
}

export type StateDbThreadRuns =
  | { ok: true; runs: StateDbThreadRun[] }
  | { ok: false; problem: Exclude<StateDbProblem, 'no-run'>; detail: string; fresh: boolean };

export interface StateDbReader {
  read(threadId: string, t3RunId: string): StateDbRead;
  /** Every run of the thread, by ordinal; an empty list when T3 has none. Times only, no message text. */
  threadRuns(threadId: string): StateDbThreadRuns;
}

export interface StateDbReaderOptions {
  file: string;
  /** Called once per kind of problem, until a read succeeds again. */
  warn?: (problem: StateDbProblem, detail: string) => void;
  busyTimeoutMs?: number;
}

class SchemaMismatch extends Error {}

interface RunRow {
  status: string;
  /** `json_type` of `$.modelSelection`: SQL NULL when the run has none. */
  selection_type: string | null;
  /** `$.modelSelection.options`, as JSON text; SQL NULL when the key is gone. */
  options: string | null;
  requested_at: string;
  completed_at: string | null;
  started_at: string | null;
  /** `json_type` of `$.startedAt`: `text` or `null` when present, SQL NULL when the key is gone. */
  started_type: string | null;
}

interface ProviderTurnRow {
  started_at: string | null;
  completed_at: string | null;
  usage: string | null;
  usage_type: string | null;
  model: string | null;
  model_type: string | null;
}

interface ItemRow {
  type: string;
  status: string;
  tool_name: string | null;
}

function checkColumns(db: Database.Database): void {
  for (const [table, expected] of Object.entries(EXPECTED_COLUMNS)) {
    const have = new Set(
      (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name),
    );
    if (have.size === 0) throw new SchemaMismatch(`table ${table} is missing`);
    const gone = expected.filter((c) => !have.has(c));
    if (gone.length) throw new SchemaMismatch(`${table} has no column ${gone.join(', ')}`);
  }
}

const sumOf = (usages: TurnTokenUsage[], key: keyof TurnTokenUsage): number | null => {
  const values = usages.map((u) => u[key]).filter((v): v is number => typeof v === 'number');
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
};

/** The least complete status wins: one unavailable provider turn makes the sum unavailable. */
function combinedStatus(usages: TurnTokenUsage[]): string | null {
  const states = new Set(usages.map((u) => u.usageStatus));
  for (const s of ['unavailable', 'partial']) if (states.has(s)) return s;
  return usages[0]?.usageStatus ?? null;
}

function tokensOf(usages: TurnTokenUsage[], providerTurns: number): TurnTokens | null {
  if (usages.length === 0) return null;
  return {
    inputTokens: sumOf(usages, 'inputTokens'),
    cachedInputTokens: sumOf(usages, 'cachedInputTokens'),
    cacheCreationTokens: sumOf(usages, 'cacheCreationTokens'),
    reasoningTokens: sumOf(usages, 'reasoningTokens'),
    outputTokens: sumOf(usages, 'outputTokens'),
    usageStatus: combinedStatus(usages),
    usageScope: usages.find((u) => u.usageScope)?.usageScope ?? null,
    hasSubagents: usages.some((u) => u.hasSubagents),
    models: [...new Set(usages.flatMap((u) => u.models ?? []))],
    providerTurns,
  };
}

function toolCountsOf(items: ItemRow[]): ToolCounts {
  const kinds = new Set<string>(TOOL_ITEM_KINDS);
  const counts: ToolCounts = { total: 0, failed: 0, byKind: {}, byTool: {} };
  for (const item of items) {
    if (!kinds.has(item.type)) continue;
    counts.total++;
    if (FAILED_ITEM_STATES.has(item.status)) counts.failed++;
    counts.byKind[item.type] = (counts.byKind[item.type] ?? 0) + 1;
    if (item.type === 'dynamic_tool') {
      if (typeof item.tool_name !== 'string')
        throw new SchemaMismatch('a dynamic_tool item has no toolName');
      counts.byTool[item.tool_name] = (counts.byTool[item.tool_name] ?? 0) + 1;
    }
  }
  return counts;
}

/** Options on one T3 run, and an upper bound so a changed field cannot flood a report (runner.ts caps it too). */
export const MAX_REPORTED_OPTIONS = 20;

/**
 * `modelSelection.options` as `{ id: value }`. Recorded on 2026-12-03 from a live T3 state DB: an array of
 * `{ id, value }`, the value a string (`effort`, `thought_level`) or a boolean (`fastMode`), and the key left out
 * when no option was sent. Unlike the fields above, an unknown shape gives null instead of a schema problem: the
 * options are one fact among the metrics, and the tokens and times of the turn are still worth keeping.
 */
export function optionsOf(
  selectionType: string | null,
  options: string | null,
): Record<string, string> | null {
  if (selectionType !== 'object') return null;
  if (options === null) return {};
  let list: unknown;
  try {
    list = JSON.parse(options);
  } catch {
    return null;
  }
  if (!Array.isArray(list) || list.length > MAX_REPORTED_OPTIONS) return null;
  const out: Record<string, string> = {};
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null) return null;
    const { id, value } = entry as { id?: unknown; value?: unknown };
    if (typeof id !== 'string' || id.length === 0 || id.length > 100) return null;
    if (typeof value === 'string' && value.length <= 200) out[id] = value;
    else if (typeof value === 'boolean' || typeof value === 'number') out[id] = String(value);
    else return null;
  }
  return out;
}

const sumOrNull = (values: (number | null)[]): number | null => {
  const have = values.filter((v): v is number => v !== null);
  return have.length ? have.reduce((a, b) => a + b, 0) : null;
};

function combinedTokens(list: (TurnTokens | null)[]): TurnTokens | null {
  const have = list.filter((t): t is TurnTokens => t !== null);
  if (have.length === 0) return null;
  const sum = (
    key:
      | 'inputTokens'
      | 'cachedInputTokens'
      | 'cacheCreationTokens'
      | 'reasoningTokens'
      | 'outputTokens',
  ) => sumOrNull(have.map((t) => t[key]));
  const states = new Set(have.map((t) => t.usageStatus));
  // A run without counts makes the sum partial: it is less than the turn spent.
  const usageStatus = states.has('unavailable')
    ? 'unavailable'
    : states.has('partial') || have.length < list.length
      ? 'partial'
      : (have[0]!.usageStatus ?? null);
  return {
    inputTokens: sum('inputTokens'),
    cachedInputTokens: sum('cachedInputTokens'),
    cacheCreationTokens: sum('cacheCreationTokens'),
    reasoningTokens: sum('reasoningTokens'),
    outputTokens: sum('outputTokens'),
    usageStatus,
    usageScope: have.find((t) => t.usageScope)?.usageScope ?? null,
    hasSubagents: have.some((t) => t.hasSubagents === true)
      ? true
      : have.every((t) => t.hasSubagents === null)
        ? null
        : false,
    models: [...new Set(have.flatMap((t) => t.models))],
    providerTurns: have.reduce((a, t) => a + t.providerTurns, 0),
  };
}

function addCounts(into: Record<string, number>, from: Record<string, number>): void {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v;
}

/**
 * The metrics of a turn that spans several T3 runs (the first one, then the runs T3 started itself after a
 * background task), in run order, as one turn's: tokens and tool counts summed, times from the first run's request
 * and start to the last run's end, status and model of the last run, and the options the first run was sent with.
 */
export function combineRunMetrics(runs: StateDbTurnMetrics[]): StateDbTurnMetrics {
  if (runs.length === 0) throw new Error('combineRunMetrics needs at least one run');
  if (runs.length === 1) return runs[0]!;
  const first = runs[0]!;
  const last = runs.at(-1)!;
  const toolCounts: ToolCounts = { total: 0, failed: 0, byKind: {}, byTool: {} };
  for (const r of runs) {
    toolCounts.total += r.toolCounts.total;
    toolCounts.failed += r.toolCounts.failed;
    addCounts(toolCounts.byKind, r.toolCounts.byKind);
    addCounts(toolCounts.byTool, r.toolCounts.byTool);
  }
  return {
    status: last.status,
    requestedAt: first.requestedAt,
    startedAt: first.startedAt,
    completedAt: last.completedAt,
    tokens: combinedTokens(runs.map((r) => r.tokens)),
    toolCounts,
    webUsed: runs.some((r) => r.webUsed),
    subagentsUsed: runs.some((r) => r.subagentsUsed),
    reportedModel: [...runs].reverse().find((r) => r.reportedModel)?.reportedModel ?? null,
    reportedOptions: first.reportedOptions,
  };
}

/** Reads one T3 run. Throws SchemaMismatch for a changed schema; SQLite errors propagate. */
function readRun(db: Database.Database, threadId: string, t3RunId: string): StateDbRead {
  checkColumns(db);
  // json_extract keeps message text and tool output out of this process: only the fields below are read.
  const run = db
    .prepare<[string, string], RunRow>(
      `SELECT status, requested_at, completed_at,
              json_extract(payload_json, '$.startedAt') AS started_at,
              json_type(payload_json, '$.startedAt') AS started_type,
              json_type(payload_json, '$.modelSelection') AS selection_type,
              json_extract(payload_json, '$.modelSelection.options') AS options
       FROM ${TABLES.runs} WHERE run_id = ? AND thread_id = ?`,
    )
    .get(t3RunId, threadId);
  if (!run) {
    return {
      ok: false,
      problem: 'no-run',
      detail: `T3's state DB has no run ${t3RunId} in thread ${threadId}`,
      fresh: false,
    };
  }
  if (run.started_type === null) throw new SchemaMismatch('a run payload has no startedAt');
  if (run.started_type !== 'text' && run.started_type !== 'null')
    throw new SchemaMismatch(`a run's startedAt is ${run.started_type}, not text`);

  const turns = db
    .prepare<[string], ProviderTurnRow>(
      `SELECT pt.started_at, pt.completed_at,
              json_extract(pt.payload_json, '$.turnTokenUsage') AS usage,
              json_type(pt.payload_json, '$.turnTokenUsage') AS usage_type,
              json_extract(pt.payload_json, '$.model') AS model,
              json_type(pt.payload_json, '$.model') AS model_type
       FROM ${TABLES.providerTurns} pt
       JOIN ${TABLES.attempts} a ON a.attempt_id = pt.run_attempt_id
       WHERE a.run_id = ?
       ORDER BY a.attempt_ordinal, pt.ordinal`,
    )
    .all(t3RunId);
  const usages: TurnTokenUsage[] = [];
  let reportedModel: string | null = null;
  for (const t of turns) {
    if (t.usage_type !== null) {
      if (t.usage_type !== 'object' || t.usage === null)
        throw new SchemaMismatch(`turnTokenUsage is ${t.usage_type}, not an object`);
      const parsed = turnTokenUsageSchema.safeParse(JSON.parse(t.usage));
      if (!parsed.success) {
        throw new SchemaMismatch(
          `turnTokenUsage does not match: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      usages.push(parsed.data);
    }
    if (t.model_type !== null && t.model_type !== 'text')
      throw new SchemaMismatch(`a provider turn's model is ${t.model_type}, not text`);
    if (t.model) reportedModel = t.model;
  }
  const tokens = tokensOf(usages, turns.length);
  if (!reportedModel && tokens?.models.length === 1) reportedModel = tokens.models[0]!;

  const items = db
    .prepare<[string], ItemRow>(
      `SELECT type, status,
              CASE WHEN type = 'dynamic_tool' THEN json_extract(payload_json, '$.toolName') END AS tool_name
       FROM ${TABLES.items} WHERE run_id = ?`,
    )
    .all(t3RunId);
  const toolCounts = toolCountsOf(items);
  const tools = Object.keys(toolCounts.byTool);

  return {
    ok: true,
    metrics: {
      status: run.status,
      requestedAt: run.requested_at,
      startedAt: run.started_at,
      completedAt: run.completed_at,
      tokens,
      toolCounts,
      webUsed: (toolCounts.byKind.web_search ?? 0) > 0 || tools.some((n) => WEB_TOOL_NAMES.has(n)),
      subagentsUsed:
        (toolCounts.byKind.subagent ?? 0) > 0 ||
        tools.some((n) => SUBAGENT_TOOL.test(n)) ||
        tokens?.hasSubagents === true,
      reportedModel,
      reportedOptions: optionsOf(run.selection_type, run.options),
    },
  };
}

interface ThreadRunRow {
  run_id: string;
  ordinal: number;
  status: string;
  completed_at: string | null;
  started_at: string | null;
  started_type: string | null;
}

/** Lists a thread's runs. Throws SchemaMismatch for a changed schema; SQLite errors propagate. */
function readThreadRuns(db: Database.Database, threadId: string): StateDbThreadRun[] {
  const have = new Set(
    (db.pragma(`table_info(${TABLES.runs})`) as { name: string }[]).map((c) => c.name),
  );
  if (have.size === 0) throw new SchemaMismatch(`table ${TABLES.runs} is missing`);
  const gone = THREAD_RUN_COLUMNS.filter((c) => !have.has(c));
  if (gone.length) throw new SchemaMismatch(`${TABLES.runs} has no column ${gone.join(', ')}`);
  const rows = db
    .prepare<[string], ThreadRunRow>(
      `SELECT run_id, ordinal, status, completed_at,
              json_extract(payload_json, '$.startedAt') AS started_at,
              json_type(payload_json, '$.startedAt') AS started_type
       FROM ${TABLES.runs} WHERE thread_id = ? ORDER BY ordinal`,
    )
    .all(threadId);
  return rows.map((r) => {
    if (typeof r.ordinal !== 'number') throw new SchemaMismatch('a run ordinal is not a number');
    if (r.started_type !== null && r.started_type !== 'text' && r.started_type !== 'null')
      throw new SchemaMismatch(`a run's startedAt is ${r.started_type}, not text`);
    return {
      runId: r.run_id,
      ordinal: r.ordinal,
      status: r.status,
      // A payload without the key reads as "not known", which the late watch treats like a missing time.
      startedAt: r.started_at,
      completedAt: r.completed_at,
    };
  });
}

export function createStateDbReader(options: StateDbReaderOptions): StateDbReader {
  const { file } = options;
  const busyMs = options.busyTimeoutMs ?? STATE_DB_BUSY_MS;
  const warned = new Set<StateDbProblem>();

  function fail(problem: StateDbProblem, detail: string): StateDbRead {
    const fresh = !warned.has(problem);
    if (fresh) {
      warned.add(problem);
      options.warn?.(problem, detail);
    }
    return { ok: false, problem, detail, fresh };
  }

  type Failed = {
    ok: false;
    problem: Exclude<StateDbProblem, 'no-run'>;
    detail: string;
    fresh: boolean;
  };

  /**
   * Opens the file read-only for one query and turns every problem into a logged-once failure. Only an `ok` answer
   * counts as a good read that clears the warnings (a run the DB does not have is not one).
   */
  function withDb<T extends { ok: boolean }>(query: (db: Database.Database) => T): T | Failed {
    if (!existsSync(file)) {
      return fail(
        'missing',
        `T3's state DB ${file} does not exist; turn metrics from it stay empty`,
      ) as Failed;
    }
    let db: Database.Database | null = null;
    try {
      db = new Database(file, { readonly: true, fileMustExist: true, timeout: busyMs });
      db.pragma('query_only = ON');
      const result = query(db);
      if (result.ok) warned.clear();
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof SchemaMismatch || /malformed JSON/i.test(message)) {
        return fail(
          'schema',
          `T3's state DB does not have the expected schema (${message}); a T3 update may have changed ` +
            'it. Turn metrics from it stay empty until runner/src/statedb/schema.ts is updated.',
        ) as Failed;
      }
      return fail(
        'unreadable',
        `T3's state DB could not be read (${message}); turn metrics from it stay empty`,
      ) as Failed;
    } finally {
      db?.close();
    }
  }

  return {
    read(threadId, t3RunId) {
      const result = withDb((db) => readRun(db, threadId, t3RunId));
      return !result.ok && result.problem === 'no-run'
        ? fail(result.problem, result.detail)
        : result;
    },
    threadRuns(threadId) {
      return withDb((db) => ({ ok: true as const, runs: readThreadRuns(db, threadId) }));
    },
  };
}
