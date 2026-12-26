import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addRun,
  buildStateDb,
  TURN_USAGE,
  FIXTURE_THREAD,
  fixtureRunId,
} from '../../test/statedb-fixture.ts';
import {
  combineRunMetrics,
  createStateDbReader,
  type StateDbProblem,
  type StateDbTurnMetrics,
} from './reader.ts';

describe('state DB reader against a fixture database', () => {
  let dir: string;
  let file: string;
  let db: Database.Database;
  let warnings: { problem: StateDbProblem; detail: string }[];
  const reader = () =>
    createStateDbReader({
      file,
      warn: (problem, detail) => warnings.push({ problem, detail }),
      busyTimeoutMs: 100,
    });

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'artscii-statedb-'));
    file = path.join(dir, 'statev2.sqlite');
    db = buildStateDb(file);
    warnings = [];
  });
  afterEach(() => {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads times, tokens, tool counts and the reported model of one turn', () => {
    const runId = addRun(db);
    const read = reader().read(FIXTURE_THREAD, runId);
    expect(read).toEqual({
      ok: true,
      metrics: {
        status: 'completed',
        requestedAt: '2026-11-27T10:00:00.100Z',
        startedAt: '2026-11-27T10:00:00.250Z',
        completedAt: '2026-11-27T10:00:10.200Z',
        tokens: {
          inputTokens: 110004,
          cachedInputTokens: 80000,
          cacheCreationTokens: 30000,
          reasoningTokens: 149,
          outputTokens: 432,
          usageStatus: 'complete',
          usageScope: 'main_agent',
          hasSubagents: false,
          models: ['claude-haiku-5-5'],
          providerTurns: 1,
        },
        toolCounts: {
          total: 3,
          failed: 0,
          byKind: { dynamic_tool: 1, command_execution: 1, file_change: 1 },
          byTool: { Read: 1 },
        },
        webUsed: false,
        subagentsUsed: false,
        reportedModel: 'claude-haiku-5-5',
        reportedOptions: {},
      },
    });
    expect(warnings).toEqual([]);
  });

  // Shapes recorded from T3's state DB on studio on 2026-12-03.
  it('reads the options T3 recorded for a Claude and an Antigravity run', () => {
    const claude = addRun(db, {
      ordinal: 1,
      modelSelection: {
        instanceId: 'claudeAgent_claude_3',
        model: 'claude-opus-5-5',
        options: [
          { id: 'effort', value: 'high' },
          { id: 'fastMode', value: false },
        ],
      },
    });
    const antigravity = addRun(db, {
      ordinal: 2,
      modelSelection: {
        instanceId: 'antigravity',
        model: 'gemini-4-neon',
        options: [{ id: 'thought_level', value: 'low' }],
      },
      providerTurns: [{ usage: TURN_USAGE, model: 'gemini-4-neon-low' }],
    });
    const r = reader();
    const c = r.read(FIXTURE_THREAD, claude);
    expect(c.ok && c.metrics.reportedOptions).toEqual({ effort: 'high', fastMode: 'false' });
    const a = r.read(FIXTURE_THREAD, antigravity);
    // The options come from the run's modelSelection, never from the `-low` in the reported model.
    expect(a.ok && a.metrics).toMatchObject({
      reportedModel: 'gemini-4-neon-low',
      reportedOptions: { thought_level: 'low' },
    });
  });

  it('reads no options as {}, no modelSelection as unknown, and keeps the metrics when options look odd', () => {
    const none = addRun(db, {
      ordinal: 1,
      modelSelection: { instanceId: 'claudeAgent_claude_5', model: 'claude-haiku-5-5' },
    });
    const noSelection = addRun(db, { ordinal: 2, modelSelection: null });
    const odd = addRun(db, {
      ordinal: 3,
      modelSelection: { instanceId: 'x', model: 'y', options: { effort: 'high' } },
    });
    const oddValue = addRun(db, {
      ordinal: 4,
      modelSelection: { instanceId: 'x', model: 'y', options: [{ id: 'effort', value: { a: 1 } }] },
    });
    const r = reader();
    const n = r.read(FIXTURE_THREAD, none);
    expect(n.ok && n.metrics.reportedOptions).toEqual({});
    const s = r.read(FIXTURE_THREAD, noSelection);
    expect(s.ok && s.metrics.reportedOptions).toBeNull();
    for (const runId of [odd, oddValue]) {
      const o = r.read(FIXTURE_THREAD, runId);
      expect(o.ok && o.metrics).toMatchObject({ reportedOptions: null, status: 'completed' });
      expect(o.ok && o.metrics.tokens?.inputTokens).toBe(110004);
    }
    expect(warnings).toEqual([]);
  });

  it('reads only the asked run of the asked thread', () => {
    addRun(db, { ordinal: 1, items: [{ type: 'web_search' }] });
    const second = addRun(db, { ordinal: 2, items: [{ type: 'command_execution' }] });
    const read = reader().read(FIXTURE_THREAD, second);
    expect(read.ok && read.metrics.toolCounts.byKind).toEqual({ command_execution: 1 });
    expect(read.ok && read.metrics.webUsed).toBe(false);
    expect(reader().read('mcp:another-thread', second)).toMatchObject({
      ok: false,
      problem: 'no-run',
    });
  });

  it("lists a thread's runs by ordinal with their times, for the late watch", () => {
    addRun(db, {
      ordinal: 2,
      startedAt: '2026-11-28T09:00:00.000Z',
      completedAt: null,
      status: 'running',
    });
    addRun(db, { ordinal: 1, completedAt: '2026-11-27T10:30:00.000Z' });
    addRun(db, { threadId: 'mcp:another-thread', ordinal: 1 });
    expect(reader().threadRuns(FIXTURE_THREAD)).toEqual({
      ok: true,
      runs: [
        {
          runId: fixtureRunId(FIXTURE_THREAD, 1),
          ordinal: 1,
          status: 'completed',
          startedAt: '2026-11-27T10:00:00.250Z',
          completedAt: '2026-11-27T10:30:00.000Z',
        },
        {
          runId: fixtureRunId(FIXTURE_THREAD, 2),
          ordinal: 2,
          status: 'running',
          startedAt: '2026-11-28T09:00:00.000Z',
          completedAt: null,
        },
      ],
    });
    expect(reader().threadRuns('mcp:no-such-thread')).toEqual({ ok: true, runs: [] });
  });

  it('refuses to list runs without an ordinal column, and reports a missing file', () => {
    addRun(db);
    db.exec('ALTER TABLE orchestration_v2_projection_runs RENAME COLUMN ordinal TO position');
    expect(reader().threadRuns(FIXTURE_THREAD)).toMatchObject({ ok: false, problem: 'schema' });
    db.close();
    rmSync(file, { force: true });
    expect(reader().threadRuns(FIXTURE_THREAD)).toMatchObject({ ok: false, problem: 'missing' });
  });

  it('sees web use in web_search items and web tools', () => {
    const search = addRun(db, { ordinal: 1, items: [{ type: 'web_search' }] });
    const fetch = addRun(db, {
      ordinal: 2,
      items: [{ type: 'dynamic_tool', toolName: 'WebFetch' }],
    });
    const r = reader();
    expect(r.read(FIXTURE_THREAD, search)).toMatchObject({ ok: true, metrics: { webUsed: true } });
    expect(r.read(FIXTURE_THREAD, fetch)).toMatchObject({ ok: true, metrics: { webUsed: true } });
  });

  it('sees subagents in subagent items, delegate_task calls and hasSubagents', () => {
    const r = reader();
    const native = addRun(db, { ordinal: 1, items: [{ type: 'subagent', status: 'failed' }] });
    const delegated = addRun(db, {
      ordinal: 2,
      items: [{ type: 'dynamic_tool', toolName: 'mcp__t3-code__delegate_task' }],
    });
    const usage = addRun(db, {
      ordinal: 3,
      items: [],
      providerTurns: [{ usage: { ...TURN_USAGE, hasSubagents: true } }],
    });
    const none = addRun(db, { ordinal: 4 });
    for (const runId of [native, delegated, usage]) {
      expect(r.read(FIXTURE_THREAD, runId)).toMatchObject({
        ok: true,
        metrics: { subagentsUsed: true },
      });
    }
    expect(r.read(FIXTURE_THREAD, none)).toMatchObject({
      ok: true,
      metrics: { subagentsUsed: false },
    });
    const failed = r.read(FIXTURE_THREAD, native);
    expect(failed.ok && failed.metrics.toolCounts).toMatchObject({ total: 1, failed: 1 });
  });

  it('keeps an interrupted turn without counts as unavailable, and a turn without usage as null', () => {
    const interrupted = addRun(db, {
      ordinal: 1,
      status: 'interrupted',
      providerTurns: [
        {
          usage: {
            usageScope: 'main_agent',
            hasSubagents: false,
            models: ['claude-haiku-5-5'],
            usageStatus: 'unavailable',
          },
        },
      ],
    });
    const noUsage = addRun(db, { ordinal: 2, providerTurns: [{}] });
    const noTurn = addRun(db, { ordinal: 3, providerTurns: [], startedAt: null });
    const r = reader();
    const a = r.read(FIXTURE_THREAD, interrupted);
    expect(a.ok && a.metrics.status).toBe('interrupted');
    expect(a.ok && a.metrics.tokens).toMatchObject({
      inputTokens: null,
      outputTokens: null,
      usageStatus: 'unavailable',
    });
    const b = r.read(FIXTURE_THREAD, noUsage);
    expect(b.ok && b.metrics.tokens).toBeNull();
    const c = r.read(FIXTURE_THREAD, noTurn);
    expect(c.ok && c.metrics).toMatchObject({ tokens: null, startedAt: null, reportedModel: null });
  });

  it('sums several provider turns and prefers the provider turn model', () => {
    const runId = addRun(db, {
      providerTurns: [
        { usage: TURN_USAGE, model: 'claude-haiku-5-5' },
        { usage: { ...TURN_USAGE, usageStatus: 'partial', models: ['claude-sonnet-5-5'] } },
      ],
    });
    const read = reader().read(FIXTURE_THREAD, runId);
    expect(read.ok && read.metrics.tokens).toMatchObject({
      inputTokens: 2 * 110004,
      outputTokens: 864,
      usageStatus: 'partial',
      models: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
      providerTurns: 2,
    });
    expect(read.ok && read.metrics.reportedModel).toBe('claude-haiku-5-5');
  });

  it('leaves the metrics empty with one warning when the schema changed', () => {
    const runId = addRun(db);
    db.exec(
      'ALTER TABLE orchestration_v2_projection_provider_turns RENAME COLUMN run_attempt_id TO attempt_ref',
    );
    const r = reader();
    const first = r.read(FIXTURE_THREAD, runId);
    const second = r.read(FIXTURE_THREAD, runId);
    expect(first).toMatchObject({ ok: false, problem: 'schema' });
    expect(second).toMatchObject({ ok: false, problem: 'schema' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.detail).toMatch(/run_attempt_id/);
  });

  it('refuses JSON fields that changed shape', () => {
    const r = reader();
    const noStartedAt = addRun(db, { ordinal: 1, runPayload: { id: 'x', status: 'completed' } });
    expect(r.read(FIXTURE_THREAD, noStartedAt)).toMatchObject({ ok: false, problem: 'schema' });
    const wrongType = addRun(db, {
      ordinal: 2,
      providerTurns: [{ usage: { ...TURN_USAGE, inputTokens: '110004' } }],
    });
    const read = r.read(FIXTURE_THREAD, wrongType);
    expect(read).toMatchObject({ ok: false, problem: 'schema' });
    expect(!read.ok && read.detail).toMatch(/inputTokens/);
    const noToolName = addRun(db, { ordinal: 3, items: [{ type: 'dynamic_tool' }] });
    expect(r.read(FIXTURE_THREAD, noToolName)).toMatchObject({ ok: false, problem: 'schema' });
    db.exec(
      `UPDATE orchestration_v2_projection_runs SET payload_json = 'not json' WHERE run_id = '${fixtureRunId(FIXTURE_THREAD, 2)}'`,
    );
    expect(r.read(FIXTURE_THREAD, wrongType)).toMatchObject({ ok: false, problem: 'schema' });
    // One warning for the whole row of schema problems.
    expect(warnings.map((w) => w.problem)).toEqual(['schema']);
  });

  it('warns again after a good read in between', () => {
    const good = addRun(db, { ordinal: 1 });
    const bad = addRun(db, { ordinal: 2, runPayload: { id: 'x' } });
    const r = reader();
    r.read(FIXTURE_THREAD, bad);
    r.read(FIXTURE_THREAD, good);
    r.read(FIXTURE_THREAD, bad);
    expect(warnings.map((w) => w.problem)).toEqual(['schema', 'schema']);
  });

  it('reports a missing file and a file that is not a database, once each', () => {
    db.close();
    rmSync(file, { force: true });
    const r = reader();
    expect(r.read(FIXTURE_THREAD, 'run')).toMatchObject({ ok: false, problem: 'missing' });
    expect(r.read(FIXTURE_THREAD, 'run')).toMatchObject({ ok: false, problem: 'missing' });
    writeFileSync(file, 'this is not sqlite '.repeat(100));
    expect(r.read(FIXTURE_THREAD, 'run')).toMatchObject({ ok: false, problem: 'unreadable' });
    expect(warnings.map((w) => w.problem)).toEqual(['missing', 'unreadable']);
  });

  it('gives up within the busy timeout while T3 holds an exclusive lock', () => {
    const runId = addRun(db);
    db.pragma('locking_mode = EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE');
    const started = Date.now();
    const read = reader().read(FIXTURE_THREAD, runId);
    expect(read).toMatchObject({ ok: false, problem: 'unreadable' });
    expect(Date.now() - started).toBeLessThan(5_000);
    db.exec('COMMIT');
  });

  it('never writes to the database', () => {
    const runId = addRun(db);
    db.close();
    const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex');
    const before = hash();
    const r = reader();
    for (let i = 0; i < 3; i++) expect(r.read(FIXTURE_THREAD, runId).ok).toBe(true);
    expect(hash()).toBe(before);
  });

  it('reads rows still in the WAL while T3 has the database open, and never checkpoints them', () => {
    // As on a live host: T3 keeps its connection open and its latest rows sit in the -wal file. A reader that
    // checkpointed on close would move them into the main file behind T3's back.
    db.pragma('wal_autocheckpoint = 0');
    const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex');
    const mainBefore = hash();
    const runId = addRun(db);
    expect(hash()).toBe(mainBefore);
    const walBefore = readFileSync(`${file}-wal`);
    expect(walBefore.length).toBeGreaterThan(0);

    const r = reader();
    for (let i = 0; i < 3; i++) expect(r.read(FIXTURE_THREAD, runId).ok).toBe(true);
    expect(hash()).toBe(mainBefore);
    expect(readFileSync(`${file}-wal`).equals(walBefore)).toBe(true);
    // T3's own connection can still write after the reads.
    addRun(db, { ordinal: 2 });
  });

  it('leaves a WAL that T3 left behind alone when it is the only connection', () => {
    // T3 quit (or crashed) with rows still in the -wal file. A writable connection closing as the last one
    // would checkpoint them into the main file and delete the WAL; a read-only one cannot.
    db.pragma('wal_autocheckpoint = 0');
    const runId = addRun(db);
    const copy = path.join(dir, 'copy.sqlite');
    copyFileSync(file, copy);
    copyFileSync(`${file}-wal`, `${copy}-wal`);
    const hash = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');
    const mainBefore = hash(copy);
    const walBefore = hash(`${copy}-wal`);

    const r = createStateDbReader({ file: copy, busyTimeoutMs: 100 });
    expect(r.read(FIXTURE_THREAD, runId).ok).toBe(true);
    expect(hash(copy)).toBe(mainBefore);
    expect(existsSync(`${copy}-wal`)).toBe(true);
    expect(hash(`${copy}-wal`)).toBe(walBefore);
  });
});

