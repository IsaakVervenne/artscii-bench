import { existsSync } from 'node:fs';
import path from 'node:path';
import { ulid } from 'ulid';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  JOB_LEASE_MS,
  type CollectedOutput,
  type RunHandle,
  type RunJob,
  type TargetCapability,
} from '@artscii/shared/launcher';
import { harness, type Harness } from '../../../../runner/test/harness.ts';
import type { Db } from '../db/database.ts';
import { createJobQueue, type JobQueue } from '../jobs/queue.ts';
import { migratedTestDb } from '../jobs/test-helpers.ts';
import { resolveOutputPath } from '../outputs/storage.ts';
import { createLauncherDirectory } from '../batches/directory.ts';
import { launchBatch } from '../batches/launch.ts';
import { importPrompts } from '../prompts/import.ts';
import { collectManualAnswer } from '../runs/collect.ts';
import { findPromptVersion } from '../runs/prompt-version.ts';
import {
  createT3Delivery,
  createT3Runner,
  recordHostHealth,
  seedTargets,
  type TickResult,
} from './t3cli.ts';

const DOC = '<!DOCTYPE html>\n<html><body>tulip</body></html>\n';
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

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
describe('T3 runner in the server process', { timeout: 30_000 }, () => {
  let db: Db;
  let dataDir: string;
  let cleanup: () => void;
  let h: Harness;
  let queue: JobQueue;

  beforeEach(() => {
    ({ db, dataDir, cleanup } = migratedTestDb('artscii-t3cli-'));
    importPrompts(db);
    h = harness();
    queue = createJobQueue({ db, now: h.clock.now });
  });
  afterEach(() => {
    cleanup();
    h.cleanup();
  });

  const count = (sql: string, ...args: unknown[]) =>
    (db.prepare(sql).get(...args) as { n: number }).n;

  /** A queued T3 run of tulip-bloom@v1 on the seeded claude_3 target, as the launch dialog will make. */
  function queuedRun(mode: 'agentic' | 'one-shot' = 'agentic'): { runId: string; jobId: string } {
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
                        composed_sha256, status, created_at)
       VALUES (?, ?, ?, ?, 'generate', ?, 0, 0, ?, 'queued', ?)`,
    ).run(runId, batchId, pv.id, target.id, mode, 'f'.repeat(64), at);
    const jobId = queue.enqueueRun({
      runId,
      hostId: 'notebook',
      prompt: { slug: 'tulip-bloom', version: 1 },
      mode,
      message: 'Make a tulip.',
      target: {
        providerInstanceId: 'claudeAgent_claude_3',
        model: 'claude-haiku-5-5',
        options: { effort: 'low' },
      },
      threadId: null,
      threadLink: null,
    });
    return { runId, jobId };
  }

  const runner = (overrides: Partial<Parameters<Harness['adapter']>[0]> = {}) =>
    createT3Runner({
      db,
      dataDir,
      maxOutputBytes: 1 << 20,
      queue,
      adapter: h.adapter({ fenced: collectManualAnswer, ...overrides }),
      log: silent,
      now: h.clock.now,
      sleep: h.clock.sleep,
    });

  /**
   * A tick that must claim the queued job. Every tick checks T3 first (`t3 --version`, `t3 thread list`, 10 s
   * each), and a check that fails claims nothing: the run stays queued and the real loop checks again 30 s later.
   * Under a loaded host the fake CLI's spawn once ran past those 10 s. So a health check that timed out
   * is tried once more here, and the test fails with each check's problem, not with a later "run still queued".
   * Any other unhealthy tick (the fake CLI answering wrongly, say) is a real failure and fails at once. Two tries
   * only: a timed-out check takes at least 10 s, so a third would run into the test's 30 s timeout and hide the
   * problem behind vitest's generic message. Only the health check is tried again: a step inside the job that
   * times out releases the job, and the test's outcome assertion shows which command did not answer.
   */
  async function claimingTick(
    loop: ReturnType<typeof runner>,
  ): Promise<Extract<TickResult, { kind: 'job' }>> {
    const problems: string[] = [];
    while (problems.length < 2) {
      const result = await loop.tick();
      if (result.kind === 'job') return result;
      if (result.kind !== 'unhealthy') {
        throw new Error(`The tick claimed no job: it ended as ${result.kind}.`);
      }
      const problem = result.problem ?? 'no problem given';
      if (!/did not answer within/.test(problem)) {
        throw new Error(`The tick claimed no job: T3's health check failed: ${problem}`);
      }
      problems.push(problem);
    }
    throw new Error(
      `The tick claimed no job: T3's health check timed out ${problems.length} times: ${problems.join(' | ')}`,
    );
  }

  const run = (runId: string) =>
    db
      .prepare<
        [string],
        {
          status: string;
          error: string | null;
          t3_thread_id: string | null;
          t3_archive: string | null;
          t3_archive_detail: string | null;
        }
      >('SELECT status, error, t3_thread_id, t3_archive, t3_archive_detail FROM run WHERE id = ?')
      .get(runId)!;

  it('claims, starts, polls, stores the output and archives the thread', async () => {
    h.state(
      (s) => (s.nextScript = { runningPolls: 2, files: { 'index.html': DOC }, reply: 'done' }),
    );
    const { runId, jobId } = queuedRun();
    const result = await claimingTick(runner());

    expect(result).toMatchObject({ kind: 'job', runId, outcome: { kind: 'completed' } });
    expect(queue.get(jobId)?.status).toBe('done');
    expect(run(runId)).toMatchObject({
      status: 'done',
      error: null,
      t3_archive: 'archived',
      t3_archive_detail: null,
    });
    expect(run(runId).t3_thread_id).toMatch(/^mcp:/);
    const turn = db
      .prepare<
        [string],
        { status: string; t3_run_id: string; reported_model: string; wall_ms: number }
      >('SELECT status, t3_run_id, reported_model, wall_ms FROM turn WHERE run_id = ?')
      .get(runId)!;
    expect(turn).toMatchObject({ status: 'done', reported_model: 'claude-haiku-5-5' });
    expect(turn.t3_run_id).toContain(':ordinal:1');
    const output = db
      .prepare<[string], { path: string; extraction: string }>(
        'SELECT path, extraction FROM output WHERE run_id = ?',
      )
      .get(runId)!;
    expect(output.extraction).toBe('file');
    expect(existsSync(resolveOutputPath(dataDir, output.path)!)).toBe(true);
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['archive']);
    // The host row and the seeded target.
    expect(
      count(`SELECT count(*) AS n FROM host WHERE id = 'notebook' AND kind = 't3' AND healthy = 1`),
    ).toBe(1);
  });

  it("launches a target's reasoning effort through to `t3 thread start --option` and stores it on the run", async () => {
    h.state(
      (s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': DOC }, reply: 'done' }),
    );
    recordHostHealth(db, {
      hostId: 'notebook',
      ok: true,
      t3Version: 'v',
      checkedAt: h.clock.now().toISOString(),
      problem: null,
    });
    const effortCap: TargetCapability = {
      ...CAP,
      options: [{ id: 'effort', values: ['low', 'medium', 'high'], default: 'medium' }],
    };
    const directory = createLauncherDirectory({ db, now: h.clock.now });
    directory.register('notebook', {
      health: (hostId) =>
        Promise.resolve({
          hostId,
          ok: true,
          t3Version: 'v',
          checkedAt: h.clock.now().toISOString(),
          problem: null,
        }),
      capabilities: () => Promise.resolve([effortCap]),
    });
    const created = await launchBatch(
      { db, queue, directory, now: h.clock.now },
      {
        presetId: null,
        override: { 'host.runs': 'notebook', 'run.repeats': 1 },
        prompts: [{ slug: 'tulip-bloom', version: 1 }],
        targets: [
          { providerInstanceId: 'claudeAgent_claude_3', model: 'claude-haiku-5-5', effort: 'high' },
        ],
      },
    );
    const runId = created.runIds[0]!;
    const result = await claimingTick(runner());

    expect(result).toMatchObject({ kind: 'job', runId, outcome: { kind: 'completed' } });
    const start = h.state().calls.find((c) => c.args[1] === 'start')!;
    expect(start.args).toEqual(expect.arrayContaining(['--option', 'effort=high']));
    expect(h.state().threads[0]!.thread.options).toEqual(['effort=high']);
    expect(
      db
        .prepare<[string], { options_json: string }>('SELECT options_json FROM run WHERE id = ?')
        .get(runId),
    ).toEqual({ options_json: '{"effort":"high"}' });
  });

  it('claims nothing while T3 is closed', async () => {
    const { jobId } = queuedRun();
    h.state((s) => (s.down = true));
    const result = await runner().tick();
    expect(result.kind).toBe('unhealthy');
    expect(queue.get(jobId)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(count(`SELECT count(*) AS n FROM host WHERE id = 'notebook' AND healthy = 0`)).toBe(1);
  });

  it('ends the run as failed and archives its thread when the last attempt is released', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 1000 }));
    queue = createJobQueue({ db, now: h.clock.now, maxAttempts: 1 });
    const { runId, jobId } = queuedRun();
    const base = h.adapter({ fenced: collectManualAnswer });
    // A poll that throws (T3 not answering, say) releases the job; with one attempt it fails for good. A
    // T3CliError would fail the job at once instead (run-job.test.ts).
    const adapter = {
      ...base,
      status: async () => {
        throw new Error('T3 is not answering: server is starting');
      },
    };
    const result = await claimingTick(
      createT3Runner({
        db,
        dataDir,
        maxOutputBytes: 1 << 20,
        queue,
        adapter,
        log: silent,
        now: h.clock.now,
        sleep: h.clock.sleep,
      }),
    );
    expect(result).toMatchObject({ kind: 'job', outcome: { kind: 'released' } });
    expect(queue.get(jobId)?.status).toBe('failed');
    expect(run(runId)).toMatchObject({ status: 'failed', t3_archive: 'archived' });
    expect(run(runId).error).toMatch(/Gave up after 1 claims/);
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['archive']);
  });

  describe('a run job the lease sweep fails', () => {
    // A runner that claimed the job and died: nobody releases it, so only the sweep in the next claim ends it.
    function claimAndDie(maxAttempts: number, thread: boolean) {
      queue = createJobQueue({ db, now: h.clock.now, maxAttempts });
      const ids = queuedRun();
      const job = queue.claimRun('dead-runner', 'notebook')!;
      if (thread)
        queue.reportThread(job.jobId, 'dead-runner', { threadId: 't-1', threadLink: null });
      db.prepare(`UPDATE run SET status = 'running' WHERE id = ?`).run(ids.runId);
      h.clock.advance(JOB_LEASE_MS);
      return ids;
    }

    it('ends the run as failed and records its thread as archive pending', () => {
      const { runId, jobId } = claimAndDie(1, true);
      expect(queue.requeueExpired()).toEqual({ requeued: [], failed: [jobId] });
      expect(run(runId)).toMatchObject({ status: 'failed', t3_archive: 'pending' });
      expect(run(runId).error).toMatch(/Gave up after 1 claims.*lease of dead-runner ran out/);
      expect(run(runId).t3_archive_detail).toMatch(/not archived/);
    });

    it('records no archive state for a run that never got a thread', () => {
      const { runId } = claimAndDie(1, false);
      expect(queue.claimRun('other-runner', 'notebook')).toBeNull();
      expect(run(runId)).toMatchObject({ status: 'failed', t3_archive: null });
    });

    it('leaves a run alone while its job has claims left', () => {
      const { runId } = claimAndDie(2, true);
      queue.requeueExpired();
      expect(run(runId)).toMatchObject({ status: 'running', t3_archive: null });
    });

    it('leaves a run alone that a delivery already ended', () => {
      const { runId } = claimAndDie(1, true);
      db.prepare(`UPDATE run SET status = 'done' WHERE id = ?`).run(runId);
      queue.requeueExpired();
      expect(run(runId)).toMatchObject({ status: 'done', error: null });
    });
  });

  it('records "archive pending" without /mcp', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': DOC } }));
    const { runId } = queuedRun();
    const result = await claimingTick(runner({ mcp: null }));
    expect(result.outcome).toMatchObject({ kind: 'completed' });
    expect(run(runId)).toMatchObject({ status: 'done', t3_archive: 'pending' });
    expect(run(runId).t3_archive_detail).toMatch(/no \/mcp sign-in/);
  });

  it('stores a collection failure as a failed run and still archives the thread', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 0, reply: 'I could not do it.' }));
    const { runId } = queuedRun();
    const result = await claimingTick(runner());
    expect(result.outcome).toMatchObject({ kind: 'completed' });
    expect(run(runId)).toMatchObject({ status: 'failed', t3_archive: 'archived' });
    expect(run(runId).error).toMatch(/^no-html: /);
    expect(count('SELECT count(*) AS n FROM output WHERE run_id = ?', runId)).toBe(0);
  });

  it('stores an abandoned turn as abandoned, interrupted and archived', async () => {
    h.state((s) => (s.nextScript = { runningPolls: 1000 }));
    const { runId } = queuedRun('one-shot');
    // The fake clock moves 15 s per poll, so a one-minute limit ends the turn after four polls.
    const result = await claimingTick(
      runner({ timeouts: { agenticMs: 120_000, oneShotMs: 60_000, approvalGraceMs: 30_000 } }),
    );
    // A released outcome here names the `t3` command that did not answer in time.
    expect(result.outcome).toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/abandoned/),
    });
    expect(run(runId)).toMatchObject({ status: 'abandoned', t3_archive: 'archived' });
    expect(run(runId).error).toMatch(/abandoned: no answer within 1 min/);
    expect(h.mcp.calls.map((c) => c.tool)).toEqual(['interrupt', 'archive']);
    const turn = db
      .prepare<[string], { status: string }>('SELECT status FROM turn WHERE run_id = ?')
      .get(runId)!;
    expect(turn.status).toBe('abandoned');
  });

  describe('late collection', () => {
    const SHORT = { agenticMs: 60_000, oneShotMs: 60_000, approvalGraceMs: 30_000 };
    /** Without /mcp nothing interrupts the turn, which is how run 01J00000000000000000000001 went on in T3. */
    const lateRunner = (graceMs = 2 * 60 * 60 * 1000) =>
      createT3Runner({
        db,
        dataDir,
        maxOutputBytes: 1 << 20,
        queue,
        adapter: h.adapter({ fenced: collectManualAnswer, mcp: null, timeouts: SHORT }),
        log: silent,
        now: h.clock.now,
        sleep: h.clock.sleep,
        lateGraceMs: graceMs,
      });

    async function abandoned(loop: ReturnType<typeof lateRunner>) {
      h.state((s) => (s.nextScript = { runningPolls: 1000, files: { 'index.html': DOC } }));
      const ids = queuedRun();
      const result = await claimingTick(loop);
      expect(result.outcome).toMatchObject({
        kind: 'failed',
        error: expect.stringMatching(/abandoned/),
      });
      expect(run(ids.runId)).toMatchObject({ status: 'abandoned', t3_archive: 'pending' });
      return ids;
    }
    /** The agent finishes in T3 after all: the next `thread show` ends the turn and writes its files. */
    const finishInT3 = (endStatus?: string) =>
      h.state((s) => {
        s.threads[0]!.script.runningPolls = 0;
        if (endStatus) s.threads[0]!.script.endStatus = endStatus;
      });
    const sentOrStarted = () =>
      h
        .state()
        .calls.filter((c) => c.args[0] === 'thread' && ['start', 'send'].includes(c.args[1]!))
        .length;
    const turn0 = (runId: string) =>
      db
        .prepare<
          [string],
          {
            status: string;
            error: string | null;
            collected_late_at: string | null;
            wall_ms: number | null;
          }
        >(
          'SELECT status, error, collected_late_at, wall_ms FROM turn WHERE run_id = ? AND ordinal = 0',
        )
        .get(runId)!;

    it('collects the answer of a turn that finished after its timeout, outside the claim slots', async () => {
      const loop = lateRunner();
      const { runId } = await abandoned(loop);
      expect(loop.lateWatch.watching()).toEqual([runId]);
      const starts = sentOrStarted();

      // Still running: nothing changes, the watch keeps it.
      h.clock.advance(60_000);
      expect(await loop.lateWatch.pass()).toMatchObject({ looked: 1, collected: 0 });
      expect(run(runId).status).toBe('abandoned');

      finishInT3();
      h.clock.advance(60_000);
      expect(await loop.lateWatch.pass()).toMatchObject({ looked: 1, collected: 1 });
      expect(run(runId)).toMatchObject({ status: 'done', error: null });
      const turn = turn0(runId);
      expect(turn).toMatchObject({ status: 'done', error: null });
      expect(turn.collected_late_at).toBe(h.clock.now().toISOString());
      expect(turn.wall_ms).toBeGreaterThan(60_000);
      const out = db
        .prepare<[string], { path: string; round: number }>(
          'SELECT path, round FROM output WHERE run_id = ?',
        )
        .all(runId);
      expect(out).toHaveLength(1);
      expect(out[0]!.round).toBe(0);
      expect(existsSync(resolveOutputPath(dataDir, out[0]!.path)!)).toBe(true);

      // Done with it: no further look, and nothing was ever sent to or started on a thread for this.
      expect(loop.lateWatch.watching()).toEqual([]);
      expect(await loop.lateWatch.pass()).toMatchObject({ looked: 0 });
      expect(sentOrStarted()).toBe(starts);
    });

    it('collects a run abandoned before the runner restarted, from its state file', async () => {
      const { runId } = await abandoned(lateRunner());
      finishInT3();
      // A new runner process: the first pass reads the state files, as after an update.
      const restarted = lateRunner();
      expect(await restarted.lateWatch.pass()).toMatchObject({ collected: 1 });
      expect(run(runId).status).toBe('done');
      expect(count('SELECT count(*) AS n FROM output WHERE run_id = ?', runId)).toBe(1);
      // The state file records it, so the next process does not look again.
      expect(await lateRunner().lateWatch.pass()).toMatchObject({ looked: 0 });
    });

    it('leaves the run abandoned when T3 ends the turn some other way', async () => {
      const loop = lateRunner();
      const { runId } = await abandoned(loop);
      finishInT3('failed');
      h.clock.advance(60_000);
      expect(await loop.lateWatch.pass()).toMatchObject({ settled: 1, collected: 0 });
      expect(run(runId).status).toBe('abandoned');
      expect(turn0(runId)).toMatchObject({ status: 'abandoned', collected_late_at: null });
      expect(count('SELECT count(*) AS n FROM output WHERE run_id = ?', runId)).toBe(0);
      expect(loop.lateWatch.watching()).toEqual([]);
    });

    it('gives up on a turn still running past the grace period', async () => {
      const loop = lateRunner(10 * 60_000);
      const { runId } = await abandoned(loop);
      h.clock.advance(11 * 60_000);
      expect(await loop.lateWatch.pass()).toMatchObject({ settled: 1 });
      expect(loop.lateWatch.watching()).toEqual([]);
      // Finishing afterwards changes nothing: the watch is over for this run.
      finishInT3();
      expect(await lateRunner().lateWatch.pass()).toMatchObject({ looked: 0 });
      expect(run(runId).status).toBe('abandoned');
    });

    it('does not store over a run that is no longer abandoned', async () => {
      const loop = lateRunner();
      const { runId } = await abandoned(loop);
      db.prepare(`UPDATE run SET status = 'failed' WHERE id = ?`).run(runId);
      finishInT3();
      h.clock.advance(60_000);
      expect(await loop.lateWatch.pass()).toMatchObject({ collected: 0, settled: 1 });
      expect(run(runId).status).toBe('failed');
      expect(count('SELECT count(*) AS n FROM output WHERE run_id = ?', runId)).toBe(0);
      expect(loop.lateWatch.watching()).toEqual([]);
    });
  });

  describe('idempotent delivery', () => {
    it('a second delivery of the same turn changes nothing', async () => {
      const { runId, jobId } = queuedRun();
      const delivery = createT3Delivery({ db, dataDir, maxOutputBytes: 1 << 20, now: h.clock.now });
      const job = {
        jobId,
        ...(JSON.parse(
          db
            .prepare<[string], { payload_json: string }>(
              'SELECT payload_json FROM job WHERE id = ?',
            )
            .get(jobId)!.payload_json,
        ) as Omit<RunJob, 'jobId'>),
      };
      const handle: RunHandle = {
        hostId: 'notebook',
        runId,
        threadId: 'mcp:t',
        threadLink: null,
        turn: { ordinal: 0, t3RunId: 'run:1', requestedAt: h.clock.now().toISOString() },
      };
      const collected: CollectedOutput = {
        ok: true,
        html: DOC,
        extraction: 'file',
        warnings: [],
        reportedModel: 'm',
      };
      expect(delivery.deliver(job, handle, collected)).toBe('delivered');
      expect(delivery.deliver(job, handle, collected)).toBe('already');
      expect(count('SELECT count(*) AS n FROM output WHERE run_id = ?', runId)).toBe(1);
      expect(count('SELECT count(*) AS n FROM turn WHERE run_id = ?', runId)).toBe(1);
      // Another T3 run claiming the same turn is refused rather than stored over it.
      expect(() =>
        delivery.deliver(job, { ...handle, turn: { ...handle.turn, t3RunId: 'run:2' } }, collected),
      ).toThrow(/stored for T3 run run:1/);
    });

    it('a job re-claimed after its delivery threw delivers once and starts no second thread', async () => {
      h.state((s) => (s.nextScript = { runningPolls: 0, files: { 'index.html': DOC } }));
      const { runId, jobId } = queuedRun();
      const adapter = h.adapter({ fenced: collectManualAnswer });
      const delivery = createT3Delivery({ db, dataDir, maxOutputBytes: 1 << 20, now: h.clock.now });
      // The first runner stores the output, then fails before completing the job (a crash after the commit).
      const { processRunJob } = await import('./run-job.ts');
      const first = queue.claimRun('runner-a', 'notebook')!;
      const outcome = await processRunJob(
        { queue, launcher: adapter, workerId: 'runner-a', now: h.clock.now, sleep: h.clock.sleep },
        first,
        (j, hd, c) => {
          delivery.deliver(j, hd, c);
          throw new Error('connection lost after the commit');
        },
      );
      expect(outcome.kind).toBe('released');
      expect(queue.get(jobId)?.status).toBe('queued');

      const result = await claimingTick(runner());
      expect(result).toMatchObject({ kind: 'job', outcome: { kind: 'completed' } });
      expect(count('SELECT count(*) AS n FROM output WHERE run_id = ?', runId)).toBe(1);
      expect(h.state().calls.filter((c) => c.args[1] === 'start')).toHaveLength(1);
      expect(run(runId)).toMatchObject({ status: 'done', t3_archive: 'archived' });
    });
  });

  it('seeds accounts and targets once, and updates them on the next report', () => {
    recordHostHealth(db, {
      hostId: 'notebook',
      ok: true,
      t3Version: 'v',
      checkedAt: h.clock.now().toISOString(),
      problem: null,
    });
    expect(seedTargets(db, 'notebook', [CAP])).toEqual({ accounts: 1, targets: 1 });
    const more: TargetCapability = {
      ...CAP,
      label: 'Claude 3 renamed',
      models: [...CAP.models, { slug: 'claude-opus-5-5', family: 'claude', isDefault: false }],
    };
    expect(seedTargets(db, 'notebook', [more])).toEqual({ accounts: 0, targets: 1 });
    const labels = db
      .prepare<[], { label: string; account_id: string; harness: string }>(
        `SELECT label, account_id, harness FROM target WHERE host_id = 'notebook' ORDER BY model`,
      )
      .all();
    expect(labels.map((l) => l.label)).toEqual([
      'notebook / Claude 3 renamed / claude-haiku-5-5',
      'notebook / Claude 3 renamed / claude-opus-5-5',
    ]);
    expect(new Set(labels.map((l) => l.account_id)).size).toBe(1);
    expect(labels.every((l) => l.harness === 'claudeAgent')).toBe(true);
    expect(count('SELECT count(*) AS n FROM account')).toBe(1);
  });

  it('keeps the runner root outside the repo checkout', async () => {
    const { prepareRunnerRoot } = await import('@artscii/runner/t3cli/runner-root');
    expect(() => prepareRunnerRoot(path.join(process.cwd(), 'tmp-runner'))).toThrow(
      /inside the git checkout/,
    );
  });
});
