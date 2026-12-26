// A small T3 state database for tests, built from the recorded schema (fixtures/statedb-schema.sql) with made-up
// ids and token counts in the shape of a recorded turn. No real data: no prompts, no
// messages, no paths.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const SCHEMA = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'statedb-schema.sql',
);

export const FIXTURE_THREAD = 'mcp:00000000-0000-4000-8000-000000000001';
export const fixtureRunId = (threadId: string, ordinal: number) =>
  `run:thread:${encodeURIComponent(threadId)}:ordinal:${ordinal}`;

/** One `claude-haiku-5-5` turn. */
export const TURN_USAGE = {
  usageScope: 'main_agent',
  cachedInputTokens: 80000,
  cacheCreationTokens: 30000,
  reasoningTokens: 149,
  hasSubagents: false,
  models: ['claude-haiku-5-5'],
  otherUsage: { inputTokens: 0, outputTokens: 0 },
  usageStatus: 'complete',
  inputTokens: 110004,
  outputTokens: 432,
};

export interface FixtureItem {
  type: string;
  status?: string;
  toolName?: string;
}

export interface FixtureRun {
  threadId?: string;
  ordinal?: number;
  status?: string;
  requestedAt?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  /** One provider turn per entry; `usage: undefined` leaves `turnTokenUsage` out. */
  providerTurns?: { usage?: unknown; model?: string; startedAt?: string; completedAt?: string }[];
  items?: FixtureItem[];
  /** Replaces the run's payload, to test a changed schema. */
  runPayload?: Record<string, unknown>;
  /** Replaces the default payload's `modelSelection`; null leaves the key out. */
  modelSelection?: unknown;
}

export function buildStateDb(file: string): Database.Database {
  const db = new Database(file);
  // No fsync from the fixture writer. With SQLite's default `synchronous = FULL`, every commit syncs the WAL
  // and the last close syncs its checkpoint; `addRun` commits each row on its own, so a test with two runs waited
  // for the disk some 18 times, which took 12 s on capture-host's busy loop disk. Syncing only decides when the bytes
  // reach the disk, not what goes into the WAL or the main file, nor when SQLite checkpoints, so the WAL tests still
  // test what they claim. Set before the switch to WAL, which syncs too.
  db.pragma('synchronous = OFF');
  db.pragma('journal_mode = WAL');
  db.exec(readFileSync(SCHEMA, 'utf8'));
  return db;
}

/** Adds one T3 run with its attempt, provider turns and items; returns the run id. */
export function addRun(db: Database.Database, run: FixtureRun = {}): string {
  const threadId = run.threadId ?? FIXTURE_THREAD;
  const ordinal = run.ordinal ?? 1;
  const runId = fixtureRunId(threadId, ordinal);
  const requestedAt = run.requestedAt ?? '2026-11-27T10:00:00.100Z';
  const startedAt = run.startedAt === undefined ? '2026-11-27T10:00:00.250Z' : run.startedAt;
  const completedAt = run.completedAt === undefined ? '2026-11-27T10:00:10.200Z' : run.completedAt;
  const status = run.status ?? 'completed';
  const providerThreadId = `provider-thread:${ordinal}`;
  const attemptId = `attempt:${runId}:1`;
  const modelSelection =
    run.modelSelection === undefined
      ? { instanceId: 'claudeAgent_claude_3', model: 'claude-haiku-5-5', options: [] }
      : run.modelSelection;
  const payload = run.runPayload ?? {
    id: runId,
    threadId,
    ordinal,
    providerInstanceId: 'claudeAgent_claude_3',
    ...(modelSelection === null ? {} : { modelSelection }),
    providerThreadId,
    userMessageId: `message:${ordinal}`,
    rootNodeId: `node:${ordinal}`,
    activeAttemptId: attemptId,
    status,
    queuePosition: null,
    requestedAt,
    startedAt,
    completedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  db.prepare(
    `INSERT INTO orchestration_v2_projection_runs
       (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json,
        provider_instance_id)
     VALUES (?, ?, ?, 'claudeAgent', ?, ?, ?, ?, ?, 'claudeAgent_claude_3')`,
  ).run(
    runId,
    threadId,
    ordinal,
    providerThreadId,
    status,
    requestedAt,
    completedAt,
    JSON.stringify(payload),
  );
  db.prepare(
    `INSERT INTO orchestration_v2_projection_run_attempts
       (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status,
        payload_json)
     VALUES (?, ?, ?, 1, ?, 'claudeAgent', ?, ?, '{}')`,
  ).run(attemptId, threadId, runId, `node:${ordinal}`, providerThreadId, status);

  const turns = run.providerTurns ?? [{ usage: TURN_USAGE }];
  turns.forEach((t, i) => {
    const turnPayload: Record<string, unknown> = {
      id: `provider-turn:${runId}:${i}`,
      providerThreadId,
      nodeId: `node:${ordinal}`,
      runAttemptId: attemptId,
      ordinal: i,
      status,
      startedAt: t.startedAt ?? startedAt,
      completedAt: t.completedAt ?? completedAt,
    };
    if (t.usage !== undefined) turnPayload.turnTokenUsage = t.usage;
    if (t.model !== undefined) turnPayload.model = t.model;
    db.prepare(
      `INSERT INTO orchestration_v2_projection_provider_turns
         (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, started_at,
          completed_at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `provider-turn:${runId}:${i}`,
      threadId,
      providerThreadId,
      `node:${ordinal}`,
      attemptId,
      ordinal * 10 + i,
      status,
      t.startedAt ?? startedAt,
      t.completedAt ?? completedAt,
      JSON.stringify(turnPayload),
    );
  });

  const items = run.items ?? [
    { type: 'user_message' },
    { type: 'reasoning' },
    { type: 'dynamic_tool', toolName: 'Read' },
    { type: 'command_execution' },
    { type: 'file_change' },
    { type: 'assistant_message' },
    { type: 'checkpoint' },
  ];
  items.forEach((item, i) => {
    const itemPayload: Record<string, unknown> = {
      id: `item:${runId}:${i}`,
      threadId,
      runId,
      type: item.type,
      status: item.status ?? 'completed',
    };
    if (item.toolName !== undefined) itemPayload.toolName = item.toolName;
    db.prepare(
      `INSERT INTO orchestration_v2_projection_turn_items
         (turn_item_id, thread_id, run_id, node_id, provider_thread_id, ordinal, type, status, updated_at,
          payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `item:${runId}:${i}`,
      threadId,
      runId,
      `node:${ordinal}`,
      providerThreadId,
      i,
      item.type,
      item.status ?? 'completed',
      completedAt ?? requestedAt,
      JSON.stringify(itemPayload),
    );
  });
  return runId;
}
