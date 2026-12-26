import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TargetCapability } from '@artscii/shared/launcher';
import { outputMetricsApiPath, type TurnMetricsView } from '@artscii/shared/metrics';
import { createStateDbReader, type StateDbReader } from '@artscii/runner/statedb/reader';
import { harness, type Harness } from '../../../../runner/test/harness.ts';
import { addRun, buildStateDb, type FixtureItem } from '../../../../runner/test/statedb-fixture.ts';
import { buildApp } from '../app.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { createT3Runner, recordHostHealth, seedTargets } from '../launcher/t3cli.ts';
import { importPrompts } from '../prompts/import.ts';
import { collectManualAnswer } from '../runs/collect.ts';
import { findPromptVersion } from '../runs/prompt-version.ts';
import { metricsRoutes } from './routes.ts';

const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';

const CAP: TargetCapability = {
  hostId: 'notebook',
  providerInstanceId: 'claudeAgent_claude_3',
  harness: 'claudeAgent',
  authKind: 'subscription',
  accountKey: 'a'.repeat(64),
  label: 'Claude-3',
  models: [{ slug: 'claude-haiku-5-5', family: 'claude', isDefault: true }],
  refusedModels: [],
  options: [],
};

// Every test spawns the fake `t3` CLI as a real Node process, a few hundred ms each on Windows.
describe('turn metrics stored by the T3 runner and shown per output', { timeout: 30_000 }, () => {
  let db: Db;
  let dataDir: string;
  let cleanup: () => void;
  let h: Harness;
  let queue: JobQueue;
  let warnings: string[];
  let fixtures: { close(): void }[];
  const log = {
    info: () => undefined,
    warn: (_obj: object, msg: string) => void warnings.push(msg),
    error: () => undefined,
  };

  beforeEach(() => {
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-metrics-'));
    importPrompts(db);
    h = harness();
    queue = createJobQueue({ db, now: h.clock.now });
    warnings = [];
    fixtures = [];
    writeFileSync(
      path.join(h.t3Home, 'caches', 'claudeAgent_claude_3.json'),
      JSON.stringify({
        driver: 'claudeAgent',
        auth: { status: 'authenticated', type: 'pro', email: 'someone@example.test' },
        usageLimits: {
          checkedAt: '2026-11-27T09:58:00.000Z',
          windows: [
            { id: 'five_hour', usedPercent: 12, resetsAt: '2026-11-27T14:00:00.000Z' },
            { id: 'seven_day', usedPercent: 40, resetsAt: '2026-12-03T04:00:00.000Z' },
          ],
        },
      }),
    );
  });
  // The T3 state DB fixtures are WAL files, as the runner reads them by path: closing one checkpoints and syncs
  // to disk, which passed the 10 s hook default on a busy disk, so 30 s like the tests.
  afterEach(() => {
    // An open handle keeps Windows from deleting the folder.
    for (const f of fixtures) f.close();
    cleanup();
    h.cleanup();
  }, 30_000);

  function queuedRun(subagentsAllowed = false): { runId: string } {
    recordHostHealth(db, {
      hostId: 'notebook',
      ok: true,
      t3Version: 'v',
      checkedAt: h.clock.now().toISOString(),
      problem: null,
    });
    seedTargets(db, 'notebook', [CAP], h.clock.now);
    const target = db
      .prepare<[], { id: string }>(
        `SELECT id FROM target WHERE provider_instance_id = 'claudeAgent_claude_3'`,
      )
      .get()!;
    const pv = findPromptVersion(db, 'tulip-bloom', 1)!;
    const runId = ulid();
    const batchId = ulid();
    const at = h.clock.now().toISOString();
    db.prepare(`INSERT INTO batch (id, created_at, settings_json) VALUES (?, ?, '{}')`).run(
      batchId,
      at,
    );
    db.prepare(
      `INSERT INTO run (id, batch_id, prompt_version_id, target_id, purpose, mode, web_allowed, subagents_allowed,
                        composed_sha256, status, created_at, options_json)
       VALUES (?, ?, ?, ?, 'generate', 'agentic', 0, ?, ?, 'queued', ?, '{"effort":"low"}')`,
    ).run(runId, batchId, pv.id, target.id, subagentsAllowed ? 1 : 0, 'f'.repeat(64), at);
    queue.enqueueRun({
      runId,
      hostId: 'notebook',
      prompt: { slug: 'tulip-bloom', version: 1 },
      mode: 'agentic',
      message: 'Make a tulip.',
      target: {
        providerInstanceId: 'claudeAgent_claude_3',
        model: 'claude-haiku-5-5',
        options: { effort: 'low' },
      },
      threadId: null,
      threadLink: null,
    });
    return { runId };
  }

  /** The real reader on a fixture DB that gets the T3 run once the fake CLI has made the thread. */
  function fixtureReader(items?: FixtureItem[], modelSelection?: unknown): StateDbReader {
    const file = path.join(h.dir, 'statev2.sqlite');
    const fixture = buildStateDb(file);
    fixtures.push(fixture);
    const real = createStateDbReader({ file });
    const added = new Set<string>();
    return {
      read(threadId, t3RunId) {
        if (!added.has(t3RunId)) {
          added.add(t3RunId);
          addRun(fixture, {
            threadId,
            ordinal: 1,
            ...(items ? { items } : {}),
            ...(modelSelection === undefined ? {} : { modelSelection }),
          });
        }
        return real.read(threadId, t3RunId);
      },
      threadRuns: (threadId) => real.threadRuns(threadId),
    };
  }

  const runner = (stateDb: StateDbReader | null) =>
    createT3Runner({
      db,
      dataDir,
      maxOutputBytes: 1 << 20,
      queue,
      adapter: h.adapter({ fenced: collectManualAnswer, stateDb }),
      log,
      now: h.clock.now,
      sleep: h.clock.sleep,
    });

  async function metricsOf(runId: string): Promise<TurnMetricsView> {
    const outputId = db
      .prepare<[string], { id: string }>('SELECT id FROM output WHERE run_id = ?')
      .get(runId)!.id;
    const app = buildApp();
    metricsRoutes(app, { db });
    const res = await app.inject({ method: 'GET', url: outputMetricsApiPath(outputId) });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  it('stores wall time, limits and the state DB metrics on the turn', async () => {
    h.state(
      (s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC }, reply: 'done' }),
    );
    const { runId } = queuedRun();
    const result = await runner(fixtureReader()).tick();
    expect(result).toMatchObject({ kind: 'job', outcome: { kind: 'completed' } });

    const m = await metricsOf(runId);
    expect(m).toMatchObject({
      hostKind: 't3',
      // T3's own times from the state DB.
      requestedAt: '2026-11-27T10:00:00.100Z',
      startedAt: '2026-11-27T10:00:00.250Z',
      completedAt: '2026-11-27T10:00:10.200Z',
      // The runner's: one 15 s poll.
      wallMs: 15_000,
      limitBefore: { fiveHour: { usedPercent: 12 }, week: { usedPercent: 40 } },
      limitAfter: { fiveHour: { usedPercent: 12 } },
      ranAloneOnAccount: true,
      tokens: { inputTokens: 110004, cachedInputTokens: 80000, outputTokens: 432 },
      toolCounts: { total: 3, byTool: { Read: 1 } },
      webUsed: false,
      subagentsUsed: false,
      reportedModel: 'claude-haiku-5-5',
      requestedOptions: { effort: 'low' },
      // The fixture's T3 run recorded no option.
      reportedOptions: {},
      subagentsWhileOff: false,
      webWhileOff: false,
    });
    expect(warnings).toEqual([]);
  });

  it('stores the host config the turn was sent under and shows it per output', async () => {
    const claude = path.join(h.dir, 'home', '.claude');
    mkdirSync(path.join(claude, 'skills', 'shots'), { recursive: true });
    writeFileSync(path.join(claude, 'CLAUDE.md'), 'Use shots.\n');
    writeFileSync(path.join(claude, 'skills', 'shots', 'SKILL.md'), 'shots\n');
    h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC } }));
    const { runId } = queuedRun();
    await runner(null).tick();
    const m = await metricsOf(runId);
    expect(m.hostConfig).toMatchObject({
      scheme: 'claudeAgent@1',
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      entries: [
        { kind: 'instructions', name: '~/.claude/CLAUDE.md', files: 1 },
        { kind: 'skill', name: '~/.claude/skills/shots/', files: 1 },
      ],
      truncated: false,
    });
    // Names and hashes only: the file's text is not stored.
    const stored = db
      .prepare<[string], { host_config_json: string }>(
        'SELECT host_config_json FROM turn WHERE run_id = ?',
      )
      .get(runId)!;
    expect(stored.host_config_json).not.toContain('Use shots');
    expect(stored.host_config_json).not.toContain(h.dir);
  });

  it('stores the options T3 recorded next to the ones the run asked for', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC } }));
    const { runId } = queuedRun();
    const selection = {
      instanceId: 'claudeAgent_claude_3',
      model: 'claude-haiku-5-5',
      options: [
        { id: 'effort', value: 'low' },
        { id: 'fastMode', value: false },
      ],
    };
    await runner(fixtureReader(undefined, selection)).tick();
    expect(await metricsOf(runId)).toMatchObject({
      requestedOptions: { effort: 'low' },
      reportedOptions: { effort: 'low', fastMode: 'false' },
    });
  });

  it('keeps the options unknown without a state DB', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC } }));
    const { runId } = queuedRun();
    await runner(createStateDbReader({ file: path.join(h.dir, 'nope.sqlite') })).tick();
    expect(await metricsOf(runId)).toMatchObject({
      requestedOptions: { effort: 'low' },
      reportedOptions: null,
    });
  });

  it('flags a turn that used subagents while they were off', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC } }));
    const { runId } = queuedRun(false);
    await runner(fixtureReader([{ type: 'subagent' }, { type: 'web_search' }])).tick();
    const m = await metricsOf(runId);
    expect(m).toMatchObject({
      subagentsUsed: true,
      subagentsAllowed: false,
      subagentsWhileOff: true,
      webUsed: true,
      webWhileOff: true,
    });
    expect(warnings).toEqual(['the turn used subagents although the run had them off']);
  });

  it('does not flag subagents that were allowed', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC } }));
    const { runId } = queuedRun(true);
    await runner(fixtureReader([{ type: 'subagent' }])).tick();
    expect(await metricsOf(runId)).toMatchObject({ subagentsUsed: true, subagentsWhileOff: false });
  });

  it('keeps the output and wall time when the state DB is missing, with one warning for two runs', async () => {
    const missing = createStateDbReader({ file: path.join(h.dir, 'nope.sqlite') });
    const r = runner(missing);
    const runs: string[] = [];
    for (let i = 0; i < 2; i++) {
      h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC } }));
      runs.push(queuedRun().runId);
      expect(await r.tick()).toMatchObject({ kind: 'job', outcome: { kind: 'completed' } });
    }
    for (const runId of runs) {
      const m = await metricsOf(runId);
      expect(m).toMatchObject({ wallMs: 15_000, tokens: null, toolCounts: null, webUsed: null });
      expect(m.limitBefore?.fiveHour?.usedPercent).toBe(12);
      expect(m.startedAt).toBeNull();
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/does not exist/);
  });

  it('keeps the output and archives the run when reading the metrics throws', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC } }));
    const { runId } = queuedRun();
    const throwing: StateDbReader = {
      read() {
        throw new Error('state DB exploded');
      },
      threadRuns() {
        throw new Error('state DB exploded');
      },
    };
    expect(await runner(throwing).tick()).toMatchObject({
      kind: 'job',
      outcome: { kind: 'completed' },
    });
    const run = db
      .prepare<[string], { status: string }>('SELECT status FROM run WHERE id = ?')
      .get(runId)!;
    expect(run.status).toBe('done');
    const m = await metricsOf(runId);
    // Delivery writes wall_ms itself; only the metrics stored afterwards are missing.
    expect(m).toMatchObject({ wallMs: 15_000, limitBefore: null, tokens: null, toolCounts: null });
    expect(warnings).toEqual(['storing the turn metrics failed; the run keeps its output']);
  });

  it('says a turn did not run alone when another turn on the account overlapped it', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC } }));
    const { runId } = queuedRun();
    await runner(fixtureReader()).tick();
    // Another run on the same account whose turn overlaps T3's 10:00:00.100 to 10:00:10.200.
    const other = queuedRun().runId;
    db.prepare(
      `INSERT INTO turn (id, run_id, ordinal, kind, message_sha256, requested_at, completed_at, status)
       VALUES (?, ?, 0, 'initial', ?, '2026-11-27T10:00:05.000Z', '2026-11-27T10:01:00.000Z', 'done')`,
    ).run(ulid(), other, 'e'.repeat(64));
    expect((await metricsOf(runId)).ranAloneOnAccount).toBe(false);
    // A run flagged as entered by mistake does not count.
    db.prepare(`UPDATE run SET flagged_at = '2026-11-27T11:00:00.000Z' WHERE id = ?`).run(other);
    expect((await metricsOf(runId)).ranAloneOnAccount).toBe(true);
  });

  it('answers 404 for an unknown output', async () => {
    const app = buildApp();
    metricsRoutes(app, { db });
    const res = await app.inject({
      method: 'GET',
      url: outputMetricsApiPath('01JOUT0000000000000000000Z'),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/run list/);
  });
});