describe('combineRunMetrics', () => {
  const tokens = (input: number, output: number, status = 'complete') => ({
    inputTokens: input,
    cachedInputTokens: null,
    cacheCreationTokens: null,
    reasoningTokens: null,
    outputTokens: output,
    usageStatus: status,
    usageScope: 'main_agent',
    hasSubagents: false,
    models: ['claude-opus-5-5'],
    providerTurns: 1,
  });
  const run = (o: Partial<StateDbTurnMetrics>): StateDbTurnMetrics => ({
    status: 'completed',
    requestedAt: '2026-12-04T16:16:33.260Z',
    startedAt: '2026-12-04T16:16:33.541Z',
    completedAt: '2026-12-04T16:33:40.285Z',
    tokens: tokens(100, 10),
    toolCounts: { total: 2, failed: 0, byKind: { dynamic_tool: 2 }, byTool: { Write: 2 } },
    webUsed: false,
    subagentsUsed: false,
    reportedModel: 'claude-opus-5-5',
    reportedOptions: { effort: 'high' },
    ...o,
  });

  it('gives a single run back as it is', () => {
    const one = run({});
    expect(combineRunMetrics([one])).toBe(one);
  });

  it('sums tokens and tools, and spans from the first run to the last', () => {
    const m = combineRunMetrics([
      run({}),
      run({
        requestedAt: '2026-12-04T16:33:47.453Z',
        startedAt: '2026-12-04T16:33:47.527Z',
        completedAt: '2026-12-04T16:35:39.318Z',
        tokens: tokens(50, 5),
        toolCounts: {
          total: 3,
          failed: 1,
          byKind: { dynamic_tool: 2, command_execution: 1 },
          byTool: { Write: 1, Read: 1 },
        },
        webUsed: true,
        reportedOptions: {},
      }),
    ]);
    expect(m).toEqual({
      status: 'completed',
      requestedAt: '2026-12-04T16:16:33.260Z',
      startedAt: '2026-12-04T16:16:33.541Z',
      completedAt: '2026-12-04T16:35:39.318Z',
      tokens: { ...tokens(150, 15), providerTurns: 2 },
      toolCounts: {
        total: 5,
        failed: 1,
        byKind: { dynamic_tool: 4, command_execution: 1 },
        byTool: { Write: 3, Read: 1 },
      },
      webUsed: true,
      subagentsUsed: false,
      reportedModel: 'claude-opus-5-5',
      reportedOptions: { effort: 'high' },
    });
  });

  it('marks the tokens partial when a run has no counts', () => {
    const m = combineRunMetrics([run({}), run({ tokens: null })]);
    expect(m.tokens).toMatchObject({ inputTokens: 100, usageStatus: 'partial', providerTurns: 1 });
  });
});
